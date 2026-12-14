// v1.2.30: agy (Antigravity / Gemini) >= 1.5 `--output-format stream-json` wraps every line in an `event` envelope
// ({"event":"init"|"step_update"|"result", ...}) instead of a top-level `type`. The parser only knew the old flat
// shape, so every Gemini bee finished "done" with output "" and a single session step. These fixtures are the real
// event shapes from agy 1.5.30 (paths replaced with neutral demo paths).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createStreamParser } from "../server/runners.mjs";

const CID = "93d84f54-ab79-42ee-820a-ebdbcf708da1";
const L = (o) => JSON.stringify(o);
const init = L({ event: "init", conversation_id: CID, init: { model: "gemini-4-neon-low", cwd: "C:\\demo\\repo", tools: ["read_file", "run_command"] } });
const step = (o) => L({ event: "step_update", step_update: { conversation_id: CID, ...o } });
const USAGE = { input_tokens: 2379, output_tokens: 85, thinking_tokens: 68, cache_read_tokens: 19422, total_tokens: 2464 };
const toolRun = [
  step({ step_index: 0, state: "DONE", step_type: "user_input" }),
  step({ step_index: 1, state: "DONE", step_type: "agent_response", duration_seconds: 3.1, usage: USAGE }),
  step({ step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "C:\\demo\\repo\\note.txt" } } }),
  step({ step_index: 2, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "C:\\demo\\repo\\note.txt" }, output: "1 lines, 16 bytes" } }),
  step({ step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "The file `note.txt` cont" }),
  step({ step_index: 3, state: "ACTIVE", step_type: "agent_response", text_delta: "ains: \"hello-from-file\"." }),
  step({ step_index: 3, state: "DONE", step_type: "agent_response", text_delta: "\n", usage: USAGE }),
];
const resultLine = (response, status = "SUCCESS") => L({ event: "result", result: { conversation_id: CID, status, response, duration_seconds: 8.05, num_turns: 1, usage: USAGE } });
const run = (lines) => { const p = createStreamParser("agy"); const evs = lines.flatMap((l) => p.push(l)); return { evs, r: p.finish() }; };

describe("v1.2.30 agy stream-json envelope -> worker report", () => {
  test("final report comes from result.response (real agy 1.5 shape), not an empty string", () => {
    const { r } = run([init, ...toolRun, resultLine("The file `note.txt` contains: \"hello-from-file\".\n")]);
    assert.equal(r.text, "The file `note.txt` contains: \"hello-from-file\".\n");
    assert.equal(r.sessionId, CID);
    assert.equal(r.isError, false);
  });

  test("steps record the session, the tool call once (ACTIVE + DONE de-duplicated), the streamed text and the result", () => {
    const { r, evs } = run([init, ...toolRun, resultLine("ok\n")]);
    const tools = r.steps.filter((s) => s.type === "tool");
    assert.deepEqual(tools, [{ type: "tool", name: "read_file", detail: "C:\\demo\\repo\\note.txt" }]);
    assert.equal(r.steps[0].type, "session");
    assert.ok(r.steps.some((s) => s.type === "result" && s.text === "ok\n"));
    assert.equal(evs.filter((e) => e.type === "text").map((e) => e.text).join(""), "The file `note.txt` contains: \"hello-from-file\".\n", "live text deltas stream to the UI");
  });

  test("fallback: no result event (killed / timed out run) -> streamed agent_response text becomes the report", () => {
    const { r } = run([init, ...toolRun]);
    assert.equal(r.text, "The file `note.txt` contains: \"hello-from-file\".");
  });

  test("fallback: blank result.response -> streamed agent_response segments, one paragraph per step", () => {
    const pre = step({ step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "Reading the note first." });
    const { r } = run([init, pre, ...toolRun.slice(2), resultLine("  \n")]);
    assert.equal(r.text, "Reading the note first.\n\nThe file `note.txt` contains: \"hello-from-file\".");
  });

  test("non-SUCCESS status and error events mark the run as failed", () => {
    assert.equal(run([init, resultLine("quota exhausted", "ERROR")]).r.isError, true);
    const { r } = run([init, L({ event: "error", error: { message: "not signed in" } })]);
    assert.equal(r.isError, true);
    assert.ok(r.steps.some((s) => s.type === "error" && s.text === "not signed in"));
  });

  test("regression: the exact shape seen on the 5 empty Gemini bees (init + many envelopes) no longer ends with text ''", () => {
    const { r } = run([init, ...toolRun, resultLine("Fixed the layering; 12/12 tests pass.\n")]);
    assert.notEqual(r.text.trim(), "");
    assert.ok(r.steps.length > 1, "more than the lone session step");
  });

  test("legacy flat agy shape still parses (response + status at top level)", () => {
    const { r } = run([L({ conversation_id: CID, status: "SUCCESS", response: "legacy ok" })]);
    assert.equal(r.text, "legacy ok");
    assert.equal(r.isError, false);
  });

  test("claude / codex parsing is unchanged: an empty claude result stays empty (no agy fallback)", () => {
    const p = createStreamParser("claude");
    p.push(L({ type: "assistant", message: { content: [{ type: "text", text: "thinking aloud" }] } }));
    p.push(L({ type: "result", result: "", session_id: "s1" }));
    assert.equal(p.finish().text, "");
  });
});
