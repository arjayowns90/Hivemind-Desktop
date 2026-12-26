// /api/v2/media/* (v2.11.0). For the desktop window only: a change needs the app token in the X-Hivemind-Token header (a
// token in the address, as pictures and players use it, can only read). Bee tokens and the phone gateway never get here.
import { LOCAL_IMAGE_TOKEN_HEADER } from "./local_image.mjs";
import { mediaTypeFor, parseByteRange } from "./local_open.mjs";

export const MEDIA_PATH = /^\/api\/v2\/media\/([a-z-]+)(?:\/([\w-]{1,80}))?(?:\/([a-z-]+))?$/;
const PICTURE_BODY = 56 * 1024 * 1024; // one 40 MB picture as base64
const err = (status, message, code) => Object.assign(new Error(message), { status, code });

/** `authOn` is only believed when it is really true: without the desktop sign-on nothing here may spend or sign in. */
export function createMediaRoutes({ media, readBody, send, sendFileStream, authOn = undefined }) {
  const ok = (res, obj, status = 200) => { send(res, status, obj); return true; };
  const input = async (req, limit = 256 * 1024) => { const v = await readBody(req, limit); if (!v || typeof v !== "object" || Array.isArray(v)) throw err(400, "a JSON object is required"); return v; };
  const POST = {
    // storyboard
    "boards": (m, b) => ({ board: m.lib.boards.create(b) }),
    "shots": (m, b) => ({ shot: m.lib.shots.create(b) }),
    "shots/reorder": (m, b) => ({ shots: m.lib.shots.reorder(b) }),
    "bible": (m, b) => ({ entry: m.lib.bible.create(b) }),
    "drafts/request": (m, b) => m.draftRequest(b), "drafts/import": (m, b) => ({ shots: m.importDrafts(b) }),
    // files
    "assets/import": async (m, b) => ({ asset: await m.lib.assets.importPickedFile(b) }),
    "assets/picture": async (m, b) => ({ asset: await m.lib.assets.importBytes(b) }),
    "assets/folder": (m, b) => m.openFolder(b.projectId, b.group),
    // browser handoff
    "handoff": (m, b) => m.handoff(b), "handoff/open": (m, b) => m.openHandoff(b.id),
    // reel, frames and draft voice
    "ffmpeg/check": (m) => m.checkFfmpeg(), "ffmpeg/path": (m, b) => m.setFfmpegPath(b.path),
    "reel": async (m, b) => ({ run: await m.startReel(b) }), "resize": async (m, b) => ({ run: await m.startResize(b) }), "frame": async (m, b) => ({ asset: await m.grabFrame(b) }), "voice": (m, b, signal) => m.draftVoice(b, { signal }),
    // ComfyUI
    "comfy/check": (m) => m.checkComfy(), "comfy/address": (m, b) => m.setComfyUrl(b.url), "comfy/free": async (m) => ({ freed: await m.freeComfy() }), "comfy/release": (m) => ({ released: m.releaseGpu() }),
    "comfy/workflow": (m, b) => ({ workflow: m.importWorkflow(b) }), "comfy/workflow-check": async (m, b) => { const { graph, ...r } = await m.workflowCheck(b); return r; }, "comfy/run": async (m, b) => ({ run: await m.startComfy(b) }),
    // Higgsfield
    "higgsfield/sign-in": (m) => m.signIn(), "higgsfield/cancel": (m) => { m.cancelSignIn(); return { ok: true }; }, "higgsfield/sign-out": (m) => m.signOut(), "higgsfield/refresh": async (m) => ({ higgsfield: await m.refreshHiggsfield() }),
    "higgsfield/offer": (m, b) => m.offer(b), "higgsfield/submit": async (m, b) => ({ run: await m.submit(b) }),
  };
  const RUN = { check: async (m, id) => ({ run: await m.checkRun(id) }), close: (m, id) => ({ run: m.closeRun(id) }), stop: (m, id) => ({ stopping: m.stopRun(id) }) };
  const ROWS = {
    boards: { patch: (m, id, b) => ({ board: m.lib.boards.update(id, b) }), remove: (m, id) => m.lib.boards.remove(id) },
    shots: { patch: (m, id, b) => { const shot = m.lib.shots.update(id, b.shot, b.rev); m.shotChanged(id); return { shot }; }, remove: (m, id) => { m.shotChanged(id); return m.lib.shots.remove(id); } },
    bible: { patch: (m, id, b) => ({ entry: m.lib.bible.update(id, b.entry, b.rev) }), remove: (m, id) => m.lib.bible.remove(id) },
    assets: { remove: (m, id) => m.lib.assets.remove(id) },
  };
  return async function handle(req, res, url) {
    const hit = MEDIA_PATH.exec(url.pathname); if (!hit) return false;
    const [, area, id, action] = hit; const method = req.method;
    if (req.headers[LOCAL_IMAGE_TOKEN_HEADER] !== undefined || req.headers["x-hivemind-browser-token"] !== undefined) throw err(401, "bees cannot use the Media Studio");
    if (method !== "GET" && method !== "HEAD" && authOn !== false && !req.headers["x-hivemind-token"]) throw err(403, "this needs the Hivemind window");
    if (area === "higgsfield" && authOn !== true) throw err(403, "Higgsfield needs the Hivemind Desktop app: this server runs without desktop sign-on, so it never signs in or spends", "desktop_auth");
    const m = media();
    if (area === "higgsfield" && !m.higgsfieldEnabled) throw err(403, "the Higgsfield connection is switched off in this version", "switched_off");
    if (method === "GET" || method === "HEAD") {
      const q = url.searchParams;
      if (area === "overview" && !id) return ok(res, m.overview(q.get("projectId")));
      if (area === "connections" && !id) { const c = await m.connections(); return ok(res, { ...c, higgsfield: { ...c.higgsfield, desktopOnly: authOn !== true } }); }
      if (area === "drafts" && !id) return ok(res, m.drafts({ projectId: q.get("projectId"), threadId: q.get("threadId") }));
      if (area === "shots" && id && action === "prompt") return ok(res, m.compile(m.lib.shots.get(id), String(q.get("target") || "plain")));
      if (area === "assets" && id && action === "file") {
        const a = m.lib.assets.get(id); const file = m.lib.assets.path(id);
        await sendFileStream(req, res, file, { notFound: "this file is missing on this PC", headers: { "content-type": a.mime || mediaTypeFor(file) || "application/octet-stream", "accept-ranges": "bytes", "cache-control": "private, no-cache", "x-content-type-options": "nosniff", "content-disposition": "inline", "content-security-policy": "default-src 'none'; sandbox" }, rangeOf: (st) => parseByteRange(req.headers.range, st.size) });
        return true;
      }
      throw err(404, "not found");
    }
    if (method === "POST") {
      if (area === "runs" && id && Object.hasOwn(RUN, action || "")) { await input(req); return ok(res, await RUN[action](m, id)); }
      const key = [area, id].filter(Boolean).join("/"); if (action || !Object.hasOwn(POST, key)) throw err(404, "not found");
      const b = await input(req, key === "assets/picture" ? PICTURE_BODY : key === "comfy/workflow" ? 2 * 1024 * 1024 : undefined);
      const gone = new AbortController(); res.on("close", () => { if (!res.writableFinished) gone.abort(); });
      const out = await POST[key](m, b, gone.signal); if (typeof b.projectId === "string") m.changed(b.projectId);
      return ok(res, out ?? { ok: true });
    }
    const row = Object.hasOwn(ROWS, area) && id && !action ? ROWS[area] : null;
    if (method === "PATCH" && row?.patch) { const b = await input(req, 2 * 1024 * 1024); const out = row.patch(m, id, b); m.changed(Object.values(out)[0].projectId); return ok(res, out); }
    if (method === "DELETE" && row) { if (url.searchParams.get("confirm") !== "true") throw err(400, "please confirm this first", "confirm"); const { projectId } = m.lib[area].get(id); const removed = row.remove(m, id); m.changed(projectId); return ok(res, { removed }); }
    throw err(404, "not found");
  };
}
