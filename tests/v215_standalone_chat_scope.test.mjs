// v2.1.5: Standalone / New chat project scoping — clicking "+ New chat" or any loose chat with no project folder
// blanks out Plan, Git/Diffs, and Files instead of showing another project's badges/data, and right-clicking a project
// folder offers "New chat in project".
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { effectiveProjectId, projectPillState } from "../web/chat_header.js";
import { projectMenu } from "../web/menu_items.js";

describe("v2.1.5 standalone / New chat project scoping", () => {
  const projects = [
    { id: "p1", name: "Alpha", path: "/work/alpha" },
    { id: "p2", name: "Beta", path: "/work/beta" },
  ];

  test("effectiveProjectId returns null for standalone / New chat and unassigned imported chats", () => {
    assert.equal(effectiveProjectId({ thread: { id: "t1", projectId: null, title: "New chat" }, projects, activeProjectId: "p1" }), null);
    assert.equal(effectiveProjectId({ thread: { id: "t2", projectId: "deleted", title: "Orphan" }, projects, activeProjectId: "p1" }), null);
    assert.equal(effectiveProjectId({ thread: { id: "t3", importedFrom: "claude", projectId: null }, projects, activeProjectId: "p1" }), null);
    assert.equal(effectiveProjectId({ thread: { id: "t4", projectId: "p2" }, projects, activeProjectId: "p1" }), "p2");
    assert.equal(effectiveProjectId({ thread: null, projects, activeProjectId: "p1" }), "p1");
    assert.equal(effectiveProjectId({ thread: null, projects, activeProjectId: null }), null);
  });

  test("projectPillState shows muted 'No project' for standalone chats (never another project's name)", () => {
    const loose = projectPillState({ thread: { id: "t1", projectId: null, title: "New chat" }, projects, activeProjectId: "p1" });
    assert.equal(loose.label, "No project");
    assert.equal(loose.muted, true);
    assert.equal(loose.imported, false);
    assert.equal(loose.projectId, null);

    const assigned = projectPillState({ thread: { id: "t2", projectId: "p2", title: "Work" }, projects, activeProjectId: "p1" });
    assert.equal(assigned.label, "Beta");
    assert.equal(assigned.muted, false);
    assert.equal(assigned.projectId, "p2");

    const imp = projectPillState({ thread: { id: "t3", importedFrom: "codex", projectId: null }, projects, activeProjectId: "p1" });
    assert.equal(imp.label, "— Imported");
    assert.equal(imp.muted, true);
    assert.equal(imp.projectId, null);
  });

  test("project folder right-click menu includes 'New chat in project' wired to newChatInProject", () => {
    let called = null;
    const items = projectMenu(projects[0], { newChatInProject: (id) => { called = id; } });
    const item = items.find((x) => x && x.label === "New chat in project");
    assert.ok(item, "New chat in project menu item present");
    item.action();
    assert.equal(called, "p1");
  });

  test("app.js scopes Plan, Git/Diffs, Files, and New chat through currentProjectId() / currentProject()", () => {
    const app = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
    assert.match(app, /const currentProjectId = \(\) => effectiveProjectId\(/);
    assert.match(app, /async function loadGit\(\) \{\s*const pid = currentProjectId\(\);/);
    assert.match(app, /async function loadPlanned\(\) \{\s*const pid = currentProjectId\(\);/);
    assert.match(app, /getProject: currentProject/);
    assert.match(app, /getProjectId: \(\) => currentProjectId\(\) \|\| ""/);
    assert.match(app, /newChatInProject/);
  });
});
