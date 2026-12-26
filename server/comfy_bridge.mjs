// ComfyUI bridge (v2.11.0, docs/DESIGN_RULES.md MED-07). Talks to a ComfyUI the user already started, on this PC only.
//  - Loopback address only. Nothing is contacted before the user's click, nothing is started or downloaded.
//  - It only ever stops the job it submitted itself, and only empties ComfyUI's memory while ComfyUI is idle.
//  - Hivemind cannot stop a job somebody starts on ComfyUI's own page afterwards; the UI says so.
import { isLoopbackHost } from "./state_store.mjs";

export const COMFY_DEFAULT_URL = "http://127.0.0.1:8188";
export const WORKFLOW_MAX_BYTES = 1024 * 1024;
const JSON_MAX = 32 * 1024 * 1024;
const OUTPUT_MAX = 4096 * 1024 * 1024;
const NODE_ID = /^[\w:.-]{1,60}$/;
const PROMPT_ID = /^[\w-]{8,80}$/;
export const CUSTOM_NODE_WARNING = "This workflow uses custom nodes. Custom nodes are other people's programs and run with your rights on this PC. Only continue if you trust where they came from.";
export const AMD_NOTICE = "AMD card: ComfyUI on Windows runs slower here than on NVIDIA cards, and video workflows may be slow or run out of memory with 16 GB.";
export const EXPERIMENTAL_VIDEO_NOTICE = "Experimental: this workflow makes video. It has not been proven on this PC and may be slow or fail.";
const err = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

/** "http://127.0.0.1:8188" from what the user typed; anything that is not this PC is refused. */
export function normalizeComfyUrl(raw) {
  let u; try { u = new URL(/^[a-z]+:\/\//i.test(String(raw || "")) ? String(raw).trim() : `http://${String(raw || "").trim()}`); } catch { throw err(400, "enter an address like 127.0.0.1:8188", "bad_address"); }
  if (u.protocol !== "http:" || u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) throw err(400, "enter only the address and port, like 127.0.0.1:8188", "bad_address");
  if (!isLoopbackHost(u.hostname) || u.hostname.endsWith(".localhost") || u.hostname === "0.0.0.0") throw err(400, "only a ComfyUI on this PC can be used (127.0.0.1 or localhost)", "not_loopback");
  return u.origin;
}

/** The real card ComfyUI reports. PyTorch calls an AMD card "cuda" too, so that word is never repeated for one. */
export function describeDevice(stats) {
  const d = Array.isArray(stats?.devices) ? stats.devices[0] : null;
  if (!d) return { name: "No graphics card reported", vendor: "unknown", vramGb: null, notice: "" };
  const name = String(d.name || d.type || "").replace(/^(?:cuda|rocm|privateuseone|directml|xpu|mps)(?::\d+)?\s*:?\s*/i, "").replace(/\s*:\s*(?:native|cudaMallocAsync)\s*$/i, "").trim().slice(0, 120);
  const vendor = /amd|radeon|instinct/i.test(name) ? "AMD" : /nvidia|geforce|quadro|tesla|\brtx\b|\bgtx\b/i.test(name) ? "NVIDIA" : /intel|arc/i.test(name) ? "Intel" : d.type === "cpu" ? "CPU" : "unknown";
  const vram = Number(d.vram_total);
  return { name: name || "Unknown graphics card", vendor, vramGb: Number.isFinite(vram) && vram > 0 ? Math.round(vram / 1024 ** 3 * 10) / 10 : null, notice: vendor === "AMD" ? AMD_NOTICE : "" };
}

// ==== Workflows ====
/** The one built-in template: a plain text-to-picture graph of ComfyUI's own nodes. The model is one the user already has. */
export const STARTER_IMAGE = Object.freeze({
  id: "starter_image", name: "Starter picture", kind: "image",
  graph: {
    1: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "{{checkpoint}}" } },
    2: { class_type: "CLIPTextEncode", inputs: { text: "{{prompt}}", clip: ["1", 1] } },
    3: { class_type: "CLIPTextEncode", inputs: { text: "{{negative}}", clip: ["1", 1] } },
    4: { class_type: "EmptyLatentImage", inputs: { width: "{{width}}", height: "{{height}}", batch_size: 1 } },
    5: { class_type: "KSampler", inputs: { seed: "{{seed}}", steps: 24, cfg: 6.5, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["1", 0], positive: ["2", 0], negative: ["3", 0], latent_image: ["4", 0] } },
    6: { class_type: "VAEDecode", inputs: { samples: ["5", 0], vae: ["1", 2] } },
    7: { class_type: "SaveImage", inputs: { filename_prefix: "hivemind", images: ["6", 0] } },
  },
});
const SLOT = /\{\{(prompt|negative|seed|width|height|frames|start_frame|checkpoint)\}\}/g;
const VIDEO_NODE = /video|webm|animated|svd|wan|hunyuan|ltx|mochi|cogvideo/i;

