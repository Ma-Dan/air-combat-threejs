#!/usr/bin/env python3
"""
hel_city.py — Helsinki 3D+ Kalasatama photoreal-mesh → playable map converter.

Converts the downloaded Helsinki 3D+ Kalasatama photogrammetric mesh
(ContextCapture OBJ tile pyramid, CC BY 4.0) into the open-horizon-web map
contract (same as tools/gen_city.py / tools/convert.py):

    public/assets/game/kalasatama/
        heightfield.bin   float32, 256 unique 65x65 patches (engine layout)
        patches.bin       256-byte patch id table (id = z*16+x, all unique)
        heightfield.json  location_size 16 / world 131072 / quad 1024 / frags 8
        objects.glb       the city mesh (chosen LOD, decimated, JPG textures)
        terrain.glb       surrounding archipelago/sea draping grid (1025x1025)
        detail.png        neutral detail tile (land.nsh detail layer)
        sky.json          neutral sky
        map.json          {name, fictional:false, attribution: CC BY 4.0}

Source: Helsinki3D_MESH_Kalasatama_2017_OBJ (© City of Helsinki —
Helsinki 3D+, CC BY 4.0). No game data is used or shipped for this map.

Usage:
    python tools/hel_city.py inventory   # Phase 1: LOD analysis report
    python tools/hel_city.py build       # Phases 2-4: full conversion
    python tools/hel_city.py heightfield # Phase 4 only (needs mesh cache)
    python tools/hel_city.py mapjson     # map.json + sky.json + detail.png

Python: /Users/dan/miniconda3/envs/game/bin/python (numpy + Pillow).
"""

import argparse
import json
import math
import os
import re
import struct
import subprocess
import sys
import time

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from convert import GlbBuilder, glb_selfcheck  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.dirname(HERE)
OUT_ROOT = os.path.join(WEB, "public", "assets", "game")

# ---- engine constants (must match src/terrain.js / convert.py) --------------
LOCATION_SIZE = 16
QUAD_SIZE = 1024
QUAD_FRAGS = 8
SUBQUADS = 8
WORLD_SIZE = LOCATION_SIZE * QUAD_SIZE * QUAD_FRAGS   # 131072
HPW = QUAD_FRAGS * SUBQUADS + 1                      # 65 samples per patch
SUB_AXIS = LOCATION_SIZE * QUAD_FRAGS * SUBQUADS      # 1024 subquads/axis
N = SUB_AXIS + 1                                      # 1025 grid samples
SAMPLE = QUAD_SIZE / SUBQUADS                         # 128 m per sample
BASE = WORLD_SIZE / 2                                 # 65536

# ---- source + scratch --------------------------------------------------------
SRC_ROOT = "/Users/dan/game/helsinki_raw/work/Kalasatama_OBJ"
WORK = "/Users/dan/game/helsinki_raw/work/hel"
MAP_NAME = "kalasatama"

# mission geometry (src/mission.js): spawn (-6188, 774, 7416), enemy cluster
# around (-200..-2600, ~740, 2800..5000) — city center lands between them.
CITY_CENTER = (-3200.0, 4850.0)     # (x, z) world where the mesh center goes
TARGET = None                        # chosen LOD (set by inventory/build)

TRI_BUDGET = 6_000_000               # post-decimation triangle target
TEX_MAX = 2048                       # downscale textures above this
TEX_Q = 80


def log(msg):
    print("  " + msg)


# ---------------------------------------------------------------- tile discovery

TILE_RE = re.compile(r"Tile_\+?(-?\d+)_\+?(-?\d+)_L(\d+)")


def find_obj_tiles():
    """All .obj files under SRC_ROOT with their parsed (i, j, lod)."""
    tiles = []
    for dirpath, _dirnames, filenames in os.walk(SRC_ROOT):
        for fn in filenames:
            if not fn.lower().endswith(".obj"):
                continue
            m = TILE_RE.search(fn)
            if not m:
                continue
            tiles.append((os.path.join(dirpath, fn),
                          int(m.group(1)), int(m.group(2)), int(m.group(3))))
    tiles.sort(key=lambda t: (t[3], t[2], t[1]))
    return tiles


# ---------------------------------------------------------------- OBJ parsing

