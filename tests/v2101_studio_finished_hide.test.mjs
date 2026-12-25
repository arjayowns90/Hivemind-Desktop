// v2.10.1: Regression tests for hiding "Studio job finished" (and "Studio job paused") cards while Queen Bee or
// workers are actively running on the thread, and bringing them back automatically once the thread is idle again.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createStudioCards, studioChatCards } from "../web/hill_card.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FINISHED_JOB = {
  id: "job_done_1",
  threadId: "t1",
  status: "done",
  workspace: "isolated_worktrees",
  pollenDone: 2,
  pollenTotal: 2,
  launchesUsed: 4,
  launchesMax: 24,
  waxSeal: { status: "unverified" },
};

describe("v2.10.1 Studio job finished auto-hide while thread is busy", () => {
  test("studioChatCards hides finished and paused job cards while threadBusy is true and restores them when idle", () => {
    const idle = studioChatCards({ enabled: true, job: FINISHED_JOB, threadId: "t1", threadBusy: false }).join("");
    assert.match(idle, /Studio job finished/);
    assert.match(idle, /data-job-accept="merge"/);

    const busy = studioChatCards({ enabled: true, job: FINISHED_JOB, threadId: "t1", threadBusy: true }).join("");
    assert.doesNotMatch(busy, /Studio job finished/);
    assert.doesNotMatch(busy, /data-job-accept="merge"/);

    const pausedIdle = studioChatCards({ enabled: true, job: { ...FINISHED_JOB, status: "paused_on_restart" }, threadId: "t1", threadBusy: false }).join("");
    assert.match(pausedIdle, /Studio job paused/);
    const pausedBusy = studioChatCards({ enabled: true, job: { ...FINISHED_JOB, status: "paused_on_restart" }, threadId: "t1", threadBusy: true }).join("");
    assert.doesNotMatch(pausedBusy, /Studio job paused/);
  });

  test("createStudioCards respects isBusy(threadId) so the card hides during active work and returns when waiting", () => {
    let busy = false;
    const seen = [];
    const c = createStudioCards({
      api: async () => ({}),
      toast: () => {},
      confirmBox: async () => true,
      getContext: () => ({ projectId: "p1", threadId: "t1", enabled: true, job: FINISHED_JOB, departments: [] }),
      isBusy: (tid) => { seen.push(tid); return busy; },
      rerender: () => {},
    });

    assert.match(c.cards("t1").join(""), /Studio job finished/);
    busy = true;
    assert.equal(c.cards("t1").join(""), "");
    busy = false;
    assert.match(c.cards("t1").join(""), /Studio job finished/);
    assert.deepEqual(seen, ["t1", "t1", "t1"]);
  });

  test("web/app.js wires isBusy into createStudioCards and redraws chat when queen_busy / queue flips busy state", () => {
    const app = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
    const init = app.slice(app.indexOf("const studioCards = createStudioCards("), app.indexOf("const pivotCard = createPivotCard("));
    assert.match(init, /isBusy:\s*\(tid\)\s*=>\s*threadIsBusy\(tid\)/, "createStudioCards receives threadIsBusy");

    // v2.10.3 (HST-13): both events go through one owner, which redraws only when the state really flips
    for (const ev of ["queen_busy", "queue"]) {
      const at = app.indexOf(`on("${ev}", (d)`);
      assert.match(app.slice(at, app.indexOf("\n  });", at)), /setThreadBusy\(d\.threadId, d\.busy\)/, `${ev} uses the one busy owner`);
    }
    const owner = app.slice(app.indexOf("function redrawBusy("), app.indexOf("function syncBusyFrom("));
    assert.match(owner, /renderChat\(\)/, "a flip redraws the active chat");
    assert.match(owner, /renderChatPanes\(\)/, "a flip redraws split panes");
    assert.match(owner, /if \(!wasBusy && redraw\) redrawBusy\(tid\)/, "no redraw without a flip");
  });

  test("web/styles.css .tooltip expands to text and wraps long unbroken paths inside its dark box", () => {
    const css = fs.readFileSync(path.join(ROOT, "web", "styles.css"), "utf8");
    const tipLine = css.split("\n").find((l) => l.startsWith(".tooltip {")) || "";
    assert.match(tipLine, /width:\s*max-content/, "tooltip expands to fit content");
    assert.match(tipLine, /max-width:\s*min\(440px,\s*calc\(100vw - 16px\)\)/, "tooltip max-width is clamped to viewport");
    assert.match(tipLine, /overflow-wrap:\s*anywhere/, "long unbroken file paths wrap inside tooltip box");
    assert.match(tipLine, /word-break:\s*break-word/, "fallback word-break prevents right-edge overflow");
  });
});
