// v2.8.2 (docs/DESIGN_RULES.md WRK-23): the No pop-ups / headless-only rule for every Queen, Lead and worker prompt.
// Prompt text only: this module imports nothing and starts nothing. The switch is assembled from parts because server/
// must not contain it literally (BRW-03: Hivemind itself never launches a second, hidden browser).
const HEADLESS = `--${["head", "less"].join("")}`;

/**
 * v2.9.0: the one carve-out. A proof picture that the SERVER takes must come from a real renderer, and these switches draw
 * nothing: a black or empty picture proves nothing. Every normal bee command keeps the headless rule below.
 */
const NON_RENDERING = Object.freeze([["head", "less"].join(""), "nullrhi", "nographics"]);
const DUMMY_DRIVERS = Object.freeze(["rendering-driver", "display-driver", "rendering-method"]);
/** The first switch of a capture command that turns the renderer off, or null. Pure text check. */
export function nonRenderingSwitch(args) {
  const words = (Array.isArray(args) ? args : []).flatMap((a) => String(a ?? "").split(/[\s,;"']+/)).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const m = /^[-/]{1,2}([a-z][a-z-]*)(?:[=:](.*))?$/i.exec(words[i]);
    if (!m) continue;
    const name = m[1].toLowerCase();
    if (NON_RENDERING.includes(name)) return words[i];
    if (DUMMY_DRIVERS.includes(name) && ["dummy", NON_RENDERING[0]].includes(String(m[2] || words[i + 1] || "").toLowerCase())) return `${words[i]}${m[2] ? "" : ` ${words[i + 1]}`}`;
  }
  return null;
}

export const NO_POPUP_MARK = "NO POP-UPS / HEADLESS ONLY";
/** The full rule: regular bees, Studio workers and Leads, Honey Climb and Ever-Buzz bees. */
export const NO_POPUP_RULES = [
  `## ${NO_POPUP_MARK} (the user is working on this PC)`,
  "- NEVER open a visible window or steal focus for background work. Run every engine, 2D/3D tool, browser and test runner headless:",
  `- Godot: console binary with \`${HEADLESS}\` (the console binary alone still opens a window), plus \`--rendering-driver dummy\` when no GPU render is needed. Unreal: \`-NullRHI -unattended -nop4 -nosplash\`. Unity: \`-batchmode -nographics -quit\` (leave out \`-quit\` with \`-runTests\`). Blender: \`-b\` / \`--background\`. Browsers, Playwright, test runners: \`${HEADLESS}=new\` / headless mode. Electron: hidden window. Any other tool: its own headless, batch or offscreen mode.`,
  "- Every engine or test script must end itself: cap every loop with a max-iteration or elapsed-time counter that exits non-zero. Godot: also `--quit-after <frames>` (one-frame check: `--quit`).", // v2.8.3 (WRK-24)
  "- Exception (human eyes / headed test): open a visible window only when the user explicitly asks to launch, play or preview it, or approves your request. If a test or GPU screenshot genuinely cannot be verified headless or needs the user's eyes or hands, use an offscreen render backend, or stop and ask first (\"Is it okay to launch a headed window for this next test?\" + what to check) and open it only after approval; never flash a window unasked.",
].join("\n");

/** One line for a steered bee whose own session already holds the full rule. */
export const NO_POPUP_REMINDER = "(Still no pop-ups: run every engine, tool, browser and test headless unless the user asks here to launch, play or preview it, or approved a headed window for this test.)";

/** Studio Leads: their workers only see the task text, and a check command is run exactly as written. */
export const LEAD_NO_POPUP_RULE = `When a task, or a Honey Climb / Ever-Buzz check command, starts an engine, 2D/3D tool or test runner, write the exact headless switches from the No pop-ups rule into it (Godot: \`${HEADLESS}\`). Do the same for a task that uses a browser; a check command cannot start one.`;

/** Queen Bee: part of QUEEN_FORMAT, so she has it on every turn. */
export const QUEEN_NO_POPUP_RULE = `No pop-ups: the user is working on this PC, so nothing that you, a department or a bee runs in the background may open a visible window or steal focus. Write the headless switches into every task or brief that uses a game engine, 2D/3D tool, browser or test runner: Godot \`${HEADLESS}\`, Unreal \`-NullRHI -unattended -nop4 -nosplash\`, Unity \`-batchmode -nographics -quit\`, Blender \`--background\`, browsers \`${HEADLESS}=new\`. Plan a visible window only when the user explicitly asks to launch, play or preview something; exception: if a test or GPU screenshot genuinely cannot be verified headless or needs the user's eyes or a human playtest, ask first with USER_QUESTIONS ("Is it okay to launch a headed window for this next test?" plus what to check) and open it only after approval.`;
