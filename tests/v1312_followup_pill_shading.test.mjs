// v1.3.15: queued follow-up pill ('QUEUED FOR QUEEN BEE', numbered preview pill, 'Send now') has opaque/high-opacity
// themed surface shading over bright wallpapers in dark & light themes with zero GPU-unsafe blur/layer churn.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");

describe("v1.3.15 queued follow-up pill shading (GPU-safe, dark & light)", () => {
  test(".qchip-h, .qchip and .qchip-send use solid/high-opacity themed surfaces without backdrop-filter or will-change", () => {
    const css = read("web", "styles.css");
    const rule = (sel) => {
      const idx = css.indexOf(`${sel} {`);
      assert.ok(idx >= 0, `selector ${sel} present`);
      return css.slice(idx, css.indexOf("}", idx) + 1);
    };
    const h = rule(".qchip-h");
    const chip = rule(".qchip");
    const send = rule(".qchip .qchip-send");
    assert.match(h, /background:\s*color-mix\(in srgb, var\(--panel\) 9\d%/, ".qchip-h has high-opacity surface backing");
    assert.match(chip, /background:\s*color-mix\(in srgb, var\(--panel\) 9\d%/, ".qchip has high-opacity surface backing");
    assert.match(send, /background:\s*color-mix\(in srgb, var\(--surface-2\) 9\d%/, ".qchip-send has high-opacity surface backing");
    for (const r of [h, chip, send]) {
      assert.doesNotMatch(r, /backdrop-filter|will-change/i, "zero GPU blur or layer churn");
    }
    assert.match(css, /body\[data-palette="light"\] \.qchip-h,\s*body\[data-palette="light"\] \.qchip/, "light theme shadow rule present");
  });
});
