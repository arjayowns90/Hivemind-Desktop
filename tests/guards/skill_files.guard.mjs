// Mechanism: CLI Plugins — v2.5.0 symlink-safe SKILL.md discovery / Bridge writes and collision-resistant skill ids
// (docs/DESIGN_RULES.md PLG-04).
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "skill_files",
  mechanism: "CLI Plugins",
  rules: ["skill_files:symlink-safe-unique-skills"],
};

const EXT = "server/extensions.mjs";
const IDX = "server/index.mjs";

const fnBody = (src, re) => {
  const m = re.exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};

export async function run(ctx) {
  const code = (rel) => stripJsComments(ctx.text(rel) || "");
  const ext = code(EXT); const idx = code(IDX);
  const p = [];
  const safe = fnBody(ext, /export function safeSkillFile\(/);
  if (!/isLinkLike\(skillDir\)/.test(safe) || !/isLinkLike\(file\)/.test(safe)) p.push(`${EXT}: safeSkillFile() must lstat-reject a symlinked / junction skill folder AND SKILL.md`);
  if (!/isInside\(realRoot, realFile\)/.test(safe)) p.push(`${EXT}: safeSkillFile() must check canonical realpath containment inside the root`);
  if (!/fs\.lstatSync\(p\)\.isSymbolicLink\(\)/.test(ext)) p.push(`${EXT}: isLinkLike() must use fs.lstatSync(...).isSymbolicLink()`);
  const rec = fnBody(ext, /function skillRecord\(/);
  if (!/const file = safeSkillFile\(root, skillDir\);\s*if \(!file\) return null;/.test(rec)) p.push(`${EXT}: skillRecord() must read SKILL.md only through safeSkillFile()`);
  const dest = fnBody(ext, /export function safeBridgeDest\(/);
  if (!/isSymbolicLink\(\)\) return false/.test(dest) || !/isInside\(realRoot, realDeep\)/.test(dest)) p.push(`${EXT}: safeBridgeDest() must reject symlinked components and check realpath containment`);
  const apply = fnBody(ext, /export function applyBridge\(/);
  if (!/!safeBridgeDest\(op\.root, op\.dest\)/.test(apply)) p.push(`${EXT}: applyBridge() must re-check safeBridgeDest() right before writing a skill`);
  if (!/!safeBridgeDest\(info\.skillsDir, dest\)/.test(fnBody(ext, /export function planBridge\(/))) p.push(`${EXT}: planBridge() must skip unsafe skill destinations`);
  if (!/folderTag\(s\.folder\)/.test(fnBody(ext, /export function discoverSkills\(/))) p.push(`${EXT}: discoverSkills() must disambiguate colliding skill ids (\`a.b\` vs \`a-b\`)`);
  const si = idx.indexOf('p === "/api/cli-plugins/share"');
  const share = si < 0 ? "" : blockAfter(idx, si);
  if (!/matches\.length > 1/.test(share) || /discoverSkills\(extOpts\(\)\)\.find\(/.test(share)) p.push(`${IDX}: POST /api/cli-plugins/share must resolve exactly ONE matching skill record (409 when ambiguous)`);
  return [verdict("skill_files:symlink-safe-unique-skills", p)];
}
