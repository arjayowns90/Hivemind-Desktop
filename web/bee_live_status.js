// v1.3.10 live "currently doing…" line on running bee cards (Right Sidebar · Bees).
// beeLiveLine() is PURE (no DOM, importable in Node): it turns one worker_event payload (the existing SSE stream's
// { type: "tool", name, detail } / { type: "text" } / { type: "thinking" } events from claude, agy / gemini, codex,
// copilot runners) into one short plain-English line. Privacy: a file shows its BASENAME only; shell command text,
// arguments, URLs and search patterns are never shown.

export const BEE_LIVE_MAX = 60;
export const BEE_LIVE_IDLE = "Working…";
export const BEE_LIVE_THINKING = "Thinking…";

const clip = (s, n = BEE_LIVE_MAX) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Last path segment only (nested Windows or POSIX path -> "b.js"); "" when nothing file-like is left. */
export function liveBaseName(detail) {
  let s = String(detail ?? "").trim();
  if (!s) return "";
  s = s.split(/,\s*|\n/)[0].trim(); // codex file_change joins several paths with ", "
  s = s.replace(/^["'`]+|["'`]+$/g, "").replace(/[?#].*$/, "").replace(/:\d+(?::\d+)?$/, "");
  const base = s.split(/[\\/]+/).filter(Boolean).pop() || "";
  // a description / sentence / command line is not a file name: show nothing rather than leak it
  if (!base || /\s/.test(base) || base.length > 80 || /^[A-Za-z]:$/.test(base)) return "";
  return base;
}

const TEST_RE = /\b(?:node\s+(?:--[\w-]+\s+)*--test|npm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|bun\s+test|npx\s+(?:jest|vitest|mocha|playwright\s+test)|jest|vitest|mocha|cargo\s+(?:\+\S+\s+)?test|cargo\s+nextest|pytest|python\s+-m\s+(?:pytest|unittest)|go\s+test|dotnet\s+test|mvn\s+(?:\S+\s+)*test|gradlew?(?:\.bat)?\s+(?:\S+\s+)*test|ctest|deno\s+test)\b/i;
const BUILD_RE = /\b(?:npm\s+run\s+build|yarn\s+(?:run\s+)?build|pnpm\s+(?:run\s+)?build|cargo\s+(?:\+\S+\s+)?build|tauri\s+build|vite\s+build|next\s+build|tsc|webpack|esbuild|rollup|make|cmake\s+--build|msbuild|dotnet\s+build|go\s+build|gradlew?(?:\.bat)?\s+(?:\S+\s+)*(?:build|assemble)|mvn\s+(?:\S+\s+)*(?:package|install|compile))\b/i;

/** The command TEXT is only classified here, never returned. */
export function commandKind(cmd) {
  const s = String(cmd ?? "");
  if (TEST_RE.test(s)) return "Running tests";
  if (BUILD_RE.test(s)) return "Building";
  return "Running a command";
}

/**
 * One short plain-English line for a worker's latest activity event. Never throws, never returns undefined/empty.
 * Tool names covered: Claude (Read, Edit, Write, MultiEdit, NotebookEdit, Bash, Grep, Glob, LS, WebSearch, WebFetch,
 * Task), agy / Gemini (view_file, read_file, read_many_files, replace_file_content, write_to_file, replace, run_command,
 * run_shell_command, grep_search, find_by_name, list_dir, search_web, read_url_content, google_web_search, web_fetch),
 * codex (shell, edit = file_change), copilot (view, str_replace, create, bash).
 */
export function beeLiveLine(ev) {
  try {
    if (!ev || typeof ev !== "object") return BEE_LIVE_IDLE;
    const type = String(ev.type || "").toLowerCase();
    if (type === "thinking" || type === "reasoning" || type === "text") return BEE_LIVE_THINKING;
    if (type !== "tool") return BEE_LIVE_IDLE;
    const name = String(ev.name ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
    if (!name) return BEE_LIVE_IDLE;
    const detail = typeof ev.detail === "string" ? ev.detail : "";
    if (/todo|plan_mode|^think|reason/.test(name)) return BEE_LIVE_THINKING; // Claude TodoWrite / ExitPlanMode are planning, not file edits
    if (/web|url|browse|^fetch$|google/.test(name)) return "Searching the web";
    if (/^(?:read|view|cat|open)(?:_|$)|read_?file|view_?file|read_many/.test(name)) { const b = liveBaseName(detail); return clip(b ? `Reading ${b}` : "Reading a file"); }
    if (/edit|write|patch|replace|file_change|^create(?:_|$)|create_file|notebook|insert/.test(name)) { const b = liveBaseName(detail); return clip(b ? `Editing ${b}` : "Editing a file"); }
    if (/grep|glob|search|find|^ls$|list_dir|list_files|codebase/.test(name)) return "Searching the code";
    if (/bash|shell|powershell|pwsh|command|exec|terminal|^run(?:_|$)/.test(name)) return commandKind(detail);
    if (/^(?:task|agent)(?:_|$)/.test(name)) return "Running a sub-agent";
    return BEE_LIVE_IDLE;
  } catch {
    return BEE_LIVE_IDLE;
  }
}

/**
 * DOM side (created once by app.js; nothing runs at import). Keeps the latest line per running bee in memory so a card
 * re-render shows it again at once, writes textContent only (never innerHTML), skips unchanged text and coalesces
 * bursts into one write per animation frame.
 */
export function createBeeLiveStatus({ root, raf = (fn) => requestAnimationFrame(fn) } = {}) {
  const lines = new Map(); // workerId -> latest line
  const dirty = new Set();
  let scheduled = false;
  const write = (el, text) => { if (el.textContent !== text) el.textContent = text; };
  const flush = () => {
    scheduled = false;
    if (!root) { dirty.clear(); return; }
    for (const id of dirty) {
      for (const el of root.querySelectorAll("[data-bz-live]")) if (el.dataset.bzLive === id) write(el, lines.get(id) || BEE_LIVE_IDLE);
    }
    dirty.clear();
  };
  return {
    /**
     * worker_event payload ({ workerId, role, event, activity? }). v2.1.7: the server's sanitized one-line
     * activity.lastActivityText (web/worker_activity.js) wins over the generic per-event line when present.
     */
    push(d) {
      if (!d?.workerId || d.role === "queen") return;
      const srv = typeof d.activity?.lastActivityText === "string" ? d.activity.lastActivityText.trim() : "";
      const text = srv || beeLiveLine(d.event);
      if (text === BEE_LIVE_IDLE && lines.has(d.workerId)) return; // an unknown event keeps the last real action
      if (lines.get(d.workerId) === text) return;
      lines.set(d.workerId, text);
      dirty.add(d.workerId);
      if (!scheduled) { scheduled = true; raf(flush); }
    },
    /** After a bees re-render: refill every live line and forget bees that are no longer running. */
    apply(runningIds) {
      const keep = new Set(runningIds || []);
      for (const id of [...lines.keys()]) if (!keep.has(id)) { lines.delete(id); dirty.delete(id); }
      if (!root) return;
      // v2.1.7: no live line yet (e.g. right after a reload) keeps the rendered text (the record's lastActivityText)
      for (const el of root.querySelectorAll("[data-bz-live]")) { const t = lines.get(el.dataset.bzLive); if (t) write(el, t); }
    },
    get(id) { return lines.get(id) || BEE_LIVE_IDLE; },
  };
}
