// Live read-only smoke check: boots the server on an ephemeral 127.0.0.1 port with a throwaway
// data folder, reads /api/health, /api/providers and /api/state, prints a summary, and shuts down.
// It only runs `<cli> --version` and `agy usage --json` (both read-only). No workers are started.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startServer } from "../server/index.mjs";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-smoke-"));
const app = await startServer({ port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared-swarm.json") });
let failed = false;
try {
  const get = async (p) => (await fetch(app.url + p)).json();
  const health = await get("/api/health");
  console.log(`health: ok=${health.ok} v${health.version} protocol=${health.protocol} url=${app.url}`);
  const prov = await get("/api/providers");
  console.log("\nCLIs:");
  for (const [cli, c] of Object.entries(prov.clis)) {
    console.log(`  ${cli.padEnd(9)} ${c.found ? "FOUND" : "-----"} ${c.status || c.source}${c.version ? ` v${c.version}` : ""}${c.found ? ` · ${path.basename(c.path)}` : ""}`);
  }
  console.log("\nLocal model servers:");
  for (const [id, l] of Object.entries(prov.local)) console.log(`  ${id.padEnd(9)} ${l.reachable ? `REACHABLE models=${l.models.length}` : `offline (${l.error})`}`);
  console.log(`\nagy usage --json: ${prov.telemetry.agy?.ok ? "OK" : `FAILED (${prov.telemetry.agy?.error})`}`);
  for (const b of Object.values(prov.telemetry.agy?.buckets || {})) console.log(`  ${b.id.padEnd(14)} used ${String(b.usedPct).padStart(5)}%  resets ${new Date(b.resetsAt).toISOString()}`);
  console.log("\nProviders (priority order):");
  prov.providers.forEach((p, i) => {
    const u = p.usage || {};
    const f = (v) => (v == null ? "  —  " : `${v.toFixed(1).padStart(5)}%`);
    console.log(`  #${String(i + 1).padStart(2)} ${p.id.padEnd(11)} ${p.tier.padEnd(8)} ${String(p.prio).toUpperCase().padEnd(6)} ${p.available ? "available" : "missing  "} 7d ${f(u.weeklyPct)} pace ${f(u.weeklyPacePct)} 5h ${f(u.fiveHPct)}  [${u.source || "none"}]`);
  });
  const state = await get("/api/state");
  console.log(`\nstate: storage=${state.storage} protocol=${state.protocol} projects=${state.projects.length} threads=${state.threads.length} activeRuns=${state.activeRuns.length}`);
} catch (e) {
  failed = true;
  console.error("SMOKE FAILED:", e);
} finally {
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  console.log("server closed");
}
// Let the event loop drain on its own (calling process.exit while fetch sockets close can trip a libuv assert on Windows).
process.exitCode = failed ? 1 : 0;
