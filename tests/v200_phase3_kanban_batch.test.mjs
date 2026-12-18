import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  BATCH_MIN_ITEMS, BATCH_MAX_ITEMS, parseBatchCommand, buildBatchWave, summarizeBatchProgress,
} from "../server/batch_planner.mjs";
import { planWave } from "../server/wave_planner.mjs";
import {
  KANBAN_COLUMNS, validateKanbanMove, groupCardsByColumn, kanbanBoardHtml, wireKanbanBoard,
} from "../web/kanban_board.js";

test("parseBatchCommand: comma list, newline list, non-batch", () => {
  assert.deepEqual(parseBatchCommand("/batch Add tests for {{target}} :: src/a.js, src/b.js , src/c.js"), {
    template: "Add tests for {{target}}", targets: ["src/a.js", "src/b.js", "src/c.js"],
  });
  assert.deepEqual(parseBatchCommand("/batch Port {{target}} ::\n- one.ts\n- two.ts\n\n3. three.ts\n"), {
    template: "Port {{target}}", targets: ["one.ts", "two.ts", "three.ts"],
  });
  assert.equal(parseBatchCommand("hello /batch x :: y"), null);
  assert.equal(parseBatchCommand("/batching x :: y"), null);
  assert.equal(parseBatchCommand(null), null);
});

test("buildBatchWave: cap, dedupe, safe template fill, deterministic opIds, integration step", () => {
  assert.equal(BATCH_MIN_ITEMS, 1);
  assert.equal(BATCH_MAX_ITEMS, 20);
  const many = Array.from({ length: 21 }, (_, i) => `f${i}.js`);
  assert.throws(() => buildBatchWave({ batchId: "x", template: "t {{target}}", targets: many }), /20/);
  assert.throws(() => buildBatchWave({ batchId: "x", template: "  ", targets: ["a.js"] }), /empty/);
  assert.throws(() => buildBatchWave({ batchId: "x", template: "t", targets: [" ", ""] }));
  // 21 entries that dedupe to 20 are accepted
  assert.equal(buildBatchWave({ batchId: "x", template: "t", targets: [...many.slice(0, 20), "f0.js"] }).total, 20);

  const args = { batchId: "abc", template: "Fix {{target}} then {{ target }}", targets: [" src/a.js", "src/a.js", "$& weird $1", "src/b.js"] };
  const b = buildBatchWave(args);
  assert.equal(b.total, 3);
  assert.equal(b.batchId, "abc");
  assert.equal(b.integrationBranch, "hmd/batch-abc");
  assert.deepEqual(b.items.map((i) => i.opId), ["abc:0", "abc:1", "abc:2"]);
  assert.equal(b.items[0].task, "Fix src/a.js then src/a.js");
  assert.equal(b.items[1].task, "Fix $& weird $1 then $& weird $1");
  assert.deepEqual(b.items[0].claims, ["src/a.js"]);
  assert.deepEqual(b.items[1].claims, []);
  assert.ok(b.items.every((i) => i.isolatedWorktree === true && i.role === "code" && i.type === "code" && i.model === null));
  assert.deepEqual(buildBatchWave(args).items.map((i) => i.opId), b.items.map((i) => i.opId));

  const s = b.integrationStep;
  assert.equal(s.type, "build");
  assert.equal(s.integrationBranch, "hmd/batch-abc");
  assert.equal(s.baseBranch, "main");
  assert.equal(s.requiresCombinedVerify, true);
  assert.deepEqual([...s.needs], [0, 1, 2]);

  // items flow straight through planWave (single dispatcher)
  const plan = planWave([...b.items, { ...s, needs: [...s.needs] }], { parallel: true });
  assert.ok(plan.planned.length >= b.items.length);
});

test("summarizeBatchProgress: readyToIntegrate only when all done", () => {
  const b = buildBatchWave({ batchId: "p", template: "do {{target}}", targets: ["a.js", "b.js", "c.js"] });
  const s1 = summarizeBatchProgress(b, { "p:0": "done", "p:1": "working", "p:2": "failed" });
  assert.deepEqual(s1, { total: 3, pending: 0, working: 1, done: 1, failed: 1, cancelled: 0, pct: 33, readyToIntegrate: false });
  assert.equal(summarizeBatchProgress(b, {}).pending, 3);
  const s2 = summarizeBatchProgress(b, new Map([["p:0", "done"], ["p:1", "done"], ["p:2", "done"]]));
  assert.equal(s2.readyToIntegrate, true);
  assert.equal(s2.pct, 100);
  assert.equal(summarizeBatchProgress({ items: [] }, {}).readyToIntegrate, false);
});

