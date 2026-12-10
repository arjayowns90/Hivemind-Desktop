import fs from "node:fs/promises";
import path from "node:path";

const ignored = new Set([".git", "node_modules", "target", "dist"]);

export async function projectFiles(project) {
  const root = await fs.realpath(project.path);
  const files = [];
  const dirs = [root];
  while (dirs.length && files.length < 400) {
    const dir = dirs.pop();
    const actual = await fs.realpath(dir);
    const relative = path.relative(root, actual);
    if (actual !== dir || relative.split(path.sep)[0] === ".." || path.isAbsolute(relative)) continue;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink() || ignored.has(entry.name.toLowerCase())) continue;
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(child);
      if (entry.isFile()) files.push(path.relative(root, child).split(path.sep).join("/"));
      if (files.length === 400) break;
    }
  }
  return files.sort();
}
