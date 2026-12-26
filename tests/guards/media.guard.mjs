// Mechanism: Media Studio — paid runs need one bound click, one job owns the GPU, sign-ins stay sealed, bees cannot spend
// (docs/DESIGN_RULES.md MED-01 … MED-08). Text checks only; behaviour lives in tests/v2110_media_*.test.mjs.
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

const RULE = Object.freeze({ spend: "media:paid-needs-bound-click", lease: "media:one-gpu-lease", oauth: "media:oauth-cimd-loopback", sealed: "media:tokens-sealed", bees: "media:bees-cannot-spend", assets: "media:assets-by-id-and-counted", local: "media:local-engines-bounded", panel: "media:lazy-inflow-handoff" });
export const guardMeta = { id: "media", mechanism: "Media Studio", rules: Object.values(RULE) };

const S = (n) => `server/${n}.mjs`; const DOC = "docs/oauth/higgsfield-client-metadata.json"; const PAGES = ".github/workflows/pages.yml"; const CSS = "web/styles.css"; const PANEL = "web/media_studio.js";
/** Every text stands in `src`, in this order. */
const inOrder = (src, ...parts) => { let at = -1; return parts.every((p) => { at = src.indexOf(p, at + 1); return at >= 0; }); };

export async function run(ctx) {
  const found = Object.fromEntries(Object.values(RULE).map((r) => [r, []])); const cache = new Map();
  const need = (rule, ok, message) => { if (!ok) found[rule].push(message); };
  /** A source file without its comments. A missing or empty one fails every rule: a check of nothing must never pass. */
  const src = (rel) => { if (!cache.has(rel)) { const s = stripJsComments(ctx.text(rel) || ""); cache.set(rel, s); if (s.trim().length < 200) for (const r of Object.values(RULE)) need(r, false, `${rel}: is missing or empty, so it cannot be checked`); } return cache.get(rel); };
  /** The braces of one function. When it is gone, renamed or a stub, the rule fails here instead of checking "". */
  const body = (rule, rel, s, head) => { const at = s.indexOf(head); const close = at < 0 ? -1 : matchParen(s, s.indexOf("(", at)); const b = close < 0 ? "" : blockAfter(s, close); need(rule, b.replace(/[\s{};]/g, "").length >= 40, `${rel}: "${head}" is missing or empty, so it cannot be checked`); return b; };
  const studio = src(S("media_studio")); const idx = src(S("index")); const oauth = src(S("mcp_oauth")); const mcp = src(S("mcp_http_client")); const higgs = src(S("provider_higgsfield")); const routes = src(S("media_routes")); const store = src(S("media_store"));

  // ---- MED-01: the only paid call stands behind the single-use approval, and it is sent once
  const gate = src(S("media_spend")); const submit = body(RULE.spend, S("media_studio"), studio, "async function submit(");
  need(RULE.spend, inOrder(submit, "gate.consume(approval, r.request)", "lib.runs.create(", "higgs.submit("), `${S("media_studio")}: submit() must use up the approval, save the run, and only then send`);
  need(RULE.spend, !/\bawait\b/.test(submit.slice(submit.indexOf("gate.consume("), submit.indexOf("lib.runs.create("))) && submit.includes("gate.consume("), `${S("media_studio")}: nothing may wait between using the approval and saving the run`);
  need(RULE.spend, (studio.match(/\bhiggs\.submit\(/g) || []).length === 1 && (higgs.match(/\bcallOnce\(/g) || []).length >= 1 && !/\bcallOnce\(/.test(studio), `${S("media_studio")}: exactly one place may send a paid request`);
  need(RULE.spend, inOrder(body(RULE.spend, S("media_spend"), gate, "consume(token, request)"), "approvals.delete(k)", "throw err(") && /randomBytes\(32\)/.test(gate) && !/\bfs\b|setItem|store\./.test(gate), `${S("media_spend")}: an approval is random, lives in memory and is gone after the first try`);
  for (const k of ["account", "projectId", "shotId", "shotRev", "provider", "model", "settings", "prompt", "refHashes", "quantity", "price"]) need(RULE.spend, new RegExp(`const BOUND = [^;]*"${k}"`).test(gate), `${S("media_spend")}: an approval must be bound to ${k}`);
  need(RULE.spend, /status: "unknown"/.test(submit) && !/\b(?:retry|again)\w*\(/i.test(submit) , "a paid request whose answer is missing becomes unknown and is never sent again");
  const once = (/^\s*callOnce: [^\n]*/m.exec(mcp) || [""])[0]; need(RULE.spend, once.includes('callOnce: (name, args, opts) => request("tools/call"') && !/\bread\(/.test(once), `${S("mcp_http_client")}: callOnce() must send through request() once; read() would send again`);
  const sendOnce = body(RULE.spend, S("mcp_http_client"), mcp, "async function request("); need(RULE.spend, inOrder(sendOnce, "guard?.()", "sent: false", "await post(") && !/\bfor \(|\bwhile \(/.test(sendOnce) && (sendOnce.match(/sent: false/g) || []).length === 1, `${S("mcp_http_client")}: only a request that never left counts as not sent, and the last look stands right before the send`);
  need(RULE.spend, /higgs\.submit\(r\.tool, args, \{ guard \}\)/.test(submit) && /e\?\.sent === false \? unsent\(e\) : end\(\{ status: "unknown"/.test(submit) && /oauth\.signInId\(\) !== who/.test(submit), `${S("media_studio")}: a request that left is unknown, and it belongs to one sign-in`);
  need(RULE.spend, /typeof session !== "function"/.test(gate) && /createSpendGate\(\{ now, session: /.test(studio) && /sessionToken: token \|\| ""/.test(idx), `${S("media_spend")}: an approval belongs to the session of this start`);
  need(RULE.spend, /unknownOpen\(r\.price\)/.test(submit) && /quantity !== 1/.test(gate), "one run at a time while a cost is unknown, never a batch");
  need(RULE.spend, !/\bfree\b|\bunlimited\b/i.test((/export function priceState\([\s\S]*?\n\}/.exec(gate) || [""])[0]) && /Uses credits via MCP/.test(gate), `${S("media_spend")}: the price text says "Uses credits via MCP", never free or unlimited`);

  // ---- MED-02: one lease, seen by every GPU user, whatever the "one heavy task" switch says
  const lease = src(S("gpu_lease")); const acquire = body(RULE.lease, S("gpu_lease"), lease, "async function acquire(");
  need(RULE.lease, inOrder(acquire, "o.heavyActive() !== 0", "o.heavyWorkers.add(id)", "await checkHardware(", "othersActive(id) > 0", 'state: "held"'), `${S("gpu_lease")}: acquire() must look, reserve, check the hardware, look again, then hold`);
  need(RULE.lease, !/\bawait\b/.test(acquire.slice(acquire.indexOf("o.heavyActive()"), acquire.indexOf("o.heavyWorkers.add(id)"))), `${S("gpu_lease")}: nothing may wait between the look and the reservation`);
  need(RULE.lease, /checkHardware: \(o\) => pictureCheck\(media\.lease,/.test(idx), `${S("index")}: the local picture generator must ask the lease first`);
  need(RULE.lease, (idx.match(/leaseGuard\(media\.lease, \{ isLocal, isGpu \}\)/g) || []).length >= 2 && !/singleHeavyTask/.test(lease), `${S("index")}: checkGuards must ask the lease before and after its own check`);
  need(RULE.lease, /stopAll: \(reason\) => \{ const own = media\.stopAll\(reason\)/.test(idx) && /hive\.activeCount\(\) \+ media\.activeCount\(\)/.test(idx), `${S("index")}: END NOW, updates and shutdown must see and stop media jobs`);
  need(RULE.lease, /getProtocol: \(\) => \(endingNow > 0 \? "end_now" : store\.getProtocol\(\)\), emit:/.test(idx), `${S("index")}: while END NOW still runs, no media job starts`);
  const comfyRun = body(RULE.lease, S("media_studio"), studio, "async function startComfy("); const onBooks = comfyRun.indexOf("job = mine;");
  need(RULE.lease, inOrder(comfyRun, "lease.acquire({ label:", "if (!got.ok) throw", "lib.runs.create(", "driveComfy("), `${S("media_studio")}: a ComfyUI job must hold the lease`);
  need(RULE.lease, onBooks > 0 && !/\bawait\b/.test(comfyRun.slice(0, onBooks)), `${S("media_studio")}: a ComfyUI job is on the books before its first wait, so END NOW reaches its preparation`);

  // ---- MED-03: public client document, five fixed loopback ports, PKCE, no redirects, no registration
  const ports = (/CALLBACK_PORTS = Object\.freeze\(\[([\d, ]+)\]\)/.exec(oauth)?.[1] || "").split(",").map(Number); let doc = null; try { doc = JSON.parse(ctx.text(DOC) || ""); } catch { doc = null; }
  need(RULE.oauth, ports.length === 5 && doc && JSON.stringify(doc.redirect_uris) === JSON.stringify(ports.map((p) => `http://127.0.0.1:${p}/callback`)), `${DOC}: must list exactly the callback ports of ${S("mcp_oauth")}`);
  const repo = /DEFAULT_REPO = "([\w.-]+)\/([\w.-]+)"/.exec(src(S("updater"))); need(RULE.oauth, repo && doc?.client_id === `https://${repo[1].toLowerCase()}.github.io/${repo[2]}/oauth/higgsfield-client-metadata.json`, `${DOC}: client_id must be its own public address`);
  need(RULE.oauth, doc?.token_endpoint_auth_method === "none" && JSON.stringify(doc?.grant_types) === '["authorization_code","refresh_token"]' && JSON.stringify(doc?.response_types) === '["code"]' && !doc?.client_secret, `${DOC}: a public client with code and refresh only`);
  for (const [rel, s] of [[S("mcp_oauth"), oauth], [S("mcp_http_client"), mcp], [S("provider_higgsfield"), higgs]]) { need(RULE.oauth, !/registration_endpoint|dynamic.?client/i.test(s), `${rel}: no client registration`); need(RULE.oauth, !/redirect: "follow"/.test(s) && /redirect: "manual"/.test(s) || rel === S("provider_higgsfield") && !/redirect: "follow"/.test(s), `${rel}: redirects are never followed`); }
  need(RULE.oauth, /host: "127\.0\.0\.1", exclusive: true/.test(oauth) && /code_challenge_method: "S256"/.test(oauth) && /timingSafeEqual/.test(oauth) && /state = b64u\(crypto\.randomBytes\(32\)\)/.test(oauth) && /SIGN_IN_TTL_MS = 5 \* 60_000/.test(oauth), `${S("mcp_oauth")}: loopback only, PKCE S256, a 256-bit state compared in constant time, five minutes`);
  need(RULE.oauth, inOrder(body(RULE.oauth, S("mcp_oauth"), oauth, "async function onCallback("), "sameSecret(u.searchParams.get(\"state\"), p.state)", "tokenCall("), `${S("mcp_oauth")}: the state is checked before the code is used`);
  const pages = ctx.text(PAGES) || ""; const steps = pages.split("\n").map((l) => l.trim()); const run_ = steps.slice(steps.indexOf("run: |") + 1, steps.findIndex((l) => l.startsWith("- uses: actions/configure-pages")));
  need(RULE.oauth, JSON.stringify(run_) === JSON.stringify(["mkdir -p _site/oauth", `cp ${DOC} _site/oauth/`]) && steps.filter((l) => /^(?:- )?run:/.test(l)).length === 1 && steps.filter((l) => /^path:/.test(l)).join() === "path: _site", `${PAGES}: exactly one file is published, ${DOC}`);
  need(RULE.oauth, doc?.application_type === "native", `${DOC}: a desktop app is a native client`);
  need(RULE.oauth, inOrder(src("scripts/publish_release.mjs"), "if (higgsfieldConnectEnabled())", "await clientMetadataPreflight("), "scripts/publish_release.mjs: a release checks the live client document");
  need(RULE.oauth, /export const HIGGSFIELD_CONNECT_ENABLED = (?:true|false);/.test(higgs) && /area === "higgsfield" && !m\.higgsfieldEnabled\) throw err\(403/.test(routes) && /h\.enabled === false \? "" : card\("Higgsfield credits"/.test(src(PANEL)), `${S("provider_higgsfield")}: one switch turns the card, the routes and the release check off`);

  // ---- MED-04: tokens live in the encrypted store only and the scrubber knows them before they are used
  const keys = src(S("keystore")); const save = (/async function save\(next, still\) \{[^\n]*/.exec(oauth) || [""])[0];
  need(RULE.sealed, /SECRET_BLOB_NAMES = Object\.freeze\(\["higgsfieldOAuth"\]\)/.test(keys) && /SECRET_BLOB_MAX_BYTES = 16 \* 1024/.test(keys), `${S("keystore")}: one named, bounded sign-in entry`);
  need(RULE.sealed, inOrder(save, "await keystore.setBlob(", "await onTokens()", "return next"), `${S("mcp_oauth")}: save, tell the scrubber, then use`);
  need(RULE.sealed, inOrder(body(RULE.sealed, S("index"), idx, "refreshSecrets = async ("), "await signInSecretsOf(keystore)", "configureSecrets?.({", "extra }"), `${S("index")}: refreshSecrets must hand the sign-in tokens to the output scrubber`);
  const runners = src(S("runners")); need(RULE.sealed, /\.\.\.signInSecrets\b/.test(body(RULE.sealed, S("runners"), runners, "export function scrubSecrets(")) && /\.\.\.signInSecrets\b/.test(body(RULE.sealed, S("runners"), runners, "export function secretValues(")), `${S("runners")}: scrubSecrets() and secretValues() must both hide sign-in tokens`);
  need(RULE.sealed, !/console\.|writeFile|appendFile/.test(oauth + mcp) && !/accessToken|refreshToken/.test((/async status\(\) \{[^\n]*/.exec(oauth) || ["accessToken"])[0]) && !/accessToken|refreshToken/.test(src(PANEL)), "a token is never logged, written elsewhere or sent to the window");

  // ---- MED-05: a bee gets no paid server and no media route
  const paid = src(S("paid_mcp")); const ext = src(S("extensions")); const args = body(RULE.bees, S("runners"), runners, "export function buildClaudeArgs(");
  need(RULE.bees, /PAID_MCP_HOSTS = Object\.freeze\(\[[^\]]*"higgsfield\.ai"/.test(paid) && /ALWAYS_DENIED_MCP = Object\.freeze\(\["higgsfield"/.test(paid), `${S("paid_mcp")}: the one list of paid hosts must hold higgsfield.ai`);
  need(RULE.bees, inOrder(args, "const paid = paidDenyList({ homeDir, cwd, configDir })", "...paid", 'a.push("--disallowedTools", denied.join(","))'), `${S("runners")}: every Claude run must refuse the paid servers`);
  need(RULE.bees, (ext.match(/isPaidMcpDef\((?:def, name|x\.def, x\.name)\)/g) || []).length >= 3 && /if \(isPaidMcpDef\(x\.def, x\.name\)\) \{ push\(\{ \.\.\.base, action: "skip"/.test(ext), `${S("extensions")}: the bridge must skip paid servers`);
  need(RULE.bees, /type: "http"/.test(ext), `${S("extensions")}: an entry with an address needs type "http"`);
  need(RULE.bees, /LOCAL_IMAGE_TOKEN_HEADER\] !== undefined \|\| req\.headers\["x-hivemind-browser-token"\] !== undefined\) throw err\(401/.test(routes) && /authOn !== false && !req\.headers\["x-hivemind-token"\]\) throw err\(403/.test(routes), `${S("media_routes")}: bee tokens are refused and a change needs the window's own header`);
  need(RULE.bees, /area === "higgsfield" && authOn !== true\) throw err\(403/.test(routes) && /authOn = undefined/.test(routes) && !/authOn = (?:true|false)/.test(routes + src(S("v2_routes"))) && /authOn: Boolean\(token\)/.test(idx), `${S("media_routes")}: without the desktop sign-on nothing may sign in or spend`);
  need(RULE.bees, !/\/api\/v2\/media/.test(src(S("remote_gateway"))) && !/v2\/media/.test(src(S("orchestrator"))), "neither the phone gateway nor the Queen may reach the media routes");

  // ---- MED-06: files by id, references in the backup, finished renders counted instead
  const bak = src(S("backup_sync")); const outward = routes.replace(/"assets\/import"[^\n]*|"ffmpeg\/path"[^\n]*/g, "");
  need(RULE.assets, !/\b(?:b|q)\.(?:path|file|dir)\b/.test(outward), `${S("media_routes")}: only the file picker and the FFmpeg location may take a path`);
  need(RULE.assets, inOrder(body(RULE.assets, S("media_store"), store, "async importPickedFile("), "isUncPath(p)", "realpathSync.native(p)", "sniffMedia(", "IMPORT_MAX_BYTES"), `${S("media_store")}: a picked file is checked for place, real path, type and size`);
  need(RULE.assets, (store.match(/\bown\(/g) || []).length >= 6 && /insideWithoutLinks\(/.test(store) && /insideWithoutLinks\(dir, dest\)/.test(bak) && /insideWithoutLinks\(dir, d\)/.test(bak), "a folder that is a link to another place is refused in the library, a backup and a restore");
  need(RULE.assets, /BACKUP_MEDIA_RENDERS = Object\.freeze\(\["media-library\/\*\/renders", "media-staging"\]\)/.test(bak) && /NEVER_EXPORTED = new Set\(\[[^\]]*\.\.\.BACKUP_MEDIA_RENDERS/.test(bak), `${S("backup_sync")}: renders stay out of a backup by name`);
  need(RULE.assets, (bak.match(/\bmediaFiles\b/g) || []).length >= 10 && /encodeBundle3\(\{ \.\.\.data, vault: null, extras: \{[^\n]*mediaFiles:/.test(bak) && /unsafe media path \(not restored\)/.test(bak) && /excludedRenders/.test(bak), `${S("backup_sync")}: references go through collect, encode, decode, restore and staging; left-out renders are counted`);

  // ---- MED-07: local engines: this PC only, bounded, only our own job is stopped
  const comfy = src(S("comfy_bridge")); const ff = src(S("media_ffmpeg"));
  need(RULE.local, /!isLoopbackHost\(u\.hostname\)[^\n]*throw err\(400/.test(comfy) && /redirect: "error"/.test(comfy) && !/child_process|spawnHidden/.test(comfy), `${S("comfy_bridge")}: only this PC, never started or installed by Hivemind`);
  need(RULE.local, /if \(q\.running\.includes\(promptId\)\) \{ await call\("\/interrupt", \{ method: "POST", body: \{ prompt_id: promptId \}/.test(comfy), `${S("comfy_bridge")}: only our own running job is interrupted`);
  need(RULE.local, /u\.hostname === "0\.0\.0\.0"/.test(comfy) && /URLSearchParams\(safeComfyFile\(file\)\)/.test(comfy) && /bytes \+= c\.byteLength; if \(bytes > outputMax\) out\.error/.test(comfy), `${S("comfy_bridge")}: a file name from ComfyUI is checked and its size is counted while it arrives`);
  need(RULE.local, /comfy\.uploadImage\([^\n]*\{ signal \}\)/.test(studio) && /comfy\.submit\(filled, \{ signal \}\)/.test(studio) && /comfy\.poll\(j\.promptId, \{ signal \}\)/.test(studio) && /if \(j\.forced \|\| closed\) return true;/.test(studio), `${S("media_studio")}: END NOW reaches the upload, the start and every look, and closing never waits for ComfyUI`);
  need(RULE.local, (ff.match(/"-fs"/g) || []).length >= 2 && /OUTPUT_MAX_BYTES = 8 \* 1024 \*\* 3/.test(ff) && /ffmpeg\.claim\(label\)/.test(studio), `${S("media_ffmpeg")}: an output has a largest size, and the work is on the books before its first wait`);
  need(RULE.local, /spawnHidden\(file, args, \{[^\n]*reapTree: true/.test(ff) && !/shell\s*:/.test(ff) && /STALL_MS = 60_000/.test(ff) && /"libx264"/.test(ff) && !/nvenc|_amf|_qsv|vaapi/.test(ff), `${S("media_ffmpeg")}: arguments only, whole tree stopped, 60 s watchdog, CPU encoding`);
  need(RULE.local, !/openai/i.test((/export const DRAFT_VOICES = [^\n]*/.exec(studio) || ["openai"])[0]), `${S("media_studio")}: a draft voice never uses the paid engine`);

  // ---- MED-08: fetched on first open, drawn in the page, nothing touched on another website
  const app = src("web/app.js"); const css = ctx.text(CSS) || ""; const panel = src(PANEL); const med = css.split("\n").filter((l) => /^\s*\.med\b|^\s*\.med-/.test(l));
  need(RULE.panel, !/^\s*import[^\n]*media_studio\.js/m.test(app) && /mediaLoading \|\|= import\(/.test(app) && /mediaLoading = null;/.test(app), "web/app.js: the panel is imported on first open, once, and a failed import can be repeated");
  need(RULE.panel, app.indexOf("let mediaStudio = null") >= 0 && app.indexOf("let mediaStudio = null") < app.indexOf("const dock = createDock("), "web/app.js: the module reference must stand before createDock()");
  need(RULE.panel, /if \(id === "media"\) showMediaStudio\(on\);/.test(app) && /hide\(\) \{ shown = false; quiet\(\);/.test(panel), "the panel must hear when it is hidden and stop its players");
  need(RULE.panel, /return mine === gen \? r : undefined/.test(panel) && /if \(mine !== gen\) return; if \(seq !== loadSeq\) return newest; if \(before !== edits\) return load\(\); data = d;/.test(panel), `${PANEL}: an answer for another project, or one older than the last save, is dropped`);
  need(RULE.panel, /const busy = new Set\(\)/.test(panel) && /finally \{ busy\.delete\(key\); softRender\(\);/.test(panel) && ["handoff: async", "offer: async", '"comfy-run": async', "reel: async", "voice: async"].every((k) => { const at = panel.indexOf(k); return at > 0 && panel.slice(at, at + 260).includes("await settled()"); }), `${PANEL}: a button always comes back, and nothing is sent on before the last edit is saved`);
  need(RULE.panel, med.length > 20 && med.every((l) => /\{.*\}\s*$/.test(l) && !/overflow(?:-x)?:\s*(?:auto|scroll)|backdrop-filter|will-change/.test(l)), `${CSS}: .med rules are single lines without sideways scrolling or layer effects`);
  need(RULE.panel, !/window\.open|<iframe|<webview|alert\(|agent-browser|executeScript|captcha/i.test(panel + studio) && /openInBrowser\(r\.url\)/.test(panel), "a handoff only prepares files and text and opens the page; nothing is typed or clicked there");
  return Object.values(RULE).map((r) => verdict(r, found[r], "ok"));
}
