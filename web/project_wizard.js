// v2.7.0 Guided Project Creator (✨): six steps from an idea to a ready project folder with approved concept pictures
// and an approved production method (step 4: web/method_step.js).
// Pure DOM + inline SVG inside the shared modal (GPU-00, MNU-10): the *Html() builders below are pure, and
// createProjectWizard() owns one session. Nothing starts by itself: every AI call is one click, and the last step only
// opens the project.
//
// Owns: the dialog of the project creator, its steps and draft, and which picture or build run is in flight.
// Does NOT own: folders, pictures and files (server/project_wizard.mjs), the method step (method_step.js), Studio setup.
// Data flow: typed answers -> draft on this PC -> one click -> wizard route -> result into the draft -> repaint.
// Partners: method_step.js (step 4), studio_hive_view.js (repaint that keeps the caret), image_shrink.js, tool_cooldowns.js.
// Rules: GPU-00, MNU-10, DAT-11, MTH-03, WRK-25 and HST-12 (a paid service only after a yes).
import { esc, withToken } from "./api.js";
import { prepareImageAttachment } from "./image_shrink.js";
import { createMethodStep, methodFoot, methodStepHtml } from "./method_step.js"; // v2.9.0
import { timeLeft } from "./tool_cooldowns.js"; // v2.8.4
import { overlayAbove, paint } from "./studio_hive_view.js";
import { arr } from "./shared_utils.js";

