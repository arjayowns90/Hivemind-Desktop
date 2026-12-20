// Mechanism: Startup & Updates — hidden launch, silent updates, safe installers, bounded reveal
// (docs/DESIGN_RULES.md STU-01..STU-04).
import { blockAfter, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "startup_updates",
  mechanism: "Startup & Updates",
  rules: [
    "startup_updates:server-spawn-hidden",
    "startup_updates:installer-silent",
    "startup_updates:installer-no-recursive-delete",
    "startup_updates:reveal-gate-bounded",
  ],
};

const LIB = "src-tauri/src/lib.rs";
const fnBody = (code, name) => { const i = code.search(new RegExp(`\\bfn ${name}\\b`)); return i < 0 ? "" : blockAfter(code, i); };
/** NSIS source without `;` / `#` comment lines. */
const nsisCode = (s) => String(s).split(/\r?\n/).filter((l) => !/^\s*[;#]/.test(l)).join("\n");

export async function run(ctx) {
  const lib = ctx.rust(LIB) || "";
  const out = [];

  const srv = [];
  if (!/const CREATE_NO_WINDOW: u32 = 0x0800_0000;/.test(lib)) srv.push(`${LIB}: CREATE_NO_WINDOW constant missing`);
  const spawns = [...lib.matchAll(/Command::new\(\s*node\s*\)/g)];
  if (!spawns.length) srv.push(`${LIB}: backend server spawn (Command::new(node)) not found`);
  for (const m of spawns) if (!/\.creation_flags\(\s*CREATE_NO_WINDOW\s*\)/.test(lib.slice(m.index, m.index + 1500))) srv.push(`${LIB}:${lib.slice(0, m.index).split("\n").length}: server spawn without CREATE_NO_WINDOW`);
  out.push(verdict("startup_updates:server-spawn-hidden", srv));

  const inst = [];
  const run = fnBody(lib, "run_installer_silently");
  if (!run) inst.push(`${LIB}: fn run_installer_silently missing`);
  else {
    if (!/"\/S"/.test(run)) inst.push(`${LIB}: the update installer must run with /S`);
    if (!/\.creation_flags\(\s*CREATE_NO_WINDOW\s*\)/.test(run)) inst.push(`${LIB}: the update installer must run with CREATE_NO_WINDOW`);
    if (!/INSTALL_TIMEOUT/.test(run)) inst.push(`${LIB}: the update installer wait must be bounded by INSTALL_TIMEOUT`);
  }
  if (!/\.env\(\s*handoff::HANDOFF_ARGS_ENV\s*,\s*webview_args\(\)\s*\)/.test(fnBody(lib, "handoff_to_new_version"))) inst.push(`${LIB}: handoff_to_new_version must pass webview_args() through HANDOFF_ARGS_ENV`);
  out.push(verdict("startup_updates:installer-silent", inst));

  const nsis = ctx.list({ under: "src-tauri/nsis", ext: [".nsh", ".nsi"] });
  const del = [];
  if (!nsis.length) del.push("src-tauri/nsis: no installer scripts found");
  for (const { rel, text } of nsis) {
    const c = nsisCode(text);
    if (/\bRMDir\s+(?:\/REBOOTOK\s+)?\/r\b/i.test(c)) del.push(`${rel}: recursive RMDir /r`);
    if (/\bDelete\s+[^\n]*\*/i.test(c)) del.push(`${rel}: wildcard Delete`);
    for (const line of c.split("\n").filter((l) => /HivemindDesktop/i.test(l))) {
      if (/\b(RMDir|Delete|DeleteRegKey)\b/i.test(line)) del.push(`${rel}: deletes the user's HivemindDesktop data: ${line.trim().slice(0, 100)}`);
    }
  }
  out.push(verdict("startup_updates:installer-no-recursive-delete", del, `${nsis.length} NSIS scripts clean`));

  const gate = ctx.text("web/reveal_gate.js") || "";
  const rg = [];
  if (!gate) rg.push("web/reveal_gate.js: missing");
  else {
    if (!/Promise\.allSettled\(/.test(gate)) rg.push("web/reveal_gate.js: panels must be awaited with Promise.allSettled (one failure never aborts launch)");
    if (!/Promise\.race\(/.test(gate) || !/deadline/i.test(gate)) rg.push("web/reveal_gate.js: the gate must race a hard deadline (launch never hangs)");
  }
  out.push(verdict("startup_updates:reveal-gate-bounded", rg));
  return out;
}
