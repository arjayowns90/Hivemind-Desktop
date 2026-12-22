// Mechanism: Model Catalog — v2.5.0 non-destructive "Retry with <model>" (docs/DESIGN_RULES.md MOD-04): the button on
// an unsupported-model notice re-sends that failed run's own prompt as a NEW message through
// POST /api/threads/:id/retry-model, never through Edit & Resend (which truncates later messages and clears sessions).
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "model_retry",
  mechanism: "Model Catalog",
  rules: ["model_retry:non-destructive-retry"],
};

const APP = "web/app.js";
const IDX = "server/index.mjs";
const STORE = "server/state_store.mjs";

const fnBody = (src, re) => {
  const m = re.exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};

export async function run(ctx) {
  const code = (rel) => stripJsComments(ctx.text(rel) || "");
  const app = code(APP); const idx = code(IDX); const store = code(STORE);
  const p = [];
  const retry = fnBody(app, /async function retryUnsupportedModel\(/);
  if (!retry) p.push(`${APP}: retryUnsupportedModel() is missing`);
  if (retry && !/\/retry-model`/.test(retry)) p.push(`${APP}: retryUnsupportedModel() must POST /api/threads/:id/retry-model`);
  if (retry && !/fallbackModel: um\.retryModel/.test(retry)) p.push(`${APP}: retryUnsupportedModel() must send the notice's explicit fallbackModel`);
  if (/edit-resend|regenerateReply\(|startEdit\(/.test(retry)) p.push(`${APP}: retryUnsupportedModel() must never route through edit-resend / regenerate`);
  const click = /if \(retryUm\) \{([^}]*)\}/.exec(app);
  if (!click || !/retryUnsupportedModel\(/.test(click[1]) || /regenerateReply|edit-resend|startEdit/.test(click[1])) p.push(`${APP}: the [data-retry-unsupported] click must call retryUnsupportedModel() only`);
  const ri = idx.indexOf("/retry-model$/");
  const route = ri < 0 ? "" : blockAfter(idx, ri);
  if (!route) p.push(`${IDX}: POST /api/threads/:id/retry-model route is missing`);
  if (route && !/store\.unsupportedRetryTarget\(/.test(route)) p.push(`${IDX}: retry-model must resolve its prompt through store.unsupportedRetryTarget()`);
  if (route && !/orchestrator\.submitMessage\(/.test(route)) p.push(`${IDX}: retry-model must re-send as a NEW message via orchestrator.submitMessage()`);
  if (route && !/live\.model !== target\.info\.retryModel/.test(route)) p.push(`${IDX}: retry-model must 409 when the seat no longer resolves to the suggested fallbackModel`);
  if (/editResend|edit-resend|cliSessions/.test(route)) p.push(`${IDX}: retry-model must never truncate or clear CLI sessions (no editResend)`);
  const tgt = fnBody(store, /\n  unsupportedRetryTarget\(/);
  if (!tgt) p.push(`${STORE}: unsupportedRetryTarget() is missing`);
  if (/this\.state\.messages\[[^\]]+\]\s*=|cliSessions\s*=|this\.save\(|\.splice\(|\.slice\(0, /.test(tgt)) p.push(`${STORE}: unsupportedRetryTarget() must be a pure read (no truncation, session reset or save)`);
  return [verdict("model_retry:non-destructive-retry", p)];
}
