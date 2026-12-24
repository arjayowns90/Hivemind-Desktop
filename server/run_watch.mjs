// v2.8.3 (docs/DESIGN_RULES.md WRK-24): the pure parts of the run watchdogs in runners.mjs: awake time, "is this bee only
// polling?", the per-role run ceiling and what a bee is told after a hung run. No process, no timer, no file access.
import crypto from "node:crypto";

/** "2.5s", "12m", "1h 5m": the duration in a watchdog's error text. */
export function formatRunDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 60_000) return `${Math.round(n / 100) / 10}s`;
  const total = Math.round(n / 1000); const h = Math.floor(total / 3600); const m = Math.floor((total % 3600) / 60); const s = total % 60;
  return [h ? `${h}h` : "", m ? `${m}m` : "", s && !h ? `${s}s` : ""].filter(Boolean).join(" ");
}
export const deadlineError = (ms) => `timed out after ${formatRunDuration(ms)} (a command or loop hung)`;
export const pollError = (ms) => `stalled: stuck polling a hung command for ${formatRunDuration(ms)}`;

/**
 * Time the PC was really awake. A gap longer than sleepGapMs between two reads means the PC slept: that gap counts for
 * nothing, so a run just below its limit does not end the moment the lid is opened. A clock set back adds nothing.
 */
export function createAwakeClock({ now = Date.now, sleepGapMs = 20_000 } = {}) {
  let last = now(); let awake = 0;
  return { read() { const t = now(); const d = t - last; last = t; if (d > 0 && d <= sleepGapMs) awake += d; return awake; } };
}
/** The gap that means "slept" for a clock read every tick ms: two missed ticks, and never what a busy PC can cause. */
export const sleepGap = (tick) => Math.max(2 * tick, 5000);
/** How often a watchdog looks at the awake clock: often enough for short test limits, at most every 10 s. */
export const watchTick = (limitMs, given = null) => (Number.isFinite(given) && given > 0 ? Math.min(30_000, given) : Math.min(10_000, Math.max(20, Math.floor(limitMs / 20))));

/** The longest a heavy bee may run: the same ceiling the setting itself has (state_store.mjs RUN_CEILING_RANGES). */
export const RUN_CEILING_MAX_SEC = 14_400;
/** Roles that plan, review or answer: they use queenMaxSec. Every other bee uses workerMaxSec. */
const QUEEN_ROLES = new Set(["queen", "lead", "council"]);
/** Hard run ceiling in ms (0 = none). Direct chat never has one: the user watches it and has Stop. */
export function runCeilingMs(role, safety = {}, { heavy = false } = {}) {
  if (role === "direct") return 0;
  const sec = Number(QUEEN_ROLES.has(role) ? safety?.queenMaxSec : safety?.workerMaxSec) || 0;
  if (sec <= 0) return 0;
  return (heavy && !QUEEN_ROLES.has(role) ? Math.min(sec * 2, RUN_CEILING_MAX_SEC) : sec) * 1000;
}

