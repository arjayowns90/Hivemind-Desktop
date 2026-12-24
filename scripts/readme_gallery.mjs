// WRK-20: which README sections show a feature series, and which screenshots they hold. Pure text helpers shared by
// scripts/publish_release.mjs and tests/guards/gates.guard.mjs (a module of its own: the guard runner cannot import the
// publisher, because the publisher imports the guard runner).
// Command line: node scripts/readme_gallery.mjs --check --tag v2.8.0   (exit 0 = passes, 1 = problems, 2 = wrong usage)
import path from "node:path";
import { fileURLToPath } from "node:url";

const SHOT_RE = /docs\/screenshots\/[A-Za-z0-9._-]+\.(?:png|jpe?g|webp)/gi;

/** Every docs/screenshots/* image named in a Markdown text, once each. */
export const screenshotRefs = (text) => [...new Set([...String(text || "").matchAll(SHOT_RE)].map((m) => m[0]))];

/**
 * The sections whose heading (## or deeper) names `series` ("v2.7"; "v2.7.0" and "v2.7.1" name it too). A section ends
 * at the next heading of the same or a higher level. Headings in code fences and HTML comments do not count.
 */
export function seriesSections(readme, series) {
  const named = new RegExp(`\\b${series.replace(/\./g, "\\.")}(?:\\.\\d+)?\\b`, "i");
  const sections = []; let open = []; let fence = "";
  for (const line of String(readme || "").replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/)) {
    const mark = /^ {0,3}(```|~~~)/.exec(line)?.[1];
    if (mark && (!fence || fence === mark)) fence = fence ? "" : mark;
    const h = fence || mark ? null : /^ {0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      open = open.filter((s) => s.level < h[1].length);
      if (h[1].length >= 2 && named.test(h[2])) { const s = { level: h[1].length, lines: [] }; sections.push(s); open.push(s); }
    }
    for (const s of open) s.lines.push(line);
  }
  return sections.map((s) => s.lines.join("\n"));
}

/** True when a section of that series holds at least one screenshot for which exists(rel) is true. */
export const hasSeriesShowcase = (readme, series, exists) => seriesSections(readme, series).some((s) => screenshotRefs(s).some(exists));

// The same check a release runs, by hand. Imported lazily: publish_release.mjs imports this file.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const at = process.argv.indexOf("--tag"); const tag = at > 0 ? process.argv[at + 1] || "" : "";
  if (!process.argv.includes("--check") || !/^v\d+\.\d+\.\d+/.test(tag)) {
    console.error("Usage: node scripts/readme_gallery.mjs --check --tag vX.Y.Z"); process.exitCode = 2;
  } else {
    import("./publish_release.mjs").then(({ readmeGalleryPreflight }) => { // no top-level await: the two files import each other
      const r = readmeGalleryPreflight({ tag });
      console.log(r.ok ? `PASS: README.md has a ${tag.split(".").slice(0, 2).join(".")} section with a real screenshot, and every screenshot it names exists` : `FAIL: ${r.errors.join("\nFAIL: ")}`);
      if (!r.ok) process.exitCode = 1;
    });
  }
}