def parse_obj(path):
    """Fast OBJ parse: returns (verts Nx3 float64, faces Mx3 int64, mtl_refs
    M int32 or None). Assumes a single non-indexed (v-only) faces layout —
    ContextCapture writes 'f a/b/c' style with per-vertex uv/normal indices."""
    vs, fs = [], []
    v_append, f_append = vs.append, fs.append
    with open(path, "r", errors="ignore") as f:
        for line in f:
            if line.startswith("v "):
                parts = line.split()
                v_append((float(parts[1]), float(parts[2]), float(parts[3])))
            elif line.startswith("f "):
                parts = line.split()[1:]
                f_append(tuple(int(p.split("/")[0]) - 1 for p in parts))
    if not vs:
        return (np.zeros((0, 3)), np.zeros((0, 3), dtype=np.int64))
    return np.asarray(vs), np.asarray(fs, dtype=np.int64)


def parse_obj_fast(path):
    """Vectorized OBJ vertex/face parse (fromstring) — much faster for the
    multi-MB tile files ContextCapture emits."""
    with open(path, "r", errors="ignore") as f:
        text = f.read()
    lines = text.split("\n")
    vchunks = [l[2:] for l in lines if l.startswith("v ")]
    fchunks = [l[2:] for l in lines if l.startswith("f ")]
    verts = np.fromstring(" ".join(vchunks), sep=" ").reshape(-1, 3) if vchunks else np.zeros((0, 3))
    if not fchunks:
        return verts, np.zeros((0, 3), dtype=np.int64)
    #faces: keep only the vertex index (before '/') of each token
    face_data = np.fromstring(" ".join(" ".join(
        t.split("/")[0] + " " for t in fc.split()) for fc in fchunks), sep=" ", dtype=np.int64)
    ntri = face_data.size // 3
    idx = face_data[:ntri * 3].reshape(-1, 3) - 1
    return verts, idx


def parse_tile(path):
    """Full ContextCapture tile parse: verts, uvs, and faces as
    (mat_textured?, corner (vi, ti) x3). Faces are all triangles here; the
    mtl defines a textured material + '_untextured' gray fallback."""
    verts, uvs = [], []
    tex_tris, gray_tris = [], []
    usemtl_gray = False
    with open(path, "r", errors="ignore") as f:
        for line in f:
            if line.startswith("v "):
                p = line.split()
                verts.append((float(p[1]), float(p[2]), float(p[3])))
            elif line.startswith("vt "):
                p = line.split()
                uvs.append((float(p[1]), float(p[2])))
            elif line.startswith("usemtl "):
                usemtl_gray = "_untextured" in line
            elif line.startswith("f "):
                toks = line.split()[1:]
                if len(toks) != 3:
                    continue                      #skip non-triangles (none seen)
                face = []
                for t in toks:
                    parts = t.split("/")
                    vi = int(parts[0]) - 1
                    ti = int(parts[1]) - 1 if len(parts) > 1 and parts[1] else -1
                    face.append((vi, ti))
                (gray_tris if usemtl_gray else tex_tris).append(face)
    return (np.asarray(verts, dtype=np.float64),
            np.asarray(uvs, dtype=np.float64),
            np.asarray(tex_tris, dtype=np.int32) if tex_tris else np.zeros((0, 3, 2), np.int32),
            np.asarray(gray_tris, dtype=np.int32) if gray_tris else np.zeros((0, 3, 2), np.int32))


def tile_texture(path):
    """map_Kd jpg from the tile's .mtl (same dir, same basename)."""
    mtl = path[:-4] + ".mtl"
    base = os.path.basename(path)[:-4]
    if os.path.exists(mtl):
        with open(mtl, errors="ignore") as f:
            for line in f:
                if line.startswith("map_Kd"):
                    p = os.path.join(os.path.dirname(path), line.split()[1])
                    if os.path.exists(p):
                        return p
    for fn in os.listdir(os.path.dirname(path)):
        if fn.startswith(base) and fn.lower().endswith(".jpg"):
            return os.path.join(os.path.dirname(path), fn)
    return None


def flat_normals(pos):
    """Per-corner flat normals for a triangle soup (3k corner rows)."""
    a = pos[0::3]
    b = pos[1::3]
    c = pos[2::3]
    n = np.cross(b - a, c - a)
    lens = np.linalg.norm(n, axis=1, keepdims=True)
    lens[lens == 0] = 1.0
    n = n / lens
    return np.repeat(n, 3, axis=0).astype(np.float32)