// ---------------------------------------------------------------- passive polls
/** command_status, BashOutput, TaskOutput, wait, wait_5_seconds, sleep, agy's `schedule` timer … (never waiting for an agent). */
const PASSIVE_TOOL_RE = /^(?:(?:check|get|read|view|poll)_)?(?:command|terminal|process|shell|bash|task|job)_(?:status|output)$|^read_terminal$|^schedule(?:_timer)?$|^(?:wait|sleep)(?:_(?!.*agent).*)?$/;
/** A shell call that only sleeps: "sleep 30", "Start-Sleep -Seconds 30", "timeout /t 30". */
const SLEEP_COMMAND_RE = /^\s*(?:sleep|start-sleep(?:\s+-\w+)?|timeout(?:\s+\/t)?)\s+\d+(?:\.\d+)?[smh]?\s*(?:\/nobreak)?\s*;?\s*$/i;
const snake = (name) => String(name || "").replace(/^functions\./, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();
/** agy sends some values as a JSON string literal ("\"status\""). Only a whole literal is unwrapped, never the quotes of one argument. */
const plain = (v) => {
  const s = String(v ?? "").trim();
  if (/^"[^]*"$/.test(s)) { try { const j = JSON.parse(s); if (typeof j === "string") return j.trim(); } catch { /* quotes that belong to the command */ } }
  return s;
};
const commandOf = (p) => plain(p?.CommandLine ?? p?.command ?? p?.cmd ?? "");
/** The command inside a shell call: bash -lc "sleep 30", "C:\\Program Files\\...\\pwsh.exe" -Command "...", cmd.exe /c "..." -> its script */
const SHELL_CALL_RE = /^(?:"(?:[^"]*[\\/])?(?:bash|sh|zsh|powershell|pwsh|cmd)(?:\.exe)?"|(?:[^\s"]*[\\/])?(?:bash|sh|zsh|powershell|pwsh|cmd)(?:\.exe)?)(?:\s+-(?:ExecutionPolicy|ep)\s+\w+|\s+-\w+|\s+\/[a-z]\b)+\s+(["']?)([^]*)\1$/i;
const unwrapShell = (cmd) => cmd.replace(SHELL_CALL_RE, "$2");

/** What lastTool may show besides a command: which file a tool worked on. Never contents, messages or other arguments. */
const FILE_KEYS = new Set(["path", "file", "file_path", "absolute_path", "target_file", "directory_path", "search_path", "notebook_path", "search_directory"]);
const SECRET_WORD = "[\\w-]*(?:token(?!s)|secret|passw(?:or)?d|pwd|api[-_]?key|credential)[\\w-]*";
const SECRET_VALUE = "(?:\"[^\"]*\"|'[^']*'|\\S+)";
const SECRET_RES = [
  [/(authorization["']?\s*[:=]\s*)[^"']+/gi, "$1[hidden]"],
  [/(:\/\/)[^\s/@]+@/g, "$1[hidden]@"],
  [new RegExp(`(--?${SECRET_WORD}\\s+)${SECRET_VALUE}`, "gi"), "$1[hidden]"],
  [new RegExp(`(${SECRET_WORD}["']?\\s*[=:]\\s*)${SECRET_VALUE}`, "gi"), "$1[hidden]"],
];
/** The first line of a command (a here-document behind it is file content) without the values of its secrets. */
const safeCommand = (cmd) => SECRET_RES.reduce((t, [re, by]) => t.replace(re, by), cmd.split(/\r?\n/)[0].slice(0, 1000));

export function isPassivePoll(name, params = {}) {
  const n = snake(name);
  if (n === "manage_task") return /^(?:status|list|get|output)$/i.test(plain(params?.Action ?? params?.action)); // agy: "kill" and "send_input" act
  return PASSIVE_TOOL_RE.test(n) || SLEEP_COMMAND_RE.test(unwrapShell(commandOf(params)));
}

/** What a command printed, without clocks and "running for 90 s" counters: those change while nothing happens. */
function fingerprint(output) {
  if (output == null) return ""; // an ACTIVE step carries no output yet: that is not a look at it
  const text = (typeof output === "string" ? output : JSON.stringify(output))
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z?/g, "").replace(/\b\d{1,2}:\d\d(?::\d\d)?(?:\.\d+)?\b/g, "")
    .replace(/\b(?:elapsed|duration|uptime|waited|running[ _]for)\w*["']?\s*[:=]?\s*\d+(?:\.\d+)?/gi, "")
    .replace(/\b\d+(?:\.\d+)?\s*(?:milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/gi, "").replace(/\s+/g, " ").trim();
  return text ? crypto.createHash("sha1").update(text).digest("hex") : "";
}

/** agy: a step in one of these states is not over yet. */
const OPEN_STATE_RE = /^(?:|ACTIVE|PENDING|QUEUED|RUNNING|IN_PROGRESS)$/;

/**
 * Reads parsed CLI events and says what each means for the passive-poll streak: "poll" (a finished look at, or wait for,
 * a running command that brought nothing new), "progress" (another tool, new command output, a finished command, the
 * result) or null (text, thinking, Claude's stream_event deltas and pings, and the start of a look, whose answer may
 * still bring news: they neither count nor clear anything). It works on the raw events, before the parser merges
 * repeated steps for the UI.
 */
export function createPollClassifier() {
  const steps = new Map(); // agy step_index -> { state, out, key: the polled command of a passive step }
  const outputs = new Map(); // polled command -> fingerprints of everything it has printed so far
  const passiveCalls = new Map(); // Claude tool_use id -> polled command
  let lastTool = null;
  const keyOf = (name, p) => `${snake(name)}|${plain(p?.CommandId ?? p?.command_id ?? p?.TaskId ?? p?.bash_id ?? p?.task_id ?? p?.shell_id ?? p?.session_id ?? p?.id) || commandOf(p)}`;
  /** Did the polled command print something it never printed before? The first look is only the starting point. */
  const advanced = (key, output) => {
    const fp = fingerprint(output); const seen = outputs.get(key);
    if (!fp || seen?.has(fp)) return false;
    if (seen) seen.add(fp); else outputs.set(key, new Set([fp]));
    return Boolean(seen);
  };
  const noteTool = (name, params) => {
    const detail = safeCommand(commandOf(params)) || Object.entries(params || {}).find(([k, v]) => typeof v === "string" && v && FILE_KEYS.has(snake(k)))?.[1] || "";
    lastTool = `${name || "tool"}${detail ? `: ${detail}` : ""}`.replace(/\s+/g, " ").slice(0, 300);
  };
  const call = (name, params) => { if (isPassivePoll(name, params)) return "poll"; noteTool(name, params); return "progress"; };

  const agyStep = (su) => {
    const type = String(su.step_type || "");
    if (type !== "tool" && !/command|edit|write|patch/i.test(type)) return null;
    const name = su.tool_name || su.tool_info?.name || type; const params = su.tool_info?.parameters && typeof su.tool_info.parameters === "object" ? su.tool_info.parameters : {};
    const id = String(su.step_index ?? ""); const state = String(su.state || "").toUpperCase(); const output = su.tool_info?.output ?? su.output;
    const old = id ? steps.get(id) : null; const out = fingerprint(output);
    const key = old?.key ?? (isPassivePoll(name, params) ? keyOf(name, params) : undefined); // the end of a step may come without its parameters
    if (id) steps.set(id, { state, out: out || old?.out || "", key });
    if (key) {
      if (advanced(key, output)) return "progress";
      if (OPEN_STATE_RE.test(state)) return old && state === old.state ? "poll" : null; // just asked: its answer may bring news
      return state === old?.state ? null : "poll";
    }
    if (!old) return call(name, params);
    if (state !== old.state || (out && out !== old.out)) return "progress";
    return state === "DONE" ? null : "poll"; // the same command, still running, nothing new
  };
  const claudeBlocks = (ev) => {
    let sig = null;
    for (const b of ev.message.content) {
      if (b?.type === "tool_use") {
        if (call(b.name, b.input || {}) === "progress") sig = "progress"; // a poll counts when its answer is here
        else if (b.id) passiveCalls.set(b.id, keyOf(b.name, b.input));
      } else if (b?.type === "tool_result") {
        const key = passiveCalls.get(b.tool_use_id);
        if (!key || advanced(key, b.content)) sig = "progress"; else sig ||= "poll";
        passiveCalls.delete(b.tool_use_id);
      }
    }
    return sig;
  };
  const codexItem = (ev) => {
    const it = ev.item;
    if (!it.type || /^(?:agent_message|reasoning|todo_list|error)$/.test(it.type)) return null;
    const mcp = it.type === "mcp_tool_call"; const name = mcp ? it.tool : it.type; const over = ev.type === "item.completed";
    // only what the call itself says: the item's own id is new every time
    const params = mcp ? (it.arguments && typeof it.arguments === "object" ? it.arguments : {})
      : { command: it.command || "", path: Array.isArray(it.changes) ? it.changes.map((c) => c?.path).filter(Boolean).join(", ") : "" };
    const news = (key) => (mcp ? [[`${key}|progress`, it.progress], [`${key}|result`, it.result ? { content: it.result.content, structured: it.result.structured_content } : it.error]] : [[key, it.aggregated_output]])
      .map(([k, output]) => advanced(k, output)).includes(true);
    if (isPassivePoll(name, params)) return news(`${it.server || ""}/${keyOf(name, params)}`) ? "progress" : over ? "poll" : null;
    if (ev.type !== "item.updated") return call(name, params);
    return news(`item|${it.id}`) ? "progress" : null;
  };
  return {
    lastTool: () => lastTool,
    classify(ev) {
      if (!ev || typeof ev !== "object") return null;
      if (ev.type === "stream_event") return null;
      if (ev.type === "result" || ev.event === "result" || ev.type === "turn.completed") return "progress";
      if (ev.event === "step_update" && ev.step_update && typeof ev.step_update === "object") return agyStep(ev.step_update);
      if ((ev.type === "assistant" || ev.type === "user") && Array.isArray(ev.message?.content)) return claudeBlocks(ev);
      if (ev.type === "system" && /^task_(?:started|progress|notification)$/.test(String(ev.subtype || ""))) return "progress"; // a background task or sub-agent moved
      if (/^item\.(?:started|updated|completed)$/.test(String(ev.type || "")) && ev.item && typeof ev.item === "object") return codexItem(ev);
      if (/^(?:exec_command_|patch_apply_|mcp_tool_call_)/.test(String(ev.msg?.type || ""))) return "progress"; // older Codex
      return null;
    },
  };
}

/** What a bee (or the next cycle) is told after its run was stopped for polling a hung command or for running too long. */
export function hungRunFeedback(res, kept = "") {
  const last = String(res?.lastTool || "").replace(/\s+/g, " ").replace(/`/g, "'").trim().slice(0, 300);
  return [
    `The previous attempt was stopped because a command or loop hung: ${String(res?.error || "it ran too long").replace(/\s+/g, " ").slice(0, 200)}.`,
    last ? `Its last tool call was: \`${last}\`. Never run that again unchanged.` : "Never run the same command again unchanged.",
    "First inspect the changes that attempt already made and keep what is good.", kept,
    "Then find the cause: check the script or command for an infinite loop or a wait that never ends. Cap every loop with a max-iteration or elapsed-time counter that exits non-zero, and split long work into shorter commands.",
  ].filter(Boolean).join(" ");
}
