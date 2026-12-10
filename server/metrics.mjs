// Toggleable live system metrics: CPU % / GPU % / VRAM % / RAM % with a 60-sample rolling history.
//  - ZERO polling while disabled: no timer and no GPU helper process exist unless metrics are switched ON.
//  - CPU + RAM come from native Node (os.cpus() tick deltas, os.totalmem() / os.freemem()); no shell involved.
//  - GPU % + VRAM on Windows come from ONE long-lived, read-only PowerShell helper that reads the built-in
//    performance counters (Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine / GPUAdapterMemory) every 2 s
//    and the adapter's VRAM size from the display-class registry key (HardwareInformation.qwMemorySize, correct for
//    > 4 GB cards; Win32_VideoController.AdapterRAM as fallback). It never launches any GPU workload. The helper is
//    killed the moment metrics are switched OFF or the server shuts down. Any error -> GPU fields are null.
//  - Orphan-proof: the helper receives the Node server's PID and checks `Get-Process -Id $ParentPid` every 500 ms
//    (including during its sleep), so it exits on its own within ~1-2 s if the server is killed hard (taskkill /F,
//    crash, closed console) and never lingers as an orphaned PowerShell process.
import os from "node:os";
import { spawn } from "node:child_process";
import { psHiddenArgs, spawnHidden, execHidden } from "./subprocess.mjs";

export const METRICS_INTERVAL_MS = 2000;
export const METRICS_HISTORY = 60;

const GB = 1024 ** 3;
const round1 = (n) => Math.round(n * 10) / 10;
const pctOf = (used, total) => (Number.isFinite(used) && Number.isFinite(total) && total > 0 ? round1(Math.max(0, Math.min(100, (used / total) * 100))) : null);

/** CPU utilisation reader based on os.cpus() tick deltas. First call primes and returns null. */
export function createCpuReader(cpusImpl = os.cpus) {
  let prev = null;
  const totals = () => {
    let idle = 0, total = 0;
    for (const c of cpusImpl() || []) {
      const t = c.times || {};
      idle += t.idle || 0;
      total += (t.user || 0) + (t.nice || 0) + (t.sys || 0) + (t.idle || 0) + (t.irq || 0);
    }
    return { idle, total };
  };
  return () => {
    const cur = totals();
    const p = prev; prev = cur;
    if (!p) return null;
    const dt = cur.total - p.total, di = cur.idle - p.idle;
    if (dt <= 0) return null;
    return round1(Math.max(0, Math.min(100, (1 - di / dt) * 100)));
  };
}

export function readRam({ totalmem = os.totalmem, freemem = os.freemem } = {}) {
  const total = totalmem(), free = freemem();
  const used = Math.max(0, total - free);
  return { ramPct: pctOf(used, total), ramUsedGb: round1(used / GB), ramTotalGb: round1(total / GB) };
}

// ---------------------------------------------------------------- Windows GPU helper (read-only counters)

