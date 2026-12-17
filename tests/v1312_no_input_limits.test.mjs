// v1.3.17: no character limits on the chat composer or question-card custom answers (frontend + backend).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { choicePanelHtml } from "../web/render_utils.js";
import { formatQuestionAnswers, STEER_TEXT_MAX } from "../server/orchestrator.mjs";

const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");

describe("v1.3.17 no character limits on chat composer or question box answers", () => {
  test("chat composer textarea in web/index.html has no maxlength attribute", () => {
    const html = read("web", "index.html");
    const m = html.match(/<textarea[^>]*id="composer"[^>]*>/i);
    assert.ok(m, "composer textarea present");
    assert.doesNotMatch(m[0], /\bmaxlength\b/i, "composer has no maxlength");
  });

  test("question box 'Other' input has no maxlength and renders long text intact", () => {
    const longVal = "A".repeat(2500);
    const html = choicePanelHtml(
      { id: "m1", meta: { questions: { items: [{ question: "Pick one", options: ["One", "Two"], multiSelect: false }] } } },
      { step: 0, answers: [{ selected: [], other: longVal }] },
    );
    const input = html.match(/<input[^>]*class="choice-other"[^>]*>/i);
    assert.ok(input, "choice-other input rendered");
    assert.doesNotMatch(input[0], /\bmaxlength\b/i, "choice-other has no maxlength");
    assert.ok(input[0].includes(longVal), "full 2500-char value preserved");
  });

  test("backend formatQuestionAnswers preserves long custom answers without 400-char clipping", () => {
    const longAns = "Detailed custom answer " + "x".repeat(3000) + " END";
    const out = formatQuestionAnswers(
      [{ question: "Details?", options: ["A", "B"], multiSelect: false }],
      [{ selected: [], other: longAns }],
    );
    assert.equal(out, longAns);
    assert.equal(Number.isFinite(STEER_TEXT_MAX), false, "steering text has no 8k cap");
  });
});
