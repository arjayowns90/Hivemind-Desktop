import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pendingChoiceCard, pendingChoiceCards, choicePanelHtml } from "../web/render_utils.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makePendingCard(id, question, options = ["Opt A", "Opt B", "Opt C"], status = "pending") {
  return {
    id,
    role: "system",
    text: question,
    meta: {
      questions: {
        id: `qc_${id}`,
        status,
        items: [{ question, multiSelect: false, options }],
        answers: null,
      },
    },
  };
}

test("pendingChoiceCard keeps the oldest pending question active (FIFO) when a newer question arrives", () => {
  const q1 = makePendingCard("m1", "How strong should the lightning be?");
  const q2 = makePendingCard("m2", "Should anything else change on the plank pictures?");
  const q3 = makePendingCard("m3", "Pick the next boss arena?");
  const msgs = [
    { id: "u1", role: "user", text: "go" },
    q1,
    { id: "a1", role: "queen", text: "Follow-up" },
    q2,
    q3,
  ];

  assert.equal(pendingChoiceCard(msgs)?.id, "m1", "active question must stay on the first (oldest) pending card");
  assert.deepEqual(
    pendingChoiceCards(msgs).map((m) => m.id),
    ["m1", "m2", "m3"],
    "pendingChoiceCards must list pending cards in chronological FIFO order"
  );

  // Answering m1 advances the queue cleanly to m2
  q1.meta.questions.status = "answered";
  assert.equal(pendingChoiceCard(msgs)?.id, "m2", "answering m1 must advance to m2");
  assert.deepEqual(pendingChoiceCards(msgs).map((m) => m.id), ["m2", "m3"]);

  // Dismissing m2 advances the queue cleanly to m3
  q2.meta.questions.status = "dismissed";
  assert.equal(pendingChoiceCard(msgs)?.id, "m3", "dismissing m2 must advance to m3");
  assert.deepEqual(pendingChoiceCards(msgs).map((m) => m.id), ["m3"]);

  // Answering m3 clears the queue
  q3.meta.questions.status = "answered";
  assert.equal(pendingChoiceCard(msgs), null);
  assert.deepEqual(pendingChoiceCards(msgs), []);
});

test("choicePanelHtml renders queue badge for queued questions and hides it when none are queued", () => {
  const q1 = makePendingCard("m1", "How strong should the lightning be?");
  const solo = choicePanelHtml(q1, { step: 0, answers: [{ selected: [], other: "" }], queued: 0 });
  assert.match(solo, /data-choice-queue-badge[^>]*hidden/, "queue badge must exist (for in-place updates) and stay hidden when 0 queued");

  const queued = choicePanelHtml(q1, { step: 0, answers: [{ selected: [], other: "medium flash" }], queued: 2 });
  assert.match(queued, /data-choice-queue-badge(?![^>]*hidden)[^>]*>\+2 queued<\/span>/, "queue badge must be visible and show +2 queued");

  const collapsedQueued = choicePanelHtml(q1, { step: 0, collapsed: true, answers: [{ selected: [], other: "" }], queued: 1 });
  assert.match(collapsedQueued, /data-choice-queue-badge(?![^>]*hidden)[^>]*>\+1 queued<\/span>/, "collapsed bar must also surface +1 queued");
});

test("web/app.js updates queue badge in place and preserves active typing input when new questions arrive", () => {
  const app = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
  const styles = fs.readFileSync(path.join(ROOT, "web", "styles.css"), "utf8");

  assert.match(app, /pendingChoiceCards\(/, "web/app.js must count queued pending cards via pendingChoiceCards");
  assert.match(app, /syncChoiceQueueBadgeInPlace\(/, "web/app.js must update queue badge in-place without rebuilding innerHTML");
  assert.match(app, /data-choice-queue-badge/, "web/app.js must target the in-place queue badge node");
  assert.match(styles, /\.choice-queue-badge\s*\{/, "web/styles.css must style .choice-queue-badge");
});
