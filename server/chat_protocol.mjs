/**
 * v1.2.31 chat-triggered protocol switch.
 *
 * END NOW / WIND DOWN stop new work. Autonomous paths (scheduler, quota auto-resume, work timers, permission retries,
 * Queen auto-rework) must never lift them. But when the USER explicitly tells Queen Bee in chat to start ("switch to
 * normal and start", "go ahead and run those", "kick it off", "full tilt"), or confirms a choice card / plan approval
 * to run work, Hivemind switches the protocol for them instead of making them hunt for the top-right buttons.
 *
 * detectChatStartIntent() is deliberately conservative: questions ("should we start?"), negations ("don't start yet"),
 * deferrals ("start it tomorrow") and conditionals ("run them if the tests pass") never trigger a switch.
 */

/** Protocols that block new work. */
export const STOPPED_PROTOCOLS = Object.freeze(["end_now", "wind_down"]);
/** Protocols that run work. */
export const RUNNING_PROTOCOLS = Object.freeze(["normal", "full_tilt"]);
export const PROTOCOL_LABELS = Object.freeze({ full_tilt: "Full Tilt", normal: "Normal", wind_down: "Wind Down", end_now: "End Now" });

const FT = String.raw`full[\s-]?tilt`;
const OBJ = String.raw`(?:it|them|those|these|that|this|everything|the\s+(?:bees?|work|wave|plan|build|tasks?|workers?|jobs?|fixes?|tests?))`;