/** A saved "API format" workflow, checked. Nothing in it is run here. */
export function parseWorkflow(text) {
  const raw = typeof text === "string" ? text : JSON.stringify(text ?? null);
  if (Buffer.byteLength(raw, "utf8") > WORKFLOW_MAX_BYTES) throw err(413, "this workflow file is too large", "too_large");
  let j; try { j = JSON.parse(raw); } catch { throw err(400, "this is not a JSON file", "bad_workflow"); }
  if (j && typeof j === "object" && j.prompt && typeof j.prompt === "object" && !j.class_type) j = j.prompt;
  if (Array.isArray(j?.nodes)) throw err(400, "this is ComfyUI's normal save format; in ComfyUI use \"Export (API)\" and import that file", "ui_format");
  const entries = j && typeof j === "object" && !Array.isArray(j) ? Object.entries(j) : [];
  if (!entries.length || entries.length > 500) throw err(400, "this file holds no ComfyUI API workflow", "bad_workflow");
  const graph = {}; const slots = new Set();
  for (const [id, n] of entries) {
    if (!NODE_ID.test(id) || typeof n?.class_type !== "string" || !n.class_type || n.class_type.length > 200 || !n.inputs || typeof n.inputs !== "object" || Array.isArray(n.inputs)) throw err(400, "this file holds no ComfyUI API workflow", "bad_workflow");
    graph[id] = { class_type: n.class_type, inputs: n.inputs };
    for (const m of JSON.stringify(n.inputs).matchAll(SLOT)) slots.add(m[1]);
  }
  if (!slots.has("prompt")) throw err(400, "write {{prompt}} into the text box Hivemind should fill, then export the workflow again", "no_prompt_slot");
  const classes = [...new Set(Object.values(graph).map((n) => n.class_type))].sort();
  return { graph, classes, slots: [...slots].sort(), kind: classes.some((c) => VIDEO_NODE.test(c)) ? "video" : "image" };
}

/** Can this ComfyUI run it? -> { ok, missing: [node types], custom: [node types from custom_nodes] } */
export function checkNodes(classes, objectInfo) {
  const info = objectInfo && typeof objectInfo === "object" ? objectInfo : {};
  const has = (c) => Object.prototype.hasOwnProperty.call(info, c);
  const missing = classes.filter((c) => !has(c));
  return { ok: missing.length === 0, missing, custom: classes.filter((c) => has(c) && /^custom_nodes\b/.test(String(info[c]?.python_module || ""))) };
}
export const checkpointsOf = (info) => { const l = info?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0]; return Array.isArray(l) ? l.filter((x) => typeof x === "string").slice(0, 500) : []; };

