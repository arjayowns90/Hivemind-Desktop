// Small pure helpers shared by the web UI modules. A leaf module: no imports, no DOM, nothing runs on load.

export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const arr = (v) => (Array.isArray(v) ? v : []);
