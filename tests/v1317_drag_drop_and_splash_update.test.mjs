// v1.3.17 regression guards:
// 1. Native desktop drag-and-drop + local disk path references (zero upload, no 25 MB limit for video/audio/PDF/large files)
// 2. Splash auto-update HTTP Content-Length + Rust chunked-safe body decode (prevents main window flashing open before update)
// 3. Top "New chat" button creates a clean standalone chat (projectId: null) instead of attaching to the active project
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { startServer, resolveLocalAttachmentPaths } from "../server/index.mjs";
import { detectCapabilities } from "../server/capabilities.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("v1.3.17 resolveLocalAttachmentPaths links video/audio/PDF/large files & folders by path with zero 25 MB upload wall", () => {
  const dir = mkTmp("hmd-v1317-paths-");
  try {
    const movieDir = path.join(dir, "Movie (1955) [1080p]");
    fs.mkdirSync(movieDir, { recursive: true });
    const mp4 = path.join(movieDir, "Sample Movie (1955).mp4");
    // Sparse / marker file — verifies video files are NEVER read into base64 or rejected as >25 MB
    const fd = fs.openSync(mp4, "w");
    fs.writeSync(fd, Buffer.from("00000018ftypmp42"), 0, 16, 0);
    fs.writeSync(fd, Buffer.from([1]), 0, 1, 30 * 1024 * 1024); // 30 MB logical file size (> 25 MB limit!)
    fs.closeSync(fd);

    const wav = path.join(dir, "clip.wav");
    fs.writeFileSync(wav, Buffer.from("RIFF0000WAVEfmt "));
    const pdf = path.join(dir, "spec.pdf");
    fs.writeFileSync(pdf, Buffer.from("%PDF-1.7\n"));
    const png = path.join(dir, "tiny.png");
    fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const note = path.join(dir, "note.txt");
    fs.writeFileSync(note, "hello world");

    const items = resolveLocalAttachmentPaths([mp4, wav, pdf, png, note, movieDir]);
    assert.equal(items.length, 6);

    const vItem = items.find((i) => i.name === "Sample Movie (1955).mp4");
    assert.equal(vItem.kind, "file_ref");
    assert.equal(vItem.category, "video");
    assert.equal(vItem.path, mp4);
    assert.ok(vItem.size > 25 * 1024 * 1024);
    assert.equal("dataUrl" in vItem, false, "video must NEVER be base64-uploaded");

    assert.equal(items.find((i) => i.name === "clip.wav")?.category, "audio");
    assert.equal(items.find((i) => i.name === "spec.pdf")?.category, "pdf");
    assert.equal(items.find((i) => i.name === "tiny.png")?.kind, "image");
    assert.equal(items.find((i) => i.name === "note.txt")?.kind, "text");
    assert.equal(items.find((i) => i.path === movieDir)?.kind, "folder_ref");

    // Smart Capability Routing recognizes video paths WITH SPACES via localFiles attachments
    const det = detectCapabilities("find the scene in this video", {
      attachments: [{ name: vItem.name, path: vItem.path }],
    });
    assert.ok(det.ids.includes("video_audio"));
    assert.deepEqual(det.mediaPaths, [mp4]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.3.17 /api/updates/boot-status returns Content-Length (never chunked) so Rust splash gate parses JSON cleanly", async () => {
  const dir = mkTmp("hmd-v1317-boot-");
  const srv = await startServer({
    dataDir: dir,
    swarmStatePath: path.join(dir, "swarm.json"),
    port: 0,
    accessToken: "tok123",
    requireAuth: true,
    updatePollMs: 0,
  });
  try {
    const raw = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: srv.port }, () => {
        sock.write(`GET /api/updates/boot-status HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nx-hivemind-token: tok123\r\nConnection: close\r\n\r\n`);
      });
      let data = "";
      sock.setEncoding("utf8");
      sock.on("data", (c) => { data += c; });
      sock.on("end", () => resolve(data));
      sock.on("error", reject);
    });
    assert.ok(raw.startsWith("HTTP/1.1 200"));
    const [headers, body] = raw.split("\r\n\r\n");
    assert.match(headers, /content-length:\s*\d+/i, "JSON responses must include Content-Length");
    assert.doesNotMatch(headers, /transfer-encoding:\s*chunked/i, "boot-status must never use chunked encoding");
    const parsed = JSON.parse(body.trim());
    assert.equal(parsed.state, "done");
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.3.17 top New chat creates a standalone thread (projectId: null) and Rust forwards native DragDrop + win_pick_files", () => {
  const appJs = fs.readFileSync(path.join(ROOT, "web", "app.js"), "utf8");
  const addBlock = appJs.match(/\$\("#addThread"\)\.onclick\s*=\s*async\s*\(\)\s*=>\s*\{[\s\S]*?\n\};/)?.[0] || "";
  assert.ok(addBlock.includes("projectId: null"), "top New chat button must create a standalone chat (projectId: null)");
  assert.ok(!addBlock.includes("activeProjectId"), "top New chat button must not bind to activeProjectId");
  assert.ok(appJs.includes('"hmd-file-drop"'), "app.js must listen to native hmd-file-drop events");
  assert.ok(appJs.includes('"/api/attachments/resolve-paths"'), "app.js must resolve dropped local paths");

  const libRs = fs.readFileSync(path.join(ROOT, "src-tauri", "src", "lib.rs"), "utf8");
  assert.ok(libRs.includes("WindowEvent::DragDrop"), "lib.rs must forward native Tauri DragDrop events");
  assert.ok(libRs.includes("fn win_pick_files"), "lib.rs must expose native win_pick_files picker");
  assert.ok(libRs.includes("fn decode_http_response_body"), "lib.rs must decode both plain and chunked HTTP bodies");
});
