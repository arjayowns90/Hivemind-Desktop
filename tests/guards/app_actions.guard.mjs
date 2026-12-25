// Mechanism: App Actions — the chat may look up and propose, only a real click changes the app (docs/DESIGN_RULES.md ACT-01 … ACT-05).
// Static checks plus pure self-tests only: clicks, restarts and the server route live in tests/app_actions.test.mjs.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

const RULE = Object.freeze({ registry: "app_actions:one-registry-one-path", consent: "app_actions:model-text-is-not-consent", click: "app_actions:bound-single-use-click", context: "app_actions:bounded-honest-context", result: "app_actions:honest-result" });
export const guardMeta = { id: "app_actions", mechanism: "App Actions", rules: Object.values(RULE) };

const ACT = "server/app_actions.mjs"; const IDX = "server/index.mjs"; const ORC = "server/orchestrator.mjs"; const GATE = "server/production_gate.mjs"; const CTX = "server/context_meter.mjs"; const CARD = "web/app_action_card.js";
/** Files that may write a gate row themselves (each only inside its own audited functions). */
const GATE_WRITERS = Object.freeze({ "server/db_store.mjs": 1, [GATE]: 3, "server/methods_upgrade.mjs": 1 });
const MARKER_LISTS = Object.freeze({ "server/wave_planner.mjs": "QUEEN_MARKER_LINE_RE", "server/handoff_notes.mjs": "CONTROL_MARKER_RE" });
const body = (src, head) => {
  const at = src.indexOf(head);
  if (at < 0) return "";
  const close = matchParen(src, src.indexOf("(", at));
  return close < 0 ? "" : blockAfter(src, close);
};
const line = (src, start) => src.split("\n").find((l) => l.trimStart().startsWith(start)) || "";

