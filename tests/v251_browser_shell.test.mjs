import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createAgentBrowser } from "../server/agent_browser.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

test("v2.5.1 overlay_menu_init.js caches pristine prototypes and rejects synthetic untrusted clicks", () => {
  const src = fs.readFileSync(path.join(ROOT, "src-tauri", "src", "overlay_menu_init.js"), "utf8");
  assert.match(src, /e\.isTrusted !== true/, "overlay_menu_init.js must require e.isTrusted === true");

  const posted = [];
  const clickListeners = [];
  class FakeStyle {
    setProperty(k, v) { this[k] = v; }
    removeProperty(k) { delete this[k]; }
  }
  class FakeClassList {
    constructor() { this.set = new Set(); }
    toggle(k, force) { if (force) this.set.add(k); else this.set.delete(k); }
  }
  class FakeEvent {
    constructor(isTrusted) { this.isTrusted = isTrusted; }
    preventDefault() {}
    stopPropagation() {}
    composedPath() { return []; }
  }
  class FakeNode {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this._text = "";
      this._scrollTop = 0;
      this._style = new FakeStyle();
      this._classList = new FakeClassList();
      this._attrs = {};
    }
    get textContent() { return this._text; }
    set textContent(v) { this._text = String(v); }
    get scrollTop() { return this._scrollTop; }
    set scrollTop(v) { this._scrollTop = v; }
    get style() { return this._style; }
    get classList() { return this._classList; }
    appendChild(c) { this.children.push(c); return c; }
    addEventListener(type, fn) { if (type === "click") clickListeners.push(fn); }
    removeEventListener() {}
    remove() {}
    setAttribute(k, v) { this._attrs[k] = String(v); }
    attachShadow() { return new FakeNode("#shadow"); }
  }
  class FakeDoc {
    constructor() { this.documentElement = new FakeNode("HTML"); this.head = new FakeNode("HEAD"); this.body = new FakeNode("BODY"); }
    createElement(t) { return new FakeNode(t); }
  }

  const ctx = vm.createContext({
    window: null,
    top: null,
    document: new FakeDoc(),
    Node: FakeNode,
    Element: FakeNode,
    HTMLElement: FakeNode,
    EventTarget: FakeNode,
    Document: FakeDoc,
    CSSStyleDeclaration: FakeStyle,
    DOMTokenList: FakeClassList,
    Event: FakeEvent,
    addEventListener() {},
    removeEventListener() {},
    chrome: { webview: { postMessage: (m) => posted.push(m) } },
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({ overflowY: "auto", overflowX: "auto" }),
    Math, Object, Array, String, Number, Boolean, JSON, Function, Set, Map, WeakMap,
    requestAnimationFrame: (fn) => fn(),
    setTimeout, clearTimeout,
  });
  ctx.window = ctx;
  ctx.top = ctx;
  ctx.globalThis = ctx;

  vm.runInContext(src, ctx);
  // Hostile page tampers with prototypes AFTER overlay_menu_init.js captured them
  FakeNode.prototype.appendChild = () => { throw new Error("hostile appendChild called"); };
  FakeNode.prototype.addEventListener = () => { throw new Error("hostile addEventListener called"); };
  FakeDoc.prototype.createElement = () => { throw new Error("hostile createElement called"); };

  assert.equal(typeof ctx.__hmdOverlayMenu?.sync, "function");
  ctx.__hmdOverlayMenu.sync({
    levels: [{ x: 100, y: 100, width: 180, maxHeight: 300, items: [{ label: "Copy" }] }],
    theme: {},
    zoom: 1,
  }, "nonce-abc");

  assert.ok(clickListeners.length >= 1, "button click listener should bind via cached addEventListener");
  const itemClick = clickListeners[clickListeners.length - 1];
  // Synthetic untrusted click must be rejected
  itemClick(new FakeEvent(false));
  assert.equal(posted.filter((m) => String(m).startsWith("hmd_menu_pick:")).length, 0);
  // Real trusted click posts pick with nonce
  itemClick(new FakeEvent(true));
  assert.deepEqual(posted.filter((m) => String(m).startsWith("hmd_menu_pick:")), ["hmd_menu_pick:nonce-abc:0:0"]);
});

test("v2.5.1 browser_data.js never swallows native clear_data errors or false returns", () => {
  const src = fs.readFileSync(path.join(ROOT, "web", "browser_data.js"), "utf8");
  assert.doesNotMatch(src, /browser_native_clear_data[^\n]*\.catch\(\(\)\s*=>\s*\{\s*\}\)/, "browser_data.js must not silently swallow clear_data failures");
  assert.match(src, /nativeCleared/, "browser_data.js must check the boolean return of browser_native_clear_data");
});

test("v2.5.1 agent_browser press_key retries with approvedSensitiveKind when native preflight requests approval", async () => {
  const sent = [];
  const ab = createAgentBrowser({
    send: (_type, data) => {
      sent.push(data);
      const isSecond = sent.filter((s) => s.action === "press_key").length >= 2;
      setImmediate(() => {
        if (data.action === "navigate") {
          ab.deliver({ requestId: data.requestId, ok: true, result: { ok: true, url: "https://shop.example/checkout" } });
        } else if (data.action === "press_key" && !isSecond) {
          ab.deliver({ requestId: data.requestId, ok: false, result: { ok: false, needsApproval: "purchase", detail: "Place order" } });
        } else {
          ab.deliver({ requestId: data.requestId, ok: true, result: { ok: true, action: "press_key", key: "Enter" } });
        }
      });
    },
    broadcast: (type, card) => {
      if (type === "agent_browser_approval") {
        setImmediate(() => ab.decide(card.approvalId, card.kind === "origin" ? "allow_site" : "allow_once"));
      }
    },
    hostConnected: () => true,
    port: () => 4321,
  });

  const { token } = ab.mintToken({ scope: "s1", threadId: "t1", label: "Bee" });
  const rec = ab.authenticate(token);
  await ab.runAction(rec, { action: "navigate", url: "https://shop.example/checkout" });
  const res = await ab.runAction(rec, { action: "press_key", key: "Enter" });
  assert.equal(res.ok, true);
  const pressCalls = sent.filter((s) => s.action === "press_key");
  assert.equal(pressCalls.length, 2);
  assert.equal(pressCalls[0].approvedSensitive, false);
  assert.equal(pressCalls[1].approvedSensitive, true);
  assert.equal(pressCalls[1].approvedSensitiveKind, "purchase");
  ab.close();
});
