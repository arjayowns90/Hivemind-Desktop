"""Hivemind Desktop v2.0.0 Phase 5 (Pillar #16) - bake a real mesh into an exact honeycomb mold.

Fills the interior of an EXTERNAL mesh (.glb / .gltf / .obj / .fbx) with the cantitruncated cubic honeycomb
(truncated cuboctahedra + truncated octahedra + cubes, all with the same edge length) and writes compact JSON
that web/honeycomb_head.js renders with three instanced draw calls.

This script never creates or approximates any shape of its own: the mesh must be supplied with --input.

Usage:
  blender --background --python scripts/bake_honeycomb_mold.py -- --input head.glb --output head_cells.json --edge 0.008 [--shell-only 0.02] [--max-cells 25000]
  python scripts/bake_honeycomb_mold.py --validate-lattice      (pure Python, no Blender needed)

Output (Y-up, +Z toward the viewer, matching glTF):
  { "format": "HMDHC1", "edgeLen", "period", "count", "cells": [{ "t", "x", "y", "z", "r", "nx", "ny", "nz", "d" }] }
  t: 0 truncated cuboctahedron, 1 truncated octahedron, 2 cube
  r: 45-degree rotation axis of the cell (0 none, 1 x, 2 y, 3 z); d: depth below the surface (>= 0)
"""
import argparse
import itertools
import json
import math
import os
import sys

FORMAT = "HMDHC1"
SQRT2 = math.sqrt(2.0)
PERIOD_FACTOR = 1.0 + 2.0 * SQRT2
MAX_CELLS = 25000
MESH_EXTENSIONS = (".glb", ".gltf", ".obj", ".fbx")
AXIS_CODE = {"none": 0, "x": 1, "y": 2, "z": 3}


# ----------------------------------------------------------------------------- pure lattice math
def period(edge):
    return PERIOD_FACTOR * edge


def unit_cell_offsets(edge):
    h = period(edge) / 2.0
    return [
        (0, (0.0, 0.0, 0.0), "none"),
        (1, (h, h, h), "none"),
        (2, (h, h, 0.0), "z"),
        (2, (h, 0.0, h), "y"),
        (2, (0.0, h, h), "x"),
    ]


def generate_lattice(bmin, bmax, edge):
    """Yield (type, (x, y, z), axis) for every honeycomb cell whose centre lies inside [bmin, bmax]."""
    p = period(edge)
    lo = [int(math.floor(v / p)) - 1 for v in bmin]
    hi = [int(math.ceil(v / p)) + 1 for v in bmax]
    offs = unit_cell_offsets(edge)
    eps = 1e-12
    for i in range(lo[0], hi[0] + 1):
        for j in range(lo[1], hi[1] + 1):
            for k in range(lo[2], hi[2] + 1):
                for t, (dx, dy, dz), axis in offs:
                    c = (i * p + dx, j * p + dy, k * p + dz)
                    if all(bmin[a] - eps <= c[a] <= bmax[a] + eps for a in range(3)):
                        yield t, c, axis


def _signed_perms(triple):
    out = set()
    for perm in itertools.permutations(triple):
        for signs in itertools.product((1, -1), repeat=3):
            out.add(tuple(0.0 if v == 0 else v * s for v, s in zip(perm, signs)))
    return sorted(out)


def polyhedron_vertices(t, edge):
    if t == 0:
        k = edge / 2.0
        return [tuple(v * k for v in p) for p in _signed_perms((1.0, 1.0 + SQRT2, 1.0 + 2.0 * SQRT2))]
    if t == 1:
        k = edge / SQRT2
        return [tuple(v * k for v in p) for p in _signed_perms((0.0, 1.0, 2.0))]
    h = edge / 2.0
    return [tuple(v * h for v in p) for p in _signed_perms((1.0, 1.0, 1.0))]


def rotate(p, axis, rad):
    if axis == "none":
        return p
    c, s = math.cos(rad), math.sin(rad)
    x, y, z = p
    if axis == "x":
        return (x, c * y - s * z, s * y + c * z)
    if axis == "y":
        return (c * x + s * z, y, -s * x + c * z)
    return (c * x - s * y, s * x + c * y, z)


