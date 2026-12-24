// Mechanism: Workers / Hive Studio / Settings - v2.8.4 local image generator, its bee token, the Nano Banana cooldown and the
// full-window image click (docs/DESIGN_RULES.md WRK-25, WRK-26, HST-12, SET-07). Reads source text only: nothing is started.
import { blockAfter, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "local_image",
  mechanism: "Workers",
  rules: ["local_image:one-gpu-broker", "local_image:bee-token-isolated", "local_image:nano-banana-evidence", "local_image:image-click-lightbox"],
};

const LI = "server/local_image.mjs"; const RUN = "server/runners.mjs"; const IDX = "server/index.mjs"; const ORCH = "server/orchestrator.mjs";
const CD = "server/tool_cooldowns.mjs"; const STORE = "server/state_store.mjs"; const LINK = "web/link_click.js"; const APP = "web/app.js"; const WIZ = "server/project_wizard.mjs";
const fn = (src, head) => { const i = src.indexOf(head); return i < 0 ? "" : blockAfter(src, i + head.length - 1); };

export async function run(ctx) {
  const src = (p) => stripJsComments(ctx.text(p) || "");
  const li = src(LI); const rn = src(RUN); const idx = src(IDX); const orch = src(ORCH); const cd = src(CD); const store = src(STORE); const link = src(LINK); const app = src(APP);

  // ---- WRK-25: one validated program, one picture at a time, always killable
  const one = []; const need = (ok, msg) => { if (!ok) one.push(msg); };
  need(/export const SD_CLI_BASENAMES = Object\.freeze\(\["sd-cli\.exe", "sd\.exe", "sd-cli"\]\);/.test(li), `${LI}: only sd-cli.exe, sd.exe and sd-cli may be started (never a batch file, never the server)`);
  const spawns = li.match(/\bspawn\w*\(/g) || [];
  need(spawns.length === 1 && /spawnHidden\(file, args, \{ cwd, env, reapTree: true,/.test(li) && !/execFile|execHidden|node:child_process/.test(li), `${LI}: sd-cli starts through exactly one spawnHidden(..., { reapTree: true })`);
  need(/while \(!active && queue\.length\) \{\s*const job = queue\.shift\(\);\s*const no = barred\(\);\s*if \(no\) \{ settle\(job, no\); changed\(\); continue; \}\s*active = job;/.test(li) && /\.finally\(\(\) => release\(job\)\)/.test(li) && /while \(!done && !\(await kill\(\)\)\)/.test(li), `${LI}: one picture at a time, and the GPU is only free once the old process is really gone`);
  const clean = fn(li, "export function cleanPrompt(raw) {");
  need(/^\{\s*if \(typeof raw !== "string"\) throw httpError\(400,[^\n]*\n\s*if \(raw\.length > PROMPT_RAW_MAX_CHARS\) throw httpError\(413,/.test(clean) && clean.includes('for (let i = 0; i < CLEAN_PASSES && ORDER_RE.test(s); i++) s = s.replace(/<\\s*[\\w-]+\\s*:[^<>]*>/g, " ");') && clean.includes('if (ORDER_RE.test(s)) s = s.replace(/</g, " ");') && clean.includes('return s.startsWith("-") ? ` ${s}` : s;'), `${LI}: cleanPrompt() must refuse a huge text first, take out <lora:...> / <image:...> file orders in a bounded number of passes and protect a leading "-"`);
  need(/const text = cleanPrompt\(prompt\);/.test(li) && /"-p", text,/.test(li) && /"--disable-image-metadata"/.test(li), `${LI}: buildSdArgs() passes only the cleaned prompt`);
  need(/if \(!insideDir\(real, root\) \|\| canon\(real\) === canon\(root\)\) return/.test(li) && /realpathSync\.native/.test(li) && /if \(inBlocked\(root\) \|\| inBlocked\(dir\)\) return no\(/.test(li) && /if \(\/\^\[\\\\\/\]\{2\}\/\.test\(p\)\) return "network and device paths/.test(li), `${LI}: every file of the install is resolved inside it, outside bee-writable folders and never on a network path`);
  need(/const hostDetect = allowHostDetect === true && !underTests\(\);/.test(li) && /if \(!spawnImpl && underTests\(\)\) return/.test(li) && /const underTests = \(\) => Boolean\(process\.env\.NODE_TEST_CONTEXT\);/.test(li), `${LI}: under tests no host folder is looked at and nothing real is started`);
  need(/if \(p === "end_now"\) return/.test(li) && /if \(p === "wind_down"\) return/.test(li), `${LI}: END NOW and WIND DOWN refuse new pictures`);
  need(/if \(v\.ok && c\.source === UNCONFIRMED\) \{ found = \{ ok: false,/.test(li) && /add\(`\$\{d\}:\\\\\$\{sub\}`, UNCONFIRMED\)/.test(li), `${LI}: an install that was only found on a drive is offered, never used, until the user saves it`);
  need(/const no = barred\(\); if \(no\) return no;\s*const res = await execute\(/.test(li), `${LI}: the protocol and the Settings switch are asked once more right before the program starts`);
  need(/if \(g\?\.ok === true\) return null;/.test(li) && /catch \{\s*\}\s*return \{ code: "hardware_unavailable",/.test(li), `${LI}: a hardware guard that throws or gives no clear answer starts nothing`);
  need(/getProtocol: \(\) => \(endingNow \? "end_now" : store\.getProtocol\(\)\)/.test(idx) && /const endNow = async \(reason = ""\) => \{ endingNow\+\+; try \{ return await endEverything\(reason\); \} finally \{ endingNow--; \} \};/.test(idx), `${IDX}: while END NOW still runs, no picture is admitted`);
  const wiz = src(WIZ); const caps = src("server/capabilities.mjs");
  need(/const order = wanted \? \[wanted\] : b\.hasFree \? b\.order\.filter\(\(id\) => !isPaid\(id\)\) : b\.order\.slice\(0, 1\);/.test(wiz) && /if \(lost && !resting\) return \{ action: "pick",/.test(caps), `${WIZ} + server/capabilities.mjs: a paid image API never steps in for a free generator without the user's yes`);
  need((idx.match(/localImage\.cancelAll\("END NOW"\)/g) || []).length === 2 && /this\.localImage\?\.cancelAll\?\.\(reason\)/.test(orch), `${IDX} + ${ORCH}: every END NOW path must end the pictures`);
  need(/otherHeavy: \(workerId\) => \[\.\.\.orchestrator\.heavyWorkers\]\.filter\(\(id\) => id !== workerId\)/.test(idx), `${IDX}: a bee's own heavy slot must not block the picture it waits for`);
  need(/heavyActive\(\) \{ return this\.heavyWorkers\.size \+ \(Number\(this\.localImage\?\.running\?\.\(\)\) \|\| 0\); \}/.test(orch) && /if \(isLocal && localImage\.running && /.test(idx), `${ORCH} + ${IDX}: heavy bees and local models must see a running picture`);
  need(/if \(optionId === "local_image"\) \{/.test(idx) && idx.indexOf("if (optionId === \"local_image\") {") < idx.indexOf("await generateImageViaApi({"), `${IDX}: a local picture never reaches the paid image API`);
  for (const { rel, text } of [...ctx.list({ under: "server", ext: ".mjs" }), ...ctx.list({ under: "web", ext: ".js" })]) {
    const code = stripJsComments(text);
    if (/["'`][A-Za-z]:(?:\\\\|\/)(?:ArtificialIntelligence|LocalImageGen)/.test(code)) one.push(`${rel}: a personal drive path is hardcoded (use installCandidates())`);
    if (rel !== LI && /["'`\\/]sd-(?:cli|server)(?:\.exe)?["'`]/.test(code)) one.push(`${rel}: only ${LI} may name or start the sd-cli program`);
  }

  // ---- WRK-26: the bee token
  const tok = []; const t = (ok, msg) => { if (!ok) tok.push(msg); };
  t(/const image = ro \? \{ env: \{\}, revoke: \(\) => \{\} \} : mintRunImageEnv\(\{ workerId: imageWorkerId \}\);/.test(rn), `${RUN}: a read-only run never gets an image token`);
  t(rn.includes("if (/^HIVEMIND_IMAGE_[A-Z_]+$/.test(k) && typeof v === \"string\") env[k] = v;"), `${RUN}: only HIVEMIND_IMAGE_* reaches the bee's environment`);
  t((rn.match(/browser\.revoke\(\); image\.revoke\(\);/g) || []).length === 4 && (rn.match(/browser\.revoke\(\);/g) || []).length === 4, `${RUN}: the image token is revoked wherever the browser token is (finish and every failed start)`);
  t(/if \(token\) liveImageTokens\.add\(token\);/.test(rn) && /if \(token\) retireImageToken\(token\);/.test(rn) && !/liveImageTokens\.size/.test(rn) && (rn.match(/\.\.\.liveImageTokens, \.\.\.retiredImageTokens\]/g) || []).length === 2, `${RUN}: image tokens are secrets: scrubSecrets() and secretValues() must know every live one and the lately ended ones`);
  t(/\{ \.\.\.withoutImageEnv\(provider\.runner === "claude" \? claudeChildEnv\(process\.env\) : process\.env\), \.\.\.image\.env,/.test(rn), `${RUN}: a bee never inherits the image token of an outer bee`);
  const route = idx.slice(idx.indexOf("if (imageRec) {")); const at = (x) => { const i = route.indexOf(x); return i < 0 ? NaN : i; };
  t(at('res.on("close"') < at("await readBody(req, LOCAL_IMAGE_BODY_MAX)") && at("await readBody(req, LOCAL_IMAGE_BODY_MAX)") < at("if (localImage.authenticate(String(imageTok)) !== imageRec) return send(res, 401") && at("if (localImage.authenticate(String(imageTok)) !== imageRec)") < at("localImage.generateForToken("), `${IDX}: listen for a closed connection before the body is read, and check the token again after it`);
  t(/async function generateForToken\([^\n]*\{\s*if \(!isLive\(rec\)\) throw httpError\(401,/.test(li), `${LI}: a token that ended meanwhile starts nothing`);
  t(/const imageRec = imageTok !== undefined && m === "POST" && p === LOCAL_IMAGE_ROUTE \? localImage\.authenticate\(String\(imageTok\)\) : null;/.test(idx), `${IDX}: the token counts on POST ${"/api/tools/local-image"} only`);
  t(/if \(\(imageTok !== undefined && !imageRec\) \|\| \(p === LOCAL_IMAGE_ROUTE && !imageRec\)\) \{\s*return send\(res, 401,/.test(idx), `${IDX}: 401 for the token anywhere else, and for the route without a live token (the access token included)`);
  t(/for \(const job of \[\.\.\.queue, \.\.\.\(active \? \[active\] : \[\]\)\]\) if \(job\.rec === rec\) cancelJob\(/.test(li) && /crypto\.randomBytes\(32\)/.test(li), `${LI}: a 256-bit token, and revoking it ends the picture the bee waits for`);
  t(/const \{ prompt, references, width, height, steps, cfgScale, seed \} = isObj\(body\) \? body : \{\};/.test(li), `${LI}: a bee's request can only carry a prompt, picture bytes and numbers (never a server path)`);
  t(/if \(readOnly \|\| BROWSER_HINT_SKIP_RUNNERS\.has\(runner\) \|\| !localImage\?\.ready\?\.\(\)\) return "";/.test(orch), `${ORCH}: the hint is only for writable runs while the generator is ready`);

  // ---- HST-12: what counts as a Nano Banana cooldown
  const ev = []; const e = (ok, msg) => { if (!ok) ev.push(msg); };
  e(/if \(String\(providerId \|\| ""\) !== "gemini"\) return null;/.test(cd), `${CD}: only the Gemini seat has Nano Banana (never an API key)`);
  e(/if \(!res \|\| imageProduced \|\| res\.stopped \|\| res\.userStopped\) return null;/.test(cd) && /const answer = limitInProse\(res\.text\);/.test(cd) && /withoutCode\(text\)/.test(fn(cd, "function limitInProse(text) {")), `${CD}: a run that made a picture, was stopped, or only shows code is no evidence`);
  e(/imageLimit = imageRun && this\.noteImageRun\(/.test(orch) && (orch.match(/imageRun: /g) || []).length === 3 && (orch.match(/imageRun: item\.taskType === "image_gen"/g) || []).length === 2 && /imageRun: route\?\.capability === "image_gen"/.test(orch), `${ORCH}: only image tasks and routed image turns are judged`);
  e(/const restIfEmpty = \(res\) => \{ if \(imageLimit\) return res;/.test(orch) && /if \(!imageLimit\) this\.noteRunAccount\(/.test(orch), `${ORCH}: Nano Banana's limit must never rest Gemini's text quota`);
  e(/toolCooldowns\.isCooling\(\) && isImageToolLimit\(res\)/.test(idx), `${IDX}: only the image tool's own limit hides a run from Gemini's text quota`);
  e(/if \(!firstReport\(runId\)\) return null;\s*const works = cooling\(\) &&/.test(cd) && /\(works \? \{ resetsAt: 0, estimated: false, lastError: "" \} : \{\}\)/.test(cd), `${CD}: a picture counts once and ends the cooldown`);
  e(/if \(cooling\(\) && \(ms == null \|\| !nano\(\)\.estimated\)\) return null;/.test(cd), `${CD}: a repeated error must not push a known reset time back`);
  e(/store\.saveRows\(\{ kv: \["toolCooldowns"\] \}\)/.test(cd) && /timer\?\.unref\?\.\(\);/.test(cd), `${CD}: saved as one row, with one unref'd timer`);
  const norm = fn(cd, "export function normalizeToolCooldowns(raw) {");
  e(norm && !/busy|queueLength|status/.test(norm), `${CD}: "busy" is read live and never saved`);

  // ---- SET-07: a click on a picture fills the window
  const lb = []; const l = (ok, msg) => { if (!ok) lb.push(msg); };
  l(/export const LINK_CLICK_DEFAULTS = Object\.freeze\(\{[^}]*\bimage: "lightbox"/.test(link), `${LINK}: images open in the full-window viewer by default`);
  l(/if \(savedSettings\.linkClickLightboxV284 !== true\) \{\s*if \(saved && savedSettings\.linkClick\?\.image === "side_panel"\) this\.state\.settings\.linkClick = \{ \.\.\.savedSettings\.linkClick, image: "lightbox" \};/.test(store), `${STORE}: the old default is moved once, judged on the raw saved value`);
  l(/\n {4}this\.state\.settings\.linkClickLightboxV284 = true;/.test(store) && /\|\| linkClickMoved \|\|/.test(store), `${STORE}: the marker is stamped on every start (fresh installs too) and saved`);
  l(/\$\("#lightboxImg"\)\.addEventListener\("error", \(\) => \{[\s\S]{0,260}?closeLightbox\(\);\s*toast\(/.test(app), `${APP}: a picture that cannot load closes the viewer with a message`);

  return [
    verdict("local_image:one-gpu-broker", one, "one validated sd-cli, one picture at a time, always killable"),
    verdict("local_image:bee-token-isolated", tok, "short-lived token, one route, writable runs only, scrubbed"),
    verdict("local_image:nano-banana-evidence", ev, "only failed image runs on the Gemini seat count"),
    verdict("local_image:image-click-lightbox", lb, "pictures open full-window; the user's own choice stays"),
  ];
}
