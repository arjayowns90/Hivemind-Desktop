// v2.0.0 Phase 2 — Pillar #5: Ad & Tracker Blocking Engine (server/adblock_rules.mjs) + per-engine spike doc.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  BUILTIN_TRACKER_DOMAINS,
  LOOPBACK_HOSTS,
  parseDomainList,
  createAdblockEngine,
  toWebKitContentRuleList,
  toScopedWebView2Patterns,
} from "../server/adblock_rules.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("BUILTIN_TRACKER_DOMAINS / LOOPBACK_HOSTS", () => {
  test("built-in list is frozen, compact, valid and free of dev services / loopback", () => {
    assert.ok(Object.isFrozen(BUILTIN_TRACKER_DOMAINS));
    assert.ok(BUILTIN_TRACKER_DOMAINS.length >= 25 && BUILTIN_TRACKER_DOMAINS.length <= 40);
    assert.equal(new Set(BUILTIN_TRACKER_DOMAINS).size, BUILTIN_TRACKER_DOMAINS.length);
    for (const d of BUILTIN_TRACKER_DOMAINS) assert.match(d, /^[a-z0-9.-]+\.[a-z]{2,}$/);
    assert.ok(BUILTIN_TRACKER_DOMAINS.includes("doubleclick.net"));
    assert.ok(!BUILTIN_TRACKER_DOMAINS.includes("sentry.io"));
    for (const h of LOOPBACK_HOSTS) assert.ok(!BUILTIN_TRACKER_DOMAINS.includes(h));
    for (const h of ["localhost", "127.0.0.1", "::1", "[::1]"]) assert.ok(LOOPBACK_HOSTS.has(h));
  });
});

describe("parseDomainList", () => {
  test("parses adblock + plain lines, comments, dupes, case, invalid entries, loopback", () => {
    const text = [
      "! adblock comment",
      "# hosts comment",
      "",
      "||doubleclick.net^",
      "||Tracker.Example.COM^$third-party",
      "plain-ads.net",
      "PLAIN-ADS.NET",
      "||doubleclick.net^",
      "localhost",
      "127.0.0.1",
      "||localhost^",
      "not a domain",
      "nodot",
      "bad_chars!.com",
      "*.wild.com",
      "  spaced.org  ",
    ].join("\r\n");
    assert.deepEqual(parseDomainList(text), ["doubleclick.net", "tracker.example.com", "plain-ads.net", "spaced.org"]);
  });

  test("caps at maxRules and tolerates junk input", () => {
    const many = Array.from({ length: 50 }, (_, i) => `ads${i}.example.com`).join("\n");
    assert.equal(parseDomainList(many, { maxRules: 10 }).length, 10);
    assert.equal(parseDomainList(many).length, 50);
    assert.deepEqual(parseDomainList(undefined), []);
    assert.deepEqual(parseDomainList(""), []);
  });
});

describe("createAdblockEngine.shouldBlock", () => {
  test("blocks trackers and their subdomains, allows normal sites", () => {
    const e = createAdblockEngine();
    assert.deepEqual(e.shouldBlock("https://doubleclick.net/x.js"), { block: true, rule: "doubleclick.net" });
    assert.deepEqual(e.shouldBlock("https://ads.doubleclick.net/x.js", { pageUrl: "https://news.example.org/" }), { block: true, rule: "doubleclick.net" });
    assert.equal(e.shouldBlock("https://pagead2.googlesyndication.com/a.js").block, true);
    assert.deepEqual(e.shouldBlock("https://example.org/app.js"), { block: false, reason: "allowed" });
    assert.equal(e.shouldBlock("https://notdoubleclick.net/x.js").block, false, "suffix match is label-aligned");
  });

  test("never blocks loopback, documents, invalid or non-http URLs", () => {
    const e = createAdblockEngine({ domains: [...BUILTIN_TRACKER_DOMAINS, "localhost", "127.0.0.1"] });
    for (const url of ["http://localhost:3000/api", "http://127.0.0.1:8787/", "http://[::1]:8080/", "http://app.localhost/"]) {
      assert.deepEqual(e.shouldBlock(url), { block: false, reason: "loopback" }, url);
    }
    assert.deepEqual(e.shouldBlock("https://doubleclick.net/", { resourceType: "document" }), { block: false, reason: "document" });
    assert.equal(e.shouldBlock("not a url").block, false);
    assert.equal(e.shouldBlock("ftp://doubleclick.net/x").block, false);
    assert.equal(e.shouldBlock("data:text/plain,doubleclick.net").block, false);
  });

  test("respects enabled:false and setEnabled", () => {
    const e = createAdblockEngine({ enabled: false });
    assert.deepEqual(e.shouldBlock("https://doubleclick.net/x"), { block: false, reason: "disabled" });
    e.setEnabled(true);
    assert.equal(e.shouldBlock("https://doubleclick.net/x").block, true);
  });

  test("respects per-site allowlist including subdomains", () => {
    const e = createAdblockEngine({ allowlist: ["news.example.org"] });
    assert.equal(e.shouldBlock("https://doubleclick.net/x", { pageUrl: "https://news.example.org/a" }).block, false);
    assert.equal(e.shouldBlock("https://doubleclick.net/x", { pageUrl: "https://m.news.example.org/a" }).block, false);
    assert.equal(e.shouldBlock("https://doubleclick.net/x", { pageUrl: "https://other.example.org/a" }).block, true);
    assert.ok(e.allowSite("shop.example.net"));
    assert.ok(e.isSiteAllowed("cdn.shop.example.net"));
    assert.equal(e.shouldBlock("https://criteo.com/x", { pageUrl: "https://shop.example.net/" }).block, false);
    assert.ok(e.unallowSite("shop.example.net"));
    assert.equal(e.isSiteAllowed("shop.example.net"), false);
    assert.equal(e.allowSite("localhost"), false, "loopback is never an allowlist rule");
  });

  test("tracks blockedCount and stats; toJSON/load round-trips", () => {
    const e = createAdblockEngine({ domains: ["doubleclick.net", "criteo.com"] });
    e.shouldBlock("https://doubleclick.net/1");
    e.shouldBlock("https://a.criteo.com/2");
    e.shouldBlock("https://example.org/3");
    e.allowSite("example.org");
    assert.deepEqual(e.stats(), { enabled: true, blockedCount: 2, ruleCount: 2, allowlistCount: 1 });
    const f = createAdblockEngine({ domains: [] });
    assert.ok(f.load(JSON.stringify(e.toJSON())));
    assert.deepEqual(f.stats(), e.stats());
    assert.equal(f.load("{bad json"), false);
    assert.equal(f.load(null), false);
  });
});

