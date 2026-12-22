// v2.5.0 Wave 3: Settings › CLI & Model Updates (DOM-only inside #modalBack, GPU-00 / MNU-07: in-flow <details>, no
// popovers). One consolidated screen over GET/POST /api/v2/cli-updates/*:
//   - installed CLIs with install channel (Native / npm), version, busy / lock badge, 1-click Update Now and a top
//     Check for Updates;
//   - an expandable per-CLI model list: the resolved model of each seat with evidence badges (Live verified, Catalog,
//     Cached, Stale, Follow latest, Pinned, Upgrade available) and a 1-click Upgrade on a pinned seat that has a newer
//     eligible same-family model (POST /upgrade-pin — the ONLY non-Settings pin writer, MOD-02);
//   - three independent toggles: Auto-update CLIs (default OFF), Auto-reconcile local CLI caches (default ON),
//     Auto-refresh online model catalog (default ON).
// Every CLI / model string is untrusted and passes through esc().
import { esc } from "./api.js";

export const CLI_UPDATE_TOGGLES = Object.freeze([
  Object.freeze({ key: "autoUpdateClis", label: "Auto-update CLIs", desc: "Runs each CLI's official update in the background, never while a bee is using it.", dflt: false }),
  Object.freeze({ key: "autoReconcileLocal", label: "Auto-reconcile local CLI caches", desc: "Re-reads what each installed CLI can run (agy models, Codex model cache, Claude version) on its own timer.", dflt: true }),
  Object.freeze({ key: "autoRefreshModels", label: "Auto-refresh online model catalog", desc: "Fetches the public Hivemind models.json so new models (e.g. Opus 5.6) reach the pickers without a release.", dflt: true }),
]);
/** CLIs shown first, in this order; other watched CLIs follow when installed. */
export const CLI_ORDER = Object.freeze(["claude", "codex", "agy", "opencode", "cursor", "grok"]);
export const CLI_NAME = Object.freeze({ claude: "Claude Code", codex: "Codex", agy: "Antigravity", opencode: "OpenCode", cursor: "Cursor Agent", grok: "Grok" });
const DAY = 24 * 3600_000;

export function channelLabel(ch) { return ch === "native" ? "Native" : ch === "npm" ? "npm" : "Unknown"; }

/** The toggles' current values from a status payload (each falls back to its documented default). */
export function toggleValues(st) {
  return Object.fromEntries(CLI_UPDATE_TOGGLES.map((t) => [t.key, typeof st?.[t.key] === "boolean" ? st[t.key] : t.dflt]));
}

/** Seats grouped by the CLI they run on (the server tags each seat with `cli` from SEAT_TO_CLI). */
export function seatsByCli(models) {
  const out = {};
  for (const [id, s] of Object.entries(models?.seats || {})) {
    const cli = s?.cli || id.split(":")[0];
    (out[cli] ||= []).push({ seatId: id, ...s });
  }
  return out;
}

/** v2.5.0 (#23): the server's per-seat verification evidence -> its badge. */
export const EVIDENCE_BADGE = Object.freeze({ live: "Live verified", cached: "Cached", catalog: "Catalog", unavailable: "Unavailable" });

/** Evidence badges for one resolved seat (honest: only what the status payload actually shows). */
export function evidenceBadges(seat, models, now = Date.now()) {
  const out = [];
  if (!seat) return out;
  const unavailable = seat.pinUnavailable || seat.evidence === "unavailable";
  if (Object.hasOwn(EVIDENCE_BADGE, seat.evidence || "")) {
    // per-seat / per-model evidence from GET /api/v2/cli-updates/status: never "Live verified" for a model the live
    // listing does not contain
    out.push(EVIDENCE_BADGE[seat.evidence]);
  } else {
    // legacy payload (no per-seat evidence): a CLI-wide listing is never shown as "Live verified" for an unavailable pin
    const ev = seat.cli === "agy" ? models?.evidence?.agy : seat.cli === "codex" ? models?.evidence?.codex : null;
    if (!unavailable && ev && Number(ev.checkedAt)) out.push(now - Number(ev.checkedAt) <= DAY ? "Live verified" : "Stale");
  }
  const fetched = Number(models?.remote?.fetchedAt) || 0;
  if (!fetched) out.push("Catalog");
  else out.push(now - fetched <= DAY ? "Catalog" : now - fetched <= 7 * DAY ? "Cached" : "Stale");
  out.push(seat.pinned || seat.source === "pin" ? "Pinned" : "Follow latest");
  if (seat.upgradeAvailable?.id) out.push("Upgrade available");
  if (unavailable) out.push("Unavailable");
  return [...new Set(out)];
}

