// Hardware spec awareness + code-enforced anti-lockup guards.
//  - detectHardware(): ONE cached, read-only probe of generic hardware facts (CPU model + logical cores, total RAM,
//    GPU model + total VRAM). No user names, no paths, nothing personal. GPU facts come from a single short-lived
//    PowerShell read on Windows (Win32_VideoController + the display-class registry VRAM size); elsewhere they are null.
//  - live pressure: CPU % (os.cpus() deltas), free RAM (os.freemem(), always live), GPU % / VRAM % from the running
//    metrics sampler when it is ON, otherwise from a one-shot read-only counter sample that is only taken when a local /
//    GPU-heavy dispatch actually needs it (cached for a few seconds). Zero background polling.
//  - checkHardwareGuards(): pure decision function used by the orchestrator before EVERY worker launch.
import os from "node:os";
import { execFile } from "node:child_process";
import { createCpuReader } from "./metrics.mjs";
import { psHiddenArgs, execHidden } from "./subprocess.mjs";

const GB = 1024 ** 3;
const round1 = (n) => Math.round(n * 10) / 10;

export const HARDWARE_GUARD_DEFAULTS = Object.freeze({ minFreeRamGb: 6, maxGpuPct: 85, maxVramPct: 85, singleHeavyTask: true });

// One read of the adapter name + VRAM size. Picks the adapter with the most VRAM (the discrete GPU on hybrid laptops).
export const WINDOWS_GPU_SPEC_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$best = $null; $bestMem = [double]0
$cls = 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}'
foreach ($k in (Get-ChildItem $cls -ErrorAction SilentlyContinue)) {
  $p = Get-ItemProperty -Path $k.PSPath -ErrorAction SilentlyContinue
  $v = $p.'HardwareInformation.qwMemorySize'
  if ($v -is [byte[]]) { if ($v.Length -ge 8) { $v = [BitConverter]::ToUInt64($v, 0) } else { $v = 0 } }
  if ($v -and [double]$v -gt $bestMem) { $bestMem = [double]$v; $best = $p.DriverDesc }
}
$vc = @(Get-CimInstance Win32_VideoController)
if (-not $best -and $vc.Count) { $top = $vc | Sort-Object AdapterRAM -Descending | Select-Object -First 1; $best = $top.Name; if (-not $bestMem) { $bestMem = [double]$top.AdapterRAM } }
[Console]::Out.WriteLine((@{ gpuModel = $best; vramTotal = $bestMem } | ConvertTo-Json -Compress))
`;

// One-shot live GPU % / VRAM-used sample (same read-only performance counters as the metrics helper).
export const WINDOWS_GPU_LIVE_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$gpu = $null; $used = $null
$eng = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine
if ($eng) {
  $by = @{}
  foreach ($e in $eng) { if ($e.Name -match 'luid_(0x[0-9a-fA-F]+_0x[0-9a-fA-F]+).*engtype_(.+)$') { $key = $matches[1] + '|' + $matches[2]; $by[$key] = [double]$by[$key] + [double]$e.UtilizationPercentage } }
  if ($by.Count) { $gpu = [Math]::Min(100, ($by.Values | Measure-Object -Maximum).Maximum) }
}
$mem = Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory
if ($mem) { $used = [double](($mem | Measure-Object -Property DedicatedUsage -Maximum).Maximum) }
[Console]::Out.WriteLine((@{ gpuPct = $gpu; vramUsed = $used } | ConvertTo-Json -Compress))
`;

