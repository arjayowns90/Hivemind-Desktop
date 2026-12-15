// v1.2.34 worker thread for server/untar.mjs: unpack one archive off the main thread, then report back.
import { parentPort, workerData } from "node:worker_threads";
import { extractArchiveSync } from "./untar.mjs";

try {
  const stats = extractArchiveSync(workerData.archive, workerData.destDir);
  parentPort.postMessage({ ok: true, stats });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String(e?.message || e).slice(0, 300) });
}
