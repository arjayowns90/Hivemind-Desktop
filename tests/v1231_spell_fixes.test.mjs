// Regression & reproduction tests for:
//  Problem 1: Right-click spelling suggestions in real headless Chrome (--headless=new) with REAL CDP mouse input
//             (cold/un-warmed engine on first right-click, caret parked elsewhere, UI scale != 100%, per-pane zoom,
//              scrolled multi-line scrollbar wrap, split-pane mini composer, edit-and-resend, Ctrl+Z undo).
//  Problem 2: Live auto-correct confidence rule on 75 common typos (including verticle, recieve, seperate,
//             definately, teh, occured, wich, becuase) + 0 false corrections on 75 valid uncommon words & names.
// Zero visible windows; fake runner guarantees no real model CLI ever launches.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as runners from "../server/runners.mjs";
import { createSpellEngine } from "../web/spell.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DICT_TEXT = fs.readFileSync(path.join(ROOT, "web", "spell_dict.txt"), "utf8");
const BROWSER = findBrowser();

function loadedEngine() {
  const e = createSpellEngine();
  e.loadFromText(DICT_TEXT);
  return e;
}

function fakeRunners() {
  const live = new Map(); const starts = [];
  const done = (res) => ({ ok: true, code: 0, stopped: false, text: "OK", steps: [], ...res });
  return {
    starts,
    releaseAll() { for (const [id, r] of live) { live.delete(id); r(done({ stopped: true })); } },
    runners: {
      ...runners,
      startRun(opts) {
        const runId = `fake_spell_fix_${starts.length + 1}`;
        starts.push({ runId, providerId: opts.provider?.id || null });
        let resolve; const promise = new Promise((r) => { resolve = r; });
        live.set(runId, resolve);
        return { runId, pid: null, promise };
      },
      async stopRun(runId) {
        const r = live.get(runId);
        if (!r) return { runId, ok: false, error: "not running" };
        live.delete(runId); r(done({ stopped: true }));
        return { runId, ok: true, confirmed: true };
      },
    },
  };
}

// 75 common everyday English typos across single wrong letter, swapped letters, missing letter, doubled letter, phonetic suffix
const COMMON_TYPOS = [
  // Required 8
  ["verticle", "vertical"],
  ["recieve", "receive"],
  ["seperate", "separate"],
  ["definately", "definitely"],
  ["teh", "the"],
  ["occured", "occurred"],
  ["wich", "which"],
  ["becuase", "because"],
  // Swapped letters (transpositions)
  ["adn", "and"],
  ["taht", "that"],
  ["waht", "what"],
  ["tihs", "this"],
  ["thier", "their"],
  ["freind", "friend"],
  ["hte", "the"],
  ["wiht", "with"],
  ["jsut", "just"],
  ["abotu", "about"],
  ["peopel", "people"],
  ["beleive", "believe"],
  ["acheive", "achieve"],
  ["percieve", "perceive"],
  ["cheif", "chief"],
  ["heigth", "height"],
  ["reciept", "receipt"],
  ["feild", "field"],
  ["foriegn", "foreign"],
  ["gaurd", "guard"],
  ["buisness", "business"],
  // Single wrong letter / vowel & suffix slips
  ["independant", "independent"],
  ["existance", "existence"],
  ["persistant", "persistent"],
  ["resistence", "resistance"],
  ["maintenence", "maintenance"],
  ["calender", "calendar"],
  ["grammer", "grammar"],
  ["recommand", "recommend"],
  ["apparant", "apparent"],
  ["catagory", "category"],
  ["cemetary", "cemetery"],
  ["tendancy", "tendency"],
  ["sargeant", "sergeant"],
  ["practicle", "practical"],
  ["logicle", "logical"],
  ["typicle", "typical"],
  ["technicle", "technical"],
  // Missing letter / silent letter / doubled letter
  ["realy", "really"],
  ["changable", "changeable"],
  ["concious", "conscious"],
  ["dissapear", "disappear"],
  ["embarass", "embarrass"],
  ["exagerate", "exaggerate"],
  ["happend", "happened"],
  ["immediatly", "immediately"],
  ["incidently", "incidentally"],
  ["knowlege", "knowledge"],
  ["libary", "library"],
  ["millenium", "millennium"],
  ["mispell", "misspell"],
  ["noticable", "noticeable"],
  ["occurence", "occurrence"],
  ["accomodate", "accommodate"],
  ["enviroment", "environment"],
  ["goverment", "government"],
  ["begining", "beginning"],
  ["commited", "committed"],
  ["refered", "referred"],
  ["prefered", "preferred"],
  ["sucess", "success"],
  ["adress", "address"],
  ["posession", "possession"],
  ["proffesional", "professional"],
  ["restaraunt", "restaurant"],
  ["rythm", "rhythm"],
  ["shedule", "schedule"],
  ["succesful", "successful"],
  ["suprise", "surprise"],
  // Extra / doubled letter
  ["harrass", "harass"],
  ["neccessary", "necessary"],
  ["tommorow", "tomorrow"],
  ["untill", "until"],
  ["writting", "writing"],
  ["vaccuum", "vacuum"],
  ["priviledge", "privilege"],
  ["curiousity", "curiosity"],
  ["truely", "truly"],
];