test("validateKanbanMove: done always confirms, buzzing dispatches via planWave, invalid rejected", () => {
  assert.equal(Object.isFrozen(KANBAN_COLUMNS), true);
  assert.deepEqual(KANBAN_COLUMNS.map((c) => c.id), ["backlog", "planned", "buzzing", "review", "done"]);
  for (const from of ["backlog", "planned", "buzzing", "review"]) {
    assert.deepEqual(validateKanbanMove({ id: "1", column: from }, "done"), {
      allowed: true, requiresConfirm: true, action: "merge_and_close", confirmText: "Merge worktree and mark Done?",
    });
  }
  assert.equal(validateKanbanMove({ id: "1", column: "planned" }, "buzzing").action, "dispatch_via_planwave");
  assert.equal(validateKanbanMove({ id: "1", column: "buzzing" }, "review").action, "move_to_review");
  assert.equal(validateKanbanMove({ id: "1", column: "review" }, "planned").action, "move");
  assert.equal(validateKanbanMove({ id: "1", column: "review" }, "review").allowed, false);
  const bad = validateKanbanMove({ id: "1", column: "review" }, "nowhere");
  assert.equal(bad.allowed, false);
  assert.ok(bad.reason);
});

test("groupCardsByColumn: unknown column defaults to backlog", () => {
  const g = groupCardsByColumn([{ id: "a", column: "done" }, { id: "b", column: "zzz" }, { id: "c" }, null]);
  assert.deepEqual(Object.keys(g), ["backlog", "planned", "buzzing", "review", "done"]);
  assert.deepEqual(g.backlog.map((c) => c.id), ["b", "c"]);
  assert.deepEqual(g.done.map((c) => c.id), ["a"]);
});

test("kanbanBoardHtml escapes hostile content and emits zero inline handlers", () => {
  const html = kanbanBoardHtml([
    { id: "x\"><script>alert(1)</script>", column: "buzzing", title: "<script>alert(1)</script>", branch: "<img src=x onerror=1>", owner: "<b>o</b>", noteCount: 3 },
    { id: "y", column: "done", title: "ok" },
  ]);
  assert.equal(/<script/i.test(html), false);
  assert.equal(/<img/i.test(html), false);
  const tags = html.match(/<[^>]*>/g) || [];
  assert.ok(tags.length > 0);
  assert.equal(tags.some((t) => /\son[a-z]+\s*=/i.test(t)), false, "inline event handler inside a real tag");
  assert.ok(html.includes("&lt;script&gt;"));
  assert.equal((html.match(/data-kb-col="/g) || []).length, 5);
  assert.equal((html.match(/draggable="true"/g) || []).length, 2);
  assert.ok(html.includes('data-kb-id="y"'));
  assert.ok(html.includes(">3</span>"));
});

test("wireKanbanBoard: delegated drag/drop calls onMoveRequest", () => {
  const handlers = {};
  const container = { addEventListener: (t, f) => { handlers[t] = f; }, removeEventListener: (t) => { delete handlers[t]; } };
  const el = (attrs, parent = null) => ({
    getAttribute: (k) => attrs[k] ?? null,
    closest(sel) {
      const key = sel.slice(1, -1);
      for (let n = this; n; n = n.parent) if (n.attrs[key] != null) return n;
      return null;
    },
    attrs, parent,
  });
  const col = el({ "data-kb-col": "review" });
  const card = el({ "data-kb-id": "c1" }, el({ "data-kb-col": "buzzing" }));
  const store = {};
  const dt = { setData: (k, v) => { store[k] = v; }, getData: (k) => store[k] || "" };
  const calls = [];
  const unwire = wireKanbanBoard(container, { onMoveRequest: (m) => calls.push(m) });
  handlers.dragstart({ target: card, dataTransfer: dt });
  let prevented = false;
  handlers.dragover({ target: col, dataTransfer: dt, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  handlers.drop({ target: col, dataTransfer: dt, preventDefault() {} });
  assert.deepEqual(calls, [{ cardId: "c1", toColumn: "review" }]);
  unwire();
  assert.equal(Object.keys(handlers).length, 0);
});

test("privacy + no inline handlers in source", () => {
  for (const f of ["../server/batch_planner.mjs", "../web/kanban_board.js"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.equal(/\b[A-Za-z]:[\\/]/.test(src), false, `${f} has a drive path`);
    assert.equal(/\bon(click|dragstart|drop|dragover)=/i.test(src), false, `${f} has inline handler`);
    assert.equal(/from\s+["'](?![.\/]|node:)/.test(src), false, `${f} imports a third-party module`);
  }
});