const BADGE_KIND = Object.freeze({ "Live verified": "ok", Catalog: "info", Cached: "info", Stale: "warn", "Follow latest": "info", Pinned: "pin", "Upgrade available": "up", Unavailable: "warn" });
const badgeHtml = (b) => `<span class="cliu-badge" data-kind="${BADGE_KIND[b] || "info"}">${esc(b)}</span>`;

export function seatRowHtml(seat, models, now = Date.now()) {
  const up = seat.pinned && seat.upgradeAvailable?.id
    ? `<button type="button" class="btn sm primary" data-cliu-upgrade="${esc(seat.seatId)}" data-model="${esc(seat.upgradeAvailable.id)}">Upgrade to ${esc(seat.upgradeAvailable.label || seat.upgradeAvailable.id)}</button>` : "";
  return `<div class="cliu-seat" data-seat="${esc(seat.seatId)}"><div class="cliu-seat-main"><b>${esc(seat.label || seat.id || "No model")}</b><small class="muted">${esc(seat.seatLabel || seat.seatId)}${seat.id ? ` · ${esc(seat.id)}` : ""}</small></div>
    <div class="cliu-badges">${evidenceBadges(seat, models, now).map(badgeHtml).join("")}</div>${up}</div>`;
}

export function cliRowHtml(id, cli, seats, models, { open = false, now = Date.now() } = {}) {
  const busy = Boolean(cli?.busy || cli?.lock || cli?.updating);
  const holder = cli?.lock ? (cli.lock.label || cli.lock.op || "update") : cli?.busy ? "in use by a bee" : "";
  const version = cli?.version ? `v${cli.version}` : "version unknown";
  const latest = cli?.updateAvailable && cli?.latestVersion ? ` → v${cli.latestVersion} available` : "";
  const list = (seats || []).map((s) => seatRowHtml(s, models, now)).join("");
  return `<div class="cliu-cli" data-cliu-cli="${esc(id)}"><div class="cliu-row"><div class="cliu-main"><b>${esc(CLI_NAME[id] || cli?.label || id)}</b>
      <span class="cliu-pill" data-channel="${esc(cli?.channel || "unknown")}">${esc(channelLabel(cli?.channel))}</span><span class="muted">${esc(version)}${esc(latest)}</span>
      ${busy ? `<span class="cliu-badge" data-kind="warn" data-cliu-busy>Busy · ${esc(holder)}</span>` : ""}</div>
    <button type="button" class="btn sm${cli?.updateAvailable ? " primary" : ""}" data-cliu-update="${esc(id)}" ${busy || cli?.updatable === false ? "disabled" : ""}>Update Now</button></div>
    ${list ? `<details class="cliu-models" data-cliu-models="${esc(id)}"${open ? " open" : ""}><summary>Models <span class="plg-count">${(seats || []).length}</span></summary>${list}</details>` : ""}</div>`;
}

