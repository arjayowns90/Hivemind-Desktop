// v2.11.0 Media Studio prompt compiler: pure text work, no files and no network.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { DIRECTOR, PROMPT_TARGETS, compileShot, directionWord, draftRequest, normalizeShot, normalizeSketch, parseShotDrafts, sketchNotes } from "../server/media_prompt.mjs";

test("the compiler is pure: no imports, no clock, same input gives the same prompt", () => {
  const src = fs.readFileSync(new URL("../server/media_prompt.mjs", import.meta.url), "utf8"); assert.ok(!/^import |\bfetch\(|Date\.now|Math\.random|process\./m.test(src));
  const shot = { action: "A fox runs", movement: "tracking shot", lens: "35mm" }; assert.deepEqual(compileShot({ shot }), compileShot({ shot: structuredClone(shot) }));
});
test("a shot becomes one portable prompt; unknown values are dropped, missing bible rows are named", () => {
  const cast = [{ id: "c1", name: "Mira", look: "short red hair", outfit: "a grey coat", avoid: "hat" }]; const pal = [{ id: "p1", name: "Dusk", locked: true, colors: [{ hex: "#112233", name: "night" }, { hex: "#ffaa00", name: "" }] }];
  const r = compileShot({ shot: { action: "Mira opens the door", shotSize: "medium shot", angle: "sideways", movement: "slow push in", lighting: "blue hour", characterIds: ["c1", "gone"], paletteId: "p1", negative: "blur", dialogue: 'He said "go"', aspect: "9:16", durationSec: 8 }, characters: cast, palettes: pal, target: "kling" });
  for (const part of ["Mira opens the door.", "Mira: short red hair, wearing a grey coat.", "Camera: medium shot, slow push in.", "Lighting: blue hour.", "use only these colors", "night #112233, #ffaa00", "Spoken line: \"He said 'go'\""]) assert.ok(r.prompt.includes(part), part);
  assert.ok(!r.prompt.includes("sideways")); assert.deepEqual([r.missing, r.negative, r.settings], [["gone"], "blur, hat", { aspect: "9:16", width: 1080, height: 1920, durationSec: 8 }]);
  assert.equal(compileShot({ shot: {} }).prompt, "");
});
test("a long prompt is cut at a word and says so", () => {
  const r = compileShot({ shot: { action: "word ".repeat(390), subject: "thing ".repeat(90), setting: "place ".repeat(90) }, target: "kling" }); assert.ok(r.truncated && r.prompt.length <= PROMPT_TARGETS.kling); assert.match(r.prompt, /(?:word|thing|place|\.)$/);
});
describe("motion sketch", () => {
  test("strokes and comments become ordered notes", () => {
    const n = sketchNotes({ strokes: [{ tool: "arrow", color: "#38bdf8", seq: 2, points: [{ x: 0.1, y: 0.5 }, { x: 0.9, y: 0.5 }] }, { tool: "box", color: "#ffffff", seq: 3, points: [{ x: 0.7, y: 0 }, { x: 1, y: 0.2 }] }], comments: [{ x: 0.5, y: 0.9, text: "smoke\nrises", seq: 1 }] });
    assert.deepEqual(n, ["at the bottom: smoke rises", "blue arrow: move right, from the left side to the right side", "white box: keep the focus on the top right"]);
    assert.deepEqual([[0, 0, 0, 1], [0, 0, 1, 1], [0, 0, 0.001, 0], [1, 1, 0, 0]].map(([a, b, c, d]) => directionWord({ x: a, y: b }, { x: c, y: d })), ["down", "down and right", "in place", "up and left"]);
  });
  test("hostile sketch data is bounded", () => {
    const s = normalizeSketch({ strokes: Array.from({ length: 999 }, () => ({ tool: "pen", color: "javascript:", points: Array(5000).fill({ x: 9, y: NaN }) })), comments: [{ text: "" }, { text: "x".repeat(9000) }], frameId: "../a" });
    assert.deepEqual([s.strokes.length, s.strokes[0].points.length, s.strokes[0].points[0], s.strokes[0].color, s.comments.length, s.comments[0].text.length, s.frameId], [200, 600, { x: 1, y: 0 }, "#ef4444", 1, 400, null]);
  });
});
describe("shots from a normal chat answer", () => {
  test("a fenced JSON list and plain shot blocks both work; ids in the text are ignored", () => {
    const j = parseShotDrafts('Sure!\n```json\n[{"title":"One","action":"Rain falls","movement":"Pan Left","durationSec":4,"startFrameId":"mas_x","takeIds":["a"]},{"junk":1}]\n```\nDone.'); assert.equal(j.length, 1); assert.deepEqual([j[0].title, j[0].movement, j[0].durationSec, j[0].startFrameId, j[0].takeIds], ["One", "pan left", 4, null, []]);
    const t = parseShotDrafts("**Shot 1: Dawn**\n- Action: The sun comes up\n- Mood: calm\n\nShot 2 - Noon\nAction: Heat"); assert.deepEqual(t.map((s) => [s.title, s.action, s.mood]), [["Dawn", "The sun comes up", "calm"], ["Noon", "Heat", ""]]);
    assert.deepEqual([parseShotDrafts("no shots here"), parseShotDrafts("```json\n{broken\n```"), parseShotDrafts(null)], [[], [], []]);
  });
  test("the request is a normal message without control markers", () => { const t = draftRequest({ idea: "a fox", count: 99, characters: [{ name: "Mira" }] }); assert.match(t, /^Draft 20 storyboard shots/); assert.ok(t.includes("Mira") && !/\b[A-Z]{3,}_[A-Z_]{3,}:/.test(t)); });
});
test("a wrong value keeps what the shot had", () => { const base = normalizeShot({ aspect: "1:1", durationSec: 7, movement: DIRECTOR.movement[1] }); const s = normalizeShot({ aspect: "5:4", durationSec: "x", movement: "fly", status: "gone" }, base); assert.deepEqual([s.aspect, s.durationSec, s.movement, s.status], ["1:1", 7, DIRECTOR.movement[1], "draft"]); });
