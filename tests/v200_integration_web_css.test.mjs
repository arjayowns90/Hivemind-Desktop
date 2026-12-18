import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => readFileSync(path.join(root, ...p), "utf8");

const css = read("web", "styles.css");
const html = read("web", "remote_companion.html");
const js = read("web", "remote_companion.js");
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "");

describe("v2.0.0 integration: GPU-safe module CSS", () => {
  const marker = "/* === v2.0.0 modules === */";
  const block = css.slice(css.indexOf(marker));

  test("styles.css has the v2.0.0 modules block exactly once", () => {
    assert.equal(css.split(marker).length - 1, 1);
  });

  test("styles.css has zero overflow-x: auto|scroll", () => {
    assert.doesNotMatch(stripComments(css), /overflow-x\s*:\s*(auto|scroll)\b/);
  });

  test("no :hover rule in styles.css toggles backdrop-filter or will-change", () => {
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    const bad = [...stripComments(css).matchAll(ruleRe)]
      .filter((m) => /:hover\b/.test(m[1]) && /(?:^|[;{\s])(?:-webkit-)?(?:backdrop-filter|will-change)\s*:/.test(m[2]))
      .map((m) => m[1].trim());
    assert.deepEqual(bad, []);
  });

  test("v2.0.0 block itself never uses backdrop-filter, will-change, or transition: all", () => {
    const b = stripComments(block);
    assert.doesNotMatch(b, /backdrop-filter\s*:/);
    assert.doesNotMatch(b, /will-change\s*:/);
    assert.doesNotMatch(b, /transition\s*:\s*all\b/);
  });

  for (const sel of [".dc-row", ".rc-fold", ".btg-pill", ".ul-row", ".kb-board", ".plg-frame", ".hc-head-layer"]) {
    test(`defines ${sel}`, () => {
      const re = new RegExp(`(^|[\\s,}])${sel.replace(".", "\\.")}\\s*[{,]`);
      assert.match(block, re);
    });
  }

  test(".btg-* reads --btg-color; .hc-head-layer never intercepts input; .plg-frame is borderless full width", () => {
    assert.match(block, /var\(--btg-color/);
    assert.match(block, /\.hc-head-layer\s*\{[^}]*position:\s*absolute[^}]*pointer-events:\s*none/);
    assert.match(block, /\.plg-frame\s*\{[^}]*width:\s*100%[^}]*border:\s*0/);
    assert.match(block, /\.kb-board\s*\{[^}]*repeat\(5,/);
  });
});

describe("v2.0.0 integration: remote companion shell", () => {
  test("strict meta CSP", () => {
    const m = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
    assert.ok(m, "CSP meta present");
    const csp = m[1];
    for (const d of ["default-src 'self'", "script-src 'self'", "connect-src 'self'", "form-action 'none'", "frame-ancestors 'none'"]) {
      assert.ok(csp.includes(d), `CSP includes ${d}`);
    }
    assert.doesNotMatch(csp, /script-src[^;]*'unsafe-(inline|eval)'/);
  });

  test("no inline script bodies and no inline event handlers", () => {
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      assert.match(m[1], /\bsrc=/, "every <script> is external");
      assert.equal(m[2].trim(), "", "no inline script body");
    }
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
    assert.match(html, /<script type="module" src="remote_companion\.js"><\/script>/);
  });

  test("honest push-notification notice", () => {
    assert.match(html, /HTTPS/);
    assert.match(html, /push service/i);
    assert.match(html, /offline/i);
  });

  test("companion JS: sessionStorage only, no eval, no external URLs", () => {
    const code = js.replace(/^\s*\/\/.*$/gm, "");
    assert.doesNotMatch(code, /localStorage/);
    assert.doesNotMatch(code, /\beval\s*\(|new\s+Function\s*\(/);
    assert.match(code, /sessionStorage\.setItem/);
    assert.doesNotMatch(code, /https?:\/\//, "no absolute URLs — same-origin only");
    assert.match(code, /Authorization = `Bearer \$\{token\}`/);
  });

  test("approval decisions send the exact shown binding", () => {
    assert.match(js, /\/remote\/\$\{decision\}\/\$\{encodeURIComponent\(ticket\.id\)\}`,\s*\{\s*binding:\s*ticket\.binding\s*\}/);
  });

  test("esc() escapes HTML metacharacters", async () => {
    const { esc } = await import(new URL("../web/remote_companion.js", import.meta.url));
    assert.equal(esc(`<img src=x onerror="a('b')">&`), "&lt;img src&#61;x onerror&#61;&quot;a(&#39;b&#39;)&quot;&gt;&amp;");
    assert.equal(esc(null), "");
  });

  test("every innerHTML template interpolation in companion JS goes through esc() or a safe local", () => {
    const allowed = /^(esc\(|cls\b|busy\b|args\b|expires\b|state \?|task \?|t\.cwd \?|parts|bees\.length|tickets\.length|expires \?)/;
    const bad = [];
    for (const m of js.matchAll(/\$\{([^}]*)\}/g)) {
      const expr = m[1].trim();
      if (/^(token|ticket\.id|decision|res\.status|e\.message|reason|new Date)/.test(expr) || /encodeURIComponent/.test(expr)) continue;
      if (!allowed.test(expr)) bad.push(expr);
    }
    assert.deepEqual(bad, []);
  });

  test("privacy: no drive letters, user paths, or personal handles in new files", () => {
    for (const [name, src] of [["remote_companion.html", html], ["remote_companion.js", js]]) {
      assert.doesNotMatch(src, /\b[A-Za-z]:\\/, `${name} has a drive path`);
      assert.doesNotMatch(src, /\/Users\/|\\Users\\|\/home\//i, `${name} has a user path`);
    }
  });
});
