#!/usr/bin/env node
// v2.3 (BRW-04) Zero-dependency CLI that lets ANY bee (Claude, Codex, Antigravity, Qwen, Copilot, Aider, OpenCode, ...)
// drive the user's real, signed-in Hivemind Browser through Hivemind's own local server.
//
//   PowerShell: & $env:HIVEMIND_BROWSER_NODE $env:HIVEMIND_BROWSER_CLI navigate 'https://example.com/page'
//   Bash:       "$HIVEMIND_BROWSER_NODE" "$HIVEMIND_BROWSER_CLI" navigate 'https://example.com/page'
//
//   node agent_browser_cli.mjs navigate <url>
//   node agent_browser_cli.mjs snapshot [--no-screenshot]
//   node agent_browser_cli.mjs click <css-selector | ref-number-from-snapshot>
//   node agent_browser_cli.mjs type <css-selector | ref> <text...>        (or: type <selector> - < text-from-stdin)
//   node agent_browser_cli.mjs press_key <Enter|Escape|Tab|Backspace|ArrowDown|ArrowUp|Space>
//   node agent_browser_cli.mjs scroll <dy> [dx]
//   node agent_browser_cli.mjs wait <ms> [selector]
//   node agent_browser_cli.mjs --json '{"action":"click","selector":"#go"}'      (or: --json - < body.json)
//
// It reads HIVEMIND_BROWSER_URL (http://127.0.0.1:<port>/api/agent-browser) and HIVEMIND_BROWSER_TOKEN (a short-lived,
// per-run token accepted ONLY by /api/agent-browser/action and /api/agent-browser/snapshot) from its environment, prints
// the JSON result on stdout and exits 0, or prints the error on stderr and exits 1. New sites, password fields, downloads
// and purchases wait for the user's approval in Hivemind's chat, so a call can take a while.

import path from "node:path";
import { pathToFileURL } from "node:url";

export const CLI_FETCH_TIMEOUT_MS = 450_000;
export const USAGE = "usage: agent_browser_cli <navigate <url> | snapshot [--no-screenshot] | click <selector|ref> | type <selector|ref> <text|-> | press_key <key> | scroll <dy> [dx] | wait <ms> [selector] | --json <json|->>";

/** argv (after the script path) -> request body. Throws on bad usage. `stdin` is the already-read stdin text (for "-"). */
export function parseCliArgs(argv, stdin = "") {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help") throw new Error(USAGE);
  if (cmd === "--json") {
    const raw = rest[0] === "-" || rest[0] === undefined ? stdin : rest.join(" ");
    let body; try { body = JSON.parse(raw); } catch { throw new Error("--json needs a JSON object"); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("--json needs a JSON object");
    return body;
  }
  const need = (v, what) => { if (v === undefined || v === "") throw new Error(`${cmd}: ${what} is required\n${USAGE}`); return v; };
  switch (cmd) {
    case "navigate": case "open": return { action: "navigate", url: need(rest[0], "url") };
    case "snapshot": return { action: "snapshot", screenshot: !rest.includes("--no-screenshot") };
    case "click": return { action: "click", selector: need(rest[0], "selector") };
    case "type": {
      const selector = need(rest[0], "selector");
      const text = rest[1] === "-" ? String(stdin).replace(/\r?\n$/, "") : rest.slice(1).join(" ");
      return { action: "type", selector, text: need(text, "text") };
    }
    case "press_key": case "key": return { action: "press_key", key: need(rest[0], "key") };
    case "scroll": return { action: "scroll", dy: Number(rest[0] ?? 600), dx: Number(rest[1] ?? 0) };
    case "wait": return { action: "wait", ms: Number(rest[0] ?? 1000), ...(rest[1] ? { selector: rest[1] } : {}) };
    default: throw new Error(`unknown command '${cmd}'\n${USAGE}`);
  }
}

/** POST the body to the scoped endpoint. Returns the parsed JSON answer or throws an Error with the server's message. */
export async function runCli(body, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const base = String(env.HIVEMIND_BROWSER_URL || "").replace(/\/+$/, "");
  const token = String(env.HIVEMIND_BROWSER_TOKEN || "");
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+\/api\/agent-browser$/.test(base)) throw new Error("HIVEMIND_BROWSER_URL is missing (run this from a Hivemind bee)");
  if (!token) throw new Error("HIVEMIND_BROWSER_TOKEN is missing (run this from a Hivemind bee)");
  const route = body.action === "snapshot" ? "snapshot" : "action";
  let res;
  try {
    res = await fetchImpl(`${base}/${route}`, { method: "POST", headers: { "content-type": "application/json", "x-hivemind-browser-token": token }, body: JSON.stringify(body), signal: AbortSignal.timeout(CLI_FETCH_TIMEOUT_MS) });
  } catch (e) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") throw new Error("timed out waiting for the Hivemind Browser (an approval card may still be waiting in chat)");
    throw e;
  }
  let out = null; try { out = await res.json(); } catch { out = null; }
  if (!res.ok) throw new Error(String(out?.error || `HTTP ${res.status}`));
  return out;
}

const readStdin = () => new Promise((resolve) => {
  if (process.stdin.isTTY) { resolve(""); return; }
  let s = ""; process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => { s += c; if (s.length > 64 * 1024) s = s.slice(0, 64 * 1024); });
  process.stdin.on("end", () => resolve(s)); process.stdin.on("error", () => resolve(s));
});

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const argv = process.argv.slice(2);
  const wantsStdin = argv.includes("-") || (argv[0] === "--json" && argv.length === 1);
  (async () => {
    try {
      const body = parseCliArgs(argv, wantsStdin ? await readStdin() : "");
      const out = await runCli(body);
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    } catch (e) {
      process.stderr.write(`agent_browser_cli: ${e?.message || e}\n`);
      process.exitCode = 1;
    }
  })();
}
