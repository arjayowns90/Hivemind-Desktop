// v2.0.0 Phase 2 (Pass 2C): Per-project usage & cost ledger — aggregation, formatting, safe markup, delegated wiring.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  LEDGER_RANGES, LEDGER_GROUPS, aggregateUsageEvents, fmtTokensCompact, fmtUsdCompact, usageLedgerHtml, wireUsageLedger,
  safeColor, rangeSinceMs,
} from "../web/usage_ledger.js";
import { esc } from "../web/api.js";

const SRC = fs.readFileSync(path.join(import.meta.dirname, "..", "web", "usage_ledger.js"), "utf8");
const NOW = 1_800_000_000_000;
const DAY = 86400_000;

const ev = (o) => ({ id: Math.random().toString(36).slice(2), at: NOW - DAY, project_id: "p1", thread_id: "t", worker_id: "w",
  provider: "claude", model: "opus", account_id: "a1", task_type: "code", input_tokens: 100, output_tokens: 50,
  cache_read_tokens: 0, cache_write_tokens: 0, cost_usd: 0.1, duration_ms: 1000, ...o });

const EVENTS = [
  ev({ project_id: "p1", provider: "claude", model: "opus", task_type: "code", account_id: "a1", cost_usd: 1.0, input_tokens: 1000, output_tokens: 500 }),
  ev({ project_id: "p1", provider: "codex", model: "gpt", task_type: "review", account_id: "a2", cost_usd: 0.5, input_tokens: 400, output_tokens: 100 }),
  ev({ project_id: "p2", provider: "gemini", model: "pro", task_type: "code", account_id: null, cost_usd: 2.0, input_tokens: 10, output_tokens: 10 }),
  ev({ project_id: null, provider: "claude", model: "opus", task_type: null, account_id: "a1", cost_usd: 0.25, input_tokens: 50, output_tokens: 50 }),
];
const sumShare = (rows) => rows.reduce((s, r) => s + r.sharePct, 0);

describe("constants", () => {
  test("LEDGER_RANGES durations", () => {
    assert.deepEqual({ ...LEDGER_RANGES }, { "7d": 7 * DAY, "30d": 30 * DAY, all: null });
    assert.ok(Object.isFrozen(LEDGER_RANGES));
    assert.deepEqual([...LEDGER_GROUPS], ["project", "provider", "model", "task", "account"]);
  });
  test("rangeSinceMs", () => {
    assert.equal(rangeSinceMs("7d", NOW), NOW - 7 * DAY);
    assert.equal(rangeSinceMs("30d", NOW), NOW - 30 * DAY);
    assert.equal(rangeSinceMs("all", NOW), null);
    assert.equal(rangeSinceMs("bogus", NOW), null);
  });
});