/** Run a read-only PowerShell snippet once (hidden, hard timeout) and parse its single JSON line. null on any error. */
export function runPowerShellJson(script, { timeoutMs = 8000, execFileImpl = execFile } = {}) {
  return new Promise((resolve) => {
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    try {
      execHidden("powershell.exe", psHiddenArgs(["-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded]),
        { timeout: timeoutMs, maxBuffer: 256 * 1024, encoding: "utf8", killSignal: "SIGKILL", ...(execFileImpl !== execFile ? { execFileImpl } : {}) },
        (err, stdout) => {
          if (err && !stdout) return resolve(null);
          const line = String(stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
          try { resolve(line ? JSON.parse(line) : null); } catch { resolve(null); }
        });
    } catch { resolve(null); }
  });
}

/** Keep only a generic product name (no serials / paths): printable, single line, max 80 chars. */
export function cleanModelName(s) {
  if (typeof s !== "string") return null;
  const t = s.replace(/\(R\)|\(TM\)|\(tm\)|\(r\)/g, "").replace(/[^\x20-\x7e]/g, "").replace(/\s+/g, " ").trim();
  if (!t || /[\\/]/.test(t)) return null;
  return t.slice(0, 80);
}

/** Generic, read-only hardware facts. gpuProbe() -> { gpuModel, vramTotal (bytes) } | null. */
export async function probeHardware({ cpus = os.cpus, totalmem = os.totalmem, platform = process.platform, gpuProbe = null } = {}) {
  const list = (() => { try { return cpus() || []; } catch { return []; } })();
  const probe = gpuProbe || (platform === "win32" ? () => runPowerShellJson(WINDOWS_GPU_SPEC_SCRIPT) : async () => null);
  let gpu = null;
  try { gpu = await probe(); } catch { gpu = null; }
  const vram = Number(gpu?.vramTotal);
  return {
    cpuModel: cleanModelName(list[0]?.model) || "Unknown CPU",
    cpuCores: list.length || null,
    totalRamGb: round1(totalmem() / GB),
    gpuModel: cleanModelName(gpu?.gpuModel) || null,
    vramTotalGb: Number.isFinite(vram) && vram > 0 ? round1(vram / GB) : null,
    platform,
    detectedAt: Date.now(),
  };
}

let cachedSpecs = null;
/** Process-wide cached detection (probed once, on first use / at server start). */
export function detectHardware(opts = {}) {
  if (!cachedSpecs) cachedSpecs = probeHardware(opts).catch(() => null);
  return cachedSpecs;
}
/** Test helper: forget the cached probe. */
export function resetHardwareCache() { cachedSpecs = null; }

const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

/**
 * Anti-lockup guard decision. Pure function.
 *  safety:  { minFreeRamGb, maxGpuPct, maxVramPct, singleHeavyTask }
 *  live:    { freeRamGb, gpuPct, vramPct } (null = unknown -> that guard cannot block)
 *  opts:    { isLocal, isHeavy, heavyActive }
 * Returns { ok: true } or { ok: false, reason, guard }.
 */
export function checkHardwareGuards(safety = {}, live = {}, { isLocal = false, isHeavy = false, heavyActive = 0 } = {}) {
  const s = { ...HARDWARE_GUARD_DEFAULTS, ...(safety || {}) };
  const l = live || {};
  if (isHeavy && s.singleHeavyTask !== false && heavyActive >= 1) {
    return { ok: false, guard: "singleHeavyTask", reason: `anti-lockup: a heavy task is already running (singleHeavyTask = 1 at a time)` };
  }
  const free = Number(l.freeRamGb);
  if (l.freeRamGb != null && Number.isFinite(free) && intIn(s.minFreeRamGb, 1, 1024) && free < s.minFreeRamGb) {
    return { ok: false, guard: "minFreeRamGb", reason: `anti-lockup: only ${round1(free)} GB RAM free (< minFreeRamGb ${s.minFreeRamGb} GB)` };
  }
  if (isLocal || isHeavy) {
    const what = isLocal ? "local model" : "GPU-heavy task";
    const gpu = Number(l.gpuPct);
    if (l.gpuPct != null && Number.isFinite(gpu) && gpu > s.maxGpuPct) {
      return { ok: false, guard: "maxGpuPct", reason: `anti-lockup: GPU at ${round1(gpu)}% (> maxGpuPct ${s.maxGpuPct}%), holding back ${what}` };
    }
    const vram = Number(l.vramPct);
    if (l.vramPct != null && Number.isFinite(vram) && vram > s.maxVramPct) {
      return { ok: false, guard: "maxVramPct", reason: `anti-lockup: VRAM at ${round1(vram)}% (> maxVramPct ${s.maxVramPct}%), holding back ${what}` };
    }
  }
  return { ok: true };
}

/** Task types that always count as heavy (compilers / test runners saturate CPU + RAM). */
export const HEAVY_TASK_TYPES = Object.freeze(["build", "test"]);

/** Is a dispatch item / pick a heavy (build / test / engine / GPU) task? */
export function isHeavyItem(item = {}) {
  return item?.heavy === true || HEAVY_TASK_TYPES.includes(item?.taskType);
}

/**
 * Hardware service: cached specs + on-demand live pressure.
 *  getMetricsLatest(): latest metrics sample (or null) from the toggleable MetricsService.
 *  gpuLiveProbe(): one-shot { gpuPct, vramUsed } (Windows default: a single read-only PowerShell counter read).
 */
export class HardwareService {
  constructor({
    probe = null, getMetricsLatest = () => null, freemem = os.freemem, totalmem = os.totalmem, cpuReader = createCpuReader(),
    gpuLiveProbe = null, platform = process.platform, now = () => Date.now(), gpuCacheMs = 5000, metricsMaxAgeMs = 10_000,
  } = {}) {
    this.specs = null;
    this.ready = (probe ? Promise.resolve().then(probe) : detectHardware()).then((s) => { this.specs = s || null; return this.specs; }, () => null);
    this.getMetricsLatest = getMetricsLatest; this.freemem = freemem; this.totalmem = totalmem; this.cpuReader = cpuReader;
    this.gpuLiveProbe = gpuLiveProbe || (platform === "win32" ? () => runPowerShellJson(WINDOWS_GPU_LIVE_SCRIPT, { timeoutMs: 6000 }) : async () => null);
    this.now = now; this.gpuCacheMs = gpuCacheMs; this.metricsMaxAgeMs = metricsMaxAgeMs;
    this.gpuCache = null; this.gpuInflight = null; this.lastCpuPct = null;
    try { this.cpuReader(); } catch { /* prime */ }
  }

  /** Cheap live readings that never spawn anything (free RAM is always live; GPU only if metrics are ON). */
  liveQuick(probed = null) {
    const total = this.totalmem(); const free = this.freemem();
    let cpu = null; try { cpu = this.cpuReader(); } catch { cpu = null; }
    if (cpu != null) this.lastCpuPct = cpu;
    const m = this.getMetricsLatest?.() || null;
    const fresh = m && this.now() - (m.ts || 0) <= this.metricsMaxAgeMs ? m : null;
    const g = fresh || probed || (this.gpuCache && this.now() - this.gpuCache.at <= this.gpuCacheMs ? this.gpuCache : null);
    return {
      cpuPct: fresh?.cpuPct ?? this.lastCpuPct,
      ramTotalGb: round1(total / GB), freeRamGb: round1(free / GB), ramPct: total > 0 ? round1(((total - free) / total) * 100) : null,
      gpuPct: g?.gpuPct ?? null, vramPct: g?.vramPct ?? null, vramUsedGb: g?.vramUsedGb ?? null,
      gpuSource: fresh ? "metrics" : (g ? "probe" : null),
    };
  }

  /** Live readings for a guard check. GPU / VRAM are sampled once on demand only when `needGpu` and unknown. */
  async live({ needGpu = false } = {}) {
    const q = this.liveQuick();
    if (!needGpu || q.gpuPct != null || q.vramPct != null) return q;
    if (!this.gpuInflight) {
      this.gpuInflight = (async () => {
        let r = null;
        try { r = await this.gpuLiveProbe(); } catch { r = null; }
        const total = this.specs?.vramTotalGb ?? null;
        const used = r && Number.isFinite(Number(r.vramUsed)) && r.vramUsed != null ? Number(r.vramUsed) / GB : null;
        const gpuPct = r && r.gpuPct != null && Number.isFinite(Number(r.gpuPct)) ? round1(Math.max(0, Math.min(100, Number(r.gpuPct)))) : null;
        this.gpuCache = { at: this.now(), gpuPct, vramUsedGb: used == null ? null : round1(used), vramPct: used != null && total ? round1(Math.min(100, (used / total) * 100)) : null };
      })().finally(() => { this.gpuInflight = null; });
    }
    await this.gpuInflight;
    return this.liveQuick(this.gpuCache); // use the reading just taken, whatever the cache window
  }

  /**
   * Guard check against live readings. The cheap guards (singleHeavyTask + minFreeRamGb, no process spawned) run
   * FIRST: an item that is blocked anyway never triggers a PowerShell GPU probe while it waits.
   */
  async check(safety, { isLocal = false, isHeavy = false, heavyActive = 0 } = {}) {
    const quick = this.liveQuick();
    const pre = checkHardwareGuards(safety, { freeRamGb: quick.freeRamGb }, { isLocal: false, isHeavy, heavyActive });
    if (!pre.ok) return { ...pre, live: quick };
    const live = await this.live({ needGpu: isLocal || isHeavy });
    return { ...checkHardwareGuards(safety, live, { isLocal, isHeavy, heavyActive }), live };
  }

  /** Snapshot for GET /api/hardware and the Queen's context (never spawns anything). */
  snapshot(safety = {}, extra = {}) {
    const s = { ...HARDWARE_GUARD_DEFAULTS, ...(safety || {}) };
    return {
      specs: this.specs, live: this.liveQuick(),
      guards: { minFreeRamGb: s.minFreeRamGb, maxGpuPct: s.maxGpuPct, maxVramPct: s.maxVramPct, singleHeavyTask: s.singleHeavyTask !== false },
      ...extra,
    };
  }
}

const fmt = (v, unit = "%") => (v == null ? "n/a" : `${round1(v)}${unit}`);

/** Plain-text hardware block for the Queen Bee context. */
export function formatHardwareContext(hw) {
  if (!hw) return [];
  const sp = hw.specs || {}; const l = hw.live || {}; const g = hw.guards || {};
  return [
    "## Hardware (anti-lockup guards are enforced in code before every worker start)",
    `- CPU: ${sp.cpuModel || "unknown"} · ${sp.cpuCores ?? "?"} logical cores · live ${fmt(l.cpuPct)}`,
    `- RAM: ${fmt(sp.totalRamGb ?? l.ramTotalGb, " GB")} total · ${fmt(l.freeRamGb, " GB")} free · live ${fmt(l.ramPct)} used`,
    `- GPU: ${sp.gpuModel || "unknown"} · VRAM ${fmt(sp.vramTotalGb, " GB")} · live GPU ${fmt(l.gpuPct)} · VRAM ${fmt(l.vramPct)}`,
    `- Guards: minFreeRamGb ${g.minFreeRamGb} · maxGpuPct ${g.maxGpuPct} · maxVramPct ${g.maxVramPct} · singleHeavyTask ${g.singleHeavyTask ? "ON" : "OFF"}${hw.heavyActive != null ? ` · heavy tasks running ${hw.heavyActive}` : ""}`,
    "- build and test items always count as heavy. Mark other engine / GPU-heavy items with \"heavy\": true. Under pressure, prefer fewer parallel items and cloud seats over local models.",
  ];
}
