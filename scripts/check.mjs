// Syntax-check every server / test / script module (.mjs) and every web UI module (web/**/*.js) with `node --check`.
// package.json has "type": "module", so web/*.js files are checked as ES modules.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = [];
const walk = (dir, exts) => {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) walk(rel, exts);
    else if (exts.some((x) => e.name.endsWith(x))) files.push(rel);
  }
};
for (const dir of ["server", "tests", "scripts"]) walk(dir, [".mjs", ".js"]);
walk("web", [".js", ".mjs"]);

let bad = 0;
for (const rel of files) {
  try { execFileSync(process.execPath, ["--check", path.join(root, rel)], { stdio: "pipe" }); console.log(`ok   ${rel.replace(/\\/g, "/")}`); }
  catch (e) { bad++; console.log(`FAIL ${rel.replace(/\\/g, "/")}\n${e.stderr}`); }
}
console.log(`\n${files.length - bad}/${files.length} files OK${bad ? `, ${bad} FAILED` : ""}`);
process.exit(bad ? 1 : 0);
