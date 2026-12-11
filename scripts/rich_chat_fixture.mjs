// Shared 100 % SYNTHETIC v1.2.7 rich Codex chat fixture (used by scripts/v127_rich_display_proof.mjs and the GitHub docs
// screenshots in scripts/v12_docs_screenshots.mjs): a pasted "CI run" screenshot (tiny PNG encoded right here), an
// apply_patch that creates 3 files (+41 / +37 / +23) and an inline Codex visualization (bar chart) - written into the
// demo server's throwaway home folder in Codex's own on-disk rollout format, ready for POST /api/import/chats.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

// ---- tiny synthetic PNG encoder (a fake "CI run" screenshot; no assets needed)
function crc32(buf) { let c = ~0; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; }
function png(w, h, px) {
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; for (let x = 0; x < w; x++) { const [r, g, b] = px(x, y); raw.set([r, g, b], y * (w * 3 + 1) + 1 + x * 3); } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
export const SHOT_W = 600; export const SHOT_H = 230;
const BARS = [0.92, 0.79, 0.63, 0.55, 0.4];
export const screenshotPng = () => png(SHOT_W, SHOT_H, (x, y) => {
  const bg = [18 + (y / SHOT_H) * 20, 52 + (x / SHOT_W) * 40, 120 + (y / SHOT_H) * 70];
  const wx0 = 90; const wy0 = 22; const wx1 = SHOT_W - 90; const wy1 = SHOT_H - 18;
  if (x < wx0 || x > wx1 || y < wy0 || y > wy1) return bg;
  if (y < wy0 + 22) return [236, 238, 242]; // title bar
  if (y > wy0 + 22 && y < wy0 + 24) return [200, 205, 214];
  const row = Math.floor((y - wy0 - 34) / 34);
  if (row >= 0 && row < BARS.length && (y - wy0 - 34) % 34 < 16 && x > wx0 + 90 && x < wx0 + 90 + BARS[row] * (wx1 - wx0 - 120)) return row === 0 ? [220, 80, 70] : [90, 140, 220];
  if (row >= 0 && row < BARS.length && (y - wy0 - 34) % 34 < 16 && x > wx0 + 16 && x < wx0 + 76) return [150, 156, 168];
  return [250, 250, 252];
});

export const RICH_CODEX_SID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
export const RICH_CODEX_TITLE = "Chart test suite runtimes";

/** Writes the synthetic rollout + visualization under <home>/.codex and returns { SID, vizFile }.
 *  cwd = the chat's (synthetic) working folder shown in the import list. */
export function seedRichCodexChat(home, { cwd = path.join(home, "acme-web-app") } = {}) {
  const SID = RICH_CODEX_SID;
  const vizDir = path.join(home, ".codex", "visualizations", "2026", "12", "01", SID); fs.mkdirSync(vizDir, { recursive: true });
  const vizFile = path.join(vizDir, "test-runtime-ranking.html").replace(/\\/g, "/");
  const rows = [["payments", 48], ["search", 41], ["auth", 33], ["checkout", 29], ["notifications", 12]];
  fs.writeFileSync(vizFile, `<section id="test-runtime" data-viz-composition>
  <div data-viz-container></div>
  <script type="application/json" data-viz-chart>${JSON.stringify({ id: "suite-runtime", title: "Test suite runtime by package", description: "Seconds per CI run · lower is better", spec: { type: "leaderboard", category: "Package", value: "Seconds", sortOrder: "descending" }, columns: ["Package", "Seconds"], rows })}</script>
</section>
<script type="module">
  import { mountChart } from "https://cdn.invalid/charts/element.js";
  const root = document.getElementById("test-runtime");
  mountChart(root.querySelector("[data-viz-container]"), JSON.parse(root.querySelector("[data-viz-chart]").textContent));
</script>
`);
  const shot = screenshotPng();
  const lines = (prefix, n) => Array.from({ length: n }, (_, i) => `+${prefix} line ${i + 1}`).join("\n");
  const patch = `*** Begin Patch\n*** Add File: scripts/collect-timings.mjs\n${lines("// collect", 41)}\n*** Add File: reports/timings.json\n${lines("timing", 37)}\n*** Add File: reports/README.md\n${lines("note", 23)}\n*** End Patch`;
  const at = (s) => new Date(Date.now() - 3 * 3_600_000 + s * 1000).toISOString();
  const E0 = "\uE200"; const E1 = "\uE201"; const E2 = "\uE202";
  const roll = [
    { type: "session_meta", payload: { id: SID, cwd, originator: "codex_desktop" } },
    { type: "event_msg", timestamp: at(0), payload: { type: "task_started" } },
    { type: "response_item", timestamp: at(0), payload: { type: "message", role: "user", content: [
      { type: "input_text", text: "\n# Files mentioned by the user:\n\n## ci-run.png: ci-run.png\n" },
      { type: "input_text", text: '<image name=[Image #1] path="ci-run.png">' },
      { type: "input_image", image_url: `data:image/png;base64,${shot.toString("base64")}` },
      { type: "input_text", text: "</image>" },
      { type: "input_text", text: "## My request:\nCan you chart how long each package's test suite takes? Here's the slow CI run." },
    ] } },
    { type: "response_item", timestamp: at(3), payload: { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "I'll read the CI timings, save a small collector and chart the suites." }] } },
    { type: "response_item", timestamp: at(8), payload: { type: "function_call", name: "shell", call_id: "c1", arguments: JSON.stringify({ command: ["npm", "test", "--", "--reporter=json"] }) } },
    { type: "response_item", timestamp: at(30), payload: { type: "function_call_output", call_id: "c1", output: "Exit code: 0" } },
    { type: "response_item", timestamp: at(40), payload: { type: "custom_tool_call", name: "apply_patch", call_id: "p1", input: patch } },
    { type: "response_item", timestamp: at(41), payload: { type: "custom_tool_call_output", call_id: "p1", output: "Success. Updated the following files" } },
    { type: "response_item", timestamp: at(62), payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: `${E0}visualize${E2}${JSON.stringify({ path: vizFile })}${E1}\n\n**\`payments\` is the slowest suite at 48 s**, four times \`notifications\` ${E0}cite${E2}turn0file1${E1}.` }] } },
    { type: "event_msg", timestamp: at(62), payload: { type: "task_complete", duration_ms: 62_000 } },
  ];
  const sdir = path.join(home, ".codex", "sessions", "2026", "12", "01"); fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, `rollout-2026-12-01T10-00-00-${SID}.jsonl`), roll.map((l) => JSON.stringify(l)).join("\n") + "\n");
  fs.writeFileSync(path.join(home, ".codex", "session_index.jsonl"), JSON.stringify({ id: SID, thread_name: RICH_CODEX_TITLE }) + "\n");

  return { SID, vizFile };
}