// 75+ valid uncommon English words, proper names, places, tech terms & US/UK/AU variants (must have ZERO false corrections)
const VALID_UNCOMMON_AND_NAMES = [
  // Uncommon valid English words
  "defenestrate", "sesquipedalian", "perspicacious", "pusillanimous", "verisimilitude",
  "obfuscation", "sycophant", "ephemeral", "ubiquitous", "idiosyncrasy",
  "recalcitrant", "magnanimous", "antediluvian", "quintessential", "discombobulate",
  "serendipity", "labyrinthine", "mellifluous", "petrichor", "sonder",
  "kerfuffle", "bumfuzzle", "hullabaloo", "brouhaha", "codswallop",
  "skedaddle", "bamboozle", "nincompoop", "flummox", "persnickety",
  // Generic international first names & surnames
  "Siobhan", "Niamh", "Aoife", "Callum", "Lachlan", "Tamsin", "Alistair", "Ewan", "Freya", "Soren",
  "Kowalski", "Nakamura", "Chatterjee", "Okafor", "Lindqvist", "Bouchard", "Reyes", "Khatri", "Petrov", "Varga",
  "Maren", "Kasper", "Lukas", "Matteo", "Camila", "Rohan", "Kenji", "Tariq", "Chiara", "Henrik",
  // Place names
  "Reykjavik", "Ljubljana", "Tallinn", "Antwerp", "Ghent", "Brisbane", "Hobart", "Dunedin", "Inverness", "Aberystwyth",
  // Uncommon lowercase tech / tool terms
  "kubernetes", "postgres", "webpack", "esbuild", "tauri", "svelte", "vite", "nginx", "redis", "graphql",
  "protobuf", "duckdb", "sqlite", "systemd", "tmux", "neovim", "ripgrep", "starship", "cython", "figma",
  // Valid US / UK / AU spellings
  "colour", "organise", "centre", "aluminium", "behaviour", "favourite", "analyse", "defence", "travelling", "tyre",
];

