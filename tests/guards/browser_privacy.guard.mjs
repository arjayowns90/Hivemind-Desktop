// Mechanism: Data & Isolation — Browser Import / Vault flat POST contract, origin-verified autofill,
// and fail-closed private browsing (docs/DESIGN_RULES.md BRW-01..02).
import { stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "browser_privacy",
  mechanism: "Data & Isolation",
  rules: ["browser_privacy:flat-post-and-origin-check", "browser_privacy:private-tabs-fail-closed"],
};

export async function run(ctx) {
  const out = [];

  // BRW-01: no double-wrapped `{ method: "POST", body: ... }` calls to api() in Browser Import / Vault + origin check
  const brw1 = [];
  for (const rel of ["web/browser_import_panel.js", "web/browser_panel.js"]) {
    const src = stripJsComments(ctx.text(rel) || "");
    if (!src) { brw1.push(`${rel}: missing`); continue; }
    if (/\bapi\(\s*["'`]\/api\/browser-data\/[^"'`]+["'`]\s*,\s*\{\s*method\s*:\s*["']POST["']\s*,\s*body\s*:/.test(src)) {
      brw1.push(`${rel}: must pass flat JSON payload to api() (never double-wrapped { method: "POST", body: ... })`);
    }
  }
  const bp = ctx.text("web/browser_panel.js") || "";
  if (!/tabs\.activeId !== targetTabId[\s\S]*curOrigin !== targetOrigin/.test(bp)) {
    brw1.push("web/browser_panel.js: autofillLoginById() must re-verify active tab id and origin after async secret reveal");
  }
  out.push(verdict("browser_privacy:flat-post-and-origin-check", brw1));

  // BRW-02: private tabs fail closed instead of falling back to shared persistent pictureLoad()
  const brw2 = [];
  if (!/if \(front\(\)\?\.private\)[\s\S]*return false;[\s\S]*return pictureLoad\(url\);/.test(bp)) {
    brw2.push("web/browser_panel.js: loadFront() must fail closed for private tabs before pictureLoad()");
  }
  out.push(verdict("browser_privacy:private-tabs-fail-closed", brw2));

  return out;
}