export const WINDOWS_GPU_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
function Test-ParentAlive { if ($ParentPid -le 0) { return $true }; return [bool](Get-Process -Id $ParentPid -ErrorAction SilentlyContinue) }
if (-not (Test-ParentAlive)) { exit 0 }
$total = [double]0
$cls = 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}'
foreach ($k in (Get-ChildItem $cls -ErrorAction SilentlyContinue)) {
  $v = (Get-ItemProperty -Path $k.PSPath -Name 'HardwareInformation.qwMemorySize' -ErrorAction SilentlyContinue).'HardwareInformation.qwMemorySize'
  if ($v -is [byte[]]) { if ($v.Length -ge 8) { $v = [BitConverter]::ToUInt64($v, 0) } else { $v = 0 } }
  if ($v -and [double]$v -gt $total) { $total = [double]$v }
}
if ($total -le 0) {
  $vc = Get-CimInstance Win32_VideoController | Measure-Object -Property AdapterRAM -Maximum
  if ($vc.Maximum) { $total = [double]$vc.Maximum }
}
while ($true) {
  if (-not (Test-ParentAlive)) { exit 0 }
  $gpu = $null; $used = $null
  $eng = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine
  if ($eng) {
    $by = @{}
    foreach ($e in $eng) {
      if ($e.Name -match 'luid_(0x[0-9a-fA-F]+_0x[0-9a-fA-F]+).*engtype_(.+)$') {
        $key = $matches[1] + '|' + $matches[2]
        $by[$key] = [double]$by[$key] + [double]$e.UtilizationPercentage
      }
    }
    if ($by.Count) { $gpu = [Math]::Min(100, ($by.Values | Measure-Object -Maximum).Maximum) }
  }
  $mem = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory
  if ($mem) { $used = [double](($mem | Measure-Object -Property DedicatedUsage -Maximum).Maximum) }
  $o = [ordered]@{ gpuPct = $gpu; vramUsed = $used; vramTotal = $total }
  try { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)); [Console]::Out.Flush() } catch { exit 0 }
  for ($i = 0; $i -lt 4; $i++) { if (-not (Test-ParentAlive)) { exit 0 }; Start-Sleep -Milliseconds 500 }
}
`;

/** Full helper script for a given parent PID (the helper exits by itself as soon as that process is gone). */
export function buildWindowsGpuScript(parentPid = process.pid) {
  const pid = Number.isInteger(parentPid) && parentPid > 0 ? parentPid : 0;
  return `$ParentPid = ${pid}\n${WINDOWS_GPU_SCRIPT}`;
}

/** PowerShell argv for the helper (script passed as -EncodedCommand: no quoting, nothing user-controlled). */
export function windowsGpuHelperArgs(parentPid = process.pid) {
  const encoded = Buffer.from(buildWindowsGpuScript(parentPid), "utf16le").toString("base64");
  return psHiddenArgs(["-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded]);
}

/** Parse one JSON line from the GPU helper into { gpuPct, vramUsedGb, vramTotalGb, vramPct } (nulls on garbage). */
export function parseGpuLine(line) {
  let j;
  try { j = JSON.parse(String(line).trim()); } catch { return null; }
  if (!j || typeof j !== "object") return null;
  const num = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  const gpu = num(j.gpuPct);
  const used = num(j.vramUsed);
  const total = num(j.vramTotal);
  return {
    gpuPct: gpu == null ? null : round1(Math.max(0, Math.min(100, gpu))),
    vramUsedGb: used == null ? null : round1(used / GB),
    vramTotalGb: total && total > 0 ? round1(total / GB) : null,
    vramPct: pctOf(used, total),
  };
}

/**
 * Windows GPU sampler: one hidden PowerShell helper, started on start(), killed on stop(). latest() returns the
 * newest parsed reading (or null). Retries a crashed helper at most `maxRestarts` times.
 */
export function createWindowsGpuSampler({ spawnImpl = spawn, maxRestarts = 3, restartDelayMs = 10_000, parentPid = process.pid } = {}) {
  let child = null; let latest = null; let running = false; let restarts = 0; let restartTimer = null; let buf = "";
  const args = windowsGpuHelperArgs(parentPid);
  const launch = () => {
    buf = "";
    try {
      child = spawnHidden("powershell.exe", args, { stdio: ["ignore", "pipe", "ignore"], ...(spawnImpl !== spawn ? { spawnImpl } : {}) });
    } catch { child = null; latest = null; return; }
    child.stdout?.setEncoding?.("utf8");
    child.stdout?.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const r = parseGpuLine(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (r) latest = r;
      }
      if (buf.length > 64 * 1024) buf = "";
    });
    const gone = () => {
      if (!child) return;
      child = null; latest = null;
      if (running && restarts < maxRestarts) {
        restarts++;
        restartTimer = setTimeout(() => { restartTimer = null; if (running) launch(); }, restartDelayMs);
        restartTimer.unref?.();
      }
    };
    child.on("error", gone);
    child.on("exit", gone);
  };
  return {
    start() { if (running) return; running = true; restarts = 0; launch(); },
    stop() {
      running = false;
      clearTimeout(restartTimer); restartTimer = null;
      const c = child; child = null; latest = null;
      if (c) {
        if (process.platform === "win32" && spawnImpl === spawn && typeof c.pid === "number") {
          try { execHidden("taskkill", ["/PID", String(c.pid), "/T", "/F"], { timeout: 3000 }, () => {}); } catch { /* ignore */ }
        }
        try { c.kill(); } catch { /* already gone */ }
      }
    },
    latest: () => latest,
    get running() { return running; },
    get pid() { return child?.pid ?? null; },
  };
}

/** Null sampler for non-Windows platforms (GPU fields stay null). */
export function createNullGpuSampler() {
  let running = false;
  return { start() { running = true; }, stop() { running = false; }, latest: () => null, get running() { return running; }, get pid() { return null; } };
}

export function defaultGpuSampler(platform = process.platform) {
  return platform === "win32" ? createWindowsGpuSampler() : createNullGpuSampler();
}

// ---------------------------------------------------------------- sampler service

/**
 * Metrics service. Nothing runs until setEnabled(true). Every intervalMs one sample is appended to a ring buffer of
 * historySize entries and handed to onSample (the server broadcasts it as the SSE `metrics` event).
 */
export class MetricsService {
  constructor({
    intervalMs = METRICS_INTERVAL_MS, historySize = METRICS_HISTORY, onSample = () => {},
    cpuReader = createCpuReader(), ramReader = () => readRam(), gpuSampler = null, now = () => Date.now(),
    setIntervalImpl = setInterval, clearIntervalImpl = clearInterval,
  } = {}) {
    this.intervalMs = intervalMs; this.historySize = historySize; this.onSample = onSample;
    this.cpuReader = cpuReader; this.ramReader = ramReader; this.now = now;
    this.gpuSampler = gpuSampler || defaultGpuSampler();
    this.setIntervalImpl = setIntervalImpl; this.clearIntervalImpl = clearIntervalImpl;
    this.history = []; this.timer = null; this.enabled = false; this.sampleCount = 0;
  }

  get timerActive() { return this.timer != null; }

  setEnabled(on) {
    on = Boolean(on);
    if (on === this.enabled) return this.snapshot();
    this.enabled = on;
    if (on) {
      this.history = [];
      this.gpuSampler.start();
      this.cpuReader(); // prime the CPU tick baseline
      this.timer = this.setIntervalImpl(() => this.sampleOnce(), this.intervalMs);
      this.timer?.unref?.();
    } else {
      this.halt();
    }
    return this.snapshot();
  }

  halt() {
    if (this.timer != null) this.clearIntervalImpl(this.timer);
    this.timer = null;
    try { this.gpuSampler.stop(); } catch { /* ignore */ }
  }

  /** Take one sample now (also used by the timer). Returns the sample. */
  sampleOnce() {
    const ram = this.ramReader() || {};
    let gpu = null;
    try { gpu = this.gpuSampler.latest(); } catch { gpu = null; }
    const s = {
      ts: this.now(),
      cpuPct: this.cpuReader(),
      gpuPct: gpu?.gpuPct ?? null,
      vramPct: gpu?.vramPct ?? null,
      vramUsedGb: gpu?.vramUsedGb ?? null,
      vramTotalGb: gpu?.vramTotalGb ?? null,
      ramPct: ram.ramPct ?? null,
      ramUsedGb: ram.ramUsedGb ?? null,
      ramTotalGb: ram.ramTotalGb ?? null,
    };
    this.history.push(s);
    if (this.history.length > this.historySize) this.history.splice(0, this.history.length - this.historySize);
    this.sampleCount++;
    try { this.onSample(s); } catch { /* listener error */ }
    return s;
  }

  snapshot() {
    return {
      enabled: this.enabled, intervalMs: this.intervalMs, historySize: this.historySize, platform: process.platform,
      latest: this.history[this.history.length - 1] || null, history: [...this.history],
    };
  }

  close() { this.enabled = false; this.halt(); }
}