export function cliUpdatesHtml(st, { open = new Set(), now = Date.now(), busy = false } = {}) {
  if (!st) return `<div class="set-sec cliu"><h3>CLI &amp; Model Updates</h3><p class="desc">Loading…</p></div>`;
  const tv = toggleValues(st);
  const bySeat = seatsByCli(st.models);
  const ids = [...CLI_ORDER.filter((id) => st.clis?.[id]), ...Object.keys(st.clis || {}).filter((id) => !CLI_ORDER.includes(id))];
  const installed = ids.filter((id) => st.clis[id]?.installed || st.clis[id]?.version);
  const missing = ids.filter((id) => !installed.includes(id));
  const toggles = CLI_UPDATE_TOGGLES.map((t) => `<label class="toggle"><span>${esc(t.label)}<small>${esc(t.desc)}</small></span><input type="checkbox" class="sw" data-cliu-toggle="${t.key}" ${tv[t.key] ? "checked" : ""}></label>`).join("");
  const m = st.models || {};
  const catalogLine = m.error ? esc(m.error) : `Model catalog${m.catalogVersion ? ` ${esc(m.catalogVersion)}` : ""}${m.remote?.fetchedAt ? ` · online copy from ${esc(new Date(m.remote.fetchedAt).toLocaleString())}` : " · built-in"}${m.refreshing ? " · refreshing…" : ""}${m.cacheWrite?.ok === false ? " · session only" : ""}`;
  return `<div class="set-sec cliu" data-cliu><h3>CLI &amp; Model Updates</h3>
    <p class="desc">Installed CLIs, their install channel and the model each seat resolves to. New models arrive inside each seat's own family and only when the installed CLI can run them; your pinned models are never changed without a click.</p>
    <div class="ext-actions"><button type="button" class="btn sm primary" data-cliu-check ${busy ? "disabled" : ""}>${busy ? "Checking…" : "Check for Updates"}</button><span class="muted" data-cliu-catalog>${catalogLine}</span></div>
    <div class="cliu-list">${installed.map((id) => cliRowHtml(id, st.clis[id], bySeat[id], st.models, { open: open.has(id), now })).join("") || `<span class="muted">No supported CLI is installed yet.</span>`}</div>
    ${missing.length ? `<p class="desc muted">Not installed: ${missing.map((id) => esc(CLI_NAME[id] || id)).join(", ")}</p>` : ""}
    <h3 style="margin-top:14px">Automatic updates</h3><div class="opt-card">${toggles}</div></div>`;
}

/**
 * v2.5.0 (#20): monotonic request sequencing. `next()` numbers a request BEFORE its await; `accept(n)` applies a
 * response only when it is newer than the last applied one, so an older, slower status / config reply never flips a
 * toggle (or the whole screen) backwards.
 */
export function createCliuSequencer() {
  let issued = 0; let applied = 0;
  return Object.freeze({
    next: () => ++issued,
    accept(n) { if (!(n > applied)) return false; applied = n; return true; },
    get latest() { return issued; },
  });
}

/**
 * Mount Settings › CLI & Model Updates into `c`.
 * deps: { api(path, body?), toast, onPinUpgraded(seat, modelId, pins) } -> { reload }
 * `onPinUpgraded` lets Settings sync its draft + saved baseline so a later Save never reverts the upgrade (#12).
 */