describe("aggregateUsageEvents", () => {
  test("groupBy project: totals, standalone fallback, projectNames mapping, cost-desc sort", () => {
    const out = aggregateUsageEvents(EVENTS, { groupBy: "project", projectNames: { p1: "Alpha App" } });
    assert.deepEqual(out.total, { events: 4, inputTokens: 1460, outputTokens: 660, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 3.75, durationMs: 4000 });
    assert.deepEqual(out.rows.map((r) => r.key), ["p2", "p1", "unassigned"]);
    assert.deepEqual(out.rows.map((r) => r.label), ["p2", "Alpha App", "Standalone"]);
    const p1 = out.rows[1];
    assert.equal(p1.events, 2); assert.equal(p1.inputTokens, 1400); assert.equal(p1.outputTokens, 600);
    assert.equal(p1.totalTokens, 2000); assert.equal(p1.costUsd, 1.5); assert.equal(p1.durationMs, 2000);
    assert.ok(Math.abs(p1.sharePct - 40) < 1e-9);
    assert.ok(Math.abs(sumShare(out.rows) - 100) < 1e-6);
    for (const r of out.rows) assert.deepEqual(Object.keys(r).sort(), ["costUsd", "durationMs", "events", "inputTokens", "key", "label", "outputTokens", "sharePct", "totalTokens"]);
  });

  test("groupBy provider / model / task / account", () => {
    const prov = aggregateUsageEvents(EVENTS, { groupBy: "provider" });
    assert.deepEqual(prov.rows.map((r) => [r.key, r.costUsd]), [["gemini", 2], ["claude", 1.25], ["codex", 0.5]]);
    const model = aggregateUsageEvents(EVENTS, { groupBy: "model" });
    assert.deepEqual(model.rows.map((r) => [r.key, r.events]), [["pro", 1], ["opus", 2], ["gpt", 1]]);
    const task = aggregateUsageEvents(EVENTS, { groupBy: "task" });
    assert.deepEqual(task.rows.map((r) => [r.key, r.costUsd]), [["code", 3], ["review", 0.5], ["unknown", 0.25]]);
    assert.equal(task.rows.at(-1).label, "Unknown");
    const acct = aggregateUsageEvents(EVENTS, { groupBy: "account" });
    assert.deepEqual(acct.rows.map((r) => r.key), ["default", "a1", "a2"]);
    assert.equal(acct.rows[0].label, "Default");
    for (const o of [prov, model, task, acct]) assert.ok(Math.abs(sumShare(o.rows) - 100) < 1e-6);
  });

  test("unknown groupBy falls back to project; projectNames ignored for other modes", () => {
    assert.deepEqual(aggregateUsageEvents(EVENTS, { groupBy: "nope" }).rows.map((r) => r.key), ["p2", "p1", "unassigned"]);
    const prov = aggregateUsageEvents(EVENTS, { groupBy: "provider", projectNames: { claude: "X" } });
    assert.ok(prov.rows.every((r) => r.label !== "X"));
  });

  test("sinceMs filtering drops older rows and rows with invalid `at`", () => {
    const rows = [ev({ at: NOW - 40 * DAY, cost_usd: 9 }), ev({ at: NOW - 10 * DAY, cost_usd: 3 }), ev({ at: NOW - DAY, cost_usd: 1 }), ev({ at: "garbage", cost_usd: 5 })];
    assert.equal(aggregateUsageEvents(rows, { sinceMs: rangeSinceMs("7d", NOW) }).total.costUsd, 1);
    assert.equal(aggregateUsageEvents(rows, { sinceMs: rangeSinceMs("30d", NOW) }).total.costUsd, 4);
    assert.equal(aggregateUsageEvents(rows, { sinceMs: null }).total.costUsd, 18);
    assert.equal(aggregateUsageEvents(rows, { sinceMs: NOW + DAY }).rows.length, 0);
  });

  test("NaN / negative / non-numeric values clamp to 0; blank keys use fallbacks; junk rows skipped", () => {
    const out = aggregateUsageEvents([
      ev({ project_id: "  ", account_id: "", cost_usd: -5, input_tokens: NaN, output_tokens: -10, cache_read_tokens: "abc", duration_ms: Infinity }),
      null, 42, "str",
    ], { groupBy: "project" });
    assert.deepEqual(out.total, { events: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, durationMs: 0 });
    assert.equal(out.rows[0].key, "unassigned"); assert.equal(out.rows[0].label, "Standalone");
    assert.equal(out.rows[0].sharePct, 100); // falls back to event share when no cost/tokens
    assert.equal(aggregateUsageEvents(out.rows.length ? [ev({ account_id: "" })] : [], { groupBy: "account" }).rows[0].key, "default");
  });

  test("empty / invalid input", () => {
    for (const input of [[], null, undefined, "x", 5]) {
      const out = aggregateUsageEvents(input);
      assert.equal(out.rows.length, 0); assert.equal(out.total.events, 0); assert.equal(out.total.costUsd, 0);
    }
  });

  test("ties sort by total tokens then events", () => {
    const out = aggregateUsageEvents([
      ev({ project_id: "a", cost_usd: 1, input_tokens: 10, output_tokens: 0 }),
      ev({ project_id: "b", cost_usd: 1, input_tokens: 99, output_tokens: 0 }),
      ev({ project_id: "c", cost_usd: 1, input_tokens: 5, output_tokens: 5 }),
      ev({ project_id: "c", cost_usd: 0, input_tokens: 0, output_tokens: 0 }),
    ]);
    assert.deepEqual(out.rows.map((r) => r.key), ["b", "c", "a"]);
    const byEvents = aggregateUsageEvents([ev({ project_id: "x", cost_usd: 0, input_tokens: 0, output_tokens: 0 }),
      ev({ project_id: "y", cost_usd: 0, input_tokens: 0, output_tokens: 0 }), ev({ project_id: "y", cost_usd: 0, input_tokens: 0, output_tokens: 0 })]);
    assert.deepEqual(byEvents.rows.map((r) => r.key), ["y", "x"]);
  });

  test("camelCase raw events are accepted", () => {
    const out = aggregateUsageEvents([{ at: NOW, projectId: "cc", accountId: "z", taskType: "plan", inputTokens: 7, outputTokens: 3, costUsd: 0.2, durationMs: 50 }], { groupBy: "project" });
    assert.equal(out.rows[0].key, "cc"); assert.equal(out.rows[0].totalTokens, 10); assert.equal(out.total.durationMs, 50);
  });

  test("pre-aggregated queryUsageSummary rows and whole summary object", () => {
    const summary = {
      totals: { events: 5, inputTokens: 600, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 3, durationMs: 0 },
      byProject: [
        { key: "p1", events: 3, inputTokens: 500, outputTokens: 200, cacheReadTokens: 10, cacheWriteTokens: 0, costUsd: 2, durationMs: 300 },
        { key: null, events: 2, inputTokens: 100, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1, durationMs: 100 },
      ],
      byProvider: [{ key: "claude", events: 5, inputTokens: 600, outputTokens: 300, cacheReadTokens: 10, cacheWriteTokens: 0, costUsd: 3, durationMs: 400 }],
      byModel: [], byTaskType: [], byAccount: [{ key: null, events: 5, costUsd: 3 }],
    };
    const fromRows = aggregateUsageEvents(summary.byProject, { groupBy: "project", projectNames: { p1: "Alpha" }, sinceMs: NOW });
    assert.equal(fromRows.total.events, 5); // pre-aggregated rows have no `at` → never dropped by sinceMs
    assert.deepEqual(fromRows.rows.map((r) => [r.key, r.label, r.events, r.totalTokens]), [["p1", "Alpha", 3, 710], ["unassigned", "Standalone", 2, 200]]);
    const whole = aggregateUsageEvents(summary, { groupBy: "provider" });
    assert.deepEqual(whole.rows.map((r) => [r.key, r.events, r.costUsd]), [["claude", 5, 3]]);
    assert.equal(aggregateUsageEvents(summary, { groupBy: "account" }).rows[0].key, "default");
    assert.equal(aggregateUsageEvents(summary, { groupBy: "model" }).rows.length, 0);
  });
});

