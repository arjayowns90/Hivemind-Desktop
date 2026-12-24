// Small pure helpers shared by the server modules. A leaf module: no imports, no process, nothing runs on load.

export const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
export const arr = (v) => (Array.isArray(v) ? v : []);
