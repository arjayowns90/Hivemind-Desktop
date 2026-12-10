import fsp from "node:fs/promises";
import path from "node:path";

const ignored = new Set([".git", "node_modules", "target", "dist"]);
/** v1.2.2: a subfolder that fails with one of these is skipped; the rest of the @ file list still loads. */
export const SKIPPABLE_DIR_ERRORS = Object.freeze(["EACCES", "EPERM", "EBUSY", "ENOENT", "ENOTDIR", "ELOOP"]);

/**
 * Up to 400 project-relative file paths for the composer's @ mention list (symlinks / junctions and ignored folders
 * are never followed). `fs` is injectable (tests simulate a locked subfolder); a failure on the project root itself
 * still throws.
 */
export async function projectFiles(project, { fs = fsp } = {}) {
  const root = await fs.realpath(project.path);
  const files = [];
  const dirs = [root];
  const skipped = [];
  while (dirs.length && files.length < 400) {
    const dir = dirs.pop();
    let actual; let entries;
    try {
      actual = await fs.realpath(dir);
      const relative = path.relative(root, actual);
      if (actual !== dir || relative.split(path.sep)[0] === ".." || path.isAbsolute(relative)) continue;
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (e) {
      if (dir === root || !SKIPPABLE_DIR_ERRORS.includes(e?.code)) throw e;
      skipped.push(path.relative(root, dir).split(path.sep).join("/"));
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink() || ignored.has(entry.name.toLowerCase())) continue;
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(child);
      if (entry.isFile()) files.push(path.relative(root, child).split(path.sep).join("/"));
      if (files.length === 400) break;
    }
  }
  const out = files.sort();
  Object.defineProperty(out, "skipped", { value: skipped, enumerable: false });
  return out;
}
