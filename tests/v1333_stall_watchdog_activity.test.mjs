// v1.3.33 permanent guard tests: activity-aware stall watchdog (CPU/disk I/O check before killing),
// hard extension cap, worker progress-line rule, and failover reason shown on Bees cards.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnTracked, sampleProcessTreeActivity } from "../server/runners.mjs";
import { WORKER_SPEED_RULES } from "../server/orchestrator.mjs";
import { beesHtml } from "../web/bees_panel.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("v1.3.33 activity-aware stall watchdog & failover visibility", () => {
  test("1. active silent process is extended and completes instead of being killed", async () => {
    let probes = 0;
    let extendsSeen = 0;
    const run = spawnTracked(process.execPath, ["-e", "setTimeout(() => process.exit(0), 650)"], {
      providerId: "test",
      stallTimeoutMs: 250,
      maxStallExtensions: 5,
      checkActivity: async () => { probes++; return true; },
      onStallExtend: () => { extendsSeen++; },
    });
    const res = await run.done;
    assert.equal(Boolean(res.stalled), false, "active process must NOT be killed as stalled");
    assert.equal(res.code, 0);
    assert.ok(probes >= 1 && extendsSeen >= 1, "watchdog probed and extended");
  });

  test("2. truly idle silent process (checkActivity = false) is killed as stalled", async () => {
    const run = spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      providerId: "test",
      stallTimeoutMs: 250,
      maxStallExtensions: 5,
      checkActivity: async () => false,
    });
    const res = await run.done;
    assert.equal(res.stalled, true);
    assert.match(res.error, /^stalled: no output for/);
  });

  test("3. hard maxStallExtensions ceiling prevents infinite silent hang", async () => {
    let extendsSeen = 0;
    const run = spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      providerId: "test",
      stallTimeoutMs: 180,
      maxStallExtensions: 2,
      checkActivity: async () => true,
      onStallExtend: () => { extendsSeen++; },
    });
    const res = await run.done;
    assert.equal(res.stalled, true, "must kill once maxStallExtensions is exhausted");
    assert.equal(extendsSeen, 2);
  });

  test("4. sampleProcessTreeActivity parses ACTIVE/IDLE cleanly and uses zero-flash hidden PowerShell", async () => {
    assert.equal(await sampleProcessTreeActivity(1234, { platform: "win32", execImpl: async () => ({ stdout: "ACTIVE\r\n" }) }), true);
    assert.equal(await sampleProcessTreeActivity(1234, { platform: "win32", execImpl: async () => ({ stdout: "IDLE\r\n" }) }), false);
    assert.equal(await sampleProcessTreeActivity(1234, { platform: "win32", execImpl: async () => { throw new Error("boom"); } }), false);
    const src = fs.readFileSync(path.join(ROOT, "server", "runners.mjs"), "utf8");
    assert.match(src, /execImpl\("powershell\.exe",\s*psHiddenArgs\(/);
  });

  test("5. WORKER_SPEED_RULES asks for progress lines on long commands & Bees card renders escaped failover note", () => {
    assert.match(WORKER_SPEED_RULES, /print a short progress line after each drive or stage/i);
    const html = beesHtml([{
      id: "w_1",
      name: "Drive audit scan",
      status: "working",
      providerId: "gemini",
      task: "Scan drives",
      failoverFrom: "claude",
      failoverReason: "stalled: no output for 360s <b>x</b>",
    }]);
    assert.match(html, /Switched from claude: stalled: no output for 360s &lt;b/);
    assert.doesNotMatch(html, /<b>x<\/b>/);
  });
});
