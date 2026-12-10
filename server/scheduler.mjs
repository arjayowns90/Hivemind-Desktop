import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeJsonAtomic } from "./state_store.mjs";

const daily = (timeHHMM) => ({ kind: "daily", timeHHMM });
const weekly = (dayOfWeek) => ({ kind: "weekly", dayOfWeek, timeHHMM: "09:00" });
export const templates = [
  ["Daily Repo Digest", "Summarize yesterday's commits, open diffs, and next priorities every morning.", daily("09:00")],
  ["Dependency & Security Check", "Audit packages and config for risky changes every week.", weekly(1)],
  ["Nightly Test Sweep", "Run the project test suite and flag regressions every night.", daily("23:00")],
  ["PR & Branch Cleanup", "List stale branches and uncommitted work every Friday.", weekly(5)],
  ["Docs & README Drift", "Check whether docs still match the latest code every Monday.", weekly(1)],
  ["Quota Reset Resume", "Check live usage windows and draft the next wave plan.", { kind: "interval", everyMinutes: 240 }],
].map(([title, prompt, schedule]) => ({ title, prompt, schedule }));

function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

function cronField(field, min, max) {
  const values = new Set();
  for (const part of field.split(",")) {
    const m = /^(?:\*(?:\/(\d+))?|(\d+)(?:-(\d+))?)$/.exec(part);
    requireValue(m, "Invalid cron field: " + part);
    const start = m[2] === undefined ? min : Number(m[2]);
    const end = m[2] === undefined ? max : Number(m[3] ?? m[2]);
    const step = Number(m[1] ?? 1);
    requireValue(start >= min && end <= max && start <= end && Number.isSafeInteger(step) && step > 0, "Invalid cron range or step: " + part);
    for (let i = start; i <= end; i += step) values.add(i);
  }
  return values;
}

export function computeNextRun(schedule, fromMs) {
  const s = schedule || {};
  if (s.kind === "once") {
    const at = Date.parse(s.runAt);
    requireValue(typeof s.runAt === "string" && Number.isFinite(at), "Enter a valid run date");
    return at > fromMs ? at : null;
  }
  if (s.kind === "interval") {
    requireValue(Number.isInteger(s.everyMinutes) && s.everyMinutes >= 5 && s.everyMinutes <= 10080, "Interval must be 5–10080 whole minutes");
    return fromMs + s.everyMinutes * 60000;
  }
  if (s.kind === "daily" || s.kind === "weekly") {
    requireValue(/^([01]\d|2[0-3]):[0-5]\d$/.test(s.timeHHMM), "Time must be HH:MM");
    const date = new Date(fromMs);
    const [h, m] = s.timeHHMM.split(":").map(Number);
    if (s.kind === "weekly") {
      requireValue(Number.isInteger(s.dayOfWeek) && s.dayOfWeek >= 0 && s.dayOfWeek <= 6, "Weekday must be 0–6");
      date.setDate(date.getDate() + (7 + s.dayOfWeek - date.getDay()) % 7);
    }
    date.setHours(h, m, 0, 0);
    if (+date <= fromMs) {
      date.setDate(date.getDate() + (s.kind === "weekly" ? 7 : 1));
      date.setHours(h, m, 0, 0);
    }
    return +date;
  }
  requireValue(s.kind === "cron", "Unknown schedule type");
  const fields = String(s.cron ?? "").trim().split(/\s+/);
  requireValue(fields.length === 5, "Cron requires five fields: minute hour day month weekday");
  const bounds = [[0,59],[0,23],[1,31],[1,12],[0,7]];
  const [minute, hour, dom, month, dow] = fields.map((f, i) => cronField(f, ...bounds[i]));
  if (dow.has(7)) dow.add(0);
  const bothRestricted = !fields[2].startsWith("*") && !fields[4].startsWith("*");
  const d = new Date();
  for (let t = (Math.floor(fromMs / 60000) + 1) * 60000; t <= fromMs + 366 * 86400000; t += 60000) {
    d.setTime(t);
    if (!minute.has(d.getMinutes()) || !hour.has(d.getHours()) || !month.has(1 + d.getMonth())) continue;
    const a = dom.has(d.getDate()), b = dow.has(d.getDay());
    if (bothRestricted ? a || b : a && b) return t;
  }
  return null;
}

