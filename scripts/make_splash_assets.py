"""Build the alpha-transparent splash hero + desktop app icons from a #000000-background hero render.

Usage:  python scripts/make_splash_assets.py <hero.jpg> [--debug <dir>]

Cutout = BORDER-CONNECTED flood-fill matting (never a global "remove black"):
  1. background candidates = near-black pixels (max channel <= HARD);
  2. a morphological opening closes thin dark channels (tile seams, gaps between cables) so the fill cannot
     leak through them into dark matte cables, zip-ties or the dark interior of the floor hole;
  3. only candidate regions connected to the 4 outer image borders become background;
  4. the background is grown back to its true edge (within the candidate mask, a few px only);
  5. a soft feathered edge band gets alpha from luminance, and its colour is un-premultiplied from the black
     matte (dark-halo decontamination).
Everything that is not border-connected background stays 100% opaque.
"""
import sys
import os
from PIL import Image, ImageDraw, ImageFilter
import numpy as np

HARD = 22        # background candidate: max(R,G,B) <= HARD
OPEN_RADIUS = 3  # opening radius: dark channels narrower than ~7 px never carry the fill
SOFT_LO, SOFT_HI = 10, 70  # edge band: luminance ramp for alpha
FEATHER = 2      # px of edge band around the background
# Enclosed see-through pockets (e.g. between the honey strands under the tower) are not border-connected but are
# background too. Only LARGE enclosed dark regions that lie above the floor plane qualify, so small dark details (the
# floor hole interior, gaps inside the cable braid, zip-ties) always stay opaque.
POCKET_MIN_AREA = 1500
FLOOR_Y = 0.66   # fraction of image height: pockets must end above this line


def flood_from_border(mask):
    """mask: bool array (True = passable). Returns bool array of passable pixels 4-connected to the image border."""
    h, w = mask.shape
    im = Image.fromarray(np.where(mask, 255, 0).astype(np.uint8), "L").copy()  # own, writable pixel buffer
    seeds = [(x, 0) for x in range(w)] + [(x, h - 1) for x in range(w)] + [(0, y) for y in range(h)] + [(w - 1, y) for y in range(h)]
    for (x, y) in seeds:
        if im.getpixel((x, y)) == 255:
            ImageDraw.floodfill(im, (x, y), 128, thresh=0)
    return np.asarray(im) == 128


def components(mask):
    """Yield bool masks of the 4-connected components of mask."""
    im = Image.fromarray(np.where(mask, 255, 0).astype(np.uint8), "L").copy()
    ys, xs = np.nonzero(mask)
    val = 1
    for y, x in zip(ys, xs):
        if im.getpixel((int(x), int(y))) != 255:
            continue
        ImageDraw.floodfill(im, (int(x), int(y)), val, thresh=0)
        comp = np.asarray(im) == val
        yield comp
        im.paste(0, mask=Image.fromarray(np.where(comp, 255, 0).astype(np.uint8), "L"))
        val = val % 250 + 1


def morph(mask, size, op):
    im = Image.fromarray(np.where(mask, 255, 0).astype(np.uint8), "L")
    f = ImageFilter.MinFilter(size) if op == "erode" else ImageFilter.MaxFilter(size)
    return np.asarray(im.filter(f)) > 127


def build_cutout(src):
    rgb = np.asarray(Image.open(src).convert("RGB")).astype(np.float32)
    lum = rgb.max(axis=2)
    cand = lum <= HARD
    k = OPEN_RADIUS * 2 + 1
    opened = morph(morph(cand, k, "erode"), k, "dilate") & cand
    bg_core = flood_from_border(opened)
    h = lum.shape[0]
    for comp in components(opened & ~bg_core):
        ys = np.nonzero(comp)[0]
        if comp.sum() >= POCKET_MIN_AREA and ys.max() < FLOOR_Y * h:
            bg_core |= comp
    # grow back to the real edge, but only a few px and only through candidate pixels
    bg = bg_core.copy()
    for _ in range(OPEN_RADIUS + 1):
        bg = morph(bg, 3, "dilate") & cand | bg
    # soft edge band just outside the background
    band = morph(bg, FEATHER * 2 + 1, "dilate") & ~bg
    alpha = np.ones(lum.shape, np.float32)
    alpha[bg] = 0.0
    ramp = np.clip((lum - SOFT_LO) / (SOFT_HI - SOFT_LO), 0.0, 1.0)
    ramp = ramp * ramp * (3 - 2 * ramp)  # smoothstep
    alpha[band] = np.maximum(ramp[band], 0.0)
    # 1 px blur of the alpha only at the boundary for anti-aliasing
    a_img = Image.fromarray((alpha * 255).astype(np.uint8), "L").filter(ImageFilter.GaussianBlur(0.6))
    a_blur = np.asarray(a_img).astype(np.float32) / 255.0
    edge = morph(bg, 5, "dilate") & ~morph(bg, 3, "erode")
    alpha = np.where(edge, a_blur, alpha)
    alpha[bg_core] = 0.0
    # dark-halo decontamination: un-premultiply against the black matte where partially transparent
    out = rgb.copy()
    part = (alpha > 0.02) & (alpha < 0.98)
    out[part] = np.clip(rgb[part] / alpha[part, None], 0, 255)
    rgba = np.dstack([out, alpha * 255]).round().clip(0, 255).astype(np.uint8)
    return Image.fromarray(rgba, "RGBA"), {"bg_core": bg_core}


def main():
    args = sys.argv[1:]
    if not args:
        print(__doc__)
        sys.exit(2)
    src = args[0]
    debug = args[args.index("--debug") + 1] if "--debug" in args else None
    root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    full, _ = build_cutout(src)
    bbox = full.getchannel("A").point(lambda v: 255 if v > 8 else 0).getbbox()
    pad = 8
    crop_box = (max(0, bbox[0] - pad), max(0, bbox[1] - pad), min(full.width, bbox[2] + pad), min(full.height, bbox[3] + pad))
    hero = full.crop(crop_box)
    assets = os.path.join(root, "web", "assets")
    os.makedirs(assets, exist_ok=True)
    hero.save(os.path.join(assets, "splash_hive.png"), optimize=True)
    print("splash_hive.png", hero.size, "crop", crop_box)

    # App icons: the hexagonal tower (top of the render), squared with transparent padding.
    tower = full.crop((330, 95, 694, 540))
    tb = tower.getchannel("A").point(lambda v: 255 if v > 8 else 0).getbbox()
    tower = tower.crop(tb)
    side = int(max(tower.size) * 1.06)
    sq = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    sq.paste(tower, ((side - tower.width) // 2, (side - tower.height) // 2), tower)
    icons = os.path.join(root, "src-tauri", "icons")
    os.makedirs(icons, exist_ok=True)
    def sized(n):
        return sq.resize((n, n), Image.LANCZOS)
    sized(32).save(os.path.join(icons, "32x32.png"))
    sized(128).save(os.path.join(icons, "128x128.png"))
    sized(256).save(os.path.join(icons, "128x128@2x.png"))
    sized(512).save(os.path.join(icons, "icon.png"))
    sized(256).save(os.path.join(icons, "icon.ico"), sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print("icons written")

    if debug:
        os.makedirs(debug, exist_ok=True)
        for name, color in (("on_magenta.png", (255, 0, 255, 255)), ("on_white.png", (255, 255, 255, 255))):
            bgim = Image.new("RGBA", hero.size, color)
            bgim.alpha_composite(hero)
            bgim.convert("RGB").save(os.path.join(debug, name))
        hero.getchannel("A").save(os.path.join(debug, "alpha.png"))


if __name__ == "__main__":
    main()