describe("toWebKitContentRuleList", () => {
  test("emits valid content-blocker JSON with escaped dots and unless-domain", () => {
    const rules = toWebKitContentRuleList(["doubleclick.net", "localhost", "ads.example.com"], { allowlist: ["news.example.org"] });
    const parsed = JSON.parse(JSON.stringify(rules));
    assert.equal(parsed.length, 2, "loopback dropped");
    const [r] = parsed;
    assert.equal(r.trigger["url-filter"], "^https?://([a-z0-9-]+\\.)*doubleclick\\.net[:/?#]");
    assert.deepEqual(r.trigger["load-type"], ["third-party"]);
    assert.deepEqual(r.trigger["unless-domain"], ["*news.example.org"]);
    assert.deepEqual(r.action, { type: "block" });
    const re = new RegExp(r.trigger["url-filter"]);
    assert.ok(re.test("https://ads.doubleclick.net/x"));
    assert.ok(re.test("https://doubleclick.net:443/x"));
    assert.ok(!re.test("https://doubleclickxnet/x"));
    assert.ok(!re.test("https://doubleclick.net.evil.com/x"));
    assert.equal("unless-domain" in toWebKitContentRuleList(["criteo.com"])[0].trigger, false);
  });
});

describe("toScopedWebView2Patterns", () => {
  test("never emits global wildcards or loopback, and respects the cap", () => {
    const pats = toScopedWebView2Patterns([...BUILTIN_TRACKER_DOMAINS, "localhost", "127.0.0.1", "*", "[::1]"]);
    assert.ok(pats.length > 0);
    for (const bad of ["*", "*://*", "*://*/*", "http://*/*", "https://*/*"]) assert.ok(!pats.includes(bad), bad);
    for (const p of pats) {
      assert.match(p, /^https:\/\/(\*\.)?[a-z0-9.-]+\.[a-z]{2,}\/\*$/, p);
      assert.ok(!/localhost|127\.0\.0\.1|::1/.test(p), p);
    }
    assert.ok(pats.includes("https://*.doubleclick.net/*"));
    assert.ok(toScopedWebView2Patterns(BUILTIN_TRACKER_DOMAINS, { maxPatterns: 10 }).length <= 10);
    assert.deepEqual(toScopedWebView2Patterns(BUILTIN_TRACKER_DOMAINS, { maxPatterns: 0 }), []);
  });
});

describe("docs/V2_ADBLOCK_SPIKE.md", () => {
  test("exists, covers all three engines and the fail-safe, and contains no private strings", () => {
    const doc = fs.readFileSync(path.join(ROOT, "docs", "V2_ADBLOCK_SPIKE.md"), "utf8");
    for (const key of ["WebView2", "WKContentRuleListStore", "WebKitUserContentFilterStore", "AddWebResourceRequestedFilter", "127.0.0.1", "localhost", "[::1]", "toWebKitContentRuleList"]) {
      assert.ok(doc.includes(key), `doc must mention ${key}`);
    }
    const privatePatterns = [/\b[A-Za-z]:[\\/]/, /\\Users\\/i, /\/Users\//, /\/home\//, /%APPDATA%/i, /@[a-z0-9-]+\.(com|net|org)\b/i];
    for (const re of privatePatterns) assert.doesNotMatch(doc, re);
    const src = fs.readFileSync(path.join(ROOT, "server", "adblock_rules.mjs"), "utf8");
    for (const re of privatePatterns) assert.doesNotMatch(src, re);
    assert.doesNotMatch(src, /\bimport\b[^;]*from\s+["'](?!node:)/, "zero third-party deps");
  });
});
