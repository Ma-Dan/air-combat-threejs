#!/usr/bin/env python3
"""
gen_city.py — procedural FICTIONAL city map generator for the web port.

Generates a complete, 100% copyright-clean alternative map ("ct01") with the
SAME asset contract the runtime's ms30 loader expects (src/terrain.js,
src/scene.js, tools/convert.py):

    public/assets/game/<name>/
        heightfield.bin   float32, 16x16 patch-id table -> 256 unique
                          65x65 float patches (engine layout, phys/physics.cpp)
        patches.bin       256-byte patch id table (id = z*16+x here)
        heightfield.json  location_size 16 / world 131072 / quad 1024 / frags 8
        terrain.glb       1025x1025 grid (128 m spacing, +-65536), tiled UVs
                          (256 m), COLOR_0 per-vertex tint (urban gray /
                          countryside green / riverbed), ground.png embedded
        objects.glb       merged static buildings (facade / roof / road
                          materials, chunked primitives), roads as flat quads
        detail.png        terrain detail tile (land.nsh detail layer)
        ground.png        tiled ground texture (also embedded in terrain.glb)
        facade.png roof.png road.png   procedural building textures
        sky.json          NEUTRAL sun/colors (hardcoded, not mapset values)
        clouds.json       procedural PLACEMENTS only, "atlas": "game" — the
                          puff atlas textures are the game's copyrighted data
                          and are deliberately NOT shipped; scene.js skips the
                          cloud mesh for non-ms30 maps (see provenance note)
        map.json          {name, fictional: true, provenance: procedural}

Everything is generated from a seed with numpy + PIL — nothing is downloaded,
copied or derived from the game's data.

Usage:
    python tools/gen_city.py [--seed N] [--out ct01]

Python: /Users/dan/miniconda3/envs/game/bin/python (numpy + Pillow).
"""

import argparse
import json
import math
import os
import sys
import time

import numpy as np
from PIL import Image, ImageDraw

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from convert import GlbBuilder, glb_selfcheck  # noqa: E402 (same dir)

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

# ---- city layout -------------------------------------------------------------
CITY = (-4500.0, 5800.0)     # core center: covers the mission area (spawn
                              # -6188,774,7416 + enemies within ~10 km)
R_FLAT = 5600.0              # plateau (flattened) radius
R_BLEND = 8600.0              # plateau -> hills blend radius
R_CORE = 5300.0               # city proper (blocks) clip radius
RING_R = [1600.0, 3200.0, 5000.0]
GRID = 500.0                  # arterial grid spacing in the core
ROAD_W = 22.0                 # arterial road width
MAX_BUILDINGS = 20000

# texture metrics
FACADE_BAY = 12.0     # one facade tile spans 12 m around the perimeter
FACADE_FLOOR = 16.0   # ...and 16 m vertically (4 bays x 4 floors per tile)
ROOF_TILE = 16.0
ROAD_TILE = 24.0


def log(msg):
    print("  " + msg)


# ---------------------------------------------------------------- noise

def periodic_noise(n, period, rng):
    """Seamless bilinear value noise on an n x n grid from a period x period
    random lattice (lattice indices taken modulo period -> tiles perfectly)."""
    lat = rng.random((period, period)).astype(np.float32)
    ys = (np.arange(n, dtype=np.float32) / n) * period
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


def fbm(n, rng, periods=(4, 8, 16, 32, 64, 128)):
    """Sum of seamless value-noise octaves, normalized to [0, 1]."""
    out = np.zeros((n, n), dtype=np.float32)
    amp = 1.0
    total = 0.0
    for p in periods:
        out += amp * periodic_noise(n, p, rng)
        total += amp
        amp *= 0.5
    return out / total


