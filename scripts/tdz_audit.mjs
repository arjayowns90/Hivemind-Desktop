// v1.2.9 static temporal-dead-zone (TDZ) audit for the web UI modules — zero dependencies.
// Finds every place where code that runs WHILE A MODULE IS STILL EVALUATING reads a top-level const / let / class
// binding that is declared further down the file ("ReferenceError: Cannot access 'X' before initialization").
//   * eager code   = module top level, top-level blocks, IIFEs, and callbacks run synchronously by the call they are passed
//                    to (forEach / map / filter / … / new Promise executor),
//   * deferred code = every other function / arrow / method / class body (runs later — after module evaluation),
//   * eager calls of hoisted `function` declarations and earlier `const f = () => …` helpers are followed transitively,
//     so `foo()` at line 10 whose body reads a const declared at line 900 is reported too.
// It is a careful heuristic (no full parser): a tokenizer that understands comments, strings, nested template literals
// and regex literals, plus bracket matching. False positives are possible in principle; false negatives for the patterns
// above are what the regression test guards against. A real-browser boot test (tests/v129_boot_hotfix.test.mjs) covers
// the rest (callbacks a factory invokes synchronously).
// Usage: node scripts/tdz_audit.mjs [file.js …]   (default: every web/**/*.js) — exits 1 on any finding.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const KEYWORDS = new Set("break case catch class const continue debugger default delete do else export extends finally for function if import in instanceof let new return super switch this throw try typeof var void while with yield await async of static get set null true false undefined from as".split(" "));
const REGEX_AFTER_KW = new Set(["return", "typeof", "case", "in", "of", "new", "delete", "void", "throw", "else", "do", "yield", "await", "instanceof"]);
const CONTROL = new Set(["if", "for", "while", "switch", "catch", "with"]);
const SYNC_CALLBACK = new Set(["forEach", "map", "filter", "some", "every", "find", "findIndex", "findLast", "findLastIndex", "reduce", "reduceRight", "sort", "toSorted", "flatMap", "Promise", "from", "replace", "replaceAll"]);

/** Tokenize JS source into { t: type, v: value, i: char offset } (comments / whitespace dropped). */
export function tokenize(src) {
  const out = []; let i = 0; const n = src.length;
  const tmplStack = []; // brace depth at which each open `${` began
  let braceDepth = 0;
  const prevSig = () => out[out.length - 1];
  const regexAllowed = () => {
    const p = prevSig(); if (!p) return true;
    if (p.t === "num" || p.t === "str" || p.t === "tmpl" || p.t === "regex") return false;
    if (p.t === "id") return REGEX_AFTER_KW.has(p.v);
    return !([")", "]", "}"].includes(p.v));
  };
  const readTemplate = () => { // i points just after ` or after a closing } of ${…}
    const start = i;
    while (i < n) {
      const c = src[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "`") { i++; out.push({ t: "tmpl", v: src.slice(start, i), i: start }); return; }
      if (c === "$" && src[i + 1] === "{") { out.push({ t: "tmpl", v: src.slice(start, i), i: start }); i += 2; out.push({ t: "p", v: "${", i: i - 2 }); tmplStack.push(braceDepth); braceDepth++; return; }
      i++;
    }
    throw new Error(`unterminated template literal at ${start}`);
  };
  while (i < n) {
    const c = src[i];
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\uFEFF" || c === "\u00A0") { i++; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === "'" || c === '"') { const s = i++; while (i < n && src[i] !== c) { if (src[i] === "\\") i++; i++; } i++; out.push({ t: "str", v: src.slice(s, i), i: s }); continue; }
    if (c === "`") { i++; readTemplate(); continue; }
    if (c === "/" && regexAllowed()) {
      const s = i++; let cls = false;
      while (i < n) { const d = src[i]; if (d === "\\") { i += 2; continue; } if (d === "[") cls = true; else if (d === "]") cls = false; else if (d === "/" && !cls) break; else if (d === "\n") throw new Error(`bad regex at ${s}`); i++; }
      i++; while (i < n && /[a-z]/i.test(src[i])) i++;
      out.push({ t: "regex", v: src.slice(s, i), i: s }); continue;
    }
    if (/[A-Za-z_$\u00C0-\uFFFF]/.test(c)) { const s = i; while (i < n && /[\w$\u00C0-\uFFFF]/.test(src[i])) i++; out.push({ t: "id", v: src.slice(s, i), i: s }); continue; }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(src[i + 1]))) { const s = i; while (i < n && /[\w.]/.test(src[i])) i++; out.push({ t: "num", v: src.slice(s, i), i: s }); continue; }
    if (c === "#" && /[A-Za-z_]/.test(src[i + 1] || "")) { const s = i++; while (i < n && /[\w$]/.test(src[i])) i++; out.push({ t: "priv", v: src.slice(s, i), i: s }); continue; }
    if (c === "=" && src[i + 1] === ">") { out.push({ t: "p", v: "=>", i }); i += 2; continue; }
    if (c === "?" && src[i + 1] === "." && !/[0-9]/.test(src[i + 2] || "")) { out.push({ t: "p", v: "?.", i }); i += 2; continue; }
    if (c === "." && src[i + 1] === "." && src[i + 2] === ".") { out.push({ t: "p", v: "...", i }); i += 3; continue; }
    if (c === "{") { braceDepth++; out.push({ t: "p", v: "{", i }); i++; continue; }
    if (c === "}") {
      if (tmplStack.length && tmplStack[tmplStack.length - 1] === braceDepth - 1) { tmplStack.pop(); braceDepth--; out.push({ t: "p", v: "}$", i }); i++; readTemplate(); continue; }
      braceDepth--; out.push({ t: "p", v: "}", i }); i++; continue;
    }
    out.push({ t: "p", v: c, i }); i++;
  }
  return out;
}