describe("Problem 2: live auto-correct confidence rule (common typos + zero false corrections)", () => {
  test("auto-corrects >= 95% of 86 common English typos accurately (including verticle, recieve, seperate, definately, teh, occured, wich, becuase) with zero wrong replacements", () => {
    const e = loadedEngine();
    assert.equal(e.isKnown("verticle"), false);
    assert.equal(e.isKnown("vertical"), true);
    // 'vertical' should rank #1 in suggestions for 'verticle'
    assert.equal(e.suggest("verticle", 5)[0], "vertical", `expected 'vertical' first for 'verticle', got: ${e.suggest("verticle", 5).join(", ")}`);

    let fixed = 0; let correct = 0; const wrong = []; const skipped = [];
    for (const [typo, expected] of COMMON_TYPOS) {
      const r = e.autoCorrect(typo);
      if (r) {
        fixed++;
        if (r.replacement.toLowerCase() === expected.toLowerCase()) correct++;
        else wrong.push(`${typo} -> ${r.replacement} (expected ${expected})`);
      } else {
        skipped.push(typo);
      }
    }
    assert.deepEqual(wrong, [], `wrong auto-corrections: ${wrong.join("; ")}`);
    assert.equal(skipped.length, 0, `skipped common typos (${skipped.length}/${COMMON_TYPOS.length}): ${skipped.join(", ")}`);
    assert.equal(correct, COMMON_TYPOS.length);
  });

  test("zero false corrections across 100 valid uncommon words, names, places, tech terms and US/UK/AU variants (standalone and mid-sentence)", () => {
    const e = loadedEngine();
    const fpStandalone = [];
    const fpSentence = [];
    for (const w of VALID_UNCOMMON_AND_NAMES) {
      const r1 = e.autoCorrect(w);
      if (r1) fpStandalone.push(`${w} -> ${r1.replacement}`);
      const sent = `Check ${w} today`;
      const r2 = e.autoCorrect(w, sent, 6, 6 + w.length);
      if (r2) fpSentence.push(`${w} -> ${r2.replacement}`);
    }
    assert.deepEqual(fpStandalone, [], `standalone false corrections: ${fpStandalone.join(", ")}`);
    assert.deepEqual(fpSentence, [], `mid-sentence false corrections: ${fpSentence.join(", ")}`);
  });

  test("leaves genuinely ambiguous words alone for the right-click menu", () => {
    const e = loadedEngine();
    for (const amb of ["wether", "helo", "caat", "fooo", "xzqwkj", "te", "fo", "ot", "kwno"]) {
      assert.equal(e.autoCorrect(amb), null, `ambiguous/short word must not auto-correct: ${amb}`);
    }
  });
});

