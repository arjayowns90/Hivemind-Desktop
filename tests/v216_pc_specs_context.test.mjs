// v2.1.6: the Queen's ## Hardware block names the real OS (name / version / build), and the user's PC spec sheet
// (<dataDir>/pc_specs.md) is auto-loaded, size-capped, into every fresh Queen context and re-sent to a resumed
// session whenever it changes. Fast, pure tests: temp folders only, no PowerShell, no browser.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeOs, probeHardware, formatHardwareContext } from "../server/hardware.mjs";
import { loadPcSpecs, HMD_PC_SPECS_FILE, PC_SPECS_CAP } from "../server/extensions.mjs";
import { buildQueenContext } from "../server/orchestrator.mjs";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "hmd-pcspecs-"));
const HW = (osName) => ({ specs: { cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU", vramTotalGb: 16, ...(osName ? { osName } : {}) }, live: {}, guards: { minFreeRamGb: 6, maxGpuPct: 85, maxVramPct: 85, singleHeavyTask: true } });
const base = { protocol: "normal", routerState: { providers: {}, order: [] } };

describe("v2.1.6 real OS line in ## Hardware", () => {
  test("describeOs: Windows 10 keeps its name, with display version + build + patch", () => {
    assert.equal(describeOs({ platform: "win32", version: "Windows 10 Pro", release: "10.0.19045", displayVersion: "22H2", ubr: 7943 }), "Windows 10 Pro 22H2 (build 19045.7943, 10.0.19045)");
  });
  test("describeOs: build >= 22000 is Windows 11 even though ProductName still says Windows 10", () => {
    assert.match(describeOs({ platform: "win32", version: "Windows 10 Pro", release: "10.0.26100", displayVersion: "24H2", ubr: 1 }), /^Windows 11 Pro 24H2 \(build 26100\.1, 10\.0\.26100\)$/);
  });
  test("describeOs: non-Windows and junk input stay safe", () => {
    assert.equal(describeOs({ platform: "linux", version: "#1 SMP", release: "6.8.0" }), "#1 SMP (6.8.0)");
    assert.equal(describeOs({ platform: "win32", version: "", release: "10.0.19045", displayVersion: "bad value; rm", ubr: "x" }), "Windows (build 19045, 10.0.19045)");
  });
  test("probeHardware records osName from injected os + probe facts (no PowerShell spawned)", async () => {
    const s = await probeHardware({ platform: "win32", cpus: () => [{ model: "CPU" }], totalmem: () => 8 * 1024 ** 3, osVersion: () => "Windows 10 Pro", osRelease: () => "10.0.19045", gpuProbe: async () => ({ gpuModel: "GPU", vramTotal: 0, osDisplayVersion: "22H2", osUbr: 7943 }) });
    assert.equal(s.osName, "Windows 10 Pro 22H2 (build 19045.7943, 10.0.19045)");
  });
  test("formatHardwareContext puts the OS line right under the heading; no line when unknown", () => {
    const lines = formatHardwareContext(HW("Windows 10 Pro 22H2 (build 19045.7943, 10.0.19045)"));
    assert.match(lines[0], /^## Hardware/);
    assert.equal(lines[1], "- OS: Windows 10 Pro 22H2 (build 19045.7943, 10.0.19045)");
    assert.ok(!formatHardwareContext(HW(null)).some((l) => l.startsWith("- OS:")));
    assert.match(buildQueenContext({ ...base, hardware: HW("Windows 10 Pro 22H2 (build 19045.7943, 10.0.19045)") }), /## Hardware[^\n]*\n- OS: Windows 10 Pro 22H2 \(build 19045\.7943/);
  });
});

describe("v2.1.6 pc_specs.md auto-load into the Queen context", () => {
  test("loadPcSpecs: null when the folder / file is missing or empty", () => {
    assert.equal(loadPcSpecs(null), null);
    const d = tmpDir();
    assert.equal(loadPcSpecs(d), null);
    fs.writeFileSync(path.join(d, HMD_PC_SPECS_FILE), "  \r\n ");
    assert.equal(loadPcSpecs(d), null);
  });
  test("loadPcSpecs: reads the file (BOM / CRLF normalized) with a stable hash", () => {
    const d = tmpDir();
    fs.writeFileSync(path.join(d, HMD_PC_SPECS_FILE), "﻿# PC Specs\r\n- OS: Windows 10 Pro 22H2\r\n");
    const a = loadPcSpecs(d);
    assert.equal(a.text, "# PC Specs\n- OS: Windows 10 Pro 22H2");
    assert.equal(a.path, path.join(d, HMD_PC_SPECS_FILE)); assert.equal(a.truncated, false);
    assert.match(a.hash, /^[0-9a-f]{16}$/); assert.equal(loadPcSpecs(d).hash, a.hash);
  });
  test("loadPcSpecs: a huge file is capped, never pasted whole", () => {
    const d = tmpDir();
    fs.writeFileSync(path.join(d, HMD_PC_SPECS_FILE), `# Specs\n${"x".repeat(PC_SPECS_CAP * 3)}`);
    const s = loadPcSpecs(d);
    assert.equal(s.truncated, true); assert.ok(s.text.length <= PC_SPECS_CAP); assert.match(s.text, /…\[truncated\]$/);
  });
  test("fresh Queen context includes the spec sheet; resumed session only when rules / specs changed", () => {
    const d = tmpDir();
    fs.writeFileSync(path.join(d, HMD_PC_SPECS_FILE), "# PC Specs\n- GPU: Test GPU 16 GB");
    const pcSpecs = loadPcSpecs(d);
    const fresh = buildQueenContext({ ...base, hardware: HW("Windows 10 Pro"), pcSpecs });
    assert.match(fresh, /## User PC specs \([^)]*pc_specs\.md\) - check these for OS, hardware, monitors, audio, drives; never guess\n# PC Specs\n- GPU: Test GPU 16 GB/);
    assert.ok(fresh.indexOf("## User PC specs") > fresh.indexOf("## Hardware"), "specs follow the live Hardware block");
    assert.match(buildQueenContext({ ...base, resuming: true, pcSpecs, rulesChanged: true }), /## User PC specs[^\n]*\n# PC Specs/);
    assert.doesNotMatch(buildQueenContext({ ...base, resuming: true, pcSpecs, rulesChanged: false }), /User PC specs/);
    assert.doesNotMatch(buildQueenContext({ ...base }), /User PC specs/);
  });
  test("orchestrator wiring: specs loaded from the store dataDir and folded into the rules hash", () => {
    const src = fs.readFileSync(new URL("../server/orchestrator.mjs", import.meta.url), "utf8");
    assert.match(src, /pcSpecs = loadPcSpecs\(this\.store\?\.dataDir\)/);
    assert.match(src, /const rulesHash = pcSpecs \? shortHash\(`\$\{baseRulesHash \|\| ""\}\|\$\{pcSpecs\.hash\}`\) : baseRulesHash;/);
    assert.match(src, /rules, pcSpecs, rulesChanged, skillsChanged,/);
  });
});

describe("v2.1.6 generic spec-sheet filename (no personal name in public code)", () => {
  test("the spec sheet is the generic pc_specs.md and no server / test source names a personalised *PCspecs.md file", () => {
    assert.equal(HMD_PC_SPECS_FILE, "pc_specs.md");
    const dirs = ["../server/", "../tests/"].map((d) => new URL(d, import.meta.url));
    for (const dir of dirs) for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".mjs"))) {
      const src = fs.readFileSync(new URL(f, dir), "utf8");
      assert.doesNotMatch(src, /[A-Za-z]+PCspecs\.md/, `${f} must use the generic pc_specs.md filename`);
    }
  });
});