const START_RES = [
  new RegExp(String.raw`\bstart(?:\s+${OBJ}|\s+(?:working|work|now|again|back\s+up|up\s+again))\b`, "i"),
  new RegExp(String.raw`\b(?:get|getting)\s+(?:started|going|to\s+work)\b`, "i"),
  /\bgo\s+ahead\b/i,
  /\bproceed\b/i,
  new RegExp(String.raw`\bkick\s+(?:${OBJ}\s+)?off\b`, "i"),
  new RegExp(String.raw`\bresume(?:\s+(?:work|working|now|${OBJ}))\b`, "i"),
  new RegExp(String.raw`\b(?:run|launch|dispatch|fire\s+off)\s+${OBJ}\b`, "i"),
  /\b(?:carry|keep)\s+(?:on|going)\b/i,
  /\blet'?s\s+(?:go|do\s+(?:it|this)|start|begin|roll|get\s+going)\b/i,
  new RegExp(String.raw`\b(?:switch|go|set|change|put|flip|turn|move)\s+(?:it\s+|things\s+|(?:the\s+)?protocol\s+)?(?:back\s+)?(?:to|on|into)\s+(?:normal|${FT})\b`, "i"),
  new RegExp(String.raw`\b(?:normal|${FT})\s+(?:mode|protocol)\b`, "i"),
  new RegExp(String.raw`\bgo(?:ing)?\s+${FT}\b`, "i"),
  /\b(?:turn\s+off|cancel|exit|leave|lift|clear|undo)\s+(?:the\s+)?(?:end[\s-]?now|wind[\s-]?down)\b/i,
];
/** A message that is nothing but a protocol word ("Full tilt!", "normal mode", "resume", "go"). */
const BARE_RE = new RegExp(String.raw`^\s*(?:(?:ok(?:ay)?|yes|alright|right)[\s,]+)?(?:go\s+)?(?:${FT}|normal|resume|start|go)(?:\s+(?:mode|protocol|now|please))*\s*[.!]*\s*$`, "i");
const NEGATION_RE = /\b(?:don'?t|do\s+not|doesn'?t|didn'?t|not|never|no\s+need|hold\s+off|wait|stop|pause|halt|without|can'?t|cannot|won'?t|shouldn'?t|wouldn'?t|before|instead\s+of|rather\s+than)\b/i;
const DEFERRAL_RE = /\b(?:later|tomorrow|tonight|next\s+(?:week|time|turn)|until|unless|once|if|after\s+(?:i|we|you|the)|when\s+(?:i|we|the))\b/i;
/** A clause that is a real question (asking for advice / info), not a polite request like "can you start it?". */
const QUESTION_HEAD_RE = /^\s*(?:what|why|how|when|where|who|which|whose|does|did|do|is|are|was|were|should|shall|would|has|have|had|am|may|might|must|will\s+(?:it|that|this|they))\b/i;

/** Strip text the user did not type as an instruction: fenced code, inline code, quoted lines and URLs. */
function cleanUserText(text) {
  return String(text || "")
    .replace(/[‘’]/g, "'")
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`[^`\n]*`/g, " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/\bhttps?:\/\/\S+/gi, " ")
    .slice(0, 4000);
}

/** Split into clauses, keeping each clause's ending punctuation so questions can be told apart. */
function clauses(text) {
  const out = [];
  for (const m of text.matchAll(/[^.!?;,\n]+(?:[.!?;,\n]+|$)/g)) {
    for (const part of m[0].split(/\s+(?:but|however)\s+/i)) if (part.trim()) out.push(part.trim());
  }
  return out;
}

function isQuestionClause(c) {
  return /\?\s*$/.test(c) && QUESTION_HEAD_RE.test(c);
}

/** First start-trigger match inside an un-negated, non-deferred, non-question clause (or null). */
function triggerIn(clause) {
  if (isQuestionClause(clause)) return null;
  let best = null;
  for (const re of START_RES) {
    const m = re.exec(clause);
    if (m && (!best || m.index < best.index)) best = m;
  }
  if (!best) return null;
  const before = clause.slice(0, best.index);
  if (NEGATION_RE.test(before) || DEFERRAL_RE.test(clause)) return null;
  return best;
}

/**
 * Does this user-typed chat message explicitly tell Queen Bee to start / resume work?
 * Returns null when not, else { protocol, phrase }: protocol is "full_tilt" (they said full tilt), "normal" (they said
 * normal) or null (use the last running protocol, else Normal).
 */
export function detectChatStartIntent(text) {
  const clean = cleanUserText(text);
  if (!clean.trim()) return null;
  const wantsMode = (s) => {
    if (new RegExp(FT, "i").test(s)) return "full_tilt";
    if (/\bnormal\b/i.test(s)) return "normal";
    return null;
  };
  if (BARE_RE.test(clean)) return { protocol: wantsMode(clean), phrase: clean.trim().slice(0, 60) };
  let hit = null; let protocol = null;
  for (const c of clauses(clean)) {
    const m = triggerIn(c);
    if (!m) continue;
    hit = hit || m[0];
    protocol = protocol || wantsMode(c);
  }
  if (!hit) return null;
  // "switch to full tilt. then run them" - a mode named in another un-negated, non-question clause still counts
  if (!protocol) {
    for (const c of clauses(clean)) {
      if (isQuestionClause(c) || NEGATION_RE.test(c) || DEFERRAL_RE.test(c)) continue;
      protocol = wantsMode(c);
      if (protocol) break;
    }
  }
  return { protocol, phrase: hit.trim().slice(0, 60) };
}

const YES_RE = /^\s*(?:\(recommended\)\s*)?(?:yes|yep|yeah|sure|ok(?:ay)?|approve[ds]?|confirm(?:ed)?|do\s+it|go(?:\s+for\s+it)?|ship\s+it|sounds\s+good)\b/i;
const RUN_TOPIC_RE = /\b(?:start|run|dispatch|kick|launch|begin|proceed|go\s+ahead|resume|switch|bees?|work(?:ers?)?|build|wave|plan|fix(?:es)?)\b/i;

/**
 * A user's answer on a Queen Bee choice card: does it confirm running work? `items` are the card's questions,
 * `answers` the normalized answers ({ selected: [], other }). Returns the same shape as detectChatStartIntent, or
 * false (an explicit "no switch": the formatted answer text is never re-scanned).
 */
export function detectChoiceStartIntent(items, answers) {
  const list = Array.isArray(items) ? items : [];
  for (let i = 0; i < list.length; i++) {
    const a = Array.isArray(answers) ? answers[i] : null;
    const texts = [...(Array.isArray(a?.selected) ? a.selected : []), ...(a?.other ? [a.other] : [])].map((s) => String(s || ""));
    for (const ans of texts) {
      const direct = detectChatStartIntent(ans.replace(/^\s*\(recommended\)\s*/i, ""));
      if (direct) return direct;
      const q = String(list[i]?.question || "");
      if (YES_RE.test(ans) && !NEGATION_RE.test(ans) && RUN_TOPIC_RE.test(q) && !isQuestionClause(ans)) {
        const mode = new RegExp(FT, "i").test(ans) ? "full_tilt" : /\bnormal\b/i.test(ans) ? "normal" : null;
        return { protocol: mode, phrase: ans.trim().slice(0, 60) };
      }
    }
  }
  return false;
}

/** Which protocol a chat start should switch to: what they named, else the last running protocol, else Normal. */
export function chatStartTarget(intent, lastRunning) {
  if (intent?.protocol && RUNNING_PROTOCOLS.includes(intent.protocol)) return intent.protocol;
  return RUNNING_PROTOCOLS.includes(lastRunning) ? lastRunning : "normal";
}
