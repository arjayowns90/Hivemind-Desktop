// Higgsfield over MCP (v2.11.0, docs/DESIGN_RULES.md MED-01 / MED-05). Only the user's click in the Media panel gets here.
//
// The service does not publish its tool names, so nothing is assumed: tools/list is read after the sign-in, a tool is only
// used when its name is on the short list below AND Hivemind can fill everything it requires. Otherwise the panel offers the
// website. Text from the service (tool descriptions, answers) is never shown to the Queen or a bee; only ids, states,
// numbers and checked https addresses leave this file.
import dns from "node:dns";
import https from "node:https";
import net from "node:net";

/** The one switch for the Higgsfield connection (sign-in card, higgsfield/* routes, the release check of the client file). */
export const HIGGSFIELD_CONNECT_ENABLED = true;
/** HIVEMIND_HIGGSFIELD_CONNECT=0 or =1 beats the constant for one start. */
export const higgsfieldConnectEnabled = (env = process.env) => { const v = String(env.HIVEMIND_HIGGSFIELD_CONNECT ?? "").trim(); return v ? !/^(?:0|false|off|no)$/i.test(v) : HIGGSFIELD_CONNECT_ENABLED; };
export const HIGGSFIELD_MCP_URL = "https://mcp.higgsfield.ai/mcp";
export const HIGGSFIELD_RESOURCE_METADATA = "https://mcp.higgsfield.ai/.well-known/oauth-protected-resource/mcp";
export const HIGGSFIELD_HOSTS = Object.freeze(["higgsfield.ai"]);
export const HIGGSFIELD_WEB = "https://higgsfield.ai/";
export const UPLOAD_MAX_BYTES = 20 * 1024 * 1024;
const err = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });

// ==== Which tools can be used ====
const NAME = Object.freeze({
  image: /^(?:higgsfield_)?(?:generate|create)_(?:an?_)?images?$/,
  video: /^(?:higgsfield_)?(?:generate|create)_(?:an?_)?videos?$/,
  status: /^(?:higgsfield_)?(?:(?:get|check)_(?:job|generation|request|task)(?:_(?:status|result|display))?|(?:job|generation|request|task)_(?:status|result))$/, // a bare "job" or "request" could just as well start one
  cost: /^(?:higgsfield_)?(?:(?:get|check|calculate)_)?(?:(?:estimate|preview)_(?:generation_)?(?:cost|price|credits)|(?:generation_)?(?:cost|price|credits)_(?:estimate|preview))$/,
  balance: /^(?:higgsfield_)?(?:(?:get|check|show)_)?(?:credits?_balance|balance|credits)$/,
  upload: /^(?:higgsfield_)?(?:media_)?upload(?:_(?:image|media|file|reference))?$/,
});
const slug = (n) => String(n || "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[-.\s]+/g, "_").toLowerCase();
const propsOf = (t) => (t?.inputSchema?.properties && typeof t.inputSchema.properties === "object" ? t.inputSchema.properties : {});
const needs = (t) => (Array.isArray(t?.inputSchema?.required) ? t.inputSchema.required : []);
/** An optional field is often written as anyOf [the real kind, null]: then the real kind is what counts. */
const plain = (p) => { const l = Array.isArray(p?.anyOf) ? p.anyOf.filter((x) => x?.type !== "null") : []; return l.length === 1 ? { ...p, ...l[0], anyOf: undefined } : p; };
const typeOf = (p0) => { const p = plain(p0); return Array.isArray(p?.type) ? p.type.find((x) => x !== "null") : p?.type; };
const first = (props, names) => names.find((n) => n in props) || null;
const F = Object.freeze({
  model: ["model", "model_id", "model_name"], aspect: ["aspect_ratio", "aspectRatio", "ratio"], duration: ["duration", "duration_seconds", "seconds"], negative: ["negative_prompt", "negativePrompt"],
  seed: ["seed"], start: ["start_image_id", "start_frame_id", "image_id", "reference_image_id", "media_id", "start_image", "input_image"], refs: ["reference_image_ids", "image_ids", "media_ids", "reference_images"],
  id: ["job_id", "generation_id", "request_id", "task_id", "id", "jobId"],
  data: ["data", "image_base64", "base64", "content", "data_base64"], mime: ["mime_type", "mimeType", "content_type"], file: ["filename", "file_name", "name"],
});
const enumOf = (p) => (Array.isArray(p?.enum) ? p.enum : Array.isArray(p?.anyOf) ? p.anyOf.flatMap((x) => (Array.isArray(x?.enum) ? x.enum : [])) : null);

/** Any setting that could make one click start (and pay for) more than one generation. */
const COUNT = /^(?:n|count|quantity|amount|batch|batches|variants?|variations?|samples?|copies)$|(?:^|_)(?:num|n|number_of|max)_(?:images?|videos?|outputs?|results?|samples?|generations?|variants?|variations?|copies|batches)$|(?:^|_)(?:images?|videos?|outputs?|results?|samples?|generations?|variants?|variations?|batch)_(?:count|size|number|quantity)$/;
const countProps = (props) => Object.keys(props).filter((k) => COUNT.test(slug(k)));
/** How this field says "exactly one", or undefined when it cannot. */
const oneOf = (p) => (fits(p, 1) ? 1 : enumOf(p)?.includes("1") ? "1" : undefined);
/** Can Hivemind promise exactly one result? Every such field must take a one, and none may hide inside another object. */
const onlyOne = (props) => countProps(props).every((k) => oneOf(props[k]) !== undefined)
  && !Object.values(props).some((p) => { const q = plain(p); return q?.properties && typeof q.properties === "object" && countProps(q.properties).length > 0; });

/** Everything needed to fill one generation tool, or null when it asks for something Hivemind does not know. */
function describeGenerate(tool, kind) {
  const p = propsOf(tool); if (typeOf(p.prompt) !== "string") return null;
  const f = { model: first(p, F.model), aspect: first(p, F.aspect), duration: first(p, F.duration), negative: first(p, F.negative), seed: first(p, F.seed), start: first(p, F.start), refs: first(p, F.refs) };
  if (!onlyOne(p)) return null; // it could make several at once
  const counts = countProps(p); const known = new Set(["prompt", ...counts, ...Object.values(f).filter(Boolean)]);
  if (needs(tool).some((n) => !known.has(n) && p[n]?.default === undefined)) return null;
  const models = f.model ? (enumOf(p[f.model]) || []).filter((x) => typeof x === "string" && /^[\w .:/+-]{1,80}$/.test(x)).slice(0, 100) : [];
  if (f.model && needs(tool).includes(f.model) && !models.length) return null; // it wants a model and does not say which exist
  return { name: tool.name, kind, fields: f, counts, required: needs(tool), props: p, models };
}
/** tools/list -> the tools Hivemind may use. Anything unexpected is simply not offered. */
export function pickTools(tools) {
  const list = (Array.isArray(tools) ? tools : []).filter((t) => typeof t?.name === "string" && /^[\w.-]{1,120}$/.test(t.name));
  const named = (k) => list.filter((t) => NAME[k].test(slug(t.name)));
  const gen = (k) => { for (const t of named(k)) { const d = describeGenerate(t, k); if (d) return d; } return null; };
  const status = named("status").map((t) => { const id = first(propsOf(t), F.id); return id && needs(t).every((n) => n === id) ? { name: t.name, id } : null; }).find(Boolean) || null;
  const balance = named("balance").find((t) => !needs(t).length);
  const upload = named("upload").map((t) => { const p = propsOf(t); const data = first(p, F.data); const mime = first(p, F.mime); const file = first(p, F.file); return data && typeOf(p[data]) === "string" && needs(t).every((n) => [data, mime, file].includes(n)) ? { name: t.name, data, mime, file } : null; }).find(Boolean) || null;
  const cost = named("cost").map((t) => ({ name: t.name, props: propsOf(t), required: needs(t) })).find((t) => "prompt" in t.props || F.model.some((m) => m in t.props)) || null;
  // Without a way to ask how a job is doing, a paid result could get lost: then nothing is offered.
  return { image: status ? gen("image") : null, video: status ? gen("video") : null, status, balance: balance ? { name: balance.name } : null, upload, cost };
}

const fits = (p0, v) => { const p = plain(p0); const e = enumOf(p); return e ? e.includes(v) : typeOf(p) === "string" ? typeof v === "string" : ["number", "integer"].includes(typeOf(p)) ? typeof v === "number" && !(v < p.minimum) && !(v > p.maximum) : false; };
/** The arguments of one generation. A setting the tool cannot take is an error the user sees, never a silent change. */
export function buildArgs(tool, { prompt, negative = "", model = "", aspect = "", durationSec = null, seed = null, uploaded = [] }) {
  const { fields: f, props: p } = tool; const a = { prompt };
  if (f.model) { if (model) { if (!tool.models.includes(model)) throw err(400, "choose one of the models this service lists", "bad_setting"); a[f.model] = model; } else if (tool.required.includes(f.model)) throw err(400, "choose a model first", "bad_setting"); }
  if (f.negative && negative) a[f.negative] = negative;
  if (aspect && f.aspect) { if (!fits(p[f.aspect], aspect)) throw err(400, `this service does not offer the format ${aspect}`, "bad_setting"); a[f.aspect] = aspect; }
  if (durationSec !== null && f.duration && tool.kind === "video") { const v = [durationSec, String(durationSec), `${durationSec}s`].find((x) => fits(p[f.duration], x)); if (v === undefined) throw err(400, `this service does not offer a length of ${durationSec} seconds`, "bad_setting"); a[f.duration] = v; }
  if (seed !== null && f.seed && fits(p[f.seed], seed)) a[f.seed] = seed;
  for (const k of tool.counts || []) { const one = oneOf(p[k]); if (one === undefined) throw err(400, "this service only makes several at once here; use the website", "bad_setting"); a[k] = one; }
  if (uploaded.length) { if (f.start) a[f.start] = uploaded[0]; else if (f.refs) a[f.refs] = uploaded; else throw err(400, "this service takes no reference picture here; use the website", "bad_setting"); }
  const open = tool.required.filter((n) => !(n in a) && p[n]?.default === undefined); if (open.length) throw err(400, "this service needs a setting Hivemind does not have; use the website", "bad_setting");
  return a;
}

/** The same request without the picture fields: a price question needs no picture, and an id only this PC knows would spoil it. */
export const priceArgs = (tool, args) => Object.fromEntries(Object.entries(args).filter(([k]) => k !== tool.fields.start && k !== tool.fields.refs));

// ==== Reading answers ====
/** The structured part of a tool answer, or JSON found in its text. Free text is dropped. */
export function answerData(result) {
  const out = []; if (result?.structuredContent && typeof result.structuredContent === "object") out.push(result.structuredContent);
  for (const c of Array.isArray(result?.content) ? result.content : []) if (c?.type === "text" && typeof c.text === "string") { const t = c.text.trim(); if (/^[[{]/.test(t)) { try { out.push(JSON.parse(t)); } catch { /* prose */ } } }
  return out;
}
function* walk(v, key = "", depth = 0) { if (depth > 8) return; yield [key, v]; if (Array.isArray(v)) for (const x of v.slice(0, 200)) yield* walk(x, key, depth + 1); else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) yield* walk(x, k, depth + 1); }
const ID = /^[\w-]{4,120}$/;
export function jobIdOf(result) { const all = answerData(result).flatMap((d) => [...walk(d)]); for (const n of F.id) { const hit = all.find(([k, v]) => k === n && (typeof v === "string" || typeof v === "number") && ID.test(String(v))); if (hit) return String(hit[1]); } return null; }
export function numberOf(result, names) { for (const [k, v] of answerData(result).flatMap((d) => [...walk(d)])) if (names.includes(slug(k)) && v !== null && v !== "" && typeof v !== "boolean" && Number.isFinite(Number(v))) return Number(v); return null; }
const DONE = /^(?:completed?|succeeded|success|done|finished|ready)$/i; const BAD = /^(?:failed|failure|error|cancell?ed|rejected|nsfw|expired|refunded)$/i; const BUSY = /^(?:queued|pending|in_queue|in_progress|processing|running|started|submitted|created|waiting)$/i;
const OUTPUT_KEYS = /^(?:url|raw|video_?url|image_?url|output_?url|result_?url|download_?url|output|outputs|results?|images?|videos?|urls)$/i;
/** { state: "running" | "done" | "failed" | "unknown", urls: [https…] } */
export function jobStateOf(result) {
  if (result?.isError) return { state: "unknown", urls: [] }; // the question failed, which says nothing about the job
  const all = answerData(result).flatMap((d) => [...walk(d)]);
  const word = all.find(([k, v]) => /^(?:status|state|job_?status)$/i.test(k) && typeof v === "string")?.[1] || "";
  const urls = [...new Set(all.filter(([k, v]) => OUTPUT_KEYS.test(k) && typeof v === "string" && /^https:\/\//i.test(v)).map(([, v]) => v))].slice(0, 20);
  return { state: BAD.test(word) ? "failed" : DONE.test(word) ? "done" : BUSY.test(word) ? "running" : "unknown", urls };
}

// ==== Fetching the finished file ====
const blocked = new net.BlockList();
for (const [a, n] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]]) blocked.addSubnet(a, n, "ipv4");
for (const [a, n] of [["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) blocked.addSubnet(a, n, "ipv6");
/** An address on the open internet: no home network, no this-PC, no reserved range (also not hidden inside IPv6). */
export function isPublicAddress(ip) {
  const fam = net.isIP(ip); if (!fam) return false;
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(ip);
  if (mapped) return isPublicAddress(mapped[1] || [parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255, parseInt(mapped[3], 16) >> 8, parseInt(mapped[3], 16) & 255].join("."));
  return !blocked.check(ip, fam === 6 ? "ipv6" : "ipv4");
}
/** The name is looked up once, checked, and exactly that address is used: it cannot change between check and connection. */
export const publicLookup = (lookup = dns.lookup) => (host, opts, cb) => lookup(host, { ...opts, all: true }, (e, list) => {
  if (e) return cb(e);
  if (!list.length || !list.every((x) => isPublicAddress(x.address))) return cb(Object.assign(new Error("not a public address"), { code: "EPRIVATE" }));
  return opts?.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
});
export function outputUrl(raw) {
  let u; try { u = new URL(String(raw)); } catch { throw err(502, "the service sent a bad file address", "bad_output"); }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443") || (net.isIP(u.hostname.replace(/^\[|\]$/g, "")) && !isPublicAddress(u.hostname.replace(/^\[|\]$/g, "")))) throw err(502, "the finished file is not at a safe public address", "bad_output");
  return u;
}
/** A stream of one finished file. No sign-in data is sent along; at most three redirects, each checked the same way. */
export function openOutput(raw, { signal = null, maxBytes, get = https.get, lookup = dns.lookup, hops = 3 } = {}) {
  return new Promise((resolve, reject) => {
    let u; try { u = outputUrl(raw); } catch (e) { return reject(e); }
    const req = get(u, { lookup: publicLookup(lookup), signal: signal || undefined, headers: { accept: "video/*,image/*" }, timeout: 30_000 }, (res) => {
      const s = res.statusCode;
      if ([301, 302, 303, 307, 308].includes(s) && res.headers.location) { res.resume(); if (hops <= 0) return reject(err(502, "the finished file moved too often", "bad_output")); let next; try { next = new URL(res.headers.location, u).href; } catch { return reject(err(502, "the service sent a bad file address", "bad_output")); } return resolve(openOutput(next, { signal, maxBytes, get, lookup, hops: hops - 1 })); }
      if (s !== 200) { res.resume(); return reject(err(502, `the finished file could not be fetched (HTTP ${s})`, "no_output")); }
      if (maxBytes && Number(res.headers["content-length"] || 0) > maxBytes) { res.destroy(); return reject(err(413, "the finished file is too large", "too_large")); }
      resolve(res);
    });
    req.on("timeout", () => req.destroy(err(502, "the finished file did not arrive in time", "no_output")));
    req.on("error", (e) => reject(e?.status ? e : e?.code === "EPRIVATE" ? err(502, "the finished file is not at a safe public address", "bad_output") : signal?.aborted ? err(499, "stopped", "stopped") : err(502, "the finished file could not be fetched", "no_output")));
  });
}

export function createHiggsfield({ client, open = openOutput } = {}) {
  let tools = null;
  async function capabilities({ fresh = false } = {}) { if (!tools || fresh) tools = pickTools(await client.listTools()); return tools; }
  const toolFor = async (kind) => { const t = (await capabilities())[kind]; if (!t) throw err(409, "Higgsfield does not offer this in a way Hivemind can use safely. Use the website instead.", "not_offered"); return t; };
  return {
    capabilities, toolFor,
    forget() { tools = null; client.reset(); },
    async balance() { const t = (await capabilities()).balance; if (!t) return null; return numberOf(await client.readTool(t.name, {}), ["balance", "credits", "credits_balance", "credit_balance", "available_credits", "remaining_credits", "total_credits"]); },
    /** What the service says a request costs. Only a separate, read-only price tool is ever asked; null = not known. */
    async quote(tool, args) {
      const c = (await capabilities()).cost; if (!c) return null;
      const a = Object.fromEntries(Object.entries(args).filter(([k]) => k in c.props)); if (c.required.some((n) => !(n in a))) return null;
      try { const r = await client.readTool(c.name, a); if (r?.isError) return null; const n = numberOf(r, ["cost", "credits", "price", "total_cost", "credits_cost", "estimated_credits", "estimated_cost", "total_credits"]); return n === null || n < 0 ? null : { credits: n, estimate: true }; } catch (e) { if (e?.code === "signed_out") throw e; return null; }
    },
    canUpload: async () => Boolean((await capabilities()).upload),
    /** One picture, as bytes without metadata. The service gets no path, no file name of the user and no public link. */
    async upload({ bytes, mime, id }, { guard = null } = {}) {
      const t = (await capabilities()).upload; if (!t) throw err(409, "Higgsfield offers no picture upload Hivemind can use. Use the website for shots with a start picture.", "no_upload");
      if (bytes.length > UPLOAD_MAX_BYTES) throw err(413, "this picture is too large to send", "too_large");
      const r = await client.callOnce(t.name, { [t.data]: bytes.toString("base64"), ...(t.mime ? { [t.mime]: mime } : {}), ...(t.file ? { [t.file]: `${id}.${mime.split("/")[1]}` } : {}) }, { guard });
      const all = r?.isError ? [] : answerData(r).flatMap((d) => [...walk(d)]); const hit = ["media_id", "image_id", "upload_id", "file_id", "asset_id", "id"].map((n) => all.find(([k, v]) => k === n && ID.test(String(v ?? "")))).find(Boolean);
      if (!hit) throw err(502, "Higgsfield did not take the picture", "refused"); return String(hit[1]);
    },
    /** The paid call. Sent once, and only when `guard` agrees at the last moment. -> { jobId } or an error with `sent`. */
    async submit(tool, args, { guard = null } = {}) {
      const r = await client.callOnce(tool.name, args, { guard });
      if (r?.isError) throw err(502, "Higgsfield refused this generation", "refused", { sent: true }); // it did arrive: whether it cost anything is for "Check status" / the website
      const id = jobIdOf(r); if (!id) throw err(502, "Higgsfield accepted the request but named no job", "no_job_id", { sent: true });
      return { jobId: id };
    },
    async status(jobId) { const t = (await capabilities()).status; if (!t) throw err(409, "Higgsfield offers no way to look up this job. Look on the website.", "not_offered"); return jobStateOf(await client.readTool(t.name, { [t.id]: jobId })); },
    download: (url, opts) => open(url, opts),
  };
}