def _support(t, axis, n, edge):
    return max(sum(a * b for a, b in zip(rotate(v, axis, math.pi / 4), n)) for v in polyhedron_vertices(t, edge))


def face_contact_gaps(edge=1.0):
    """Exact gap between every pair of face-sharing neighbours (0 for a perfect tiling)."""
    p = period(edge)
    h = p / 2.0
    pairs = [
        ("tco-tco octagon", (0, (0, 0, 0), "none"), (0, (p, 0, 0), "none")),
        ("tco-to hexagon", (0, (0, 0, 0), "none"), (1, (h, h, h), "none")),
        ("tco-cube square", (0, (0, 0, 0), "none"), (2, (h, h, 0), "z")),
        ("to-cube square", (1, (h, h, h), "none"), (2, (h, h, 0), "z")),
        ("tco-cube-y square", (0, (0, 0, 0), "none"), (2, (h, 0, h), "y")),
        ("tco-cube-x square", (0, (0, 0, 0), "none"), (2, (0, h, h), "x")),
    ]
    out = []
    for name, (ta, ca, aa), (tb, cb, ab) in pairs:
        d = [b - a for a, b in zip(ca, cb)]
        dist = math.sqrt(sum(v * v for v in d))
        n = [v / dist for v in d]
        gap = dist - _support(ta, aa, n, edge) - _support(tb, ab, [-v for v in n], edge)
        out.append((name, gap))
    return out


def validate_lattice():
    ok = True
    for edge in (1.0, 0.008, 3.5):
        for name, gap in face_contact_gaps(edge):
            if abs(gap) > 1e-9 * max(1.0, edge):
                print("FAIL %s edge=%g gap=%r" % (name, edge, gap))
                ok = False
    vol = (22 + 14 * SQRT2) + 8 * SQRT2 + 3.0
    if abs(vol - PERIOD_FACTOR ** 3) > 1e-9:
        print("FAIL volume %r != %r" % (vol, PERIOD_FACTOR ** 3))
        ok = False
    counts = [len(polyhedron_vertices(t, 1.0)) for t in (0, 1, 2)]
    if counts != [48, 24, 8]:
        print("FAIL vertex counts %r" % counts)
        ok = False
    print("OK" if ok else "FAILED")
    return 0 if ok else 1


# ----------------------------------------------------------------------------- Blender bake
def _import_mesh(bpy, path):
    ext = os.path.splitext(path)[1].lower()
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=path)
    elif ext == ".obj":
        if hasattr(bpy.ops.wm, "obj_import"):
            bpy.ops.wm.obj_import(filepath=path)
        else:
            bpy.ops.import_scene.obj(filepath=path)
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=path)
    else:
        raise ValueError("unsupported mesh type %s" % ext)