def smoothstep(t):
    t = np.clip(t, 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


# ---------------------------------------------------------------- terrain

def river_zc(x):
    """River centerline z at world x (winding east-west through the city)."""
    return 7000.0 + 1400.0 * np.sin((x + 4000.0) / 5200.0) \
        + 700.0 * np.sin(x / 2100.0 + 1.7)


def river_hw(x):
    """River half-width at world x (100-300 m class)."""
    return 110.0 + 60.0 * np.sin(x / 1300.0 + 0.5)


def build_heights(seed):
    """fBm hills 0-120 m + city plateau + winding river valley carved through
    the city (bed down to -16 m so the runtime's ocean plane at y=-5 shows
    through as water)."""
    rng = np.random.default_rng(seed)
    base = fbm(N, rng)
    hills = np.power(base, 1.6) * 120.0          # skewed: more lowland
    detail = fbm(N, rng, periods=(16, 32, 64))

    xs = np.arange(N, dtype=np.float32) * SAMPLE - BASE   # world x per column
    zs = np.arange(N, dtype=np.float32) * SAMPLE - BASE   # world z per row
    X, Z = np.meshgrid(xs, zs)                  # grid[z, x] convention

    # city plateau: flat ~10 m inside R_FLAT, blends into the hills by R_BLEND
    r = np.hypot(X - CITY[0], Z - CITY[1])
    t = smoothstep((R_BLEND - r) / (R_BLEND - R_FLAT))
    plateau = 10.0 + 3.0 * detail
    h = hills * (1.0 - t) + plateau * t

    # river carve
    zc = river_zc(X)
    w = river_hw(X)
    dz = np.abs(Z - zc)
    bank = 180.0
    m = smoothstep((w + bank - dz) / bank)      # 1 in the channel -> 0 past bank
    river_h = -16.0 + 20.0 * np.clip(dz / w, 0.0, 1.0) ** 2
    h = h * (1.0 - m) + river_h * m

    # land (outside the river) never dips below 1 m so the ocean plane stays
    # strictly under the terrain everywhere except the river
    h = np.where(dz > w + bank, np.maximum(h, 1.0), h)
    return np.ascontiguousarray(h.astype(np.float32)), X, Z, r, dz, w


def terrain_color(r, dz, w, rng):
    """COLOR_0 tint: urban gray core -> green countryside, dark riverbed."""
    city = smoothstep((6200.0 - r) / 1800.0)    # 1 in the core, 0 past 6.2 km
    var = fbm(N, rng, periods=(8, 32, 128))     # countryside patchiness
    green = np.stack([
        0.42 + 0.25 * var,
        0.52 + 0.25 * var,
        0.30 + 0.18 * var,
    ], axis=-1).astype(np.float32)
    gray = np.array([0.60, 0.60, 0.58], dtype=np.float32)
    col = green * (1.0 - city[..., None]) + gray * city[..., None]
    bed = np.array([0.30, 0.33, 0.36], dtype=np.float32)   # river bed slate
    bedm = smoothstep((w - dz) / 60.0)
    col = col * (1.0 - bedm[..., None]) + bed * bedm[..., None]
    return np.clip(col, 0.0, 1.0)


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
    log("heightfield: min %.1f max %.1f, %d patches x %d floats"
        % (hmin, hmax, LOCATION_SIZE * LOCATION_SIZE, len(floats)))
    return hmin, hmax


def sample_h(grid, x, z):
    """Bilinear height sample on the 128 m grid (world coords)."""
    fx = (x + BASE) / SAMPLE
    fz = (z + BASE) / SAMPLE
    ix = min(max(int(fx), 0), N - 2)
    iz = min(max(int(fz), 0), N - 2)
    kx = min(max(fx - ix, 0.0), 1.0)
    kz = min(max(fz - iz, 0.0), 1.0)
    a = grid[iz, ix]
    b = grid[iz, ix + 1]
    c = grid[iz + 1, ix]
    d = grid[iz + 1, ix + 1]
    return a + (b - a) * kx + (c - a) * kz + (a - b - c + d) * kx * kz


# ---------------------------------------------------------------- city layout

def road_segments():
    """Road network: 3 ring roads + 16 radials + 500 m arterial grid clipped
    to the core circle; every second radial extends into the suburbs."""
    segs = []  # (x0, z0, x1, z1, width)
    cx, cz = CITY
    for r in RING_R:
        n = max(16, int(2 * math.pi * r / 150))
        for i in range(n):
            a0 = 2 * math.pi * i / n
            a1 = 2 * math.pi * (i + 1) / n
            segs.append((cx + r * math.cos(a0), cz + r * math.sin(a0),
                         cx + r * math.cos(a1), cz + r * math.sin(a1), 30.0))
    for k in range(16):
        a = 2 * math.pi * k / 16 + 0.13
        r_end = 9500.0 if k % 2 == 0 else R_CORE
        n = max(4, int(r_end / 400))
        for i in range(n):
            r0 = 250.0 + (r_end - 250.0) * i / n
            r1 = 250.0 + (r_end - 250.0) * (i + 1) / n
            segs.append((cx + r0 * math.cos(a), cz + r0 * math.sin(a),
                         cx + r1 * math.cos(a), cz + r1 * math.sin(a), 26.0))
    # grid arterials, clipped to r < R_CORE (+ 200 m slack)
    half = int(R_CORE / GRID) + 1
    for i in range(-half, half + 1):
        gx = cx + i * GRID
        for j in range(-half, half + 1):
            z0 = cz + j * GRID
            mid = z0 + GRID / 2
            if math.hypot(gx - cx, mid - cz) < R_CORE + 200:
                segs.append((gx, z0, gx, z0 + GRID, ROAD_W))
    for j in range(-half, half + 1):
        gz = cz + j * GRID
        for i in range(-half, half + 1):
            x0 = cx + i * GRID
            mid = x0 + GRID / 2
            if math.hypot(mid - cx, gz - cz) < R_CORE + 200:
                segs.append((x0, gz, x0 + GRID, gz, ROAD_W))
    return segs


def blocks():
    """Grid cells of the arterial lattice clipped to the core circle."""
    cx, cz = CITY
    half = int(R_CORE / GRID)
    out = []
    for i in range(-half, half + 1):
        for j in range(-half, half + 1):
            x0 = cx + i * GRID
            z0 = cz + j * GRID
            mx, mz = x0 + GRID / 2, z0 + GRID / 2
            if math.hypot(mx - cx, mz - cz) < R_CORE - 120:
                out.append((x0, z0))
    return out


def lots_in_block(x0, z0, rng):
    """Subdivide a block into building lots (rows of strips)."""
    inner = GRID - ROAD_W - 16.0    # usable square inside the road margins
    if inner < 40:
        return []
    lots = []
    z = z0 + (ROAD_W + 8.0)
    zmax = z0 + GRID - (ROAD_W + 8.0)
    while z < zmax - 20:
        depth = rng.uniform(34.0, 70.0)
        row_end = min(z + depth, zmax)
        x = x0 + (ROAD_W + 8.0)
        xmax = x0 + GRID - (ROAD_W + 8.0)
        while x < xmax - 16:
            width = rng.uniform(22.0, 46.0)
            xe = min(x + width, xmax)
            lots.append((x + 2, z + 2, max(xe - x - 4, 12.0),
                         max(row_end - z - 4, 12.0)))
            x = xe
        z = row_end + rng.uniform(4.0, 14.0)
    return lots


def district(d):
    """Height / tower / fill parameters by distance from the city center."""
    if d < 1700:      # downtown
        return dict(h=(25, 90), tower=0.07, fill=0.95, setback=0.30,
                    pitched=0.02)
    if d < 3200:      # midcity
        return dict(h=(15, 60), tower=0.02, fill=0.85, setback=0.22,
                    pitched=0.05)
    if d < R_CORE:    # urban
        return dict(h=(8, 30), tower=0.0, fill=0.70, setback=0.10,
                    pitched=0.12)
    if d < 9500:      # suburbs
        return dict(h=(6, 18), tower=0.0, fill=0.38, setback=0.0,
                    pitched=0.55)
    return None       # countryside (villages handled separately)


def gen_buildings(seed, grid):
    """All buildings as (x, z, w, d, h, district_code, pitched, setback).

    district_code: 0 downtown, 1 midcity, 2 urban, 3 suburb, 4 village."""
    rng = np.random.default_rng(seed + 7)
    out = []

    def river_hit(x, z):
        return abs(z - river_zc(x)) < 260.0

    def add(x, z, w, d, hgt, code, pitched, setback):
        if w < 8 or d < 8 or hgt < 4:
            return
        if sample_h(grid, x, z) < 1.5 or river_hit(x, z):
            return
        out.append((x, z, w, d, hgt, code, pitched, setback))

    # core blocks
    for (x0, z0) in blocks():
        mx, mz = x0 + GRID / 2, z0 + GRID / 2
        d = math.hypot(mx - CITY[0], mz - CITY[1])
        dist = district(d)
        if dist is None:
            continue
        code = 0 if d < 1700 else 1 if d < 3200 else 2
        for (lx, lz, lw, ld) in lots_in_block(x0, z0, rng):
            if rng.random() > dist["fill"]:
                continue
            hgt = rng.uniform(*dist["h"])
            if rng.random() < dist["tower"]:
                hgt = rng.uniform(100.0, 175.0)
            add(lx + lw / 2, lz + ld / 2, lw, ld, hgt, code,
                rng.random() < dist["pitched"],
                dist["setback"] if hgt > 30 and rng.random() < 0.8 else 0.0)

    # suburban ring: clusters around the core
    for k in range(80):
        ang = 2 * math.pi * k / 80 + rng.uniform(-0.1, 0.1)
        rr = rng.uniform(R_CORE + 300, 9400)
        bx = CITY[0] + rr * math.cos(ang)
        bz = CITY[1] + rr * math.sin(ang)
        for _i in range(14):
            x = bx + rng.uniform(-450, 450)
            z = bz + rng.uniform(-450, 450)
            if math.hypot(x - CITY[0], z - CITY[1]) < R_CORE:
                continue
            if rng.random() > 0.38:
                continue
            add(x, z, rng.uniform(16, 40), rng.uniform(18, 45),
                rng.uniform(6, 18), 3, rng.random() < 0.55, 0.0)

    # villages in the countryside
    for _v in range(46):
        ang = rng.uniform(0, 2 * math.pi)
        rr = rng.uniform(10500, 30000)
        vx = CITY[0] + rr * math.cos(ang)
        vz = CITY[1] + rr * math.sin(ang)
        for _i in range(int(rng.integers(8, 26))):
            x = vx + rng.uniform(-500, 500)
            z = vz + rng.uniform(-500, 500)
            add(x, z, rng.uniform(10, 22), rng.uniform(10, 22),
                rng.uniform(4, 9), 4, rng.random() < 0.7, 0.0)

    if len(out) > MAX_BUILDINGS:
        idx = rng.choice(len(out), MAX_BUILDINGS, replace=False)
        out = [out[i] for i in sorted(idx)]
    return out


# ---------------------------------------------------------------- geometry

class MeshBucket:
    """Accumulates verts/normals/uvs/colors/tris for one material, flushed as
    chunked primitives (~65 k verts each -> uint16 indices stay valid)."""
    CHUNK = 65000

    def __init__(self):
        self.pos, self.nrm, self.uv, self.col, self.tri = [], [], [], [], []

    def quad(self, p, n, uv, c):
        """One quad: 4 verts + 2 tris. p/uv: 4-tuples, n a normal, c rgb."""
        v = len(self.pos)
        for k in range(4):
            self.pos.append(p[k])
            self.nrm.append(n)
            self.uv.append(uv[k])
            self.col.append(c)
        self.tri.append((v, v + 1, v + 2))
        self.tri.append((v, v + 2, v + 3))

    def tri3(self, p, n, uv, c):
        v = len(self.pos)
        for k in range(3):
            self.pos.append(p[k])
            self.nrm.append(n)
            self.uv.append(uv[k])
            self.col.append(c)
        self.tri.append((v, v + 1, v + 2))

    def stats(self):
        return len(self.pos), len(self.tri) * 3


def emit_box(wallb, roofb, cx, cz, bw, bd, yb, ht, tint):
    """Box massing: 4 facade walls + flat roof cap. Walls' u runs around the
    perimeter (u_off continuous per building); roofs tile xz/16."""
    x0, x1 = cx - bw / 2, cx + bw / 2
    z0, z1 = cz - bd / 2, cz + bd / 2
    per = 2 * (bw + bd)
    u = [0.0, bd / FACADE_BAY, (bd + bw) / FACADE_BAY, per / FACADE_BAY,
         per / FACADE_BAY]
    v0, v1 = yb / FACADE_FLOOR, (yb + ht) / FACADE_FLOOR
    # 4 walls, outward normals, CCW seen from outside
    wallb.quad([(x0, yb, z1), (x1, yb, z1), (x1, yb + ht, z1),
                (x0, yb + ht, z1)], (0, 0, 1),
               [(u[0], v0), (u[1], v0), (u[1], v1), (u[0], v1)], tint)
    wallb.quad([(x1, yb, z0), (x0, yb, z0), (x0, yb + ht, z0),
                (x1, yb + ht, z0)], (0, 0, -1),
               [(u[1], v0), (u[2], v0), (u[2], v1), (u[1], v1)], tint)
    wallb.quad([(x1, yb, z1), (x1, yb, z0), (x1, yb + ht, z0),
                (x1, yb + ht, z1)], (1, 0, 0),
               [(u[2], v0), (u[3], v0), (u[3], v1), (u[2], v1)], tint)
    wallb.quad([(x0, yb, z0), (x0, yb, z1), (x0, yb + ht, z1),
                (x0, yb + ht, z0)], (-1, 0, 0),
               [(u[3], v0), (u[4], v0), (u[4], v1), (u[3], v1)], tint)
    # flat roof cap (roof texture, xz/16 tiling)
    roofb.quad([(x0, yb + ht, z1), (x1, yb + ht, z1),
                (x1, yb + ht, z0), (x0, yb + ht, z0)], (0, 1, 0),
               [(x0 / ROOF_TILE, z1 / ROOF_TILE),
                (x1 / ROOF_TILE, z1 / ROOF_TILE),
                (x1 / ROOF_TILE, z0 / ROOF_TILE),
                (x0 / ROOF_TILE, z0 / ROOF_TILE)], tint)
    return per


def emit_building(wallb, roofb, b, grid, rng):
    """One building: box (+ L-wing, + setback tier for towers) or a suburban
    pitched-roof house. ~8-40 quads per building (~100-500 tri class budget,
    matching ms30's per-building density at flight altitude)."""
    x, z, w, d, h, code, pitched, setback = b
    y0 = sample_h(grid, x, z)
    tint = np.full(3, 0.78 + 0.22 * rng.random(), dtype=np.float32)

    if pitched and h < 30:
        # suburban house: box to the eave + gable roof + gable-end triangles
        emit_box(wallb, roofb, x, z, w, d, y0, h, tint)
        x0, x1 = x - w / 2, x + w / 2
        z0, z1 = z - d / 2, z + d / 2
        rh = h + min(w, d) * 0.25
        if w >= d:     # ridge along x
            roofb.quad([(x0, y0 + h, z1), (x1, y0 + h, z1),
                        (x, rh, z), (x, rh, z)], (0, 0, 1),
                       [(x0 / ROOF_TILE, z1 / ROOF_TILE),
                        (x1 / ROOF_TILE, z1 / ROOF_TILE),
                        (x / ROOF_TILE, z / ROOF_TILE),
                        (x / ROOF_TILE, z / ROOF_TILE)], tint)
            roofb.quad([(x1, y0 + h, z0), (x0, y0 + h, z0),
                        (x, rh, z), (x, rh, z)], (0, 0, -1),
                       [(x1 / ROOF_TILE, z0 / ROOF_TILE),
                        (x0 / ROOF_TILE, z0 / ROOF_TILE),
                        (x / ROOF_TILE, z / ROOF_TILE),
                        (x / ROOF_TILE, z / ROOF_TILE)], tint)
            for gz, n in ((z1, 1), (z0, -1)):
                wallb.tri3([(x0, y0 + h, gz), (x1, y0 + h, gz), (x, rh, gz)],
                           (0, 0, n),
                           [(x0 / FACADE_BAY, (y0 + h) / FACADE_FLOOR),
                            (x1 / FACADE_BAY, (y0 + h) / FACADE_FLOOR),
                            (x / FACADE_BAY, rh / FACADE_FLOOR)], tint)
        else:          # ridge along z
            roofb.quad([(x0, y0 + h, z0), (x0, y0 + h, z1),
                        (x, rh, z), (x, rh, z)], (-1, 0, 0),
                       [(x0 / ROOF_TILE, z0 / ROOF_TILE),
                        (x0 / ROOF_TILE, z1 / ROOF_TILE),
                        (x / ROOF_TILE, z / ROOF_TILE),
                        (x / ROOF_TILE, z / ROOF_TILE)], tint)
            roofb.quad([(x1, y0 + h, z1), (x1, y0 + h, z0),
                        (x, rh, z), (x, rh, z)], (1, 0, 0),
                       [(x1 / ROOF_TILE, z1 / ROOF_TILE),
                        (x1 / ROOF_TILE, z0 / ROOF_TILE),
                        (x / ROOF_TILE, z / ROOF_TILE),
                        (x / ROOF_TILE, z / ROOF_TILE)], tint)
            for gx, n in ((x0, -1), (x1, 1)):
                wallb.tri3([(gx, y0 + h, z0), (gx, y0 + h, z1), (gx, rh, z)],
                           (n, 0, 0),
                           [(gx / FACADE_BAY, (y0 + h) / FACADE_FLOOR),
                            (gx / FACADE_BAY, (y0 + h) / FACADE_FLOOR),
                            (gx / FACADE_BAY, rh / FACADE_FLOOR)], tint)
        return

    # flat-roof massing (downtown/midcity/urban)
    per = emit_box(wallb, roofb, x, z, w, d, y0, h, tint)
    # L-wing: a second shorter box off one corner (silhouette variety)
    if code <= 1 and w > 40 and d > 40 and rng.random() < 0.5:
        wx = x + (rng.random() - 0.5) * w * 0.4
        wz = z + (rng.random() - 0.5) * d * 0.4
        emit_box(wallb, roofb, wx, wz, w * rng.uniform(0.3, 0.5),
                 d * rng.uniform(0.3, 0.5), y0, h * rng.uniform(0.5, 0.8),
                 tint)
    # setback tier for towers
    if setback > 0:
        emit_box(wallb, roofb, x, z, w * (1 - setback), d * (1 - setback),
                 y0 + h, h * setback * 1.4, tint)


def emit_roads(bucket, segs, grid):
    """Roads as flat quads slightly above the terrain (bridges over the river
    fall out naturally: endpoints sample the banks)."""
    for (x0, z0, x1, z1, width) in segs:
        dx, dz = x1 - x0, z1 - z0
        L = math.hypot(dx, dz)
        if L < 1:
            continue
        nx, nz = -dz / L * width / 2, dx / L * width / 2
        y = sample_h(grid, (x0 + x1) / 2, (z0 + z1) / 2) + 0.35
        u0, u1 = 0.0, L / ROAD_TILE
        bucket.quad([(x0 - nx, y, z0 - nz), (x1 - nx, y, z1 - nz),
                     (x1 + nx, y, z1 + nz), (x0 + nx, y, z0 + nz)],
                    (0, 1, 0),
                    [(u0, 0.0), (u1, 0.0), (u1, 1.0), (u0, 1.0)],
                    (1.0, 1.0, 1.0))


def flush_bucket(glb, bucket, mat, name):
    """Emit accumulated geometry as chunked primitives of one material."""
    pos = np.asarray(bucket.pos, dtype=np.float32)
    nrm = np.asarray(bucket.nrm, dtype=np.float32)
    uv = np.asarray(bucket.uv, dtype=np.float32)
    col = np.asarray(bucket.col, dtype=np.float32)
    tri = np.asarray(bucket.tri, dtype=np.uint32).reshape(-1, 3)
    if not len(pos):
        return 0, 0
    prims = []
    nv = 0
    while nv < len(pos):
        end = min(nv + MeshBucket.CHUNK, len(pos))
        keep = (tri >= nv).all(axis=1) & (tri < end).all(axis=1)
        t = tri[keep] - nv
        prim = glb.primitive(pos[nv:end], t, normals=nrm[nv:end],
                             uvs=uv[nv:end], material=mat)
        cacc = glb._accessor(col[nv:end], 5126, "VEC3", minsmax=False)
        prim["attributes"]["COLOR_0"] = cacc
        prims.append(prim)
        nv = end
    glb.add_mesh(name, prims)
    return len(pos), len(tri)   # verts, tris


# ---------------------------------------------------------------- textures

def tex_ground(seed):
    """Ground tile, 512 px = 256 m: grass/field/suburban noise mix."""
    rng = np.random.default_rng(seed + 11)
    base = fbm(512, rng, periods=(4, 8, 16, 32, 64))
    patch = fbm(512, rng, periods=(2, 4, 8))
    fine = periodic_noise(512, 256, rng)
    fieldmask = (patch > 0.62) & (fbm(512, rng, periods=(2, 6)) > 0.45)
    r = 70 + 60 * base + 20 * fine + 30 * fieldmask
    g = 95 + 55 * base + 20 * fine + 15 * fieldmask
    b = 45 + 35 * base + 15 * fine
    # tan field patches
    r = np.where(fieldmask, r * 0.5 + 165 * 0.5, r)
    g = np.where(fieldmask, g * 0.5 + 150 * 0.5, g)
    b = np.where(fieldmask, b * 0.5 + 90 * 0.5, b)
    # gray suburban speckle
    gray = patch < 0.25
    r = np.where(gray, r * 0.6 + 130 * 0.4, r)
    g = np.where(gray, g * 0.6 + 128 * 0.4, g)
    b = np.where(gray, b * 0.6 + 125 * 0.4, b)
    arr = np.dstack([np.clip(r, 0, 255), np.clip(g, 0, 255),
                    np.clip(b, 0, 255)]).astype(np.uint8)
    return Image.fromarray(arr)


def tex_detail(seed):
    """Detail layer tile (land.nsh: detail = tex*0.5+0.5) — fine gray noise."""
    rng = np.random.default_rng(seed + 12)
    a = fbm(256, rng, periods=(8, 16, 32, 64, 128))
    v = ((0.35 + 0.3 * a) * 255).astype(np.uint8)
    return Image.fromarray(np.dstack([v, v, v]))


def tex_facade(seed):
    """Facade tile: 4x4 window cells (one tile = 12 m x 16 m -> 3 m bays,
    4 m floors), lit/unlit variation, floor slabs. 512x512."""
    rng = np.random.default_rng(seed + 13)
    cell = 128
    noise = fbm(512, rng, periods=(16, 64, 128))
    arr = np.full((512, 512, 3), 0, np.float32)
    arr[:] = (172, 168, 162)
    arr *= (0.9 + 0.2 * noise[..., None])     # concrete mottling
    img = Image.fromarray(arr.astype(np.uint8))
    d = ImageDraw.Draw(img)
    for cy in range(4):
        for cx in range(4):
            x0, y0 = cx * cell, cy * cell
            wx0, wy0 = x0 + 30, y0 + 34
            wx1, wy1 = x0 + cell - 30, y0 + cell - 44
            if rng.random() < 0.16:            # lit window
                d.rectangle([wx0, wy0, wx1, wy1], fill=(215, 190, 130))
            else:
                d.rectangle([wx0, wy0, wx1, wy1], fill=(58, 72, 88))
                d.rectangle([wx0, wy0, wx1, (wy0 + wy1) // 2],
                            fill=(72, 88, 106))   # glass sheen
            d.rectangle([x0, y0 + cell - 10, x0 + cell, y0 + cell],
                        fill=(88, 86, 84))          # floor slab
            d.rectangle([x0, y0, x0 + cell, y0 + 6],
                        fill=(120, 118, 114))       # spandrel
    return img


def tex_roof(seed):
    """Roof tile (16 m): gravel/tar noise + seam lines."""
    rng = np.random.default_rng(seed + 14)
    n = fbm(256, rng, periods=(8, 16, 32, 64))
    v = (95 + 70 * n).astype(np.uint8)
    img = Image.fromarray(np.dstack([v, v, (v * 0.92).astype(np.uint8)]))
    d = ImageDraw.Draw(img)
    for y in range(0, 256, 64):
        d.line([(0, y), (255, y)], fill=(60, 60, 60), width=2)
    for x in range(0, 256, 128):
        d.line([(x, 0), (x, 255)], fill=(70, 70, 68), width=1)
    return img


def tex_road(seed):
    """Road tile (24 m along u): asphalt noise, dashed center line, edge
    lines. v spans the road width."""
    rng = np.random.default_rng(seed + 15)
    n = fbm(256, rng, periods=(16, 32, 64, 128))
    v = (52 + 30 * n).astype(np.uint8)
    img = Image.fromarray(np.dstack([v, v, (v * 0.96).astype(np.uint8)]))
    d = ImageDraw.Draw(img)
    for x in range(0, 256, 64):                # dashed center stripe
        d.rectangle([x, 122, x + 34, 134], fill=(190, 175, 90))
    d.rectangle([0, 8, 255, 12], fill=(180, 180, 180))
    d.rectangle([0, 244, 255, 248], fill=(180, 180, 180))
    return img


def save_png(img, path):
    img.save(path, format="PNG", optimize=True)


# ---------------------------------------------------------------- sky/clouds

SKY_NEUTRAL = {
    # neutral values, NOT the game's mapset numbers
    "sun_dir": [0.28, 0.61, 0.74],   # unit length: scene.js normalizes anyway
    "sun_flare_size": 150,
    "sun_size": 5,
    "colors": {
        "top": [96, 141, 199],
        "horizon": [176, 197, 219],
        "fog": [185, 195, 204],
    },
}

CLOUD_PARAMS_NEUTRAL = {
    # generic neutral values (not copied from mapset)
    "altitudes": {"hiflat": 15000.0, "obj": 1500.0},
    "obj_gradient": [2100.0, 800.0],
    "ambient_upper": [235, 235, 240],
    "ambient_lower": [125, 130, 140],
    "ambient_power": 0.6,
    "intensity": 1.25,
    "diffuse_color": [250, 246, 240],
    "diffuse_power": 0.55,
    "diffuse_min": 0.82,
    "fade_near": 15000.0,
    "fade_far": 20000.0,
    "hiflat_alpha": 114.0,
}


def write_clouds(map_dir, seed):
    """Schema-compatible clouds.json with ~600 procedural obj placements +
    40 hi-flats. PROVENANCE: the puff ATLAS textures (cloud_obj.png /
    cloud_flat.png) are the game's copyrighted data and are NOT shipped —
    the json carries "atlas": "game" and scene.js skips the cloud mesh for
    non-ms30 maps. The positions/levels here are ours and would render if an
    own-licensed atlas were dropped in."""
    rng = np.random.default_rng(seed + 20)
    obj = [[round(float(rng.uniform(-60000, 60000)), 1),
            round(float(rng.uniform(-60000, 60000)), 1)] for _ in range(600)]
    hiflat = [[round(float(rng.uniform(-55000, 55000)), 1),
               round(float(rng.uniform(-55000, 55000)), 1)] for _ in range(40)]
    levels = []
    for _lv in range(5):
        entries = []
        for _e in range(6):
            u0 = round(float(rng.uniform(0.0, 0.6)), 4)
            v0 = round(float(rng.uniform(0.0, 0.6)), 4)
            s = round(float(rng.uniform(0.2, 0.35)), 4)
            entries.append({
                "pos": [round(float(rng.uniform(-80, 80)), 2),
                        round(float(rng.uniform(-40, 40)), 2),
                        round(float(rng.uniform(-80, 80)), 2)],
                "size": round(float(rng.uniform(35, 85)), 2),
                "tc": [u0, v0, s, u0, v0, s],
            })
        levels.append({"height": round(float(rng.uniform(900, 1300)), 2),
                       "entries": entries})
    doc = {
        "atlas": "game",
        "provenance": ("procedural placements (tools/gen_city.py); the obj/"
                       "flat cloud atlas textures are the game's copyrighted "
                       "data and are deliberately not shipped with this map"),
        "hiflat": hiflat,
        "obj": obj,
        "levels": levels,
        "params": CLOUD_PARAMS_NEUTRAL,
    }
    with open(os.path.join(map_dir, "clouds.json"), "w") as f:
        json.dump(doc, f)
    log("clouds: %d obj + %d hiflat placements, atlas='game' (game-owned "
        "atlas NOT shipped — runtime skips the cloud mesh)"
        % (len(obj), len(hiflat)))


# ---------------------------------------------------------------- glbs

def add_colored_primitive(glb, pos, tri, nrm, uv, col, mat):
    """glb.primitive + COLOR_0 accessor injection (three.js GLTFLoader turns
    on vertexColors when COLOR_0 exists — the district tint per vertex)."""
    prim = glb.primitive(pos, tri, normals=nrm, uvs=uv, material=mat)
    cacc = glb._accessor(col, 5126, "VEC3", minsmax=False)
    prim["attributes"]["COLOR_0"] = cacc
    return prim


def write_terrain_glb(map_dir, grid, X, Z, colors, ground_png):
    glb = GlbBuilder()
    # grid[z, x] row-major -> v = z*N + x; one primitive, uint32 indices
    pos = np.stack([X.reshape(-1), grid.reshape(-1), Z.reshape(-1)],
                   axis=-1).astype(np.float32)
    uv = np.stack([X.reshape(-1) / 256.0, Z.reshape(-1) / 256.0],
                  axis=-1).astype(np.float32)
    ii, jj = np.meshgrid(np.arange(N - 1, dtype=np.uint32),
                          np.arange(N - 1, dtype=np.uint32))
    v = jj * N + ii
    tri = np.stack([v, v + N, v + 1, v + 1, v + N, v + N + 1],
                   axis=-1).reshape(-1, 3)
    mat = glb.add_material(ground_png)
    prim = add_colored_primitive(glb, pos, tri, None, uv,
                                colors.reshape(-1, 3), mat)
    glb.add_mesh("terrain", [prim])
    out = os.path.join(map_dir, "terrain.glb")
    glb.save(out)
    glb_selfcheck(out)
    log("terrain.glb: %d verts, %d tris (%.1f MB)"
        % (len(pos), len(tri), os.path.getsize(out) / 1e6))
    return len(pos), len(tri)


def write_objects_glb(map_dir, buildings, segs, grid, seed):
    glb = GlbBuilder()
    wallb, roofb, roadb = MeshBucket(), MeshBucket(), MeshBucket()
    rng = np.random.default_rng(seed + 30)
    t0 = time.time()
    for b in buildings:
        emit_building(wallb, roofb, b, grid, rng)
    emit_roads(roadb, segs, grid)

    with open(os.path.join(map_dir, "facade.png"), "rb") as f:
        facade_png = f.read()
    with open(os.path.join(map_dir, "roof.png"), "rb") as f:
        roof_png = f.read()
    with open(os.path.join(map_dir, "road.png"), "rb") as f:
        road_png = f.read()
    mat_facade = glb.add_material(facade_png)
    mat_roof = glb.add_material(roof_png)
    mat_road = glb.add_material(road_png)

    wv, wt = flush_bucket(glb, wallb, mat_facade, "buildings_facade")
    rv, rt = flush_bucket(glb, roofb, mat_roof, "buildings_roof")
    dv, dt = flush_bucket(glb, roadb, mat_road, "roads")
    out = os.path.join(map_dir, "objects.glb")
    glb.save(out)
    glb_selfcheck(out)
    log("objects.glb: %d buildings — %d verts / %d tris (facade %d/%d, roof "
        "%d/%d, roads %d/%d), 3 materials (%.1f MB) [%.1fs]"
        % (len(buildings), wv + rv + dv, wt + rt + dt, wv, wt, rv, rt, dv,
           dt, os.path.getsize(out) / 1e6, time.time() - t0))
    return wv + rv + dv, wt + rt + dt


# ---------------------------------------------------------------- main

def generate(name, seed):
    t_start = time.time()
    map_dir = os.path.join(OUT_ROOT, name)
    os.makedirs(map_dir, exist_ok=True)

    log("seed %d -> %s" % (seed, map_dir))

    # 1. terrain
    grid, X, Z, r, dz, w = build_heights(seed)
    log("terrain: fBm hills + %d m plateau + river valley; grid %dx%d @ %d m"
        % (R_FLAT, N, N, SAMPLE))
    hmin, hmax = write_heightfield(map_dir, grid)

    # 2. textures
    save_png(tex_ground(seed), os.path.join(map_dir, "ground.png"))
    save_png(tex_detail(seed), os.path.join(map_dir, "detail.png"))
    save_png(tex_facade(seed), os.path.join(map_dir, "facade.png"))
    save_png(tex_roof(seed), os.path.join(map_dir, "roof.png"))
    save_png(tex_road(seed), os.path.join(map_dir, "road.png"))
    log("textures: ground/detail/facade/roof/road.png (all procedural, PIL)")

    # 3. terrain.glb (per-vertex tint: urban gray / green / riverbed)
    colors = terrain_color(r, dz, w, np.random.default_rng(seed + 5))
    with open(os.path.join(map_dir, "ground.png"), "rb") as f:
        ground_png = f.read()
    write_terrain_glb(map_dir, grid, X, Z, colors, ground_png)

    # 4. city + objects.glb
    segs = road_segments()
    log("roads: %d segments (3 rings r=%s + 16 radials + %.0f m grid)"
        % (len(segs), RING_R, GRID))
    buildings = gen_buildings(seed, grid)
    log("buildings: %d (target class 8000-20000; ms30 has 23818)"
        % len(buildings))
    verts, tris = write_objects_glb(map_dir, buildings, segs, grid, seed)

    # 5. sky + clouds + map.json
    with open(os.path.join(map_dir, "sky.json"), "w") as f:
        json.dump(SKY_NEUTRAL, f, indent=2)
    log("sky.json: neutral sun/colors (hardcoded, not mapset values)")
    write_clouds(map_dir, seed)
    with open(os.path.join(map_dir, "map.json"), "w") as f:
        json.dump({
            "name": name,
            "fictional": True,
            "provenance": "procedural",
            "generator": "tools/gen_city.py",
            "seed": seed,
        }, f, indent=2)

    print("\n== %s summary ==" % name)
    print("  buildings: %d  (verts %d, tris %d)" % (len(buildings), verts,
                                                    tris))
    print("  terrain min/max: %.1f / %.1f m" % (hmin, hmax))
    for fn in sorted(os.listdir(map_dir)):
        print("  %-20s %9d bytes" % (fn, os.path.getsize(
            os.path.join(map_dir, fn))))
    print("  generation time: %.1f s" % (time.time() - t_start))


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="procedural city map generator")
    ap.add_argument("--seed", type=int, default=20261130)
    ap.add_argument("--out", default="ct01")
    args = ap.parse_args()
    generate(args.out, args.seed)
