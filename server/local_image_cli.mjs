#!/usr/bin/env node
// v2.8.4 (WRK-25) Zero-dependency CLI that lets a bee make a picture on this PC's GPU through Hivemind's own local server.
//
//   PowerShell: & $env:HIVEMIND_IMAGE_NODE $env:HIVEMIND_IMAGE_CLI --prompt 'a red fox in snow' --output assets/fox.png
//   Bash:       "$HIVEMIND_IMAGE_NODE" "$HIVEMIND_IMAGE_CLI" --prompt 'a red fox in snow' --output assets/fox.png
//
//   --prompt <text> | --prompt-file <path> | (text on stdin)      --output <file.png>
//   --ref <picture> (repeatable, max 4)  --width N  --height N  --steps N  --cfg N  --seed N
//
// It runs with the bee's own file permissions: it reads the --ref files and writes --output itself, so the server never
// opens a path a bee named. It reads HIVEMIND_IMAGE_URL (loopback only) and HIVEMIND_IMAGE_TOKEN (a short-lived token of
// this run, accepted ONLY by POST /api/tools/local-image), prints { ok, output, bytes } and exits 0, or prints the error
// on stderr and exits 1. Pictures are made one at a time, so a call can wait behind others.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Longer than a full queue is not worth waiting for: the server answers each picture within 5 minutes of its start. */
export const CLI_TIMEOUT_MS = 45 * 60_000;
export const USAGE = "usage: local_image_cli --prompt <text> | --prompt-file <path> | (stdin)  --output <file.png>  [--ref <picture>]... [--width N] [--height N] [--steps N] [--cfg N] [--seed N]";
const URL_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})\/api\/tools\/local-image$/;
const validUrl = (url) => { const port = Number(URL_RE.exec(url)?.[1]); return port >= 1 && port <= 65535; };
const NUMBERS = { "--width": "width", "--height": "height", "--steps": "steps", "--cfg": "cfgScale", "--seed": "seed" };
const MAX_REFS = 4;
const REF_MAX_BYTES = 15 * 1024 * 1024;
const REFS_TOTAL_MAX_BYTES = 30 * 1024 * 1024;
/** The server's largest picture (40 MB) as base64, plus the numbers around it. */
const ANSWER_MAX_BYTES = 56 * 1024 * 1024;
/** A shell may leave stdin open without ever writing to it. */
const STDIN_FIRST_BYTE_MS = 3000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** argv (after the script path) -> { prompt, promptFile, output, refs, width?, ... }. Throws on bad usage. */
export function parseCliArgs(argv) {
  const out = { prompt: null, promptFile: null, output: null, refs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") throw new Error(USAGE);
    const v = argv[++i];
    if (v === undefined) throw new Error(`${a} needs a value\n${USAGE}`);
    if (a === "--prompt") out.prompt = v;
    else if (a === "--prompt-file") out.promptFile = v;
    else if (a === "--output" || a === "-o") out.output = v;
    else if (a === "--ref" || a === "-r") out.refs.push(v);
    else if (Object.hasOwn(NUMBERS, a)) { const n = Number(v); if (!v.trim() || !Number.isFinite(n)) throw new Error(`${a} needs a number`); out[NUMBERS[a]] = n; }
    else throw new Error(`unknown option '${a}'\n${USAGE}`);
  }
  if (!out.output) throw new Error(`--output is required\n${USAGE}`);
  if (!/\.png$/i.test(out.output)) throw new Error("--output must end in .png");
  if (out.refs.length > MAX_REFS) throw new Error(`at most ${MAX_REFS} --ref pictures`);
  return out;
}

/** POST JSON over plain node:http: fetch() gives up after 5 minutes without an answer, and a queued picture may take longer. */
export function postJson(url, headers, body, { timeoutMs = CLI_TIMEOUT_MS, maxBytes = ANSWER_MAX_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body), "utf8");
    let timer = null;
    const end = (fn) => (v) => { clearTimeout(timer); fn(v); };
    const req = http.request(url, { method: "POST", headers: { ...headers, "content-type": "application/json", "content-length": data.length } }, (res) => {
      const chunks = []; let size = 0; res.on("error", end(reject));
      res.on("data", (c) => { size += c.length; if (size > maxBytes) { chunks.length = 0; end(reject)(new Error("the answer was too large")); req.destroy(); } else chunks.push(c); });
      res.on("end", () => { let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { json = null; } end(resolve)({ status: res.statusCode, json }); });
    });
    // only now: http.request() itself may throw, and must not leave a timer that keeps the program alive
    timer = setTimeout(() => req.destroy(new Error("timed out waiting for the local image generator")), timeoutMs);
    req.on("error", end(reject));
    req.end(data);
  });
}