describe("formatters", () => {
  test("fmtTokensCompact", () => {
    const cases = [[0, "0"], [950, "950"], [999, "999"], [1000, "1K"], [12400, "12.4K"], [999_960, "1M"], [2_500_000, "2.5M"], [3_200_000_000, "3.2B"],
      [-5, "0"], [NaN, "0"], [null, "0"], [undefined, "0"], ["1500", "1.5K"], [Infinity, "0"]];
    for (const [n, want] of cases) assert.equal(fmtTokensCompact(n), want, `fmtTokensCompact(${n})`);
  });
  test("fmtUsdCompact", () => {
    const cases = [[0, "$0.00"], [0.004, "<$0.01"], [0.005, "$0.01"], [1.236, "$1.24"], [12345.6, "$12,345.60"], [-3, "$0.00"], [NaN, "$0.00"], [null, "$0.00"]];
    for (const [n, want] of cases) assert.equal(fmtUsdCompact(n), want, `fmtUsdCompact(${n})`);
  });
  test("safeColor", () => {
    for (const ok of ["#abc", "#AABBCC", "#aabbccdd", "var(--accent)", "var(--p-claude-2)"]) assert.equal(safeColor(ok), ok);
    for (const bad of ["red", "red;background:url(x)", "#ggg", "#12", "var(--X)", "var(--a);x:y", "url(x)", "", null, "expression(alert(1))"]) assert.equal(safeColor(bad), null, String(bad));
  });
});

