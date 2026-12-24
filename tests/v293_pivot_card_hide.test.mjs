// v2.9.3: Regression tests for Pivot Card auto-hide while Queen Bee / thread is busy, safe primary button gating
// (never show "Switch Method & Re-Prove" on UNVERIFIED / MISSING_ASSET), and dismiss-until-state-change behavior.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createPivotCard, hasPivotCard, pivotCardHtml } from "../web/pivot_card.js";

const BASE_VIEW = (p = {}, over = {}) => ({
  contract: {
    revision: 2,
    approved: true,
    resolved: true,
    pillars: [{ id: "visual_slice", title: "Core visual & motion slice", methodId: "authored_2d_assets", candidates: [{ id: "authored_2d_assets", title: "2D sprites" }, { id: "authored_3d_meshes", title: "3D meshes" }], observables: [{ id: "real", text: "Real art", level: "must" }] }],
  },
  gate: { open: false, stale: false, maxPivots: 2, maxFocusedFixes: 2 },
  job: null,
  waxSeal: null,
  proofSeal: null,
  exceptions: [],
  pillars: [{
    id: "visual_slice",
    title: "Core visual & motion slice",
    state: "locked",
    open: false,
    verdict: "UNVERIFIED",
    basis: null,
    message: "No valid proof picture: scripts/ui/settings/ui_settings_model.gd:277",
    methodId: "authored_2d_assets",
    nextMethod: { id: "authored_3d_meshes", title: "3D meshes" },
    attempts: [],
    pivots: 0,
    reviewRequired: false,
    awaitingApproval: false,
    reviewer: null,
    captureHash: null,
    evidence: null,
    ...p,
  }],
  ...over,
});

describe("v2.9.3 Pivot Card auto-hide & safe button gating", () => {
  test("hides automatically whenever Queen Bee or the open thread is busy", () => {
    assert.equal(hasPivotCard(BASE_VIEW(), { threadId: "t1", threadBusy: false }), true);
    assert.equal(hasPivotCard(BASE_VIEW(), { threadId: "t1", threadBusy: true }), false);
    assert.equal(pivotCardHtml({ view: BASE_VIEW(), threadId: "t1", threadBusy: true }), "");
  });

  test("never shows Switch Method & Re-Prove on UNVERIFIED or MISSING_ASSET (only on METHOD_FAILURE_PIVOT / IMPLEMENTATION_FIX)", () => {
    assert.doesNotMatch(pivotCardHtml({ view: BASE_VIEW({ verdict: "UNVERIFIED" }), threadId: "t1" }), /data-pv-pivot|Switch Method/);
    assert.doesNotMatch(pivotCardHtml({ view: BASE_VIEW({ verdict: "MISSING_ASSET" }), threadId: "t1" }), /data-pv-pivot|Switch Method/);
    assert.match(pivotCardHtml({ view: BASE_VIEW({ verdict: "METHOD_FAILURE_PIVOT" }), threadId: "t1" }), /data-pv-pivot/);
    assert.match(pivotCardHtml({ view: BASE_VIEW({ verdict: "IMPLEMENTATION_FIX" }), threadId: "t1" }), /data-pv-pivot/);
  });

  test("dismiss hides a non-urgent card until the gate state changes, and never hides an approval-ready card", async () => {
    let view = BASE_VIEW({ verdict: "UNVERIFIED" });
    let busy = false;
    let renders = 0;
    const c = createPivotCard({
      api: async () => view,
      toast: () => {},
      confirmBox: async () => true,
      getContext: () => ({ projectId: "p1", threadId: "t1", job: null }),
      isBusy: () => busy,
      rerender: () => { renders++; },
    });
    await c.load("p1");
    const first = c.cards("t1");
    assert.equal(first.length, 1);
    const m = /data-pv-dismiss="([^"]+)"/.exec(first[0]);
    assert.ok(m, "non-urgent card includes dismiss button");

    // While thread is busy, card disappears automatically
    busy = true;
    assert.deepEqual(c.cards("t1"), []);
    busy = false;
    assert.equal(c.cards("t1").length, 1);

    // Clicking dismiss hides the card for this exact state
    c.onClick({ target: { closest: (s) => (s === "[data-pv-dismiss]" ? { dataset: { pvDismiss: m[1] } } : null) } });
    assert.ok(renders > 0);
    assert.deepEqual(c.cards("t1"), []);

    // When a real proof lands awaiting approval, the card automatically reappears (and has no dismiss button)
    view = BASE_VIEW({ verdict: "PASS", awaitingApproval: true, message: "Passed" });
    await c.load("p1");
    const ready = c.cards("t1");
    assert.equal(ready.length, 1);
    assert.match(ready[0], /Approve Proof &amp; Unlock/);
    assert.doesNotMatch(ready[0], /data-pv-dismiss/);
  });
});