/** The picture appears under its name complete or not at all: written next to it, then renamed. */
function writePicture(output, png) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const tmp = `${output}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  try { fs.writeFileSync(tmp, png, { flag: "wx" }); fs.renameSync(tmp, output); } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch { /* the first error matters */ } throw e; }
}

/** Run one request. -> { ok: true, output, bytes, width, height }, or throws an Error with the server's message. */
export async function runCli(opts, { env = process.env, stdin = "", cwd = process.cwd(), post = postJson } = {}) {
  const url = String(env.HIVEMIND_IMAGE_URL || ""); const token = String(env.HIVEMIND_IMAGE_TOKEN || "");
  if (!validUrl(url)) throw new Error("HIVEMIND_IMAGE_URL is missing (run this from a Hivemind bee)");
  if (!token) throw new Error("HIVEMIND_IMAGE_TOKEN is missing (run this from a Hivemind bee)");
  const prompt = String(opts.prompt ?? (opts.promptFile ? fs.readFileSync(path.resolve(cwd, opts.promptFile), "utf8") : stdin)).replace(/^\uFEFF/, "").trim();
  if (!prompt) throw new Error(`a prompt is required\n${USAGE}`);
  let total = 0;
  const files = opts.refs.map((r) => { // every size first: nothing is read when they are too large together
    const file = path.resolve(cwd, r);
    let st; try { st = fs.statSync(file); } catch { throw new Error(`--ref ${r}: the file does not exist`); }
    if (!st.isFile()) throw new Error(`--ref ${r}: that is not a file`);
    if (st.size > REF_MAX_BYTES) throw new Error(`--ref ${r}: larger than 15 MB`);
    total += st.size; if (total > REFS_TOTAL_MAX_BYTES) throw new Error("the --ref pictures are larger than 30 MB together");
    return file;
  });
  const references = files.map((file) => ({ name: path.basename(file), base64: fs.readFileSync(file).toString("base64") }));
  const body = { prompt, references };
  for (const k of Object.values(NUMBERS)) if (opts[k] !== undefined) body[k] = opts[k];
  const { status, json } = await post(url, { "x-hivemind-local-image-token": token }, body);
  if (status !== 200 || json?.ok !== true) throw new Error(`${json?.error || `HTTP ${status}`}${json?.retryAfterSec ? ` (try again in ${json.retryAfterSec} s)` : ""}`);
  const png = Buffer.from(String(json.base64 || ""), "base64");
  if (!png.subarray(0, 8).equals(PNG_MAGIC)) throw new Error("the answer was not a PNG picture");
  const output = path.resolve(cwd, opts.output);
  writePicture(output, png);
  return { ok: true, output, bytes: png.length, width: json.width, height: json.height };
}

const readStdin = () => new Promise((resolve) => {
  const input = process.stdin;
  if (input.isTTY) { resolve(""); return; }
  let s = "";
  const silent = setTimeout(() => { input.destroy(); resolve(""); }, STDIN_FIRST_BYTE_MS);
  const done = () => { clearTimeout(silent); resolve(s); };
  input.setEncoding("utf8");
  input.on("data", (c) => { clearTimeout(silent); s = (s + c).slice(0, 64 * 1024); });
  input.on("end", done); input.on("error", done);
});

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  (async () => {
    try {
      const opts = parseCliArgs(process.argv.slice(2));
      const stdin = opts.prompt === null && opts.promptFile === null ? await readStdin() : "";
      process.stdout.write(`${JSON.stringify(await runCli(opts, { stdin }))}\n`);
    } catch (e) {
      process.stderr.write(`local_image_cli: ${e?.message || e}\n`);
      process.exitCode = 1;
    }
  })();
}