/** Put values into the {{slots}}. A slot that is the whole value keeps its type; text can never add nodes or links. */
export function fillWorkflow(graph, values) {
  const walk = (v) => {
    if (typeof v === "string") {
      const whole = /^\{\{(\w+)\}\}$/.exec(v);
      if (whole && Object.hasOwn(values, whole[1])) return values[whole[1]];
      return v.replace(SLOT, (m, k) => (Object.hasOwn(values, k) ? String(values[k]) : m));
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const open = [...JSON.stringify(graph).matchAll(SLOT)].map((m) => m[1]).filter((k) => !Object.hasOwn(values, k)); // asked of the workflow, not of the filled-in text
  if (open.length) throw err(400, `this workflow needs ${[...new Set(open)].join(", ").replace(/_/g, " ")}`, "missing_value");
  return Object.fromEntries(Object.entries(graph).map(([id, n]) => [id, { class_type: n.class_type, inputs: walk(n.inputs) }]));
}

/** Where ComfyUI says a file is: a plain file name in a folder below its own output folder, never a way out of it. */
export function safeComfyFile(file) {
  const name = file?.filename ?? file?.name; const sub = String(file?.subfolder ?? "");
  const part = (x) => typeof x === "string" && x.length > 0 && x.length <= 255 && x !== "." && x !== ".." && !/[\\/:\0]/.test(x);
  if (!part(name) || (sub && !sub.split(/[\\/]/).every(part))) throw err(502, "ComfyUI named a file outside its own folder, so it was not taken over", "bad_output");
  return { filename: name, subfolder: sub, type: ["output", "temp"].includes(file.type) ? file.type : "output" };
}

// ==== The connection ====
export function createComfyBridge({ getUrl, fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = 10_000, outputMax = OUTPUT_MAX } = {}) {
  const base = () => normalizeComfyUrl(getUrl() || COMFY_DEFAULT_URL);
  async function call(pathName, { method = "GET", body, form = null, ms = timeoutMs, signal = null } = {}) {
    let r;
    try {
      r = await fetchImpl(`${base()}${pathName}`, { method, redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms), ...(form ? { body: form } : body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    } catch (e) { if (signal?.aborted) throw err(499, "stopped", "stopped"); if (e?.status) throw e; throw err(502, "ComfyUI does not answer. Start it yourself, then check again.", "unreachable"); }
    return r;
  }
  async function json(pathName, opts) {
    const r = await call(pathName, opts); const text = await r.text().catch(() => { if (opts?.signal?.aborted) throw err(499, "stopped", "stopped"); throw err(502, "ComfyUI does not answer.", "unreachable"); });
    if (text.length > JSON_MAX) throw err(502, "ComfyUI sent an answer that is too large", "bad_answer");
    let j = null; try { j = text ? JSON.parse(text) : {}; } catch { j = null; }
    if (!r.ok) throw err(502, `ComfyUI refused this${j?.error?.message ? `: ${String(j.error.message).slice(0, 200)}` : ` (HTTP ${r.status})`}`, "refused");
    if (j === null) throw err(502, "that address did not answer like ComfyUI", "bad_answer");
    return j;
  }
  const idOf = (row) => (Array.isArray(row) ? String(row[1] ?? "") : "");
  async function queue(opts) { const q = await json("/queue", opts); if (!Array.isArray(q.queue_running) || !Array.isArray(q.queue_pending)) throw err(502, "that address did not answer like ComfyUI", "bad_answer"); return { running: q.queue_running.map(idOf), pending: q.queue_pending.map(idOf) }; }
  const busy = (q) => q.running.length + q.pending.length > 0;
  return {
    url: base,
    /** The user's "Check ComfyUI" click: what card, which models, is it busy. */
    async check({ signal = null } = {}) {
      const stats = await json("/system_stats", { signal }); if (!stats?.system && !stats?.devices) throw err(502, "that address did not answer like ComfyUI", "bad_answer");
      const info = await json("/object_info", { ms: 30_000, signal }); const q = await queue({ signal });
      return { device: describeDevice(stats), version: String(stats.system?.comfyui_version || "").slice(0, 40), checkpoints: checkpointsOf(info), objectInfo: info, busy: busy(q) };
    },
    objectInfo: ({ signal = null } = {}) => json("/object_info", { ms: 30_000, signal }),
    queue,
    async uploadImage({ bytes, mime, name }, { signal = null } = {}) {
      const form = new FormData(); form.append("image", new Blob([bytes], { type: mime }), name); form.append("overwrite", "true");
      const r = await json("/upload/image", { method: "POST", form, ms: 60_000, signal });
      if (typeof r.name !== "string" || !r.name) throw err(502, "ComfyUI did not take the picture", "refused");
      const f = safeComfyFile(r); return f.subfolder ? `${f.subfolder}/${f.filename}` : f.filename;
    },
    /**
     * Submit once, and only into an empty ComfyUI. Never sent a second time by itself. A stop that came before this moment
     * sends nothing; the request itself is not cut off, because then nobody would know the number of a job that may run.
     */
    async submit(graph, { signal = null } = {}) {
      if (busy(await queue({ signal }))) throw err(409, "ComfyUI is already working on something else. Wait until it is done.", "comfy_busy");
      if (signal?.aborted) throw err(499, "stopped", "stopped");
      const r = await json("/prompt", { method: "POST", body: { prompt: graph, client_id: "hivemind-desktop" }, ms: 30_000 }).catch((e) => { throw Object.assign(e, { posted: true }); }); // it may have arrived
      if (!PROMPT_ID.test(String(r.prompt_id || ""))) throw err(502, "ComfyUI did not accept the workflow", "refused");
      return String(r.prompt_id);
    },
    /** { state: "pending" | "running" | "done" | "failed" | "gone", outputs?, error? } */
    async poll(promptId, { signal = null } = {}) {
      const h = (await json(`/history/${encodeURIComponent(promptId)}`, { signal }))[promptId];
      if (h) {
        const files = Object.values(h.outputs || {}).flatMap((o) => Object.values(o || {})).flat().filter((f) => f && typeof f === "object" && typeof f.filename === "string");
        if (h.status?.status_str === "error") { const m = (h.status.messages || []).find((x) => x?.[0] === "execution_error")?.[1]; return { state: "failed", error: String(m?.exception_message || "the workflow failed in ComfyUI").split("\n")[0].slice(0, 300) }; }
        return { state: "done", outputs: files.filter((f) => f.type !== "temp").concat(files.filter((f) => f.type === "temp")) };
      }
      const q = await queue({ signal });
      return { state: q.running.includes(promptId) ? "running" : q.pending.includes(promptId) ? "pending" : "gone" };
    },
    /** Stop our own job: taken out of the line, or interrupted only while ComfyUI names it as the one that runs. */
    async cancel(promptId) {
      if (!PROMPT_ID.test(String(promptId || ""))) return false;
      const q = await queue({ ms: 4000 });
      if (q.pending.includes(promptId)) { await json("/queue", { method: "POST", body: { delete: [promptId] }, ms: 4000 }); return true; }
      if (q.running.includes(promptId)) { await call("/interrupt", { method: "POST", body: { prompt_id: promptId }, ms: 4000 }); return true; }
      return false;
    },
    /** The user's own button: empty ComfyUI's video memory. Refused while anything runs there. */
    async freeMemory() {
      if (busy(await queue())) throw err(409, "ComfyUI is working right now, so its memory stays as it is.", "comfy_busy");
      const r = await call("/free", { method: "POST", body: { unload_models: true, free_memory: true } });
      if (!r.ok) throw err(502, "this ComfyUI cannot empty its memory on request", "refused");
      return true;
    },
    /** One finished file as a stream, cut off at the size limit also when ComfyUI names no size (the library checks its bytes). */
    async output(file, { signal = null } = {}) {
      const q = new URLSearchParams(safeComfyFile(file));
      const r = await call(`/view?${q}`, { ms: 30 * 60_000, signal });
      if (!r.ok || !r.body) throw err(502, "ComfyUI did not hand over the finished file", "no_output");
      const large = () => err(413, `the finished file is larger than ${Math.round(outputMax / 1024 ** 3)} GB`, "too_large"); let bytes = 0;
      if (Number(r.headers.get("content-length") || 0) > outputMax) { void r.body.cancel().catch(() => {}); throw large(); }
      return r.body.pipeThrough(new TransformStream({ transform(c, out) { bytes += c.byteLength; if (bytes > outputMax) out.error(large()); else out.enqueue(c); } }));
    },
  };
}