describe("usageLedgerHtml", () => {
  const HANDLER = /\son[a-z]+\s*=/i;

  test("empty state with pills", () => {
    const html = usageLedgerHtml(aggregateUsageEvents([]), { range: "30d", groupBy: "model", esc });
    assert.match(html, /No usage recorded for this range yet\./);
    assert.match(html, /data-ul-range="30d" aria-pressed="true"/);
    assert.match(html, /data-ul-group="model" aria-pressed="true"/);
    for (const v of ["7d", "30d", "all"]) assert.ok(html.includes(`data-ul-range="${v}"`));
    for (const v of ["project", "model", "provider", "task"]) assert.ok(html.includes(`data-ul-group="${v}"`));
    assert.doesNotMatch(html, /ul-row"/);
    assert.equal(usageLedgerHtml(null).includes("No usage recorded"), true);
    assert.equal(usageLedgerHtml(undefined, { range: "bogus" }).includes('data-ul-range="7d" aria-pressed="true"'), true);
  });

  test("populated rows: total strip, proportional bar widths, colors", () => {
    const summary = aggregateUsageEvents(EVENTS, { projectNames: { p1: "Alpha App" } });
    const html = usageLedgerHtml(summary, { esc, colorFor: (k) => ({ p2: "#ff8800", p1: "var(--p-one)" })[k] });
    assert.equal((html.match(/class="ul-row"/g) || []).length, 3);
    assert.match(html, /\$3\.75/);
    assert.match(html, /Alpha App/); assert.match(html, /Standalone/);
    const widths = [...html.matchAll(/width: ([\d.]+)%/g)].map((m) => Number(m[1]));
    assert.equal(widths.length, 3);
    assert.ok(Math.abs(widths.reduce((a, b) => a + b, 0) - 100) < 0.05);
    assert.ok(widths.every((w) => w >= 0 && w <= 100));
    assert.match(html, /background:#ff8800/); assert.match(html, /background:var\(--p-one\)/);
    assert.match(html, /background:var\(--accent\)/); // unassigned row → neutral fallback
    assert.doesNotMatch(html, /<table/i);
  });

  test("bar width clamps out-of-range sharePct", () => {
    const html = usageLedgerHtml({ total: { events: 2, costUsd: 1 }, rows: [
      { key: "a", label: "a", events: 1, totalTokens: 0, costUsd: 1, sharePct: 250 },
      { key: "b", label: "b", events: 1, totalTokens: 0, costUsd: 0, sharePct: -20 },
      { key: "c", label: "c", events: 1, totalTokens: 0, costUsd: 0, sharePct: NaN },
    ] });
    assert.deepEqual([...html.matchAll(/width: ([\d.]+)%/g)].map((m) => m[1]), ["100.00", "0.00", "0.00"]);
  });

  test("strictly escapes hostile labels / keys and rejects unsafe colors", () => {
    const hostile = "<script>x</script>";
    const summary = aggregateUsageEvents([ev({ project_id: `"><img src=x>`, cost_usd: 1 }), ev({ project_id: "p9", cost_usd: 1 })], { projectNames: { p9: hostile } });
    for (const opts of [{ esc }, {}]) {
      const html = usageLedgerHtml(summary, { ...opts, colorFor: () => "red;background:url(x)" });
      assert.ok(!html.includes("<script>")); assert.ok(html.includes("&lt;script&gt;x&lt;/script&gt;"));
      assert.ok(!html.includes("<img")); assert.ok(html.includes("&quot;&gt;&lt;img src=x&gt;"));
      assert.ok(!html.includes("url(x)")); assert.ok(!html.includes("red;"));
      assert.doesNotMatch(html, HANDLER);
    }
  });

  test("throwing-free with odd colorFor returns", () => {
    for (const c of [null, undefined, 123, {}, "var(--ok)"]) assert.doesNotMatch(usageLedgerHtml(aggregateUsageEvents(EVENTS), { colorFor: () => c }), HANDLER);
  });
});

describe("wireUsageLedger", () => {
  const fakeBtn = (attrs) => ({ getAttribute: (k) => (k in attrs ? attrs[k] : null), closest() { return this; } });
  const fakeContainer = () => {
    const listeners = {};
    return { listeners, addEventListener: (t, fn) => { listeners[t] = fn; }, removeEventListener: (t, fn) => { if (listeners[t] === fn) delete listeners[t]; }, contains: () => true };
  };

  test("delegated clicks emit range / groupBy changes; invalid values ignored; unwire removes listener", () => {
    const c = fakeContainer(); const seen = [];
    const unwire = wireUsageLedger(c, { onFilterChange: (x) => seen.push(x) });
    let prevented = 0;
    const click = (attrs) => c.listeners.click({ target: fakeBtn(attrs), preventDefault: () => { prevented++; } });
    click({ "data-ul-range": "30d" }); click({ "data-ul-group": "provider" });
    click({ "data-ul-range": "999d" }); click({ "data-ul-group": "evil" });
    c.listeners.click({ target: { closest: () => null } });
    c.listeners.click({ target: null });
    assert.deepEqual(seen, [{ range: "30d" }, { groupBy: "provider" }]);
    assert.equal(prevented, 2);
    unwire();
    assert.equal(c.listeners.click, undefined);
  });

  test("ignores clicks outside the container and bad containers", () => {
    const c = { ...fakeContainer(), contains: () => false }; const seen = [];
    const listeners = {}; c.addEventListener = (t, fn) => { listeners[t] = fn; };
    wireUsageLedger(c, { onFilterChange: (x) => seen.push(x) });
    listeners.click({ target: fakeBtn({ "data-ul-range": "7d" }) });
    assert.deepEqual(seen, []);
    assert.equal(typeof wireUsageLedger(null), "function");
  });
});

describe("source hygiene", () => {
  test("no inline handlers, banned CSS, imports, or private paths", () => {
    assert.doesNotMatch(SRC, /\son(click|error|load|mouseover)\s*=/i);
    assert.doesNotMatch(SRC, /backdrop-filter|will-change|overflow-x\s*:\s*(auto|scroll)/i);
    assert.doesNotMatch(SRC, /^\s*import\s/m);
    assert.doesNotMatch(SRC, /\binnerHTML\b|\beval\(|new Function/);
    assert.doesNotMatch(SRC, /[A-Za-z]:\\|\/Users\/|\/home\//);
  });
});