def bake(args):
    try:
        import bpy  # noqa: F401
        from mathutils import Vector
        from mathutils.bvhtree import BVHTree
    except ImportError:
        print("error: baking needs Blender: blender --background --python scripts/bake_honeycomb_mold.py -- --input <mesh> --output <json>", file=sys.stderr)
        return 3
    import bmesh

    bpy.ops.wm.read_factory_settings(use_empty=True)
    _import_mesh(bpy, args.input)
    depsgraph = bpy.context.evaluated_depsgraph_get()
    bm = bmesh.new()
    for obj in [o for o in bpy.context.scene.objects if o.type == "MESH"]:
        ev = obj.evaluated_get(depsgraph)
        me = ev.to_mesh()
        me.transform(obj.matrix_world)
        bm.from_mesh(me)
        ev.to_mesh_clear()
    if len(bm.faces) == 0:
        print("error: no mesh faces found in input", file=sys.stderr)
        return 2
    bmesh.ops.triangulate(bm, faces=bm.faces[:])
    bm.normal_update()
    bvh = BVHTree.FromBMesh(bm)
    # Blender is Z-up (-Y front); the mold is Y-up (+Z front): out = (x, z, -y), blender = (x, -z, y)
    ys = [(v.co.x, v.co.z, -v.co.y) for v in bm.verts]
    bmin = [min(c[a] for c in ys) for a in range(3)]
    bmax = [max(c[a] for c in ys) for a in range(3)]
    bm.free()

    edge = args.edge
    est = 1.0
    for a in range(3):
        est *= (bmax[a] - bmin[a]) / period(edge) + 3
    if est * 5 > 50_000_000:
        print("error: --edge %g is too small for this mesh (about %d candidate cells)" % (edge, int(est * 5)), file=sys.stderr)
        return 2

    cells = []
    for t, (x, y, z), axis in generate_lattice(bmin, bmax, edge):
        co = Vector((x, -z, y))
        loc, normal, _index, dist = bvh.find_nearest(co)
        if loc is None or normal is None:
            continue
        inside = (loc - co).dot(normal) > 0.0
        if not inside:
            continue
        if args.shell_only is not None and dist > args.shell_only:
            continue
        n = normal.normalized()
        cells.append({
            "t": t, "x": round(x, 6), "y": round(y, 6), "z": round(z, 6), "r": AXIS_CODE[axis],
            "nx": round(n.x, 4), "ny": round(n.z, 4), "nz": round(-n.y, 4), "d": round(dist, 6),
        })
    if len(cells) > args.max_cells:
        cells.sort(key=lambda c: c["d"])  # keep the visible outer shell first
        cells = cells[: args.max_cells]
    out = {"format": FORMAT, "edgeLen": edge, "period": period(edge), "count": len(cells), "cells": cells}
    with open(args.output, "w", encoding="utf-8") as fh:
        json.dump(out, fh, separators=(",", ":"))
    by_type = [sum(1 for c in cells if c["t"] == t) for t in (0, 1, 2)]
    print("baked %d cells (tco=%d, to=%d, cube=%d) -> %s" % (len(cells), by_type[0], by_type[1], by_type[2], os.path.basename(args.output)))
    return 0


def parse_args(argv):
    ap = argparse.ArgumentParser(prog="bake_honeycomb_mold.py", description="Bake an external mesh into an HMDHC1 honeycomb mold.")
    ap.add_argument("--input", help="external mesh file (.glb/.gltf/.obj/.fbx) - required for baking")
    ap.add_argument("--output", default="honeycomb_cells.json", help="output JSON path")
    ap.add_argument("--edge", type=float, default=0.008, help="shared polyhedron edge length (mesh units)")
    ap.add_argument("--shell-only", type=float, default=None, help="keep only cells within this depth of the surface")
    ap.add_argument("--max-cells", type=int, default=MAX_CELLS, help="cap on emitted cells (outer shell kept first)")
    ap.add_argument("--validate-lattice", action="store_true", help="verify the honeycomb face-contact math and exit")
    return ap.parse_args(argv)


def main(argv=None):
    if argv is None:
        argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    args = parse_args(argv)
    if args.validate_lattice:
        return validate_lattice()
    if not args.input:
        print("error: --input <mesh.glb|.gltf|.obj|.fbx> is required; this tool only bakes a real external mesh.", file=sys.stderr)
        return 2
    if not os.path.isfile(args.input):
        print("error: input mesh not found: %s" % os.path.basename(args.input), file=sys.stderr)
        return 2
    if os.path.splitext(args.input)[1].lower() not in MESH_EXTENSIONS:
        print("error: unsupported input type (expected .glb, .gltf, .obj or .fbx)", file=sys.stderr)
        return 2
    if not (args.edge > 0 and math.isfinite(args.edge)):
        print("error: --edge must be a positive number", file=sys.stderr)
        return 2
    if args.shell_only is not None and not args.shell_only > 0:
        print("error: --shell-only must be a positive number", file=sys.stderr)
        return 2
    args.max_cells = max(1, min(MAX_CELLS, args.max_cells))
    return bake(args)


if __name__ == "__main__":
    sys.exit(main())