# ---------------------------------------------------------------- build

SLIVER_MIN_DEG = 0.0   #DISABLED: flat walls triangulate as long thin
                       #slivers too — filtering them by min-angle damaged
                       #facades (user-reported wall bulges/holes). Vegetation
                       #spikes stay (data-inherent noise)

def planarize_walls(pos):
    """Project near-vertical coplanar triangle clusters onto their fitted
    plane — flattens photogrammetrically warped facades. Clusters are grown
    by ADJACENCY (triangles sharing an edge with normal deviation < 25 deg,
    union-find) — per-triangle normals jitter too much for direct plane
    hashing. Shared corner positions (roofline edges) move as one, keeping
    the mesh watertight. Returns (pos, groups, rms_before, rms_after)."""
    rows = len(pos)
    n = rows // 3
    if n < 32:
        return pos, 0, 0.0, 0.0
    #unique position ids: soup rows that copy one source vertex share values
    uq, inv = np.unique(pos, axis=0, return_inverse=True)
    inv = inv.reshape(-1)
    t = pos.reshape(n, 3, 3).astype(np.float64)
    e1 = t[:, 1] - t[:, 0]
    e2 = t[:, 2] - t[:, 0]
    nrm = np.cross(e1, e2)
    ln = np.linalg.norm(nrm, axis=1)
    ok = ln > 1e-9
    nrm[ok] /= ln[ok, None]

    #--- union-find over triangles: share an edge AND normals within 25 deg --
    parent = list(range(n))
    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a
    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra
    #edges: (vertex-id pair -> triangle list); union triangles sharing it
    tri_of = {}
    vids = inv.reshape(n, 3)
    for ti in range(n):
        if not ok[ti]:
            continue
        a, b, c = vids[ti]
        for u_, v_ in ((a, b), (b, c), (c, a)):
            k = (u_, v_) if u_ < v_ else (v_, u_)
            tri_of.setdefault(k, []).append(ti)
    COS25 = 0.906
    for k, ts in tri_of.items():
        if len(ts) < 2:
            continue
        for x in range(1, len(ts)):
            a, b = ts[0], ts[x]
            if float(nrm[a] @ nrm[b]) > COS25:
                union(a, b)

    #--- collect components ---
    comp = {}
    for ti in range(n):
        if not ok[ti]:
            continue
        comp.setdefault(find(ti), []).append(ti)

    out = pos.astype(np.float64).copy()
    upd = np.full_like(uq, np.nan)
    groups = 0
    rms_b = 0.0
    for tris in comp.values():
        if len(tris) < 40:
            continue
        tri_idx = np.array(tris)
        #wall check: mean normal near-vertical
        mn_n = nrm[tri_idx].mean(axis=0)
        mn_n /= max(np.linalg.norm(mn_n), 1e-9)
        if abs(mn_n[1]) > 0.35:
            continue
        ridx = (tri_idx[:, None] * 3 + np.arange(3)).ravel()
        uids = np.unique(inv[ridx])
        pts = uq[uids]
        #least-squares plane
        mn = pts.mean(axis=0)
        _, _, vt = np.linalg.svd(pts - mn)
        pn = vt[2]
        if abs(pn[1]) > 0.35:
            continue
        if pn[0] < 0 or (pn[0] == 0 and pn[2] < 0):
            pn = -pn
        pd = float(pn @ mn)
        res = pts @ pn - pd
        if res.std() > 0.45 or abs(res.mean()) > 0.45:
            continue
        rms_b += float(np.sqrt((res ** 2).mean()))
        upd[uids] = pts - np.outer(res, pn)
        groups += 1
    if groups:
        moved = ~np.isnan(upd[:, 0])
        sel = moved[inv]
        out[sel] = upd[inv[sel]]
        rms_b /= groups
    return out.astype(np.float32), groups, rms_b, 0.0