export function renderCliUpdates(c, { api, toast = () => {}, onPinUpgraded = null }) {
  let st = null; let busy = false;
  const open = new Set();
  const seq = createCliuSequencer();
  const toggleSeq = {}; // key -> the newest config request number for that toggle
  const draw = () => {
    c.innerHTML = cliUpdatesHtml(st, { open, busy });
    c.querySelectorAll("details[data-cliu-models]").forEach((d) => (d.ontoggle = () => { if (d.open) open.add(d.dataset.cliuModels); else open.delete(d.dataset.cliuModels); }));
  };
  const load = async () => {
    const n = seq.next();
    let r;
    try { r = await api("/api/v2/cli-updates/status"); } catch (e) {
      if (n !== seq.latest) return; // a newer request owns the screen
      c.innerHTML = `<div class="set-sec"><h3>CLI &amp; Model Updates</h3><p class="desc">${esc(e.message)}</p></div>`; return;
    }
    if (!seq.accept(n)) return; // an older, slower status reply never overwrites a newer one
    st = r;
    draw();
  };
  c.onclick = async (e) => {
    const b = e.target.closest?.("button");
    if (!b || !c.contains(b)) return;
    if ("cliuCheck" in b.dataset) {
      busy = true; draw();
      try { await api("/api/v2/cli-updates/refresh", {}); toast("Checked every CLI and the model catalog"); } catch (err) { toast(err.message, { error: true }); }
      busy = false; await load();
    } else if (b.dataset.cliuUpdate) {
      b.disabled = true; b.textContent = "Updating…";
      try {
        const r = await api("/api/v2/cli-updates/update-cli", { cliId: b.dataset.cliuUpdate });
        toast(r?.status === "unchanged" ? `${CLI_NAME[b.dataset.cliuUpdate] || b.dataset.cliuUpdate} is already up to date` : `${CLI_NAME[b.dataset.cliuUpdate] || b.dataset.cliuUpdate} updated${r?.version ? ` to v${r.version}` : ""}`);
      } catch (err) { toast(err.message, { error: true }); }
      await load();
    } else if (b.dataset.cliuUpgrade) {
      b.disabled = true;
      const seat = b.dataset.cliuUpgrade; const modelId = b.dataset.model;
      try {
        const r = await api("/api/v2/cli-updates/upgrade-pin", { seat, modelId });
        if (r && r.ok === false) throw new Error(r.error || "upgrade failed");
        // #12: Settings syncs draft.modelPins AND its saved baseline, so a later Save never reverts the upgrade
        try { onPinUpgraded?.(seat, modelId, r?.pins || null); } catch { /* Settings closed meanwhile */ }
        toast(`Pinned seat upgraded to ${modelId}`);
      } catch (err) { toast(err.message, { error: true }); }
      await load();
    }
  };
  c.onchange = async (e) => {
    const t = e.target;
    const key = t?.dataset?.cliuToggle;
    if (!key) return;
    const n = seq.next(); toggleSeq[key] = n;
    const want = t.checked;
    try {
      const r = await api("/api/v2/cli-updates/config", { [key]: want });
      if (!seq.accept(n)) return; // a newer status / config reply already applied: never flip back
      st = { ...(st || {}), ...r }; draw();
    } catch (err) {
      toast(err.message, { error: true });
      if (toggleSeq[key] === n && t.isConnected) t.checked = !want; // revert only the newest request for this toggle
    }
  };
  // a refreshed catalog (`models` SSE, forwarded by app.js) re-reads the screen while it is open
  const off = () => globalThis.window?.removeEventListener?.("hmd:models", onModels);
  const onModels = () => { if (!c.isConnected || c.cliuOff !== off) { off(); return; } load(); };
  c.cliuOff?.(); // a re-render of this section replaces the previous listener instead of stacking another
  c.cliuOff = off;
  globalThis.window?.addEventListener?.("hmd:models", onModels);
  draw();
  load();
  return { reload: load };
}

/**
 * The `models` SSE `notices` -> ONE toast text for the notices not announced yet in this window (deduplicated per
 * `<kind>:<seat>:<model>`; the server's ledger already dedupes across restarts). "" when nothing is new.
 */
export function newModelsToast(notices, seen) {
  const fresh = (Array.isArray(notices) ? notices : []).filter((n) => {
    if (!n || typeof n !== "object" || !n.model) return false;
    const k = `${n.kind}:${n.seat}:${n.model}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const ready = [...new Set(fresh.filter((n) => n.kind === "ready").map((n) => String(n.label || n.model)))];
  const up = [...new Set(fresh.filter((n) => n.kind === "upgrade").map((n) => String(n.label || n.model)))];
  const parts = [];
  if (ready.length) parts.push(`New models ready: ${ready.join(", ")}`);
  if (up.length) parts.push(`${up.join(", ")} available for pinned seats`);
  return parts.join(" · ");
}
