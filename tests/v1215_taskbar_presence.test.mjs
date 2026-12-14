// v1.2.15 taskbar presence + data-dir-scoped single-instance mutex: node --test tests/v1215_taskbar_presence.test.mjs
// Static checks on the Tauri shell (src-tauri/src/lib.rs). Fully offline.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIB = fs.readFileSync(path.join(ROOT, "src-tauri", "src", "lib.rs"), "utf8").replace(/\r\n/g, "\n");
const CONF = JSON.parse(fs.readFileSync(path.join(ROOT, "src-tauri", "tauri.conf.json"), "utf8"));

/** Body of `fn <name>` (from its signature to the first closing brace at column 0). */
function fnBody(name) {
  const start = LIB.indexOf(`fn ${name}(`);
  assert.ok(start >= 0, `fn ${name} exists`);
  const end = LIB.indexOf("\n}\n", start);
  assert.ok(end > start, `fn ${name} has a body`);
  return LIB.slice(start, end + 2);
}

describe("single-instance mutex scoped to the data dir", () => {
  test("the default mutex name is unchanged", () => {
    assert.match(LIB, /const SINGLE_INSTANCE_MUTEX: &str = r"Local\\HivemindDesktopSingleInstance";/);
    const body = fnBody("single_instance_mutex_name") + fnBody("mutex_name_for"); // v1.2.26 R4: pure helper
    assert.match(body, /_ => SINGLE_INSTANCE_MUTEX\.to_string\(\)/, "no override -> exactly the old name");
  });

  test("a HIVEMIND_DESKTOP_DATA_DIR override appends a hash of that path", () => {
    const body = fnBody("single_instance_mutex_name") + fnBody("mutex_name_for"); // v1.2.26 R4: pure helper
    assert.match(body, /std::env::var\("HIVEMIND_DESKTOP_DATA_DIR"\)/);
    assert.match(body, /!dir\.trim\(\)\.is_empty\(\)/, "an empty override keeps the default name");
    assert.match(body, /to_lowercase\(\)/, "path case does not split one data dir into two instances");
    assert.match(body, /0xcbf2_9ce4_8422_2325/, "FNV-1a offset basis");
    assert.match(body, /0x0000_0100_0000_01b3/, "FNV-1a prime");
    assert.match(body, /format!\("\{SINGLE_INSTANCE_MUTEX\}-\{:08x\}"/, "suffix keeps the default name as prefix");
  });

  test("another_instance_running uses the scoped name", () => {
    const body = fnBody("another_instance_running");
    assert.match(body, /single_instance_mutex_name\(\)\.encode_utf16\(\)/);
    assert.doesNotMatch(body, /SINGLE_INSTANCE_MUTEX\.encode_utf16/);
    assert.match(body, /surface_running_instance\(\)/, "a second launch still surfaces the running window");
  });
});

describe("main window taskbar / Alt+Tab presence invariants", () => {
  test("main and splash are never skip-taskbar windows; only the temporary reveal window is", () => {
    for (const label of ["main", "splash"]) {
      const w = CONF.app.windows.find((x) => x.label === label);
      assert.ok(w, `${label} window config`);
      assert.notEqual(w.skipTaskbar, true, `${label} must stay in the taskbar`);
      assert.equal(w.parent, undefined, `${label} has no owner window`);
    }
    const skips = [...LIB.matchAll(/\.skip_taskbar\(true\)/g)];
    assert.equal(skips.length, 1, "exactly one skip_taskbar(true) in lib.rs");
    const reveal = fnBody("spawn_reveal");
    assert.match(reveal, /\.skip_taskbar\(true\)/, "it belongs to the reveal window");
    assert.doesNotMatch(LIB, /set_skip_taskbar\(true\)/, "main is never removed from the taskbar at run time");
  });

  test("main is always uncloaked: finish_reveal clears the cloak and boot always calls it", () => {
    assert.match(fnBody("finish_reveal"), /set_cloak\(&main, false\)/);
    const boot = fnBody("boot");
    const shown = boot.indexOf("set_cloak(&main, true)");
    assert.ok(shown >= 0, "jigsaw shows main cloaked");
    assert.ok(boot.lastIndexOf("finish_reveal(&app)") > shown, "the failsafe finish_reveal runs after the cloaked show");
  });
});