def drop_slivers(pos, uv):
    """Filter degenerate sliver triangles from a triangle SOUP
    (pos/uv are per-corner; 3 consecutive corners = 1 triangle)."""
    t = pos.reshape(-1, 3, 3)
    e0 = np.linalg.norm(t[:, 1] - t[:, 0], axis=1)
    e1 = np.linalg.norm(t[:, 2] - t[:, 1], axis=1)
    e2 = np.linalg.norm(t[:, 0] - t[:, 2], axis=1)
    eps = 1e-12
    def ang(opp, a, b):
        return np.degrees(np.arccos(np.clip(
            (a * a + b * b - opp * opp) / np.maximum(2 * a * b, eps), -1, 1)))
    mn = np.minimum(np.minimum(ang(e0, e1, e2), ang(e1, e2, e0)), ang(e2, e0, e1))
    keep = mn > SLIVER_MIN_DEG
    p2 = t[keep].reshape(-1, 3)
    u2 = uv.reshape(-1, 3, 2)[keep].reshape(-1, 2)
    return p2, u2, int((~keep).sum())

LOD_CHOICE = 17          # see inventory: 2.41M tris, 816 subtiles, 92MB tex — sharper texel (~0.125 m) than L16; halves seam-discontinuity spacing (125 m subtiles)
MESH_PAD = 300.0         # draping islands excluded within this of the mesh bbox