// ==== Steps, the kept draft and icons ====
/** Steps have names, not numbers: a draft stays valid when a step is added. The server knows the same ids (WIZARD_STEP_IDS). */
export const WIZARD_STEPS = Object.freeze([["type", "Type"], ["design", "Design"], ["concept", "Concept"], ["method", "Method"], ["build", "Build"], ["launch", "Launch"]].map(([id, label]) => Object.freeze({ id, label })));
const stepAt = (id) => WIZARD_STEPS.findIndex((s) => s.id === id);
/** One unfinished project is kept on this PC, so closing the dialog loses nothing. Old drafts go: their pictures may be gone too. */
export const DRAFT_KEY = "hmd_wizard_draft";
const DRAFT_MAX_AGE_MS = 7 * 24 * 3600_000;
export function readDraft(storage, now = Date.now()) {
  try { const d = JSON.parse(storage?.getItem(DRAFT_KEY) || "null"); return d?.v === 1 && now - d.at < DRAFT_MAX_AGE_MS && stepAt(d.step) >= 0 && typeof d.typeId === "string" ? d : null; } catch { return null; }
}
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const svg = (body, cls = "") => `<svg viewBox="0 0 24 24" aria-hidden="true"${cls ? ` class="${cls}"` : ""} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const TYPE_ART = {
  game_dev: svg('<path d="M7.5 7h9a5 5 0 0 1 4.9 6l-.7 3.3a2.3 2.3 0 0 1-4 1L14.5 15h-5l-2.2 2.3a2.3 2.3 0 0 1-4-1L2.6 13a5 5 0 0 1 4.9-6z"/><path d="M8 9.8v3M6.5 11.3h3M15.5 10.5h.01M17.5 12.5h.01"/>'),
  desktop_app: svg('<rect x="3" y="4" width="18" height="12.5" rx="1.8"/><path d="M3 7.5h18M9 20h6M12 16.5V20"/>'),
  web_app: svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.6 3.8 5.6 3.8 9s-1.2 6.4-3.8 9c-2.6-2.6-3.8-5.6-3.8-9S9.4 5.6 12 3z"/>'),
  blank: svg('<path d="M12 3l1.9 5.6L19.5 10.5l-5.6 1.9L12 18l-1.9-5.6L4.5 10.5l5.6-1.9zM19 16.5v4M17 18.5h4"/>'),
};
const PICTURE = svg('<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M4 17l5-4.5 3.5 3L16 12l4.5 4"/>', "pw-ph");
/** Services that cost money on the user's own key: used only when they are named on the page or after a yes. */
const PAID_BACKENDS = Object.freeze(["gemini_image", "openai_image"]);
const TICK = svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>');
// ==== Picture services — names, and which one would paint now ====
export const BACKEND_LABELS = Object.freeze({ gemini: "Gemini (your Antigravity sign-in)", local_image: "Local GPU (this PC, no limit)", gemini_image: "Gemini image API (billed to your key)", openai_image: "OpenAI image API (billed to your key)", upload: "Your picture" });

/** One line that says which generator the Generate buttons use. */
export function generatorLine(image, now = Date.now()) {
  if (!image) return "";
  // v2.8.4: what the two image tools can do right now
  const state = [
    image.nanoBananaCoolingDown ? `Nano Banana is cooling down${image.nanoBananaResetsAt > now ? ` (${timeLeft(image.nanoBananaResetsAt - now)} left)` : ""}.` : "",
    image.hasLocalImage && image.localImageBusy ? "The local GPU is painting another picture, so yours waits its turn." : "",
  ].filter(Boolean).join(" ");
  return `${state}${state ? " " : ""}${generatorChoice(image)}`;
}
function generatorChoice(image) {
  const first = image.preferredImageBackend;
  // every service a picture may be sent to is named, because each one can cost money on the user's key
  const order = Array.isArray(image.order) ? image.order : [first, image.hasLocalImage && "local_image", image.hasGeminiApi && "gemini_image", image.hasOpenAiApi && "openai_image"];
  const rest = [...new Set(order)].filter((id) => id && id !== first && Object.hasOwn(BACKEND_LABELS, id));
  const named = (paid) => rest.filter((id) => PAID_BACKENDS.includes(id) === paid).map((id) => BACKEND_LABELS[id]);
  const spare = named(false);
  const paid = named(true);
  if (first) return `Pictures come from ${BACKEND_LABELS[first]}.${spare.length ? ` If that fails: ${spare.join(", then ")}.` : ""}${paid.length ? ` Asks you before it uses ${paid.join(" or ")}.` : ""}`;
  if (image.geminiOnSave) return "Gemini is on SAVE. Generate asks before it is used, or upload your own pictures.";
  if (image.nanoBananaCoolingDown && image.hasGeminiSeat && !image.geminiAtLimit)
    return "Generate asks before it tries anyway, or upload your own pictures.";
  if (image.geminiAtLimit) return "Gemini is at its usage limit. Upload your own pictures, or continue without any.";
  return "No image generator is set up. Upload your own pictures, or continue without any.";
}
// ==== Step pages — pure HTML ====
const stepsHtml = (step) => `<ol class="pw-steps" aria-label="Steps">${WIZARD_STEPS.map((s, i) => { const at = stepAt(step); return `<li class="${i === at ? "on" : i < at ? "done" : ""}" data-step="${s.id}"${i === at ? ' aria-current="step"' : ""}><span>${i < at ? TICK : i + 1}</span>${esc(s.label)}</li>`; }).join("")}</ol>`;

const draftHtml = (d) => (d ? `<div class="pw-draft"><div><b>${esc(d.name || "Unnamed project")}</b><span>You did not finish this one. It stopped at ${esc(WIZARD_STEPS[stepAt(d.step)].label)}.</span></div><button type="button" class="btn sm" data-draft-drop data-keep="draft-drop">Delete draft</button><button type="button" class="btn sm primary" data-draft-open data-keep="draft-open">Continue</button></div>` : "");
export function typeStepHtml({ types = [], typeId = null, draft = null } = {}) {
  return `${draftHtml(draft)}<div class="pw-types" role="group" aria-label="Project type">${types.map((t) => `<button type="button" class="pw-type${t.id === typeId ? " on" : ""}" data-type="${esc(t.id)}" data-keep="type:${esc(t.id)}" aria-pressed="${t.id === typeId}">${TYPE_ART[t.id] || TYPE_ART.blank}<b>${esc(t.label)}</b><span>${esc(t.tagline)}</span><em>${t.departments ? plural(t.departments, "Studio department") : "Add departments later"}</em></button>`).join("")}</div>`;
}
const picked = (v, o) => (Array.isArray(v) ? v.includes(o) : v === o);
/** One question: clickable options plus a free text box. */
export function chipFieldHtml(f, value, custom = "") {
  return `<fieldset class="pw-field"><legend>${esc(f.label)}${f.multi ? " <small>pick any</small>" : ""}</legend><div class="pw-chips">${arr(f.options).map((o, i) => { const on = picked(value, o) && (f.multi || !custom); return `<button type="button" class="pw-chip${on ? " on" : ""}" data-chip="${esc(f.id)}" data-opt="${i}" data-keep="chip:${esc(f.id)}:${i}" aria-pressed="${on}">${esc(o)}</button>`; }).join("")}<input type="text" class="pw-own" data-own="${esc(f.id)}" data-keep="own:${esc(f.id)}" maxlength="120" value="${esc(custom)}" placeholder="${f.multi ? "Something else" : "Or type your own"}" aria-label="${esc(f.label)}: your own answer" autocomplete="off"></div></fieldset>`;
}
export function designStepHtml(m) {
  const t = m.type; const qs = arr(m.questions);
  return `<div class="pw-two"><label class="field">Project name<input type="text" data-text="name" data-keep="name" maxlength="80" value="${esc(m.name)}" placeholder="New Project" autocomplete="off"></label>`
    + `<label class="field">Create it in<span class="path-row"><input type="text" data-text="parentDir" data-keep="parentDir" value="${esc(m.parentDir)}" placeholder="Full path of the parent folder" spellcheck="false" autocomplete="off">${m.canBrowse ? `<button type="button" class="btn sm path-browse" data-browse data-keep="browse">Browse…</button>` : ""}</span></label></div>`
    + `<label class="field pw-pitch">What is it?<textarea rows="3" data-text="pitch" data-keep="pitch" maxlength="1200" placeholder="${esc(t.pitchHint)}">${esc(m.pitch)}</textarea></label>`
    + arr(t.fields).map((f) => chipFieldHtml(f, m.answers[f.id], m.custom[f.id])).join("")
    + `<section class="pw-ask"><div class="pw-askhead"><div><b>Follow-up questions</b><span>Optional. An AI reads your answers and asks what would change the design most.</span></div><button type="button" class="btn sm" data-ask data-keep="ask"${m.asking ? " disabled" : ""}>${m.asking ? "Thinking…" : qs.length ? "↻ Ask again" : "✨ Ask AI for follow-up questions"}</button></div>`
    + (m.askNote ? `<p class="pw-note" role="status">${esc(m.askNote)}</p>` : "")
    + qs.map((q, i) => `<div class="pw-q" role="group" aria-label="${esc(q.question)}"><b>${esc(q.question)}</b><div class="pw-chips">${arr(q.options).map((o, j) => `<button type="button" class="pw-chip${m.replies[q.id] === o ? " on" : ""}" data-q="${i}" data-opt="${j}" data-keep="q:${i}:${j}" aria-pressed="${m.replies[q.id] === o}">${esc(o)}</button>`).join("")}</div></div>`).join("") + `</section>`;
}
export function conceptCardHtml(s, c = {}) {
  const busy = c.busy; const has = Boolean(c.url); const id = esc(s.id);
  const pic = busy ? `<div class="pw-pic busy" role="status"><i class="pw-spin" aria-hidden="true"></i><span>${busy === "upload" ? "Adding your picture…" : "Painting… this can take a minute or two"}</span></div>`
    : has ? `<button type="button" class="pw-pic" data-zoom="${id}" data-keep="zoom:${id}" aria-label="View ${esc(s.label)} full size"><img src="${esc(withToken(c.url))}" alt="${esc(s.label)}"></button>`
      : `<div class="pw-pic">${PICTURE}<span>${esc(s.hint)}</span></div>`;
  const b = (attr, label, extra = "") => `<button type="button" class="btn sm${extra}" ${attr}="${id}" data-keep="${attr.slice(5)}:${id}">${label}</button>`;
  const acts = busy ? (busy === "upload" ? "" : b("data-cancel", "Cancel")) : has
    ? `<button type="button" class="btn sm pw-yes${c.approved ? " on" : ""}" data-approve="${id}" data-keep="approve:${id}" aria-pressed="${Boolean(c.approved)}">✓ ${c.approved ? "Approved" : "Yeah"}</button>${b("data-reroll", "↻ Reroll")}${b("data-tweak", "✎ Tweak")}${b("data-upload", "📎 Upload Image")}`
    : `${b("data-gen", "Generate", " primary")}${b("data-tweak", "✎ Tweak")}${b("data-upload", "📎 Upload Image")}`;
  return `<article class="pw-card${c.approved ? " ok" : ""}" data-slot="${id}" aria-label="${esc(s.label)}">${pic}<div class="pw-cbody"><b>${esc(s.label)}</b>${has && !busy ? `<small>${esc(BACKEND_LABELS[c.backend] || "")}</small>` : ""}${c.error ? `<p class="hs-err" role="alert">${esc(c.error)}</p>` : c.notice ? `<p class="pw-note">${esc(c.notice)}</p>` : ""}`
    + (c.tweakOpen && !busy ? `<div class="pw-tweak"><textarea rows="2" data-tweak-text="${id}" data-keep="tweak-text:${id}" maxlength="1000" placeholder="Say what should change, such as: colder light, larger hero" aria-label="Change for ${esc(s.label)}">${esc(c.tweak || "")}</textarea><button type="button" class="btn sm primary" data-tweak-go="${id}" data-keep="tweak-go:${id}">${has ? "Paint it again" : "Generate"}</button></div>` : "")
    + `<div class="pw-acts">${acts}</div></div></article>`;
}
export function conceptStepHtml(m) {
  const slots = arr(m.type.conceptSlots);
  const left = slots.filter((s) => !m.concepts[s.id]?.url && !m.concepts[s.id]?.busy).length;
  return `<div class="pw-askhead"><div><b>Approve the look you want to build</b><span>${esc(generatorLine(m.image))}</span></div><button type="button" class="btn sm primary" data-gen-all data-keep="gen-all"${left ? "" : " disabled"}>Generate All</button></div><div class="pw-cards">${slots.map((s) => conceptCardHtml(s, m.concepts[s.id])).join("")}</div>`;
}
const BUILD_TASKS = (m) => ["Create the project folders", m.approved ? `Save ${plural(m.approved, "approved picture")} as references` : "List the pictures that are still missing", m.methodReady === "approved" ? "Lock the approved method and write Wave 0" : "Write the discovery task for the open method", "Write the design bible and visual targets", "Make the first local git commit", ...(m.type.departments ? [`Give ${plural(m.type.departments, "Studio department")} their folders`] : ["Turn on Hive Studio"])];
export function buildStepHtml(m) {
  return `<div class="pw-build"><h3>${m.building ? `Building ${esc(m.name)}…` : m.buildError ? "The project was not finished" : `Ready to build ${esc(m.name)}`}</h3><ul>${BUILD_TASKS(m).map((t) => `<li>${m.building ? '<i class="pw-spin" aria-hidden="true"></i>' : '<i class="pw-dot" aria-hidden="true"></i>'}${esc(t)}</li>`).join("")}</ul>${m.buildError ? `<p class="hs-err" role="alert">${esc(m.buildError)}</p>` : `<p class="pw-note" role="status">${m.building ? "This usually takes a few seconds. " : ""}Nothing is uploaded.</p>`}</div>`;
}
export function launchStepHtml(m) {
  const r = m.result || {};
  const refs = arr(r.referencesCopied);
  const depts = arr(r.studio?.departments);
  return `<div class="pw-done"><div class="pw-donehead"><span>${TICK}</span><div><h3>${esc(r.project?.name || m.name)} is ready</h3><code>${esc(r.project?.path || "")}</code></div></div>`
    + `<div class="pw-facts"><div><b>${r.method?.status === "resolved" && r.method.active ? "Locked" : "Open"}</b><span>${r.method?.status === "resolved" ? "production method" : "method: discovery comes first"}</span></div><div><b>${refs.length}</b><span>${refs.length === 1 ? "approved picture" : "approved pictures"}</span></div><div><b>${depts.length}</b><span>${depts.length === 1 ? "Studio department" : "Studio departments"}</span></div><div><b>${r.gitCommitted ? "Yes" : "No"}</b><span>local git commit</span></div></div>`
    + (refs.length ? `<div class="pw-thumbs">${refs.map((x) => `<figure>${x.url ? `<button type="button" data-zoom="${esc(x.slotId)}" data-keep="zoom:${esc(x.slotId)}" aria-label="View ${esc(x.label)} full size"><img src="${esc(withToken(x.url))}" alt="${esc(x.label)}"></button>` : ""}<figcaption>${esc(x.label)}</figcaption></figure>`).join("")}</div>` : "")
    + (depts.length ? `<ul class="pw-depts">${depts.map((d) => `<li><span aria-hidden="true">${esc(d.icon)}</span><b>${esc(d.name)}</b><code>${arr(d.owns).length ? d.owns.map(esc).join("<br>") : "No folder yet"}</code></li>`).join("")}</ul>` : `<p class="pw-note">${r.studio?.enabled ? "Hive Studio is on with no departments. Queen Bee looks after every folder until you add one." : "Hive Studio is off for this project."}</p>`)
    + arr(r.warnings).map((w) => `<p class="hs-err" role="alert">${esc(w)}</p>`).join("") + `<p class="pw-note">No AI is running. Work starts when you ask Queen Bee for it.</p></div>`;
}
function footHtml(m) {
  const back = ["design", "concept", "method", "build"].includes(m.step) && !m.building ? `<button type="button" class="btn" data-back data-keep="back">Back</button>` : "";
  const cs = Object.values(m.concepts);
  const open = cs.filter((c) => c.url && !c.approved).length;
  const busy = cs.filter((c) => c.busy).length;
  const mt = m.step === "method" ? methodFoot(m.method, m.approved) : null;
  const hint = m.message ? `<span class="pw-msg err" role="alert">${esc(m.message)}</span>` : m.step === "concept" && busy ? `<span class="pw-msg">${plural(busy, "picture")} in progress</span>` : m.step === "concept" && open ? `<span class="pw-msg">${plural(open, "picture")} not approved, so ${open === 1 ? "it is" : "they are"} left out</span>` : `<span class="pw-msg">${mt ? esc(mt.hint) : m.step === "concept" ? "Next, an AI looks for the best way to build it" : ""}</span>`;
  const next = mt ? mt.next : m.step === "type" ? `<button type="button" class="btn primary" data-next data-keep="next"${m.type ? "" : " disabled"}>Next</button>`
    : m.step === "design" ? `<button type="button" class="btn primary" data-next data-keep="next"${m.checking ? " disabled" : ""}>${m.checking ? "Checking the folder…" : "Next"}</button>`
      : m.step === "concept" ? `<button type="button" class="btn primary" data-next data-keep="next"${busy ? " disabled" : ""}>${m.approved ? `Continue with ${plural(m.approved, "picture")}` : "Continue without pictures"}</button>`
        : m.step === "build" ? (m.building ? "" : `<button type="button" class="btn primary" data-next data-keep="next">${m.buildError ? "Try again" : "Create Project"}</button>`)
          : `<button type="button" class="btn" data-launch="setup" data-keep="setup">⚙ Tweak Studio Setup</button><button type="button" class="btn primary" data-launch="open" data-keep="open">▶ Open Project &amp; Launch Studio</button>`;
  return `<footer class="pw-foot">${back}${hint}${next}</footer>`;
}
/** The whole dialog for a view model (pure). */
export function wizardHtml(m) {
  const body = m.loadError ? `<p class="hs-err" role="alert">${esc(m.loadError)}</p><button type="button" class="btn sm" data-reload data-keep="reload">Try again</button>` : !m.types.length ? `<p class="pw-note" role="status">Loading…</p>`
    : m.step === "type" ? typeStepHtml(m) : m.step === "design" ? designStepHtml(m) : m.step === "concept" ? conceptStepHtml(m) : m.step === "method" ? methodStepHtml(m.method) : m.step === "build" ? buildStepHtml(m) : launchStepHtml(m);
  const zoom = m.zoom ? `<div class="pw-zoom" data-zoom-close><img src="${esc(withToken(m.zoom.url))}" alt="${esc(m.zoom.label)}"><button type="button" class="hs-x" data-zoom-close data-keep="zoom-close" aria-label="Close picture">×</button></div>` : "";
  return `<header class="pw-head"><h2>Guided Project Creator</h2>${stepsHtml(m.step)}<button type="button" class="hs-x" data-close data-keep="close" aria-label="Close"${m.building ? " disabled" : ""}>×</button></header><div class="pw-body" data-keep-scroll="step-${m.step}${m.step === "method" ? `-${m.method.phase}` : ""}">${body}</div>${footHtml(m)}${zoom}`;
}

// ==== One session — dialog, state and focus ====
/**
 * deps: { modal, confirmBox, toast, api, storage (drafts), pickFolder(title) | null, onCreated(result), openProject(result, { setup }) }.
 * -> { open(), isOpen }
 */
export function createProjectWizard({ modal, confirmBox, toast, api, storage = globalThis.localStorage, pickFolder = null, onCreated = () => {}, openProject }) {
  let session = null; // one open dialog

  function open() {
    if (session) { if (session.live()) return true; session.end(); } // replaced by another dialog: that session is over
    let closed = false;
    const runs = new Map();
    let asking = null; // slot id -> AbortController
    const m = { step: "type", draft: readDraft(storage), types: [], image: null, type: null, typeId: null, name: "", parentDir: "", pitch: "", answers: {}, custom: {}, questions: [], replies: {}, askNote: "", asking: false, concepts: {}, canBrowse: Boolean(pickFolder), message: "", loadError: "", checking: false, building: false, buildError: "", result: null, zoom: null, approved: 0 };
    const { back, close } = modal(`<div class="modal pw" aria-label="Guided Project Creator" tabindex="-1"></div>`, { onDismiss: () => end() }); const el = back.querySelector(".pw");
    const render = () => {
      if (closed) return;
      m.method = method.state;
      m.methodReady = method.ready() && method.state.approval ? "approved" : "open";
      m.approved = Object.values(m.concepts).filter((c) => c.approved).length;
      paint(el, wizardHtml(m));
      saveSoon();
    };
    const focusOn = (sel) => {
      const f = el.querySelector(sel);
      (f || el).focus({ preventScroll: true });
    };
    const slotOf = (id) => arr(m.type?.conceptSlots).find((s) => s.id === id);
    const concept = (id) => (m.concepts[id] ||= {});
    const approvedNow = () => Object.entries(m.concepts).filter(([, c]) => c.approved && c.name).map(([slotId, c]) => ({ slotId, attachmentName: c.name, prompt: c.prompt || "", notes: c.backend === "upload" ? "Supplied by the project owner." : c.tweak || "" }));
    const method = createMethodStep({
      api, inputs: () => ({ typeId: m.typeId, name: m.name.trim(), answers: answersNow(), followUps: followUps(), approvedConcepts: approvedNow() }), render: () => render(), focusOn: (sel) => { if (!closed && m.step === "method")
        focusOn(sel); },
      done: () => {
        if (closed) return;
        m.message = "";
        m.buildError = "";
        m.step = "build";
        render();
        focusOn("[data-next]");
      }, fail: (text) => {
        m.message = text;
        render();
      },
    });
    // ==== Draft and closing — nothing typed is lost ====
    // the draft: everything the user typed, picked and approved, never a running request
    let saving = null;
    const KEPT = ["url", "name", "prompt", "backend", "approved", "tweak"];
    function saveNow() {
      clearTimeout(saving); saving = null; if (!m.typeId || !dirty()) return; // an empty dialog never replaces a kept draft
      const concepts = Object.fromEntries(Object.entries(m.concepts).filter(([, c]) => c.url).map(([id, c]) => [id, Object.fromEntries(KEPT.map((k) => [k, c[k]]))]));
      const d = { v: 1, at: Date.now(), step: m.step === "build" ? "method" : m.step, typeId: m.typeId, name: m.name, parentDir: m.parentDir, pitch: m.pitch, answers: m.answers, custom: m.custom, questions: m.questions, replies: m.replies, concepts, method: method.save() };
      try {
        storage?.setItem(DRAFT_KEY, JSON.stringify(d));
      } catch { /* storage full or off: the open dialog still works */ }
    }
    const saveSoon = () => { if (!saving && !closed) saving = setTimeout(saveNow, 400); };
    const dropDraft = () => {
      clearTimeout(saving);
      saving = null;
      m.draft = null;
      try { storage?.removeItem(DRAFT_KEY); } catch { /* nothing kept */ }
    };
    function openDraft() {
      const d = m.draft;
      const type = m.types.find((t) => t.id === d?.typeId);
      if (!type) {
        dropDraft();
        render();
        return;
      }
      m.draft = null;
      Object.assign(m, { typeId: type.id, type, name: String(d.name || ""), parentDir: String(d.parentDir || m.parentDir), pitch: String(d.pitch || ""), answers: d.answers || {}, custom: d.custom || {}, questions: arr(d.questions), replies: d.replies || {}, concepts: d.concepts || {}, step: ["build", "launch"].includes(d.step) ? "method" : d.step, message: "" });
      method.restore(d.method);
      render();
      focusOn(".pw-foot .btn.primary");
    }
    function end() {
      if (closed) return;
      if (m.step !== "launch") saveNow();
      closed = true;
      clearTimeout(saving);
      method.stop();
      if (session === me) session = null;
      window.removeEventListener("keydown", onEsc, true);
      asking?.abort();
      for (const r of runs.values()) r.abort();
      runs.clear();
    }
    const finish = () => {
      end();
      close();
    };
    const dirty = () => m.step !== "launch" && Boolean(m.name.trim() || m.pitch.trim() || Object.keys(m.answers).length || Object.values(m.custom).some(Boolean) || Object.values(m.concepts).some((c) => c.url || c.busy));
    let asked = false;
    async function tryClose() {
      if (asked) return;
      if (m.building) {
        toast("The project is being created. One moment.", { ms: 2000 });
        return;
      }
      if (dirty()) {
        asked = true;
        let yes;
        try {
          yes = await confirmBox({ title: "Close this project?", text: `Your answers, pictures and method stay here as a draft for 7 days.${runs.size || method.busy ? " What the AI is doing right now stops." : ""}`, ok: "Close", danger: false, overlay: true });
        } finally {
          asked = false;
        }
        if (!yes || m.building) return;
      }
      if (!closed) finish();
    }
    // Esc closes the innermost thing first and never drops answers silently
    function onEsc(e) {
      if (e.key !== "Escape" || e.defaultPrevented || overlayAbove(el) || !el.isConnected) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (m.zoom) closeZoom(); else tryClose();
    }
    const me = { live: () => el.isConnected && !back.hidden, end };
    window.addEventListener("keydown", onEsc, true);
    back.onmousedown = (e) => { if (e.target === back) tryClose(); };
    session = me;
    const closeZoom = () => {
      const id = m.zoom?.id;
      m.zoom = null;
      render();
      focusOn(`[data-zoom="${id}"]`);
    };

    // ==== Work of the steps — questions, pictures, checks and the build ====
    async function load() {
      m.loadError = "";
      render();
      try {
        const r = await api("/api/v2/wizard/meta");
        if (closed) return;
        m.types = arr(r?.types);
        m.image = r?.image || {};
        m.parentDir ||= r?.defaultParentDir || "";
      } catch (e) {
        if (closed) return;
        m.loadError = `The wizard could not be loaded: ${e.message}`;
      }
      render();
      focusOn(m.loadError ? "[data-reload]" : m.draft ? "[data-draft-open]" : "[data-type]");
    }
    /** Every answer in the shape the server takes: a typed answer replaces the option, or joins it where many are allowed. */
    const answersNow = () => {
      const out = { title: m.name.trim(), pitch: m.pitch.trim() };
      for (const f of arr(m.type?.fields)) {
        const own = (m.custom[f.id] || "").trim();
        const v = m.answers[f.id];
        out[f.id] = f.multi ? [...arr(v), ...(own ? [own] : [])] : own || v || "";
      }
      return out;
    };
    const followUps = () => m.questions.filter((q) => m.replies[q.id]).map((q) => ({ question: q.question, answer: m.replies[q.id] }));

    async function ask() {
      if (m.asking) return;
      m.asking = true;
      m.askNote = "";
      render();
      const ctl = asking = new AbortController();
      const typeId = m.typeId;
      try {
        const r = await api("/api/v2/wizard/questions", { typeId, answers: answersNow() }, { signal: ctl.signal });
        if (closed || typeId !== m.typeId) return;
        m.questions = arr(r?.questions);
        m.replies = {};
        m.askNote = r?.notice || "";
      } catch (e) {
        if (closed || ctl.signal.aborted) return;
        m.askNote = e.message;
      } finally {
        if (asking === ctl) {
          asking = null;
          m.asking = false;
          render();
        }
      }
    }
    /** SAVE is only ever bypassed after a yes in this dialog. -> the backend to ask for, or false */
    async function backendToUse() {
      const first = m.image?.preferredImageBackend; // a paid service the page names is asked for by that name, never found by itself
      if (first) return PAID_BACKENDS.includes(first) ? first : null;
      if (!m.image?.geminiOnSave) { // v2.8.4: Nano Banana is cooling down and nothing else can paint
        if (!m.image?.nanoBananaCoolingDown || !m.image?.hasGeminiSeat || m.image.geminiAtLimit) return null;
        return (await confirmBox({ title: "Try Nano Banana while it is cooling down?", text: "Gemini's image tool reported its own limit, so this will probably fail until it resets.", ok: "Try anyway", danger: false, overlay: true })) ? "gemini" : false;
      }
      if (m.saveOk) return "gemini";
      const yes = await confirmBox({ title: "Use Gemini while it is on SAVE?", text: "Gemini is set to SAVE. It is used only for the pictures in this dialog.", ok: "Use Gemini", danger: false, overlay: true });
      if (yes) m.saveOk = true;
      return yes ? "gemini" : false;
    }
    async function generate(ids, named = null) {
      const backend = named || await backendToUse();
      if (backend === false || closed) return;
      const unpaid = []; // slots nothing free could paint
      await Promise.all(ids.filter((id) => !runs.has(id)).map(async (id) => {
        const c = concept(id);
        const was = Boolean(c.approved);
        const ctl = new AbortController();
        // One controller per picture: each can be stopped alone, and closing the dialog stops all of them.
        runs.set(id, ctl);
        Object.assign(c, { busy: "generate", error: "", notice: "", approved: false });
        render();
        try {
          const r = await api("/api/v2/wizard/concept", { typeId: m.typeId, slotId: id, answers: { ...answersNow(), followUps: followUps() }, customPrompt: c.tweak || "", backend }, { signal: ctl.signal });
          Object.assign(c, { url: r.url, name: r.name, prompt: r.prompt || "", backend: r.backend, notice: r.notice || "", tweakOpen: false });
        } catch (e) { c.approved = was; if (!ctl.signal.aborted) { c.error = e.message; if (e.data?.code === "paid_confirm") unpaid.push(id); } } finally { if (runs.get(id) === ctl) runs.delete(id); c.busy = null; render(); }
      }));
      if (closed) return; // v2.8.4: a generator may have hit its limit just now, so the next click knows what is left
      try {
        const r = await api("/api/v2/wizard/meta");
        if (!closed && r?.image) {
          m.image = r.image;
          render();
        }
      } catch { /* the old line stays */ }
      const paid = named ? null : arr(m.image?.order).find((id) => PAID_BACKENDS.includes(id));
      if (!unpaid.length || !paid || closed) return;
      const yes = await confirmBox({ title: "Use a paid image service?", text: `The free generators could not make ${plural(unpaid.length, "picture")}. ${BACKEND_LABELS[paid]} can.`, ok: `Generate ${plural(unpaid.length, "picture")}`, danger: false, overlay: true });
      if (yes && !closed) await generate(unpaid, paid);
    }
    function upload(id) {
      const input = Object.assign(document.createElement("input"), { type: "file", accept: "image/png,image/jpeg,image/webp" });
      input.onchange = () => { if (input.files?.[0]) void useFile(id, input.files[0]); };
      input.click();
    }
    async function useFile(id, file) {
      const c = concept(id);
      if (c.busy || closed) return;
      const ctl = new AbortController();
      runs.set(id, ctl);
      Object.assign(c, { busy: "upload", error: "", notice: "" });
      render();
      try {
        if (!["image/png", "image/jpeg", "image/webp"].includes(file.type))
          throw new Error("Use a PNG, JPEG or WebP picture.");
        const p = await prepareImageAttachment(file, { name: file.name });
        const r = await api("/api/v2/wizard/upload", { typeId: m.typeId, slotId: id, name: p.name, dataUrl: p.dataUrl }, { signal: ctl.signal });
        Object.assign(c, { url: r.url, name: r.name, prompt: "", backend: "upload", approved: true, tweakOpen: false }); // choosing a file is the approval
      } catch (e) {
        if (!ctl.signal.aborted) c.error = e.message;
      } finally {
        if (runs.get(id) === ctl) runs.delete(id);
        c.busy = null;
        render();
      }
    }
    async function toConcepts() {
      if (m.checking) return;
      m.message = "";
      if (!m.name.trim()) {
        m.message = "Give the project a name.";
        render();
        focusOn('[data-text="name"]');
        return;
      }
      if (!m.parentDir.trim()) {
        m.message = "Choose the folder to create it in.";
        render();
        focusOn('[data-text="parentDir"]');
        return;
      }
      m.checking = true;
      render();
      try {
        const r = await api("/api/v2/wizard/check-target", { parentDir: m.parentDir.trim(), name: m.name.trim() });
        if (!r?.ok) m.message = r?.error || "That folder cannot be used.";
      } catch (e) {
        m.message = e.message;
      }
      m.checking = false;
      if (closed) return;
      if (!m.message) m.step = "concept";
      render();
      focusOn(m.message ? '[data-text="parentDir"]' : "[data-gen-all]:not([disabled]), [data-next]");
    }
    async function build() {
      if (m.building || runs.size) return;
      if (method.invalidate() || !method.ready()) {
        m.step = "method";
        render();
        return;
      }
      m.step = "build";
      m.building = true;
      m.buildError = "";
      m.message = "";
      render();
      focusOn(".none");
      try {
        m.result = await api("/api/v2/wizard/scaffold", { typeId: m.typeId, name: m.name.trim(), parentDir: m.parentDir.trim(), answers: answersNow(), followUps: followUps(), approvedConcepts: approvedNow(), method: method.scaffoldValue(), enableStudio: true });
        m.step = "launch";
        dropDraft();
      } catch (e) { m.buildError = e.message; if (e.data?.code === "method_approval_stale") { method.reset(e.message); m.buildError = ""; m.step = "method"; } }
      m.building = false;
      if (m.result) {
        try { await onCreated(m.result); } catch { /* the sidebar catches up with the next refresh */ }
        if (closed) {
          toast(`${m.result.project?.name || "The project"} was created`, { ms: 2600 });
          return;
        }
      }
      render();
      focusOn(m.result ? '[data-launch="open"]' : "[data-next]");
    }
    async function launch(setup) {
      const r = m.result;
      finish();
      await openProject(r, { setup });
    }

    // ==== Typing and clicks ====
    el.addEventListener("input", (e) => {
      const t = e.target;
      m.message = "";
      saveSoon();
      if (t.dataset.text) {
        m[t.dataset.text] = t.value;
        return;
      }
      if (t.dataset.tweakText) {
        concept(t.dataset.tweakText).tweak = t.value;
        return;
      }
      if (t.dataset.own) {
        const was = Boolean(m.custom[t.dataset.own]);
        m.custom[t.dataset.own] = t.value;
        if (was !== Boolean(t.value) && !e.isComposing) render();
      }
    });
    el.addEventListener("compositionend", () => render());
    el.addEventListener("click", async (e) => {
      const at = (s) => e.target.closest(s);
      const val = (s, k) => at(s)?.dataset[k];
      if (at("[data-zoom-close]")) {
        closeZoom();
        return;
      }
      if (at("[data-close]")) {
        tryClose();
        return;
      }
      if (at("[data-reload]")) {
        load();
        return;
      }
      if (at("[data-draft-open]")) {
        openDraft();
        return;
      }
      if (at("[data-draft-drop]")) {
        dropDraft();
        render();
        focusOn("[data-type]");
        return;
      }
      if (m.step === "method" && method.click(e)) return;
      const ty = val("[data-type]", "type");
      if (ty) {
        if (ty !== m.typeId) {
          asking?.abort();
          asking = null;
          for (const r of runs.values()) r.abort();
          runs.clear();
          method.reset();
          Object.assign(m, { typeId: ty, type: m.types.find((x) => x.id === ty), answers: {}, custom: {}, questions: [], replies: {}, askNote: "", asking: false, concepts: {} });
        }
        render();
        return;
      }
      const ch = at("[data-chip]");
      if (ch) {
        const f = m.type.fields.find((x) => x.id === ch.dataset.chip);
        const o = f.options[Number(ch.dataset.opt)];
        const cur = m.answers[f.id];
        if (f.multi) m.answers[f.id] = arr(cur).includes(o) ? cur.filter((x) => x !== o) : [...arr(cur), o];
        else {
          const off = cur === o && !m.custom[f.id];
          m.custom[f.id] = "";
          if (off) delete m.answers[f.id]; else m.answers[f.id] = o;
        }
        render();
        return;
      }
      const qb = at("[data-q]");
      if (qb) {
        const q = m.questions[Number(qb.dataset.q)];
        const o = q.options[Number(qb.dataset.opt)];
        if (m.replies[q.id] === o) delete m.replies[q.id]; else m.replies[q.id] = o;
        render();
        return;
      }
      if (at("[data-ask]")) {
        ask();
        return;
      }
      if (at("[data-browse]")) {
        try {
          const d = await pickFolder("Choose where to create the project");
          if (typeof d === "string" && d && !closed) {
            m.parentDir = d;
            m.message = "";
            render();
          }
        } catch (err) {
          m.message = `Folder picker: ${err?.message || err}`;
          render();
        }
        return;
      }
      if (at("[data-gen-all]")) {
        generate(arr(m.type.conceptSlots).map((s) => s.id).filter((id) => !m.concepts[id]?.url && !m.concepts[id]?.busy));
        return;
      }
      const gen = val("[data-gen]", "gen") || val("[data-reroll]", "reroll") || val("[data-tweak-go]", "tweakGo");
      if (gen) {
        generate([gen]);
        return;
      }
      const stop = val("[data-cancel]", "cancel");
      if (stop) {
        runs.get(stop)?.abort();
        return;
      }
      const yes = val("[data-approve]", "approve");
      if (yes) {
        concept(yes).approved = !concept(yes).approved;
        render();
        return;
      }
      const tw = val("[data-tweak]", "tweak");
      if (tw) {
        const c = concept(tw);
        c.tweakOpen = !c.tweakOpen;
        render();
        if (c.tweakOpen) focusOn(`[data-tweak-text="${tw}"]`);
        return;
      }
      const up = val("[data-upload]", "upload");
      if (up) {
        upload(up);
        return;
      }
      const z = val("[data-zoom]", "zoom");
      if (z) {
        m.zoom = { id: z, url: m.concepts[z]?.url || arr(m.result?.referencesCopied).find((r) => r.slotId === z)?.url, label: slotOf(z)?.label || "Picture" };
        render();
        focusOn("button[data-zoom-close]");
        return;
      }
      if (at("[data-back]")) {
        m.message = "";
        m.buildError = "";
        method.cancel();
        m.step = WIZARD_STEPS[Math.max(0, stepAt(m.step) - 1)].id;
        render();
        focusOn(".pw-foot .btn.primary");
        return;
      }
      if (at("[data-next]")) {
        m.message = "";
        if (m.step === "type" && m.type) {
          m.step = "design";
          render();
          focusOn('[data-text="name"]');
        } else if (m.step === "design") toConcepts();
        else if (m.step === "concept" && !runs.size) {
          m.step = "method";
          method.enter();
          render();
        } else if (m.step === "method" && method.ready()) {
          m.step = "build";
          render();
          focusOn("[data-next]");
        } else if (m.step === "build") build();
        return;
      }
      const go = val("[data-launch]", "launch");
      if (go) launch(go === "setup");
    });
    load();
    return true;
  }
  return { open, get isOpen() { return Boolean(session?.live()); } };
}
