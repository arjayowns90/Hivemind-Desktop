// v1.2.3 Wave 2 zero-flash startup (classic, render-blocking, no imports): applies the saved style, palette and
// background surface from the <script id="hmdBootstrap" type="application/json"> block that server/index.mjs puts
// right after <body> — BEFORE the first paint. app.js then applies the full appearance + layout from the same data.
(function hmdBootTheme() {
  try {
    var el = document.getElementById("hmdBootstrap");
    if (!el) return;
    var d = JSON.parse(el.textContent || "null");
    if (!d || typeof d !== "object") return;
    var b = document.body; var r = document.documentElement.style; var a = d.appearance || {};
    b.dataset.style = ["command", "codex", "claude"].indexOf(d.style) >= 0 ? d.style : "minimal"; // v1.2.7: + codex / claude
    if (typeof d.palette === "string") b.dataset.palette = d.palette;
    var surf = a.surface === "image" && !a.bgImage ? "solid" : a.surface;
    if (surf === "solid" || surf === "pattern" || surf === "image") b.dataset.surface = surf;
    ["pattern", "font", "density", "bgScope"].forEach(function (k) { if (typeof a[k] === "string") b.dataset[k] = a[k]; });
    if (typeof a.scale === "number") r.setProperty("--ui-scale", String(a.scale / 100));
    if (typeof a.bgDim === "number") r.setProperty("--bg-dim", String(a.bgDim / 100));
    if (typeof a.panelAlpha === "number") { r.setProperty("--panel-alpha", String(a.panelAlpha / 100)); r.setProperty("--panel-alpha-pct", a.panelAlpha + "%"); }
    if (typeof a.dividerWidth === "number") r.setProperty("--divider-w", a.dividerWidth + "px");
    if (a.edgeBorders === true) b.classList.add("edge-borders");
  } catch (e) { /* the app applies everything again once it loads */ }
})();