def cmd_build():
    t0 = time.time()
    tiles = [(p, i, j) for p, i, j, lod in find_obj_tiles() if lod == LOD_CHOICE]
    log("L%d: %d tiles" % (LOD_CHOICE, len(tiles)))

    # ---- pass 1: parse all tiles, compute world transform ----------------
    parsed = []
    xmin = ymin = 1e18
    xmax = ymax = -1e18
    for p, i, j in tiles:
        verts, uvs, tex_tris, gray_tris = parse_tile(p)
        parsed.append((p, i, j, verts, uvs, tex_tris, gray_tris))
        if len(verts):
            xmin = min(xmin, verts[:, 0].min()); xmax = max(xmax, verts[:, 0].max())
            ymin = min(ymin, verts[:, 1].min()); ymax = max(ymax, verts[:, 1].max())
    cx, cz = (xmin + xmax) / 2.0, (ymin + ymax) / 2.0
    # world transform: mesh center -> CITY_CENTER; y = mesh z (N2000, sea ~0)
    off = (CITY_CENTER[0] - cx, CITY_CENTER[1] - cz)
    log("mesh local frame: x[%.0f..%.0f] y[%.0f..%.0f] -> world offset "
        "(%+.0f, %+.0f), spans %.0fx%.0f m"
        % (xmin, xmax, ymin, ymax, off[0], off[1], xmax - xmin, ymax - ymin))

    # ---- pass 2: emit into one GlbBuilder ----------------------------------
    glb = GlbBuilder()
    tris_total = 0
    sliver_total = [0]
    planar_total = [0]
    rms_sum = [0.0, 0.0]
    for (p, i, j, verts, uvs, tex_tris, gray_tris) in parsed:
        prims = []
        # textured part -> soup with per-corner flat normals
        if len(tex_tris):
            vt = tex_tris.reshape(-1, 2)
            pos = verts[vt[:, 0]]
            uv = uvs[vt[:, 1]] if (vt[:, 1] >= 0).all() else np.zeros((len(vt), 2))
            #OBJ v=0 is the image BOTTOM; glTF v=0 is the TOP — flip V or
            #every texture renders vertically mirrored (facades upside-down,
            #roofs sampling street-level pixels)
            uv = uv.copy()
            uv[:, 1] = 1.0 - uv[:, 1]
            #mesh (x=east, y=northing, z=up N2000) -> game (x, y=up, z)
            soup = np.empty((len(pos), 3), dtype=np.float32)
            soup[:, 0] = pos[:, 0] + off[0]
            soup[:, 1] = pos[:, 2]
            soup[:, 2] = pos[:, 1] + off[1]
            #drop photogrammetric slivers (vegetation noise spikes)
            soup, uv, ndrop = drop_slivers(soup, uv)
            sliver_total[0] += ndrop
            #planarize facades: cluster near-vertical triangles by (azimuth
            #bin, plane offset bin) — a REAL wall lands in one tight cluster;
            #photogrammetric noise (+-10-20 cm warp) then gets projected onto
            #the cluster's least-squares plane. Shared corner positions
            #(roofline edges) move as one, keeping the mesh watertight.
            soup, nplan, rms_before, rms_after = planarize_walls(soup)
            planar_total[0] += nplan
            rms_sum[0] += rms_before
            rms_sum[1] += rms_after
            nrm = flat_normals(soup)
            idx = np.arange(len(soup), dtype=np.uint32)
            jpg = tile_texture(p)
            with open(jpg, "rb") as f:
                jpgb = f.read()
            mat = glb.add_material(jpgb, mime="image/jpeg")
            prims.append(glb.primitive(soup, idx, normals=nrm,
                                       uvs=uv.astype(np.float32), material=mat))
            tris_total += len(tex_tris)
        # untextured fallback faces (no photo coverage): color them with the
        # TILE'S AVERAGE texture color so they blend instead of showing as
        # raw gray triangles
        if len(gray_tris):
            vt = gray_tris.reshape(-1, 2)
            pos = verts[vt[:, 0]]
            gsoup = np.empty((len(pos), 3), dtype=np.float32)
            gsoup[:, 0] = pos[:, 0] + off[0]
            gsoup[:, 1] = pos[:, 2]
            gsoup[:, 2] = pos[:, 1] + off[1]
            guv = (uvs[vt[:, 1]] if (vt[:, 1] >= 0).all() and len(uvs)
                   else np.zeros((len(pos), 2)))
            guv = guv.astype(np.float32).copy()
            guv[:, 1] = 1.0 - guv[:, 1]
            gsoup, guv, ndrop = drop_slivers(gsoup, guv)
            sliver_total[0] += ndrop
            try:
                from PIL import Image
                im = Image.open(tile_texture(p)).resize((16, 16))
                a = np.asarray(im.convert("RGB"), dtype=np.float32).mean(axis=(0, 1)) / 255.0
                avg = [float(a[0]), float(a[1]), float(a[2])]
            except Exception:
                avg = [0.5, 0.5, 0.5]
            gmat = glb.add_material(png=None, color=avg)
            prims.append(glb.primitive(gsoup, np.arange(len(gsoup), dtype=np.uint32),
                                       normals=flat_normals(gsoup), uvs=guv, material=gmat))
            tris_total += len(gray_tris)
        if prims:
            glb.add_mesh("tile_%03d_%03d" % (i, j), prims)

    os.makedirs(WORK, exist_ok=True)
    raw = os.path.join(WORK, "objects_raw.glb")
    glb.save(raw)
    glb_selfcheck(raw)
    log("sliver triangles dropped (photogrammetric noise): %d" % sliver_total[0])
    log("walls planarized: %d groups, mean residual %.3f m → 0" %
        (planar_total[0], rms_sum[0] / max(planar_total[0], 1)))
    log("objects_raw.glb: %.1fM tris, %.1f MB [%.0fs]"
        % (tris_total / 1e6, os.path.getsize(raw) / 1e6, time.time() - t0))

    # ---- quantize (KHR_mesh_quantization — three.js loads natively, no
    #      meshopt decoder runtime needed) ----------------------------------
    map_dir = os.path.join(OUT_ROOT, MAP_NAME)
    os.makedirs(map_dir, exist_ok=True)
    out = os.path.join(map_dir, "objects.glb")
    subprocess.run(["npx", "gltf-transform", "quantize", raw, out],
                   check=True, cwd=WEB)
    log("objects.glb (quantized): %.1f MB" % (os.path.getsize(out) / 1e6))

    # ---- heightfield inputs: dump world-space mesh verts ------------------
    np.savez_compressed(os.path.join(WORK, "mesh_world.npz"),
                        off=np.array(off),
                        bbox=np.array([xmin, xmax, ymin, ymax]),
                        verts=np.concatenate([v[:, [0, 1]] + np.array([off[0], off[1]])
                                              for (_p, _i, _j, v, _uv, _t, _g)
                                              in parsed if len(v)]),
                        zs=np.concatenate([v[:, 2] for (_p, _i, _j, v, _uv, _t, _g)
                                           in parsed if len(v)]))
    log("mesh_world.npz cached (%.0fs total)" % (time.time() - t0))


# ---------------------------------------------------------------- inventory