const OPEN = { "(": ")", "[": "]", "{": "}", "${": "}$" };

/** Audit one module's source; returns [{ name, useLine, declLine, via }] TDZ findings. */
export function auditSource(src) {
  const toks = tokenize(src);
  const lineOf = (() => { const starts = [0]; for (let k = 0; k < src.length; k++) if (src[k] === "\n") starts.push(k + 1); return (off) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= off) lo = m; else hi = m - 1; } return lo + 1; }; })();
  // ---- bracket matching
  const match = new Array(toks.length).fill(-1); const st = [];
  toks.forEach((tk, k) => {
    if (tk.t !== "p") return;
    if (OPEN[tk.v]) st.push(k);
    else if ([")", "]", "}", "}$"].includes(tk.v)) { const o = st.pop(); if (o == null || OPEN[toks[o].v] !== tk.v) throw new Error(`bracket mismatch at line ${lineOf(tk.i)}`); match[o] = k; match[k] = o; }
  });
  if (st.length) throw new Error(`unclosed bracket at line ${lineOf(toks[st.pop()].i)}`);
  const v = (k) => toks[k]?.v; const isP = (k, s) => toks[k]?.t === "p" && toks[k].v === s;

  // ---- function bodies: { start, end (inclusive token idx), eager (IIFE / sync callback), async, name }
  const fns = [];
  const calleeOf = (openParen) => { const b = openParen - 1; if (toks[b]?.t === "id") return toks[b].v; return null; };
  const enclosingParen = (k) => { // nearest unmatched "(" before k whose match is after k
    for (let j = k - 1; j >= 0; j--) if (isP(j, "(") && match[j] > k) return j; else if (["}", ")", "]"].includes(v(j)) && toks[j].t === "p") j = match[j];
    return -1;
  };
  const syncCallbackAt = (fnStartTok) => { // the function expression starting at fnStartTok is a direct argument of a sync call
    const pIdx = enclosingParen(fnStartTok); if (pIdx < 0) return false;
    const callee = calleeOf(pIdx); if (!callee || !SYNC_CALLBACK.has(callee)) return false;
    if (callee === "replace" || callee === "replaceAll" || callee === "from") return isP(pIdx - 2, "."); // str.replace(re, fn) / Array.from(x, fn)
    return true;
  };
  const iifeAt = (exprStart, exprEnd) => isP(exprStart - 1, "(") && match[exprStart - 1] === exprEnd + 1 && isP(exprEnd + 2, "(");
  for (let k = 0; k < toks.length; k++) {
    const tk = toks[k];
    if (tk.t === "p" && tk.v === "=>") {
      // arrow: find params start
      let ps = k - 1; if (isP(ps, ")")) ps = match[ps]; if (v(ps - 1) === "async") ps--;
      const isAsync = v(ps) === "async";
      let start, end;
      if (isP(k + 1, "{")) { start = k + 1; end = match[k + 1]; }
      else { // expression body: ends at , ; or an unmatched closer
        start = k + 1; let j = k + 1;
        for (; j < toks.length; j++) {
          const t = toks[j]; if (t.t !== "p") continue;
          if (OPEN[t.v]) { j = match[j]; continue; }
          if ([",", ";"].includes(t.v) || [")", "]", "}", "}$"].includes(t.v)) break;
        }
        end = j - 1;
      }
      const eager = iifeAt(ps, end) || syncCallbackAt(ps);
      fns.push({ start, end, head: ps, eager, async: isAsync, kind: "arrow" });
      continue;
    }
    if (tk.t === "p" && tk.v === "{" && isP(k - 1, ")")) {
      const po = match[k - 1]; const before = toks[po - 1];
      if (before && before.t === "id" && CONTROL.has(before.v)) continue;
      if (!before || (before.t === "p" && !["]", "*"].includes(before.v))) continue; // e.g. `(a) {` can't be a function
      // head: `function name(`, `async function(`, method `name(`, `get name(`, `[computed](`
      let head = po - 1; if (toks[head]?.t === "id" && v(head - 1) === "function") head--; else if (v(head) === "function") { /* anonymous */ }
      if (v(head - 1) === "*") head--; if (v(head - 1) === "async") head--;
      const isAsync = v(head) === "async" || v(head - 1) === "async";
      const name = v(po - 2) === "function" && toks[po - 1].t === "id" ? toks[po - 1].v : null;
      const isDecl = name && (head === 0 || [";", "}", "{"].includes(v(head - 1)) || v(head - 1) === "export");
      const eager = iifeAt(head, match[k]) || syncCallbackAt(head);
      fns.push({ start: k, end: match[k], head, eager, async: isAsync, name, isDecl, kind: "function" });
      continue;
    }
    if (tk.t === "id" && tk.v === "class") { // class bodies (methods + field initializers) run later
      let j = k + 1; while (j < toks.length && !isP(j, "{")) j++;
      fns.push({ start: j, end: match[j], head: k, eager: false, async: false, kind: "class" });
    }
  }
  // owner[k] = innermost NON-eager function containing token k (-1: runs during module evaluation)
  const owner = new Array(toks.length).fill(-1);
  // a function's parameter list (defaults / destructuring) also only runs when it is called -> range starts at its head
  const sorted = fns.map((f, id) => ({ ...f, id, start: f.kind === "class" ? f.start : Math.min(f.head, f.start) })).sort((a, b) => a.start - b.start || b.end - a.end);
  let si = 0; const deferStack = [];
  for (let k = 0; k < toks.length; k++) {
    while (deferStack.length && deferStack[deferStack.length - 1].end < k) deferStack.pop();
    while (si < sorted.length && sorted[si].start <= k) { const f = sorted[si++]; deferStack.push(f); }
    let o = -1; for (let d = deferStack.length - 1; d >= 0; d--) if (deferStack[d].end >= k && !deferStack[d].eager) { o = deferStack[d].id; break; }
    owner[k] = o;
  }

  // ---- top-level bindings (stack depth 0): const / let / class (TDZ) and function declarations (hoisted)
  const depth = new Array(toks.length).fill(0); { let d = 0; toks.forEach((t, k) => { if (t.t === "p" && [")", "]", "}", "}$"].includes(t.v)) d--; depth[k] = d; if (t.t === "p" && OPEN[t.v]) d++; }); }
  const tdzDecl = new Map(); // name -> token index of the declaration
  const fnByName = new Map(); // name -> fn record (hoisted decl or const arrow/function)
  for (let k = 0; k < toks.length; k++) {
    if (depth[k] !== 0 || toks[k].t !== "id") continue;
    const kw = toks[k].v;
    if (kw === "class" && toks[k + 1]?.t === "id") tdzDecl.set(toks[k + 1].v, k + 1);
    if (kw === "function" || (kw === "async" && v(k + 1) === "function")) {
      const ni = kw === "async" ? k + 2 : k + 1; const ni2 = v(ni) === "*" ? ni + 1 : ni;
      const f = fns.find((x) => x.kind === "function" && x.name === v(ni2) && x.head <= k + 2 && x.start > k);
      if (f) fnByName.set(v(ni2), f);
    }
    if (kw !== "const" && kw !== "let") continue;
    // declarators until ; at depth 0
    let j = k + 1; let expectName = true;
    while (j < toks.length && !(depth[j] === 0 && isP(j, ";"))) {
      if (expectName) {
        if (toks[j].t === "id") {
          tdzDecl.set(toks[j].v, j);
          if (isP(j + 1, "=")) { const a = fns.find((x) => x.head === j + 2 || x.head === j + 3); if (a && (a.kind === "arrow" || a.kind === "function")) fnByName.set(toks[j].v, a); }
        } else if (isP(j, "{") || isP(j, "[")) { // destructuring pattern
          for (let q = j + 1; q < match[j]; q++) if (toks[q].t === "id" && !isP(q + 1, ":") && [",", "}", "]", "="].includes(v(q + 1)) && ![".", "?."].includes(v(q - 1))) tdzDecl.set(toks[q].v, j);
          j = match[j];
        }
        expectName = false;
      }
      if (OPEN[v(j)] && toks[j].t === "p") { j = match[j] + 1; continue; }
      if (depth[j] === 0 && isP(j, ",")) expectName = true;
      // stop at a newline-terminated statement (no semicolon): next top-level keyword
      if (j > k + 1 && depth[j] === 0 && toks[j].t === "id" && ["const", "let", "function", "class", "import", "export"].includes(toks[j].v) && !expectName) break;
      j++;
    }
  }
  // ---- references
  const isRef = (k) => {
    const t = toks[k]; if (t.t !== "id" || KEYWORDS.has(t.v)) return false;
    if ([".", "?."].includes(v(k - 1)) && toks[k - 1].t === "p") return false;
    if (isP(k + 1, ":") && ["{", ","].includes(v(k - 1))) { // object key (not a ternary branch)
      return false;
    }
    if (["const", "let", "var", "function", "class"].includes(v(k - 1))) return false;
    return true;
  };
  const findings = []; const seen = new Set();
  const report = (name, useTok, via) => {
    const key = `${name}@${useTok}`; if (seen.has(key)) return; seen.add(key);
    findings.push({ name, useLine: lineOf(toks[useTok].i), declLine: lineOf(toks[tdzDecl.get(name)].i), via });
  };
  const fnId = (f) => fns.indexOf(f);
  const localNames = (f) => { // names declared inside a function (shadowing) + its params
    const s = new Set();
    for (let q = f.head; q <= f.end; q++) if (toks[q].t === "id" && ["const", "let", "var", "function", "class"].includes(v(q - 1)) && q > f.head) s.add(toks[q].v);
    // params
    const ps = f.kind === "arrow" ? f.head : (() => { let q = f.head; while (q < f.start && !isP(q, "(")) q++; return q; })();
    if (isP(ps, "(")) { for (let q = ps + 1; q < match[ps]; q++) if (toks[q].t === "id" && [",", ")", "=", "}", "]"].includes(v(q + 1))) s.add(toks[q].v); }
    else if (toks[ps]?.t === "id") s.add(toks[ps].v);
    return s;
  };
  const walk = (ownerId, from, to, atTok, chain, visited, shadow) => {
    for (let k = from; k <= to; k++) {
      if (owner[k] !== ownerId || !isRef(k)) continue;
      const name = toks[k].v; if (shadow?.has(name)) continue;
      if (tdzDecl.has(name) && tdzDecl.get(name) > atTok) report(name, k, chain.length ? chain.join(" -> ") : "top-level");
      const f = fnByName.get(name);
      if (f && isP(k + 1, "(") && !visited.has(f)) {
        if (tdzDecl.has(name) && tdzDecl.get(name) > atTok) continue; // already reported (calling a const fn in its TDZ)
        visited.add(f);
        walk(fnId(f), f.start, f.end, atTok, [...chain, `${name}() @${lineOf(toks[k].i)}`], visited, localNames(f));
      }
    }
  };
  for (let k = 0; k < toks.length; k++) {
    if (owner[k] !== -1 || !isRef(k)) continue;
    const name = toks[k].v;
    if (tdzDecl.has(name) && tdzDecl.get(name) > k) report(name, k, "top-level");
    const f = fnByName.get(name);
    if (f && isP(k + 1, "(") && !(tdzDecl.has(name) && tdzDecl.get(name) > k)) walk(fnId(f), f.start, f.end, k, [`${name}() @${lineOf(toks[k].i)}`], new Set([f]), localNames(f));
  }
  return findings.sort((a, b) => a.useLine - b.useLine);
}

/** Audit files; returns { file, findings, error } per file. */
export function auditFiles(files) {
  return files.map((file) => { try { return { file, findings: auditSource(fs.readFileSync(file, "utf8")) }; } catch (e) { return { file, findings: [], error: e.message }; } });
}
export function webModules(root) {
  const out = []; const walkDir = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walkDir(p); else if (/\.m?js$/.test(e.name)) out.push(p); } };
  walkDir(path.join(root, "web")); return out.sort();
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const files = process.argv.slice(2).length ? process.argv.slice(2).map((f) => path.resolve(f)) : webModules(root);
  let bad = 0;
  for (const r of auditFiles(files)) {
    const rel = path.relative(root, r.file).replace(/\\/g, "/");
    if (r.error) { bad++; console.log(`ERR  ${rel}: ${r.error}`); continue; }
    if (!r.findings.length) { console.log(`ok   ${rel}`); continue; }
    bad++; for (const f of r.findings) console.log(`TDZ  ${rel}:${f.useLine} reads '${f.name}' (declared at line ${f.declLine}) via ${f.via}`);
  }
  console.log(`\n${files.length - bad}/${files.length} modules TDZ-clean`);
  process.exit(bad ? 1 : 0);
}