describe("Problem 1: real-mouse right-click spelling suggestions in headless Chrome", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 180_000 }, () => {
  let demo; let page; let fake; let store; let tid;

  before(async () => {
    fake = fakeRunners();
    demo = await startDemo({
      port: 0,
      names: { user: "Demo", projects: ["acme-web-app"] },
      serverOptions: { requireAuth: true, runners: fake.runners },
    });
    ({ store } = demo.app);
    for (const w of store.state.workers) if (["working", "queued", "starting"].includes(w.status)) store.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    tid = store.addThread({ projectId: demo.projectId, title: "Spell Fix Chat" }).id;
    store.addMessage(tid, { role: "user", text: "Adjust the verticle spacing" });
    store.addMessage(tid, { role: "queen", text: "Done." });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1360, height: 860 });
    await page.openThread(tid);
  });

  after(async () => {
    fake?.releaseAll();
    const removed = await page?.close();
    assert.notEqual(removed, false, "temp Chrome profile removed");
    try { await demo?.close(); } catch { /* closed */ }
    await rmDirRetry(demo?.dataDir);
  });

  async function wait2Raf() {
    await page.evaluate(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  }

  async function pressKey(key, code, vk, modifiers = 0) {
    await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
    await page.S("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers });
  }

  async function rightClickAt(x, y) {
    await page.S("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
    await page.S("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "right", buttons: 2, clickCount: 1 });
    await page.S("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "right", buttons: 0, clickCount: 1 });
    await page.waitFor(`!!document.querySelector(".ctx-menu")`, 4000);
    return page.evaluate(`[...document.querySelectorAll(".ctx-menu .ctx-item")].map((b) => b.querySelector(".ctx-label").textContent)`);
  }

  async function leftClickOffset(selector, x, y) {
    await page.S("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
    await page.S("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    await page.S("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
    return page.evaluate(`document.querySelector(${JSON.stringify(selector)}).selectionStart`);
  }

  // Locate a word's REAL on-screen viewport point using real browser left-click hit-testing (independent of spell_ui mirror)
  async function probeRealWordPoint(selector, word) {
    const info = await page.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const idx = el.value.indexOf(${JSON.stringify(word)});
      return { left: r.left, top: r.top, width: r.width, height: r.height, idx, len: ${JSON.stringify(word)}.length };
    })()`);
    assert.ok(info && info.idx >= 0, `word "${word}" exists in ${selector}`);
    for (let dy = 10; dy < info.height - 4; dy += 8) {
      for (let dx = 10; dx < info.width - 10; dx += 10) {
        const x = Math.round(info.left + dx);
        const y = Math.round(info.top + dy);
        const off = await leftClickOffset(selector, x, y);
        if (off >= info.idx + 1 && off <= info.idx + info.len - 1) return { x, y, off };
      }
    }
    throw new Error(`could not hit-test "${word}" inside ${selector}`);
  }

  test("cold (un-warmed) engine + caret parked at 0: very first right-click on 'verticle' opens menu with 'vertical', Add to dictionary, Ignore immediately", async () => {
    // Engine MUST NOT be pre-warmed
    assert.equal(await page.evaluate(`window.__hmd.spell().loaded`), false, "dictionary starts unloaded");

    // Put text into #composer WITHOUT focusing it, caret parked at 0
    await page.evaluate(`(() => {
      const c = document.getElementById("composer");
      c.value = "check the verticle alignment";
      c.setSelectionRange(0, 0);
      c.blur();
      return true;
    })()`);
    await wait2Raf();

    // Independent Canvas measurement for the single-line coordinate of "verticle" (no focus, no mirror)
    const pt = await page.evaluate(`(() => {
      const c = document.getElementById("composer");
      const r = c.getBoundingClientRect();
      const cs = getComputedStyle(c);
      const ctx = document.createElement("canvas").getContext("2d");
      ctx.font = cs.font || (cs.fontWeight + " " + cs.fontSize + " " + cs.fontFamily);
      const w = ctx.measureText("check the vert").width;
      return { x: Math.round(r.left + parseFloat(cs.paddingLeft) + w), y: Math.round(r.top + parseFloat(cs.paddingTop) + 10) };
    })()`);

    assert.equal(await page.evaluate(`window.__hmd.spell().loaded`), false, "still unloaded right before right-click");

    // Capture the VERY FIRST .ctx-menu rendered on screen (must ALREADY include suggestions, not flash Cut/Copy/Paste first)
    const labels = await rightClickAt(pt.x, pt.y);
    assert.equal(labels[0], "vertical", `first opened menu must have "vertical" at top, got: ${labels.slice(0, 8).join(", ")}`);
    assert.ok(labels.includes("Add to dictionary"), `missing Add to dictionary: ${labels.join(", ")}`);
    assert.ok(labels.includes("Ignore"), `missing Ignore: ${labels.join(", ")}`);
    assert.ok(labels.includes("Cut") && labels.includes("Paste"), "standard edit items present below spelling section");

    // Pick 'vertical' -> replaces only that word, Ctrl+Z restores it
    await page.evaluate(`document.querySelector(".ctx-menu .ctx-item").click(); true`);
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "check the vertical alignment");
    await pressKey("z", "KeyZ", 90, 2);
    assert.equal(await page.evaluate(`document.getElementById("composer").value`), "check the verticle alignment");
  });

  test("right-click on 'verticle' works under non-100% UI scale (--ui-scale: 1.25 and 0.85) and per-pane zoom (130%), caret parked elsewhere", async () => {
    for (const [label, setup, cleanup] of [
      ["UI scale 125%", `document.documentElement.style.setProperty("--ui-scale", "1.25")`, `document.documentElement.style.setProperty("--ui-scale", "1")`],
      ["UI scale 85%", `document.documentElement.style.setProperty("--ui-scale", "0.85")`, `document.documentElement.style.setProperty("--ui-scale", "1")`],
      ["Per-pane zoom 130%", `document.getElementById("view-chat").style.zoom = "1.3"`, `document.getElementById("view-chat").style.zoom = ""`],
    ]) {
      await page.evaluate(`(() => {
        ${setup};
        const c = document.getElementById("composer");
        c.focus();
        c.value = "First line has some normal words here\\nSecond line puts a very long prefix before verticle right here";
        c.dispatchEvent(new Event("input"));
        return true;
      })()`);
      await wait2Raf();
      const pt = await probeRealWordPoint("#composer", "verticle");
      // Park caret at 0 (away from 'verticle') before real right-click
      await page.evaluate(`document.getElementById("composer").setSelectionRange(0, 0)`);
      const labels = await rightClickAt(pt.x, pt.y);
      assert.equal(labels[0], "vertical", `${label}: expected 'vertical' first, got: ${labels.slice(0, 6).join(", ")}`);
      assert.ok(labels.includes("Add to dictionary"), `${label}: missing Add to dictionary`);
      assert.ok(labels.includes("Ignore"), `${label}: missing Ignore`);
      await pressKey("Escape", "Escape", 27, 0);
      await page.evaluate(`(() => { ${cleanup}; return true; })()`);
      await wait2Raf();
    }
  });

  test("right-click on 'verticle' works inside a scrolled multi-line textarea with an active vertical scrollbar", async () => {
    await page.evaluate(`(() => {
      const c = document.getElementById("composer");
      c.focus();
      const para = Array.from({ length: 24 }, (_, i) => "word" + i + " alpha beta gamma delta epsilon zeta eta theta iota kappa lambda").join(" ") + " verticle end";
      c.value = para;
      c.dispatchEvent(new Event("input"));
      c.scrollTop = c.scrollHeight;
      return true;
    })()`);
    await wait2Raf();
    const pt = await probeRealWordPoint("#composer", "verticle");
    await page.evaluate(`document.getElementById("composer").setSelectionRange(0, 0)`);
    const labels = await rightClickAt(pt.x, pt.y);
    assert.equal(labels[0], "vertical", `scrolled scrollbar wrap: expected 'vertical' first, got: ${labels.slice(0, 6).join(", ")}`);
    assert.ok(labels.includes("Add to dictionary"));
    assert.ok(labels.includes("Ignore"));
    await pressKey("Escape", "Escape", 27, 0);
  });

  test("right-click on 'verticle' works in Edit & Resend box and split-pane mini composer with UI scale 115% and caret parked elsewhere", async () => {
    await page.evaluate(`document.documentElement.style.setProperty("--ui-scale", "1.15"); true`);
    await wait2Raf();
    try {
      // Edit & Resend box (.msg-edit-ta)
      await page.evaluate(`document.querySelector("[data-edit-msg]")?.click(); true`);
      await page.waitFor(`!!document.querySelector(".msg-edit-ta")`, 5000);
      await wait2Raf();
      const ptEdit = await probeRealWordPoint(".msg-edit-ta", "verticle");
      await page.evaluate(`document.querySelector(".msg-edit-ta").setSelectionRange(0, 0)`);
      const editLabels = await rightClickAt(ptEdit.x, ptEdit.y);
      assert.equal(editLabels[0], "vertical", `Edit & Resend: expected 'vertical', got: ${editLabels.slice(0, 6).join(", ")}`);
      await page.evaluate(`document.querySelector(".ctx-menu .ctx-item").click(); true`);
      assert.equal(await page.evaluate(`document.querySelector(".msg-edit-ta").value`), "Adjust the vertical spacing");
      await page.evaluate(`document.querySelector("[data-edit-cancel]")?.click(); true`);

      // Split-pane mini composer (.cp-form textarea)
      const splitTid = store.state.threads.find((t) => t.id !== tid)?.id || tid;
      await page.evaluate(`window.__hmd.dock.reopen(${JSON.stringify(`chat:${splitTid}`)}, "chat"); true`);
      await page.waitFor(`!!document.querySelector(".cp-form textarea")`, 5000);
      await page.evaluate(`(() => {
        const ta = document.querySelector(".cp-form textarea");
        ta.focus();
        document.execCommand("insertText", false, "make the grid verticle now");
        return true;
      })()`);
      await wait2Raf();
      const ptSplit = await probeRealWordPoint(".cp-form textarea", "verticle");
      await page.evaluate(`document.querySelector(".cp-form textarea").setSelectionRange(0, 0)`);
      const splitLabels = await rightClickAt(ptSplit.x, ptSplit.y);
      assert.equal(splitLabels[0], "vertical", `Split pane: expected 'vertical', got: ${splitLabels.slice(0, 6).join(", ")}`);
      await page.evaluate(`document.querySelector(".ctx-menu .ctx-item").click(); true`);
      assert.equal(await page.evaluate(`document.querySelector(".cp-form textarea").value`), "make the grid vertical now");
      await page.evaluate(`window.__hmd.dock.closePane(${JSON.stringify(`chat:${splitTid}`)}); true`);
    } finally {
      await page.evaluate(`document.documentElement.style.setProperty("--ui-scale", "1"); true`);
    }
    assert.deepEqual(page.errors, [], "zero page errors");
  });
});