def cmd_inventory():
    t0 = time.time()
    tiles = find_obj_tiles()
    log("found %d OBJ tiles in %.1fs" % (len(tiles), time.time() - t0))
    levels = {}
    for p, i, j, lod in tiles:
        levels.setdefault(lod, []).append((p, i, j))
    for lod in sorted(levels):
        ts = levels[lod]
        log("L%d: %d tiles" % (lod, len(ts)))
    #sample coordinate ranges + tris per level from a subset
    for lod in sorted(levels):
        ts = levels[lod]
        step = max(1, len(ts) // 12)
        sample = ts[::step]
        ntri, coords, texsizes = 0, [], []
        for p, i, j in sample:
            try:
                verts, faces = parse_obj_fast(p)
                ntri += len(faces)
                if len(verts):
                    coords.append((verts[:, 0].min(), verts[:, 0].max(),
                                   verts[:, 1].min(), verts[:, 1].max(),
                                   verts[:, 2].min(), verts[:, 2].max()))
                #texture size via the mtl/jpg next to it
                d = os.path.dirname(p)
                for fn in os.listdir(d):
                    if fn.lower().endswith(".jpg"):
                        try:
                            with Image.open(os.path.join(d, fn)) as im:
                                texsizes.append(im.size)
                        except Exception:
                            pass
                        break
            except Exception as e:
                log("  parse fail %s: %s" % (p, e))
        if not coords:
            continue
        c = np.array(coords)
        log("L%d sample(%d/%d): ~%.1f ktris/tile, verts ~%.1f k/tile, "
            "tex sizes %s" % (lod, len(sample), len(ts),
                              ntri / max(1, len(sample)) / 1000.0,
                              sum(len(parse_obj_fast(p)[0]) for p, _, _ in sample[:1]) / 1000.0,
                              sorted(set(texsizes))))
        log("  x[%.1f..%.1f] y[%.1f..%.1f] z[%.1f..%.1f] (sample spans, %s)"
            % (c[:, 0].min(), c[:, 0].max(), c[:, 1].min(), c[:, 1].max(),
               c[:, 2].min(), c[:, 2].max(),
               "should be GLOBAL frame if tiles share ranges"))
        #estimated totals
        est_tris = ntri / max(1, len(sample)) * len(ts)
        log("  est total: %.2f M tris" % (est_tris / 1e6))
    #metadata
    for dirpath, _d, fns in os.walk(SRC_ROOT):
        if "metadata.xml" in fns:
            p = os.path.join(dirpath, "metadata.xml")
            log("--- metadata.xml (%s) ---" % p)
            with open(p, errors="ignore") as f:
                print(f.read()[:3000])
            break


# ---------------------------------------------------------------- heightfield

def cmd_heightfield():
    """Rasterize the city mesh into the engine heightfield (LOWER envelope —
    the ground, buildings excluded from physics per the ms30 precedent) +
    surrounding archipelago/sea + the draping terrain.glb."""
    t0 = time.time()
    d = np.load(os.path.join(WORK, "mesh_world.npz"))
    mv = d["verts"]                    # world x,z per mesh vertex
    mz = d["zs"].astype(np.float32)    # mesh up (game y, N2000 ~ sea level)
    log("mesh verts: %d, y range %.1f..%.1f (sea ~0)" % (len(mv), mz.min(), mz.max()))

    # ---- grid: nearest-node binning of mesh verts (128 m node pitch) -------
    gi = np.rint((mv[:, 0] + BASE) / SAMPLE).astype(np.int64)
    gj = np.rint((mv[:, 1] + BASE) / SAMPLE).astype(np.int64)
    ok = (gi >= 0) & (gi < N) & (gj >= 0) & (gj < N)
    gi, gj, mz = gi[ok], gj[ok], mz[ok]
    key = gj * N + gi
    order = np.argsort(key, kind="stable")
    key, mz = key[order], mz[order]
    bounds = np.searchsorted(key, np.arange(N * N + 1))
    mesh_h = np.full((N * N,), np.nan, dtype=np.float32)
    ncount = np.zeros(N * N, np.int32)
    for k in range(N * N):
        a, b = bounds[k], bounds[k + 1]
        if b - a < 8:                  #need a few verts to trust a node
            continue
        #20th percentile = ground surface (buildings excluded from crash
        #physics, like the game's heightfield-vs-objects split)
        mesh_h[k] = np.percentile(mz[a:b], 20)
        ncount[k] = b - a
    have = ~np.isnan(mesh_h)
    log("mesh nodes: %d with data (y %.1f..%.1f), %d verts binned"
        % (have.sum(), np.nanmin(mesh_h), np.nanmax(mesh_h), len(mz)))

    # ---- surrounding terrain: sea 0 + sparse archipelago, mesh-adjacent
    #      nodes excluded (mesh edges are open water at ~0 -> seamless) -----
    rng = np.random.default_rng(20261201)
    land = fbm(N, rng, periods=(6, 12, 24, 48, 96))
    #islands: thresholded fBm, kept only >=MESH_PAD outside the mesh bbox
    xs = np.arange(N, dtype=np.float32) * SAMPLE - BASE
    X, Z = np.meshgrid(xs, xs)         # grid[z, x]
    box = d["bbox"] + np.array([d["off"][0], d["off"][0], d["off"][1], d["off"][1]])
    inside = ((X >= box[0] - MESH_PAD) & (X <= box[1] + MESH_PAD) &
              (Z >= box[2] - MESH_PAD) & (Z <= box[3] + MESH_PAD))
    isl = np.zeros((N, N), dtype=np.float32)
    m = (land > 0.62) & ~inside & ~have.reshape(N, N)
    isl[m] = ((land[m] - 0.62) * 60.0) ** 0.9   #3-25 m rocky islets
    grid = np.where(have.reshape(N, N), mesh_h.reshape(N, N), isl)
    grid = np.ascontiguousarray(grid.astype(np.float32))

    # ---- draping terrain.glb: vertex colors only; hidden (-2) under the
    #      mesh so it can never poke through the photogrammetric surface ---
    map_dir = os.path.join(OUT_ROOT, MAP_NAME)
    hmin, hmax = write_heightfield(map_dir, grid)

    drape = np.where(have.reshape(N, N), -2.0, grid)   #under the mesh
    sea = np.array([0.13, 0.25, 0.38], np.float32)    #Baltic blue
    islc = np.array([0.42, 0.48, 0.36], np.float32)   #gray-green rock
    t = np.clip(drape / 20.0, 0.0, 1.0)[..., None]
    colors = sea[None, None, :] * (1 - t) + islc[None, None, :] * t
    write_terrain_glb(map_dir, drape.astype(np.float32), colors.astype(np.float32))
    log("heightfield+terrain: %.0fs" % (time.time() - t0))


# ---------------------------------------------------------------- terrain / heightfield

def fbm(n, rng, periods=(4, 8, 16, 32, 64, 128)):
    """Seamless value-noise fBm (as in gen_city.py)."""
    def periodic_noise(nn, period):
        lat = rng.random((period, period)).astype(np.float32)
        ys = (np.arange(nn, dtype=np.float32) / nn) * period
        idx = ys.astype(np.int64)
        frac = ys - idx
        x0 = idx % period
        x1 = (x0 + 1) % period
        a = lat[np.ix_(x0, x0)]
        b = lat[np.ix_(x0, x1)]
        c = lat[np.ix_(x1, x0)]
        d = lat[np.ix_(x1, x1)]
        fx = frac[:, None]
        fy = frac[None, :]
        top = a + (b - a) * fx
        bot = c + (d - c) * fx
        return top + (bot - top) * fy
    out = np.zeros((n, n), dtype=np.float32)
    amp, total = 1.0, 0.0
    for p in periods:
        out += amp * periodic_noise(n, p)
        total += amp
        amp *= 0.5
    return out / total


def write_heightfield(map_dir, grid):
    """Engine patch layout: 16x16 patch-id table (id = z*16+x, all unique)
    + 256 patches of 65x65 float32 (rows/cols clipped to the shared grid)."""
    patches = np.arange(LOCATION_SIZE * LOCATION_SIZE, dtype=np.uint8)
    with open(os.path.join(map_dir, "patches.bin"), "wb") as f:
        f.write(patches.tobytes())
    floats = np.empty(LOCATION_SIZE * LOCATION_SIZE * HPW * HPW,
                      dtype=np.float32)
    for pz in range(LOCATION_SIZE):
        for px in range(LOCATION_SIZE):
            pid = pz * LOCATION_SIZE + px
            patch = grid[pz * 64:pz * 64 + 65, px * 64:px * 64 + 65]
            floats[pid * HPW * HPW:(pid + 1) * HPW * HPW] = patch.reshape(-1)
    with open(os.path.join(map_dir, "heightfield.bin"), "wb") as f:
        f.write(floats.tobytes())
    hmin, hmax = float(grid.min()), float(grid.max())
    with open(os.path.join(map_dir, "heightfield.json"), "w") as f:
        json.dump({
            "location_size": LOCATION_SIZE,
            "world_size": WORLD_SIZE,
            "patches": "patches.bin",
            "quad_size": QUAD_SIZE,
            "quad_frags": QUAD_FRAGS,
            "subquads_per_quad": SUBQUADS,
            "min_height": round(hmin, 3),
            "max_height": round(hmax, 3),
            "sentinel_heights": 0,
        }, f, indent=2)
    log("heightfield: min %.1f max %.1f, 256 patches x 65x65 floats"
        % (hmin, hmax))
    return hmin, hmax


def write_terrain_glb(map_dir, grid, colors):
    """1025x1025 draping grid (128 m spacing, +-65536) with per-vertex COLOR_0
    tint only (no texture — avoids the land.nsh alphaTest/detail layer; the
    city mesh itself is objects.glb)."""
    glb = GlbBuilder()
    xs = np.arange(N, dtype=np.float32) * SAMPLE - BASE
    X, Z = np.meshgrid(xs, xs)                # grid[z, x] row-major
    pos = np.stack([X.reshape(-1), grid.reshape(-1), Z.reshape(-1)],
                   axis=-1).astype(np.float32)
    ii, jj = np.meshgrid(np.arange(N - 1, dtype=np.uint32),
                          np.arange(N - 1, dtype=np.uint32))
    v = jj * N + ii
    tri = np.stack([v, v + N, v + 1, v + 1, v + N, v + N + 1],
                   axis=-1).reshape(-1, 3)
    mat = glb.add_material(png=None, gray=False)
    prim = glb.primitive(pos, tri, normals=None, uvs=None, material=mat)
    cacc = glb._accessor(colors.reshape(-1, 3), 5126, "VEC3", minsmax=False)
    prim["attributes"]["COLOR_0"] = cacc
    glb.add_mesh("terrain", [prim])
    out = os.path.join(map_dir, "terrain.glb")
    glb.save(out)
    glb_selfcheck(out)
    log("terrain.glb: %d verts, %d tris, vertex-tinted sea+islands (%.1f MB)"
        % (len(pos), len(tri), os.path.getsize(out) / 1e6))


def cmd_mapjson():
    """map.json (CC BY 4.0 attribution travels with the map) + sky.json +
    neutral detail.png (needed by scene.js's land.nsh detail layer loader)."""
    map_dir = os.path.join(OUT_ROOT, MAP_NAME)
    os.makedirs(map_dir, exist_ok=True)
    with open(os.path.join(map_dir, "map.json"), "w") as f:
        json.dump({
            "name": "Kalasatama (Helsinki 3D+)",
            "fictional": False,
            "attribution": ("© City of Helsinki — Helsinki 3D+, CC BY 4.0, "
                            "https://creativecommons.org/licenses/by/4.0"),
            "source": "Helsinki3D_MESH_Kalasatama_2017_OBJ",
            "generator": "tools/hel_city.py",
        }, f, indent=2)
    with open(os.path.join(map_dir, "sky.json"), "w") as f:
        json.dump({
            "sun_dir": [0.28, 0.61, 0.74],
            "sun_flare_size": 150,
            "sun_size": 5,
            "colors": {
                "top": [96, 141, 199],
                "horizon": [176, 197, 219],
                "fog": [185, 195, 204],
            },
        }, f, indent=2)
    #neutral mid-gray detail tile (land.nsh: out = tex*0.5+0.5 ~ 0.75 mult)
    v = np.full((64, 64, 3), 127, dtype=np.uint8)
    Image.fromarray(v).save(os.path.join(map_dir, "detail.png"))
    log("map.json + sky.json + detail.png (neutral) written")
    #no clouds.json on purpose: the cloud atlas is game data (provenance) —
    #scene.js logs 'no clouds.json' and skips the cloud layer

if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Helsinki 3D+ Kalasatama map converter")
    ap.add_argument("cmd", choices=["inventory", "build", "heightfield", "mapjson"])
    args = ap.parse_args()
    {"inventory": cmd_inventory, "mapjson": cmd_mapjson,
     "build": cmd_build, "heightfield": cmd_heightfield}.get(
        args.cmd, lambda: None)()