export function createScheduler({ store, dataDir, orchestrator, emit = () => {}, clock = Date.now }) {
  const file = path.join(dataDir, "scheduled_tasks.json");
  let tasks = [];
  try { const raw = JSON.parse(fs.readFileSync(file, "utf8")); if (Array.isArray(raw)) tasks = raw.filter(t => t && typeof t.id === "string"); } catch { /* missing or unreadable: start empty */ }
  const runningIds = new Set();
  let timer;
  function commit(id, next) {
    writeJsonAtomic(file, next);
    tasks = next;
    emit("scheduled_update", { id });
  }
  function get(id) {
    const task = tasks.find(t => t.id === id);
    if (!task) throw Object.assign(new Error("Unknown scheduled task"), { status: 404 });
    return task;
  }
  function editable(id) {
    const t = get(id);
    if (runningIds.has(id)) throw Object.assign(new Error("Task is running"), { status: 409 });
    return t;
  }
  function save(patch, existing) {
    const now = clock();
    const t = { target: "", permissionMode: "inherit", projectId: null, enabled: true,
      id: randomUUID(), createdAt: now, lastRunAt: null, lastStatus: null, lastThreadId: null,
      lastError: null, runCount: 0, history: [], ...existing, updatedAt: now };
    for (const k of ["title","prompt","schedule","target","projectId","permissionMode","enabled"]) {
      if (Object.hasOwn(patch, k)) t[k] = patch[k];
    }
    requireValue(t.schedule && typeof t.schedule === "object", "Choose a schedule");
    const sc = t.schedule;
    t.schedule = { kind: sc.kind, runAt: sc.runAt ?? null, everyMinutes: sc.everyMinutes == null ? null : Number(sc.everyMinutes),
      timeHHMM: sc.timeHHMM ?? null, dayOfWeek: sc.dayOfWeek == null ? null : Number(sc.dayOfWeek), cron: sc.cron ?? null };
    for (const k of ["title","prompt"]) {
      requireValue(typeof t[k] === "string" && t[k].trim(), "Enter a " + k);
      t[k] = t[k].trim().slice(0, k === "title" ? 120 : 8000);
    }
    requireValue(["","/g","/o","/a","/f","/n","/q","/c","/l"].includes(t.target), "Invalid target");
    requireValue(["inherit","turbo","review","readonly"].includes(t.permissionMode), "Invalid permission mode");
    if (!t.projectId) t.projectId = null;
    requireValue(t.projectId === null || !!store.getProject(t.projectId), "Unknown project");
    requireValue(typeof t.enabled === "boolean", "Enabled must be boolean");
    if (!existing || Object.hasOwn(patch,"schedule") || existing.enabled !== t.enabled) {
      const next = computeNextRun(t.schedule, now);
      requireValue(!t.enabled || next !== null, "Schedule has no upcoming occurrence");
      t.nextRunAt = t.enabled ? next : null;
    }
    commit(t.id, existing ? tasks.map(x => x.id === t.id ? t : x) : [...tasks, t]);
    return t;
  }
  async function run(id) {
    const t = editable(id);
    runningIds.add(id);
    emit("scheduled_update", { id, running: true });
    const at = clock();
    const entry = { at, status: "done" };
    try {
      try {
        if (["end_now","wind_down"].includes(store.getProtocol())) {
          Object.assign(entry, { status: "skipped", reason: "protocol paused" });
        } else {
          let thread = store.state.threads.find(x => x.scheduledTaskId === id && x.projectId === t.projectId);
          if (!thread) {
            thread = store.addThread({ projectId: t.projectId, title: t.title });
            store.updateThread(thread.id, { scheduledTaskId: id });
          }
          store.setPermission(thread.id, t.permissionMode);
          const text = (t.target ? t.target + " " : "") + t.prompt;
          entry.threadId = thread.id;
          store.addMessage(thread.id, { role: "user", text });
          const result = await orchestrator.handleMessage(thread.id, text, { scheduled: true });
          if (result?.ok === false) throw new Error(result.error || "Run failed");
        }
      } catch (e) {
        Object.assign(entry, { status: "failed", reason: String(e.message || e) });
      }
      const now = clock();
      const nextRunAt = t.enabled && t.schedule.kind !== "once" ? computeNextRun(t.schedule, now) : null;
      const next = { ...t, enabled: nextRunAt !== null, nextRunAt, updatedAt: now, lastRunAt: at, lastStatus: entry.status,
        lastThreadId: entry.threadId ?? null, lastError: entry.status === "failed" ? entry.reason : null,
        runCount: t.runCount + Number(entry.status !== "skipped"), history: [...t.history, entry].slice(-20) };
      commit(id, tasks.map(x => x.id === id ? next : x));
      return next;
    } finally { runningIds.delete(id); }
  }
  async function tick() {
    const now = clock();
    await Promise.all(tasks.filter(t => t.enabled && t.nextRunAt !== null && t.nextRunAt <= now && !runningIds.has(t.id)).map(t => run(t.id)));
  }
  return { list: () => tasks.map(t => ({ ...t, running: runningIds.has(t.id) })), create: patch => save(patch), update: (id, patch) => save(patch, editable(id)),
    remove(id) { editable(id); commit(id, tasks.filter(t => t.id !== id)); }, run, tick,
    start() { timer ??= setInterval(() => tick().catch(e => emit("error", { error: e.message })), 15000).unref(); },
    stop() { clearInterval(timer); timer = null; } };
}
