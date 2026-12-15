// v1.3.0 Project File Explorer (left sidebar "Files" sub-view):
//  - Pure tree builder (buildFileTree), filter (filterFilePaths) & file icon helper (fileIconFor)
//  - Interactive collapsible folder tree fed by GET /api/project/files?projectId=...
//  - Clicking a file opens it in #sidePreview (Code Viewer for text/code, Image Preview for images).

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg"]);

export function isImageFilePath(relPath) {
  const s = String(relPath || "").toLowerCase();
  const dot = s.lastIndexOf(".");
  return dot > 0 && IMAGE_EXTS.has(s.slice(dot));
}

export function fileIconFor(name) {
  const s = String(name || "").toLowerCase();
  const dot = s.lastIndexOf(".");
  const ext = dot > 0 ? s.slice(dot) : "";
  if (IMAGE_EXTS.has(ext)) return "🖼";
  if ([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"].includes(ext)) return "⬡";
  if ([".json", ".toml", ".yaml", ".yml"].includes(ext)) return "{}";
  if ([".md", ".txt", ".rst"].includes(ext)) return "≡";
  if ([".css", ".scss", ".html", ".xml", ".svg"].includes(ext)) return "◇";
  if ([".rs", ".py", ".go", ".c", ".cpp", ".h", ".cs", ".java"].includes(ext)) return "◈";
  if ([".sh", ".ps1", ".bat", ".cmd"].includes(ext)) return "›_";
  return "·";
}

/** Pure: filter flat project-relative paths by case-insensitive substring. */
export function filterFilePaths(files, query = "") {
  const list = Array.isArray(files) ? files.filter((f) => typeof f === "string" && f) : [];
  const q = String(query || "").trim().toLowerCase();
  return q ? list.filter((f) => f.toLowerCase().includes(q)) : list;
}

/**
 * Pure: convert a list of slash-separated relative paths into a sorted folder/file tree:
 *   { name: "", path: "", kind: "dir", children: [...] }
 * Directories sort before files at each level (case-insensitive alphabetical).
 */
export function buildFileTree(files = []) {
  const root = { name: "", path: "", kind: "dir", children: [] };
  const dirMap = new Map([["", root]]);
  for (const raw of Array.isArray(files) ? files : []) {
    if (typeof raw !== "string" || !raw) continue;
    const clean = raw.replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = clean.split("/").filter(Boolean);
    if (!parts.length) continue;
    let parent = root;
    let acc = "";
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      acc = acc ? `${acc}/${part}` : part;
      const isFile = i === parts.length - 1;
      if (isFile) {
        parent.children.push({ name: part, path: acc, kind: "file" });
      } else {
        let dir = dirMap.get(acc);
        if (!dir) {
          dir = { name: part, path: acc, kind: "dir", children: [] };
          dirMap.set(acc, dir);
          parent.children.push(dir);
        }
        parent = dir;
      }
    }
  }
  const sortNode = (node) => {
    if (!node.children) return;
    node.children.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
    for (const c of node.children) sortNode(c);
  };
  sortNode(root);
  return root;
}

/**
 * Mount the Project File Explorer inside `root`.
 * deps: { api, esc, getProject(), onOpenFile(relPath), toast }
 */
export function createFileExplorer(root, { api, esc, getProject = () => null, onOpenFile = () => {}, toast = () => {} } = {}) {
  root.innerHTML = `
    <div class="fe-bar">
      <input type="search" class="fe-q" data-fe-q placeholder="Filter files…" aria-label="Filter project files">
      <button type="button" class="btn ghost sm" data-fe-refresh aria-label="Refresh files" data-tip="Refresh project files">↻</button>
    </div>
    <ul class="fe-tree" data-fe-tree role="tree" aria-label="Project files"></ul>`;

  const qInput = root.querySelector("[data-fe-q]");
  const treeEl = root.querySelector("[data-fe-tree]");
  const refreshBtn = root.querySelector("[data-fe-refresh]");

  let projectId = null;
  let files = [];
  let query = "";
  let selectedPath = null;
  let loading = false;
  let loaded = false;
  let error = null;
  const openDirs = new Set();

  function render() {
    const pr = getProject();
    if (!pr?.id) {
      treeEl.innerHTML = `<li class="fe-empty">Select a project to browse its files.</li>`;
      return;
    }
    if (loading && !loaded) {
      treeEl.innerHTML = `<li class="fe-empty">Loading project files…</li>`;
      return;
    }
    if (error) {
      treeEl.innerHTML = `<li class="fe-empty">${esc(error)}</li>`;
      return;
    }
    const filtered = filterFilePaths(files, query);
    if (!filtered.length) {
      treeEl.innerHTML = `<li class="fe-empty">${files.length ? "No files match filter." : "No files found in project."}</li>`;
      return;
    }
    const tree = buildFileTree(filtered);
    const forceExpand = Boolean(query.trim());
    const rows = [];
    const walk = (node, depth) => {
      for (const child of node.children || []) {
        const pad = 6 + depth * 12;
        if (child.kind === "dir") {
          const isOpen = forceExpand || openDirs.has(child.path);
          rows.push(`<li class="fe-row fe-dir" role="treeitem" aria-expanded="${isOpen}" data-fe-dir="${esc(child.path)}" style="padding-left:${pad}px" title="${esc(child.path)}"><span class="fe-ico">${isOpen ? "▾" : "▸"}</span><span class="fe-name">${esc(child.name)}</span></li>`);
          if (isOpen) walk(child, depth + 1);
        } else {
          const on = child.path === selectedPath;
          rows.push(`<li class="fe-row fe-file${on ? " on" : ""}" role="treeitem" aria-selected="${on}" data-fe-file="${esc(child.path)}" style="padding-left:${pad}px" title="${esc(child.path)}"><span class="fe-ico">${fileIconFor(child.name)}</span><span class="fe-name">${esc(child.name)}</span></li>`);
        }
      }
    };
    walk(tree, 0);
    treeEl.innerHTML = rows.join("");
  }

  async function refresh({ force = false } = {}) {
    const pr = getProject();
    if (!pr?.id) {
      projectId = null; files = []; loaded = false; error = null;
      render();
      return;
    }
    if (pr.id !== projectId) {
      projectId = pr.id; files = []; loaded = false; error = null; selectedPath = null; openDirs.clear();
    } else if (loaded && !force) {
      render();
      return;
    }
    loading = true; error = null; render();
    const myId = pr.id;
    try {
      const r = await api(`/api/project/files?projectId=${encodeURIComponent(myId)}`);
      if (projectId !== myId) return;
      files = Array.isArray(r?.files) ? r.files : [];
      loaded = true;
      // Auto-expand top-level folders when there are only a few
      if (!openDirs.size) {
        const topDirs = [...new Set(files.map((f) => (f.includes("/") ? f.split("/")[0] : "")).filter(Boolean))];
        if (topDirs.length <= 3) for (const d of topDirs) openDirs.add(d);
      }
    } catch (e) {
      if (projectId !== myId) return;
      error = e?.message || "Could not load project files";
      toast(`Project files: ${error}`, { error: true });
    } finally {
      if (projectId === myId) { loading = false; render(); }
    }
  }

  qInput.addEventListener("input", () => { query = qInput.value; render(); });
  refreshBtn.addEventListener("click", () => refresh({ force: true }));
  treeEl.addEventListener("click", (e) => {
    const dir = e.target.closest("[data-fe-dir]");
    if (dir) {
      const p = dir.dataset.feDir;
      if (openDirs.has(p)) openDirs.delete(p); else openDirs.add(p);
      render();
      return;
    }
    const file = e.target.closest("[data-fe-file]");
    if (file) {
      selectedPath = file.dataset.feFile;
      render();
      onOpenFile(selectedPath);
    }
  });

  render();
  return {
    refresh,
    setSelected(p) { selectedPath = p || null; render(); },
    focusFilter() { qInput.focus(); qInput.select(); },
  };
}