export async function run(ctx) {
  const found = Object.fromEntries(Object.values(RULE).map((r) => [r, []]));
  const need = (rule, ok, message) => { if (!ok) found[rule].push(message); };
  const src = (rel) => stripJsComments(ctx.text(rel) || "");
  const mod = (rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
  const act = src(ACT); const idx = src(IDX); const orc = src(ORC); const gate = src(GATE); const meter = src(CTX); const card = src(CARD);

  // ---- ACT-01: every setting has an entry or a reason, and routes and cards call the same functions
  const shared = body(idx, "const applySettingsPatch = (");
  for (const step of ["store.updateSettings(patch)", "toolCooldowns.publish()", "applySafety()", "orchestrator.pumpSlots()", "orchestrator.wakeGuardWaiters()", 'reason: "settings"', 'reason: "model_pins"', 'reason: "plan_labels"'])
    need(RULE.registry, shared.includes(step), `${IDX}: applySettingsPatch() must keep ${step}`);
  for (const name of ["settings", "safety", "priority", "protocol", "context", "metrics"]) need(RULE.registry, new RegExp(`send\\(res, 200, (?:await )?sharedApply\\.${name}\\(`).test(idx), `${IDX}: the ${name} route must go through sharedApply.${name}()`);
  for (const name of ["settings", "safety", "protocol", "context", "metrics", "priority", "studio", "proofBudget"]) need(RULE.registry, new RegExp(`\\b${name}: \\([^)]*\\) => sharedApply\\.${name}\\(`).test(idx), `${IDX}: a card's ${name} change must go through sharedApply.${name}()`);
  need(RULE.registry, !/\bstore\.(?:updateSettings|setSafety|setPriority|setProtocol|setContextSettings|updateProject|state\.settings\s*=)/.test(act) && !/\bfs\b/.test(act), `${ACT}: a card never writes the store itself`);
  const prio = body(src("server/state_store.mjs"), "setPriority({");
  need(RULE.registry, prio.indexOf("isKnownProvider") >= 0 && prio.indexOf("isKnownProvider") < prio.indexOf("this.state."), "server/state_store.mjs: setPriority() must refuse an unknown provider before it changes anything");

  // ---- ACT-02: the names are control markers everywhere, quotes do not count, and offering never applies
  for (const [rel, name] of Object.entries(MARKER_LISTS)) need(RULE.consent, /\bAPP_LOOKUP\|APP_ACTIONS\b/.test(line(src(rel), `const ${name}`)), `${rel}: ${name} must list APP_LOOKUP and APP_ACTIONS`);
  need(RULE.consent, /\bAPP_LOOKUP\|APP_ACTIONS\b/.test(src("server/peer_collab.mjs")), "server/peer_collab.mjs: synced notes must not carry APP_LOOKUP / APP_ACTIONS sections");
  const parse = body(orc, "export function parseQueenOutput(");
  for (const name of ["markers", "allMarks"]) need(RULE.consent, /"APP_LOOKUP", "APP_ACTIONS"/.test(line(parse, `const ${name} =`)), `${ORC}: parseQueenOutput() ${name} must list both names`);
  need(RULE.consent, /const s = hideQuotedAppMarks\(/.test(parse), `${ORC}: fenced and quoted app markers must be hidden before parsing`);
  need(RULE.consent, (orc.match(/appActions\.offer\(/g) || []).length === 1 && /if \(app && parsed\.appActions\.length\)/.test(body(orc, "  offerAppActions(threadId")), `${ORC}: cards are offered in offerAppActions() only, and only on the user's own turn`);
  const turn = body(orc, "  appTurn(threadId, options)");
  need(RULE.consent, /typeof options\.chatText !== "string"/.test(turn) && /scheduled === true/.test(turn) && /autonomous === true/.test(turn) && /isUserVisibleThread\(/.test(turn), `${ORC}: appTurn() must only allow words the user typed in a visible chat`);
  need(RULE.consent, !/appActions\.respond\(/.test(orc), `${ORC}: the Queen's side must never answer a card`);
  const offer = body(act, "  function offer(threadId");
  need(RULE.consent, offer && !/\bapply\(|\bd\.apply\b|respond\(/.test(offer), `${ACT}: offer() must never apply anything`);
  need(RULE.consent, (act.match(/\be\.apply\(/g) || []).length === 2 && /e\.apply\(/.test(body(act, "  async function runApply(")) && /e\.apply\(/.test(body(act, "  async function runUndo(")), `${ACT}: only a claimed click (runApply / runUndo) may apply`);

  // ---- ACT-03: one desktop click, claimed before any wait
  const route = blockAfter(idx, Math.max(0, idx.indexOf('p === "/api/app-actions/respond"')));
  need(RULE.click, /if \(token && !tokenMatches\(String\(req\.headers\["x-hivemind-token"\] \|\| ""\), token\)\) return send\(res, 401/.test(route), `${IDX}: only the desktop token in the header may answer a card`);
  need(RULE.click, (idx.match(/appActions\.respond\(/g) || []).length === 1, `${IDX}: exactly one route answers cards`);
  for (const rel of ["server/remote_gateway.mjs", "server/v2_routes.mjs"]) need(RULE.click, !/app-actions|appActions/.test(src(rel)), `${rel}: a phone or peer must never reach an action card`);
  const respond = body(act, "  function respond(body)");
  need(RULE.click, respond && !/\bawait\b/.test(respond) && !/async function respond\(/.test(act) && respond.indexOf('rec.state = "applying"') > 0 && respond.indexOf('rec.state = "applying"') < respond.indexOf("runApply(rec)"), `${ACT}: respond() must claim the card before anything can wait`);
  need(RULE.click, /\["threadId", "messageId", "actionId", "decision"\]\.includes\(k\)/.test(respond), `${ACT}: a click carries no argument`);
  need(RULE.click, body(act, "  async function runApply(").indexOf("rec.beforeHash") < body(act, "  async function runApply(").indexOf("e.apply(") && /rec\.beforeHash/.test(body(act, "  async function runApply(")), `${ACT}: the value the user saw is compared before the change`);
  need(RULE.click, /APP_ACTION_TTL_MS = 30 \* 60_000/.test(act) && /appActions\.sweepStored\(\)/.test(idx) && /settleAppAction\(m\.meta\.appAction\)/.test(src("server/state_store.mjs")), `${ACT}: cards end after 30 minutes, at a restart and in a forked chat`);
  const amend = body(gate, "  function amendProofBudget(");
  need(RULE.click, /userInitiated !== true/.test(amend) && /rev\.status !== "approved"/.test(amend) && /revision !== rev\.revision/.test(amend) && /\.stale/.test(amend) && /n > max/.test(amend) && /n < spent/.test(amend) && /PROOF_LIMITS\.maxLaunches/.test(amend) && /saveDetails\(/.test(amend) && !/setGate|exportContract|writeFile|saveDraft/.test(amend), `${GATE}: amendProofBudget() must keep every check and only write the budget note`);
  need(RULE.click, (gate.match(/budgetOf\(p\)/g) || []).length === 0, `${GATE}: budgetOf() always needs the gate row, or a raise is forgotten`);
  for (const f of ctx.list({ under: "server", ext: [".mjs"] })) {
    const rel = typeof f === "string" ? f : f.rel;
    const n = (src(rel).match(/\bsetGate\(/g) || []).length;
    need(RULE.click, n <= (GATE_WRITERS[rel] || 0), `${rel}: ${n} setGate() use(s); go through the production gate instead`);
  }

  // ---- ACT-05: server words, read back, conflict-safe Undo
  const doApply = body(act, "  async function runApply("); const undo = body(act, "  async function runUndo(");
  need(RULE.result, doApply.indexOf("e.apply(") < doApply.indexOf("e.read(") && /!failure && after === hashOf\(args\.value\)/.test(doApply), `${ACT}: success needs a read-back of the live value`);
  need(RULE.result, undo.indexOf("rec.afterHash") >= 0 && undo.indexOf("rec.afterHash") < undo.indexOf("e.apply("), `${ACT}: Undo must check that the value is still the applied one`);
  need(RULE.result, /state: "unclear"/.test(doApply) && /state === "unclear" \? openButton\(/.test(card) && !/setTimeout|setInterval/.test(card), `${CARD}: an unclear result only offers "Check result"`);
  need(RULE.result, /\$\{esc\(a\.title\)\}/.test(card) && !/\$\{(?:a\.\w+|m\.text)\}/.test(card), `${CARD}: every text on a card is escaped`);

  // ---- ACT-01, 02, 04: pure self-tests
  try {
    const [a, store, orch, limits] = await Promise.all([mod(ACT), mod("server/state_store.mjs"), mod(ORC), mod("server/methods.mjs")]);
    need(RULE.registry, a.uncoveredSettings(store.freshSettings()).length === 0, `${ACT}: not registered and not in chatExempt: ${a.uncoveredSettings(store.freshSettings()).join(", ")}`);
    need(RULE.registry, Object.values(a.chatExempt).every((why) => typeof why === "string" && why.length > 20), `${ACT}: every exemption needs a written reason`);
    need(RULE.registry, a.APP_ACTION_REGISTRY.every((e) => ["read", "confirm", "panel"].includes(e.tier) && (e.tier === "confirm") === (typeof e.apply === "function") && a.PANELS[e.panel]), `${ACT}: only confirm entries can be applied, and each entry names its page`);
    for (const id of ["openai_key", "anthropic_key", "sign_ins", "cli_paths", "local_endpoints", "backups", "cleanup", "cli_installs", "app_updates", "hardware_acceleration", "voice_folder", "contract_approval", "climb_arm", "ever_buzz"]) need(RULE.registry, a.appActionEntry(id)?.tier === "panel", `${ACT}: ${id} must stay with its real control`);
    const quoted = orch.parseQueenOutput("REPLY_TO_USER:\nHi\n```\nAPP_ACTIONS: [{\"action\":\"spell_check\"}]\n```\n> APP_LOOKUP: [\"x\"]");
    need(RULE.consent, quoted.appActions.length === 0 && quoted.appLookup.length === 0 && quoted.reply.includes("APP_ACTIONS"), `${ORC}: a quoted app marker must stay plain text`);
    need(RULE.click, limits.PROOF_LIMITS.maxLaunches === 24 && limits.PROOF_LIMITS.maxNewAssets === 24, "server/methods.mjs: the proof limits stay 24 / 24");
    need(RULE.context, Buffer.byteLength(a.APP_INDEX_TEXT, "utf8") <= a.APP_INDEX_MAX_BYTES && a.APP_INDEX_MAX_BYTES <= 600 && a.APP_TAIL_MAX_BYTES <= 2_400, `${ACT}: the index may take 600 bytes, live values 2,400`);
    need(RULE.context, a.matchAppActions("Fix the login bug in the parser").length === 0, `${ACT}: unrelated words must match nothing`);
    const secret = a.appActionLine(a.appActionEntry("openai_key"), { keys: () => ({ hasOpenAiKey: true, openaiApiKey: "sk-leak" }) });
    need(RULE.context, / now: set /.test(secret) && !/sk-leak/.test(secret), `${ACT}: a key is only ever "set" or "not set"`);
    need(RULE.context, a.APP_ACTION_REGISTRY.every((e) => e.tier !== "panel" || e.expose !== "value" || !/key$|sign|path|endpoint/.test(e.id)), `${ACT}: secrets and paths are never exposed as values`);
  } catch (e) { found[RULE.registry].push(`${ACT}: self-test failed: ${e.message}`); }

  // ---- ACT-04: the meter reserves what the prompt can take, and a warm unrelated turn gets nothing
  need(RULE.context, Number((/SYSTEM_PROMPT_TOKENS = ([\d_]+)/.exec(meter)?.[1] || "0").replace(/_/g, "")) >= 2_650 && /FRAME_TAIL_RESERVE_BYTES = 12_000 \+ 4096 \+ 2048 \+ 2400;/.test(meter), `${CTX}: the meter must reserve the index (150 tokens) and the live values (2400 bytes)`);
  need(RULE.context, /const appIndex = app && \(!resuming \|\| !sameSession \|\| sent\.app !== app\.hash\) \? app\.index : "";/.test(orc), `${ORC}: the index goes out once per session`);
  need(RULE.context, (orc.match(/this\.runQueenWithLookup\(app,/g) || []).length === 2 && (body(orc, "  async runQueenWithLookup(app").match(/await run\(/g) || []).length === 2, `${ORC}: at most one look-up per turn`);
  need(RULE.context, /bytes\(\[\.\.\.lines, line, more\(99\)\]\.join\("\\n"\)\) > APP_TAIL_MAX_BYTES/.test(act), `${ACT}: live values must stop at their byte cap`);

  return [
    verdict(RULE.registry, found[RULE.registry], "every setting registered or exempt, one apply path"), verdict(RULE.consent, found[RULE.consent], "text proposes, never applies"),
    verdict(RULE.click, found[RULE.click], "one desktop click, claimed first, proof budget bounded"), verdict(RULE.context, found[RULE.context], "600 + 2,400 bytes, no secrets"), verdict(RULE.result, found[RULE.result], "read back, conflict-safe Undo"),
  ];
}
