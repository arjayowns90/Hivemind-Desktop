// Mechanism: Windows & GPU — the GPU bans stay documented where agents read them (docs/DESIGN_RULES.md GPU-11).
import { verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "gpu_docs",
  mechanism: "Windows & GPU",
  rules: ["gpu_docs:bans-documented"],
};

export const DOCUMENTED_BANS = Object.freeze(["CS_DROPSHADOW", "WS_POPUP", "SetWindowRgn", "WM_NCACTIVATE", "WM_NCPAINT", "Input.synthesizePinchGesture", "webview_args()"]);

export async function run(ctx) {
  const bible = ctx.text("docs/DESIGN_RULES.md");
  const agents = ctx.text("AGENTS.md");
  const bad = [];
  if (bible == null) bad.push("docs/DESIGN_RULES.md: missing");
  if (agents == null) bad.push("AGENTS.md: missing");
  for (const key of DOCUMENTED_BANS) {
    if (bible != null && !bible.includes(key)) bad.push(`docs/DESIGN_RULES.md: must document ${key}`);
    if (agents != null && !agents.includes(key)) bad.push(`AGENTS.md: must reference ${key}`);
  }
  if (agents != null && !agents.includes("scripts/run_guards.mjs")) bad.push("AGENTS.md: must tell agents to run `node scripts/run_guards.mjs`");
  return [verdict("gpu_docs:bans-documented", bad)];
}
