#!/usr/bin/env python3
"""
convert.py — offline asset converter for the open-horizon web port.

Reads game data from the read-only iOS pack and writes web assets:

    public/assets/game/
        f22a.glb  f15c.glb  f15m.glb  f14d.glb   aircraft meshes + base color
        params/f22a.json                      flight parameters (decoded)
        ms30/terrain.glb                       heightmap terrain grid
        ms30/detail.png                       terrain detail texture
        ms30/heightfield.bin / .json           raw float32 height grid
        ms30/objects.glb                       static map objects (mptx chunks)
        mission/air_battle.json                mission definition
        fx/effect.png + effect_trinity.png     particle effect atlases (NTXR)
        fx/fx.json                             atlas frame layout + effect params
        manifest.json                          per-file manifest + skips

Usage:
    convert.py [--all]
    convert.py --aircraft f22a|f15c|f15m|f14d
    convert.py --map ms30 [--terrain-stride N]
    convert.py --mission air_battle
    --terrain-stride N (ignored by the engine-accurate terrain.glb build — kept for compatibility)
    (stride 2 = 256 m spacing) while heightfield.bin stays full-res.

Requires numpy + Pillow (e.g. /Users/dan/miniconda3/envs/game/bin/python).
ASTC-compressed textures are decoded with tools/build/astcdec (see
tools/build_astcdec.sh; built automatically on first run if missing).

Format knowledge is derived from the C++ reference implementation:
containers/fhm.h (container), renderer/mesh_ndxr.cpp (NDXR meshes),
renderer/fhm_mesh.cpp (mesh container), renderer/fhm_location.cpp (terrain +
mptx map objects), phys/physics.cpp (heightfield sampling),
phys/plane_params.cpp (flight params).
"""

import io
import json
import math
import os
import struct
import subprocess
import sys
import tempfile
import zipfile
import xml.etree.ElementTree as ET

import numpy as np
from PIL import Image

PACK = "/Users/dan/game/open-horizon-ios-pack/ios/pack"
HERE = os.path.dirname(os.path.abspath(__file__))
WEB = os.path.dirname(HERE)
OUT_ROOT = os.path.join(WEB, "public", "assets", "game")

FHM_HEADER_SIZE = 48
LOCATION_SIZE = 16          # renderer/fhm_location.cpp:36
QUAD_SIZE = 1024            # phys/physics.cpp:49-51 (height_quad_size)
QUAD_FRAGS = 8              # height_quad_frags
SUBQUADS_PER_QUAD = 8       # height_subquads_per_quad
TILE_SIZE = 512             # fhm_location.cpp:75 (FHM path default)
TILE_BORDER = 8             # fhm_location.cpp:76 (FHM path default)
WORLD_SIZE = LOCATION_SIZE * QUAD_SIZE * QUAD_FRAGS   # 131072 m
TERRAIN_STRIDE = 1            # --terrain-stride N decimates terrain.glb grid

MANIFEST = {"files": [], "skipped": []}
FOURCCS_SEEN = set()


def log(msg):
    print("  " + msg)


def manifest_file(path, source):
    MANIFEST["files"].append({
        "file": os.path.relpath(path, OUT_ROOT),
        "source_path": source,
        "bytes": os.path.getsize(path),
    })


def manifest_skip(item, reason):
    MANIFEST["skipped"].append({"item": item, "reason": reason})
    log("SKIPPED %s: %s" % (item, reason))


# ---------------------------------------------------------------- fhm container

def fhm_chunks(path):
    """Returns flat chunk list [(fourcc:str, offset, size)] in engine order.

    Mirrors fhm_file::read_chunks_info (containers/fhm.cpp): chunk table at
    +48 holds a count then {nested:uint32, offset:uint32} entries; nested
    entries are traversed recursively and contribute their contents inline.
    Chunk data offsets are relative to the 48-byte header.
    """
    chunks = []
    with open(path, "rb") as f:
        hdr = f.read(FHM_HEADER_SIZE)
        if hdr[:3] != b"FHM" or hdr[3] not in (0, 1):
            raise ValueError("not an FHM file: %s" % path)
        if struct.unpack_from("<I", hdr, 4)[0] != 20101010:
            raise ValueError("unexpected byte order field in %s" % path)

        def walk(base):
            f.seek(base)
            count = struct.unpack("<I", f.read(4))[0]
            for i in range(count):
                f.seek(base + 4 + i * 8)
                nested, off = struct.unpack("<II", f.read(8))
                if nested == 1:
                    walk(off + base)
                    continue
                f.seek(base + off)
                _u1, _u2, _pot, coff, csize = struct.unpack("<HHIII", f.read(16))
                f.seek(FHM_HEADER_SIZE + coff)
                t = f.read(4)
                chunks.append((t.decode("latin1"), FHM_HEADER_SIZE + coff, csize))

        walk(FHM_HEADER_SIZE)
    return chunks


def read_range(f, offset, size):
    f.seek(offset)
    return f.read(size)


# ---------------------------------------------------------------- half floats

def half_to_float(h):
    """uint16 half -> float32, vectorized (util/half.h)."""
    h = np.asarray(h).astype(np.uint32)
    sign = ((h >> 15) & 1).astype(np.int32)
    exp = (h >> 10) & 0x1F
    frac = h & 0x3FF
    out = np.empty(h.shape, dtype=np.float32)
    sub = exp == 0
    inf_nan = exp == 0x1F
    norm = ~sub & ~inf_nan
    # normal numbers
    out[norm] = (np.where(sign[norm] == 1, -1.0, 1.0) *
                 np.power(2.0, (exp[norm].astype(np.int32) - 15)) *
                 (1.0 + frac[norm] / 1024.0))
    # subnormal numbers
    den = frac[sub].astype(np.float32) * np.float32(2.0 ** -24)
    out[sub] = np.where(sign[sub] == 1, -den, den).astype(np.float32)
    # inf / nan
    out[inf_nan] = np.where(frac[inf_nan] > 0, np.nan,
                            np.where(sign[inf_nan] == 1, -np.inf, np.inf))
    return out


def half3_as_vec3(u16):
    """(N,3) uint16 -> (N,3) float32."""
    return half_to_float(u16).astype(np.float32)


# ---------------------------------------------------------------- textures

ASTCDEC = os.path.join(HERE, "build", "astcdec")
ASTC_BLOCK_DIMS = [(4, 4), (5, 4), (5, 5), (6, 5), (6, 6), (8, 5), (8, 6), (8, 8),
                   (10, 5), (10, 6), (10, 8), (10, 10), (12, 10), (12, 12)]


def dds_info(dds):
    h, w = struct.unpack_from("<II", dds, 12)
    mips = struct.unpack_from("<I", dds, 28)[0]
    pfsize, pfflags, fcc = struct.unpack_from("<II4s", dds, 76)
    return w, h, mips, fcc.decode("latin1"), pfflags


def _astc_block_dims(w, h, mips, payload_len):
    for bx, by in ASTC_BLOCK_DIMS:
        total = 0
        mw, mh = w, h
        for _ in range(max(mips, 1)):
            total += ((mw + bx - 1) // bx) * ((mh + by - 1) // by) * 16
            mw, mh = max(mw // 2, 1), max(mh // 2, 1)
        if total == payload_len:
            return bx, by
    return 4, 4


def decode_dds(dds, label):
    """DDS payload -> RGBA PIL image (mip 0). Handles DXT1/3/5/uncompressed via
    Pillow ('DXT2'/'DXT4' are premultiplied aliases of DXT3/DXT5 and are
    remapped), and 'ASTC' via the astcdec helper binary."""
    w, h, mips, fcc, pfflags = dds_info(dds)
    if pfflags & 0x4:
        FOURCCS_SEEN.add(fcc)
    if fcc in ("DXT2", "DXT4"):
        dds = dds[:84] + (b"DXT3" if fcc == "DXT2" else b"DXT5") + dds[88:]
    try:
        im = Image.open(io.BytesIO(dds))
        im.load()
        return im.convert("RGBA")
    except Exception:
        pass
    if fcc == "ASTC":
        bx, by = _astc_block_dims(w, h, mips, len(dds) - 128)
        nblocks = ((w + bx - 1) // bx) * ((h + by - 1) // by)
        blocks = dds[128:128 + nblocks * 16]
        with tempfile.NamedTemporaryFile(delete=False) as ti, \
                tempfile.NamedTemporaryFile(delete=False) as to:
            ti.write(blocks)
            ti.flush()
            in_name, out_name = ti.name, to.name
        try:
            r = subprocess.run([ASTCDEC, str(w), str(h), str(bx), str(by),
                                in_name, out_name], capture_output=True)
            if r.returncode != 0:
                raise RuntimeError("astcdec failed: %s"
                                   % r.stderr[:200].decode("latin1"))
            rgba = np.fromfile(out_name, dtype=np.uint8)
        finally:
            os.unlink(in_name)
            os.unlink(out_name)
        return Image.fromarray(rgba.reshape(h, w, 4))
    raise RuntimeError("unsupported DDS fourCC %r in %s" % (fcc, label))


def png_bytes(im):
    buf = io.BytesIO()
    im.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def load_texture(data, label):
    """data = NTXR container or plain DDS bytes -> (hash, png_bytes).

    NTXR layout (renderer/shared.cpp::load_texture): seek(48), read int
    offset; hash at offset+8; embedded DDS at offset+16.
    """
    if data[:4] == b"DDS ":
        return None, png_bytes(decode_dds(data, label))
    off = struct.unpack_from("<i", data, 48)[0]
    h = struct.unpack_from("<I", data, off + 8)[0]
    dds = data[off + 16:]
    return h, png_bytes(decode_dds(dds, label))


def build_tex_hash_registry(model_folder):
    """Hash -> img relative path map built from the model folder's *.tdp files.

    A tdp lists .nfh + .pih + .img triplets; nfh+pih+img concatenated form an
    NTXR container whose hash lives at (offset_at_48 + 8) — exactly what
    renderer/model.cpp::load_tdp feeds into shared::load_texture.
    """
    registry = {}
    if not os.path.isdir(model_folder):
        return registry
    for fn in sorted(os.listdir(model_folder)):
        if not fn.endswith(".tdp"):
            continue
        with open(os.path.join(model_folder, fn)) as f:
            tdp = [l.strip().split("\t")[0].strip()
                   for l in f.read().splitlines() if l.strip()]
        nfh = None
        pihs, imgs = {}, []
        for s in tdp:
            if s.endswith(".nfh"):
                nfh = s
            elif s.endswith(".pih"):
                pihs[os.path.splitext(os.path.basename(s))[0]] = s
            elif s.endswith(".img"):
                imgs.append(s)
        if nfh is None:
            continue
        try:
            nfh_data = open(os.path.join(PACK, nfh), "rb").read()
        except OSError as e:
            manifest_skip(nfh, str(e))
            continue
        missing = 0
        for img in imgs:
            base = os.path.splitext(os.path.basename(img))[0]
            pih = pihs.get(base)
            if pih is None:
                continue  # tdp lists .img without a matching .pih in the pack
            try:
                pih = open(os.path.join(PACK, pih), "rb").read()
            except OSError:
                missing += 1
                continue
            try:
                imgd = open(os.path.join(PACK, img), "rb").read()
                blob = nfh_data + pih + imgd
                off = struct.unpack_from("<i", blob, 48)[0]
                h = struct.unpack_from("<I", blob, off + 8)[0]
                registry[h] = img
            except Exception as e:
                manifest_skip(img, "registry parse failed: %s" % e)
        if missing:
            manifest_skip("tdp texture entries of %s" % fn,
                           "%d referenced .pih files are absent from the pack "
                           "(player color variants / marks)" % missing)
    return registry


def build_png_registry_from_ntxr(fhm_path):
    """Hash -> png bytes from all NTXR chunks of an fhm (e.g. Map/ms30.fhm)."""
    registry = {}
    for t, off, size in fhm_chunks(fhm_path):
        if t != "NTXR" or size < 256:   # zero-size NTXR placeholders are common
            continue
        with open(fhm_path, "rb") as f:
            data = read_range(f, off, size)
        try:
            h, png = load_texture(data, "%s NTXR@%d" % (os.path.basename(fhm_path), off))
            if h is not None:
                registry[h] = png
        except Exception as e:
            manifest_skip("NTXR@%d of %s" % (off, fhm_path), str(e))
    return registry


# ---------------------------------------------------------------- glb writer

class GlbBuilder:
    """Minimal glTF 2.0 GLB writer (JSON chunk + BIN chunk, embedded PNGs)."""

    def __init__(self):
        self.bin = bytearray()
        self.json = {
            "asset": {"version": "2.0", "generator": "open-horizon-web convert.py"},
            "scene": 0,
            "scenes": [{"nodes": []}],
            "nodes": [],
            "meshes": [],
            "materials": [],
            "accessors": [],
            "bufferViews": [],
            "images": [],
            "textures": [],
            "samplers": [],
        }

    @staticmethod
    def _pad(n):
        return (n + 3) & ~3

    def _add_bin(self, blob):
        off = self._pad(len(self.bin))
        self.bin += blob
        if len(self.bin) % 4:
            self.bin += b"\x00" * (4 - len(self.bin) % 4)
        return off, len(blob)

    def _view(self, arr, target=34962):
        off, length = self._add_bin(arr.tobytes())
        self.json["bufferViews"].append({
            "buffer": 0, "byteOffset": off, "byteLength": length,
            "target": target,
        })
        return len(self.json["bufferViews"]) - 1

    def _accessor(self, arr, ctype, comps, minsmax=True):
        view = self._view(arr)
        acc = {"bufferView": view, "componentType": ctype,
               "count": arr.shape[0], "type": comps}
        if minsmax and arr.shape[0]:
            flat = arr.reshape(arr.shape[0], -1)
            acc["min"] = [float(v) for v in flat.min(axis=0)]
            acc["max"] = [float(v) for v in flat.max(axis=0)]
        self.json["accessors"].append(acc)
        return len(self.json["accessors"]) - 1

    def add_image(self, png, mime="image/png"):
        off, length = self._add_bin(png)
        self.json["bufferViews"].append({"buffer": 0, "byteOffset": off,
                                         "byteLength": length})
        self.json["images"].append({"mimeType": mime,
                                    "bufferView": len(self.json["bufferViews"]) - 1})
        return len(self.json["images"]) - 1

    def add_material(self, png=None, gray=False, mime="image/png", color=None):
        mat_idx = len(self.json["materials"])
        mat = {"pbrMetallicRoughness": {"metallicFactor": 0.2,
                                        "roughnessFactor": 0.8},
               "doubleSided": True}
        if png is not None:
            img = self.add_image(png, mime=mime)
            sampler = len(self.json["samplers"])
            self.json["samplers"].append({"magFilter": 9729, "minFilter": 9987,
                                          "wrapS": 10497, "wrapT": 10497})
            tex = len(self.json["textures"])
            self.json["textures"].append({"source": img, "sampler": sampler})
            mat["pbrMetallicRoughness"]["baseColorTexture"] = {"index": tex}
        elif color is not None:
            #solid base color (e.g. a tile's average texture color for
            #photogrammetry fallback faces that have no texture coverage)
            mat["pbrMetallicRoughness"]["baseColorFactor"] = [color[0], color[1], color[2], 1.0]
        elif gray:
            mat["pbrMetallicRoughness"]["baseColorFactor"] = [0.5, 0.5, 0.5, 1.0]
        self.json["materials"].append(mat)
        return mat_idx

    def add_mesh(self, name, primitives, own_node=True):
        self.json["meshes"].append({"name": name, "primitives": primitives})
        if own_node:
            self.json["nodes"].append({"name": name,
                                       "mesh": len(self.json["meshes"]) - 1})
            self.json["scenes"][0]["nodes"].append(len(self.json["nodes"]) - 1)

    def primitive(self, positions, indices, normals=None, uvs=None, material=0):
        attrs = {"POSITION": self._accessor(
            np.ascontiguousarray(positions, dtype=np.float32), 5126, "VEC3")}
        if normals is not None and len(normals):
            attrs["NORMAL"] = self._accessor(
                np.ascontiguousarray(normals, dtype=np.float32), 5126, "VEC3",
                minsmax=False)
        if uvs is not None and len(uvs):
            attrs["TEXCOORD_0"] = self._accessor(
                np.ascontiguousarray(uvs, dtype=np.float32), 5126, "VEC2",
                minsmax=False)
        ctype = 5125 if positions.shape[0] > 65535 else 5123
        return {"attributes": attrs,
                "indices": self._accessor(
                    np.ascontiguousarray(indices.reshape(-1), dtype=np.uint32 if ctype == 5125 else np.uint16),
                    ctype, "SCALAR", minsmax=False),
                "material": material}

    def save(self, path):
        self.json["buffers"] = [{"byteLength": len(self.bin)}]
        js = json.dumps(self.json, separators=(",", ":")).encode()
        js += b" " * ((4 - len(js) % 4) % 4)
        bin_pad = self.bin + b"\x00" * ((4 - len(self.bin) % 4) % 4)
        total = 12 + 8 + len(js) + 8 + len(bin_pad)
        with open(path, "wb") as f:
            f.write(b"glTF" + struct.pack("<II", 2, total))
            f.write(struct.pack("<I", len(js)) + b"JSON")
            f.write(js)
            f.write(struct.pack("<I", len(bin_pad)) + b"BIN\x00")
            f.write(bin_pad)


def glb_selfcheck(path):
    """Re-parse the glb, validate header/JSON/buffer lengths; returns doc."""
    with open(path, "rb") as f:
        magic, ver, total = struct.unpack("<4sII", f.read(12))
        assert magic == b"glTF" and ver == 2, "bad glb header"
        jlen, jmagic = struct.unpack("<I4s", f.read(8))
        assert jmagic == b"JSON"
        js = f.read(jlen)
        doc = json.loads(js.decode())          # json.tool-style validation
        blen, bmagic = struct.unpack("<I4s", f.read(8))
        assert bmagic == b"BIN\x00"
        body = f.read(blen)
        assert f.tell() == total, "trailing/missing bytes"
        assert len(body) >= doc["buffers"][0]["byteLength"], "bin chunk too small"
        for bv in doc["bufferViews"]:
            assert bv["byteOffset"] + bv["byteLength"] <= len(body), "bufferView overrun"
        for acc in doc["accessors"]:
            bv = doc["bufferViews"][acc["bufferView"]]
            assert bv["byteOffset"] + bv["byteLength"] <= len(body)
    return doc, body


# ---------------------------------------------------------------- NDXR mesh

KNOWN_FORMATS = {4096, 4102, 4112, 4358, 4359, 4369, 4371, 4608, 4614, 4865,
                 4870, 4871, 8454, 8455, 8710, 8966, 8967}


def _emit_strip(seg, tris):
    for i in range(len(seg) - 2):
        if i % 2 == 0:
            tris.append((seg[i], seg[i + 1], seg[i + 2]))
        else:
            tris.append((seg[i + 1], seg[i], seg[i + 2]))


def strips_to_tris(indices):
    """triangle strip index list with 0xFFFF primitive restarts -> tri list."""
    tris = []
    seg = []
    for idx in indices:
        if idx == 0xFFFF:
            if len(seg) >= 3:
                _emit_strip(seg, tris)
            seg = []
        else:
            seg.append(int(idx))
    if len(seg) >= 3:
        _emit_strip(seg, tris)
    return tris


class NdxrMesh:
    """NDXR mesh chunk parser (renderer/mesh_ndxr.cpp, endianness == LE)."""

    def __init__(self, data):
        self.groups = []   # [{name, render_groups}]
        self._parse(data)

    def _parse(self, data):
        (sign, _size, version, groups_count, _bmin, _bmax,
         off_indices, ibuf_size, vbuf_size, _unk,
         _bx, _by, _bz, _bsize) = struct.unpack_from("<4sIHHHHIIII4f", data, 0)
        if sign != b"NDXR":
            raise ValueError("not NDXR")
        if version != 2:
            raise ValueError("unexpected NDXR version %d" % version)

        gh = []
        p = 48
        for _ in range(groups_count):
            (_box_x, _box_y, _box_z, _bs,
             _ox, _oy, _oz, _uz, off_name, _u2,
             bone_idx, rg_count, off_rgs) = struct.unpack_from("<3ff3fIIIhhI", data, p)
            gh.append({"off_name": off_name, "bone_idx": bone_idx,
                       "rg_count": rg_count, "off_rgs": off_rgs})
            p += 48

        strings_offset = off_indices + 48 + ibuf_size + vbuf_size
        sp = strings_offset
        while len(data) - sp > 4 and struct.unpack_from("<I", data, sp)[0] == 0:
            sp += 4

        def cstr(off):
            e = data.index(b"\x00", off)
            return data[off:e].decode("latin1")

        vbase = off_indices + 48 + ibuf_size
        skin_base = off_indices + 48 + ibuf_size + vbuf_size
        add_vertex_offset = 0

        for g in gh:
            group = {"name": cstr(sp + g["off_name"]), "render_groups": []}
            self.groups.append(group)
            for k in range(g["rg_count"]):
                rgp = g["off_rgs"] + k * 48
                (ibuf_off, vbuf_off, _u, vcount, vformat, off_texinfo,
                 _z1, _z2, _z3, icount, _u3, _z4, _z5, _z6) = \
                    struct.unpack_from("<IIIHHIIIIHHIII", data, rgp)

                # tex_info_header: 32 bytes; tex_info_count at +10 (ushort)
                ti_count = struct.unpack_from("<H", data, off_texinfo + 10)[0]
                tp = off_texinfo + 32
                tex_hashes = [struct.unpack_from("<I", data, tp + 24 * i)[0]
                              for i in range(ti_count)]

                if vformat not in KNOWN_FORMATS:
                    manifest_skip("render group fmt %d" % vformat,
                                  "unknown vertex format")
                rg = {"vcount": vcount, "icount": icount, "format": vformat,
                      "tex_hashes": tex_hashes}
                try:
                    rg.update(self._parse_verts(data, vbase, skin_base,
                                                vbuf_off, vcount, vformat,
                                                add_vertex_offset))
                    if self._skinned(vformat):
                        add_vertex_offset += self._skin_stride(vformat) * vcount * 4
                    rg["tris"] = self._read_indices(data, off_indices,
                                                    ibuf_off, icount)
                except Exception as e:
                    manifest_skip("render group (fmt %d)" % vformat,
                                  "vertex/parse failed: %s" % e)
                    rg["verts"] = None
                group["render_groups"].append(rg)

    @staticmethod
    def _skinned(f):
        return bool(f & 16)

    @staticmethod
    def _skin_stride(f):
        # floats per vertex: pos3 + pad1 + [4|12] + bones4 + weights4
        return 16 if f == 4369 else 24

    def _parse_verts(self, data, vbase, skin_base, vbuf_off, vcount, vformat,
                     add_vertex_offset):
        f = vformat
        uv_count = f >> 12
        has_tbn = bool(f & 1)
        has_skin = self._skinned(f)
        has_normal = bool(f & 256)
        has_color = bool(f & 512)
        out = {}
        if vcount == 0:
            return out

        if has_skin:
            # tc comes from the vertex buffer at vbuf_off (8B/vertex);
            # pos/normal live past the whole vertices buffer in a packed
            # per-render-group stream (cumulative add_vertex_offset).
            tcs = np.frombuffer(data, dtype=np.float32, count=vcount * 2,
                                offset=vbase + vbuf_off).reshape(vcount, 2)
            stride = self._skin_stride(f)
            skin = np.frombuffer(data, dtype=np.float32, count=vcount * stride,
                                 offset=skin_base + add_vertex_offset
                                 ).reshape(vcount, stride)
            out["verts"] = np.ascontiguousarray(skin[:, 0:3])
            nrm = np.zeros((vcount, 3), dtype=np.float32)
            if f in (4369, 4371):
                nrm = np.ascontiguousarray(skin[:, 4:7])
            out["normals"] = nrm
            out["uvs"] = np.ascontiguousarray(tcs)
            return out

        # non-skinned interleaved stream at vbase + vbuf_off
        stride = 3
        if f == 4102:
            stride += 1
        if f == 4865:
            stride += 5          # pad + normal(3f) + pad
        else:
            if has_normal:
                stride += 2       # half3 + pad half
            if has_tbn:
                stride += 4       # bitan half3 + tangent half3
            if has_normal and has_color:
                stride += 1
        stride += 2 * uv_count
        if has_color and not has_normal:
            stride += 1
        if f == 4614:
            stride += 1

        raw = np.frombuffer(data, dtype=np.float32, count=vcount * stride,
                            offset=vbase + vbuf_off).reshape(vcount, stride)
        out["verts"] = np.ascontiguousarray(raw[:, 0:3])

        if f == 4865:
            out["normals"] = np.ascontiguousarray(raw[:, 4:7])
        elif has_normal:
            noff = 3 + (1 if f == 4102 else 0)      # in floats
            nh = np.frombuffer(data, dtype=np.uint16, count=vcount * 4,
                               offset=vbase + vbuf_off + noff * 4)
            out["normals"] = np.ascontiguousarray(
                half3_as_vec3(nh.reshape(vcount, 4)[:, :3]))

        if uv_count:
            uoff = 3
            if f == 4102:
                uoff += 1
            if f == 4865:
                uoff += 5
            else:
                if has_normal:
                    uoff += 2
                if has_tbn:
                    uoff += 4
                if has_normal and has_color:
                    uoff += 1
            out["uvs"] = np.ascontiguousarray(raw[:, uoff:uoff + 2])
        return out

    @staticmethod
    def _read_indices(data, off_indices, ibuf_off, icount):
        idx = np.frombuffer(data, dtype=np.uint16, count=icount,
                            offset=off_indices + 48 + ibuf_off)
        return strips_to_tris(idx.tolist())


def ndxr_meshes(fhm_path):
    """Parse ALL NDXR chunks of an fhm -> [(NdxrMesh, chunk_size)]."""
    out = []
    with open(fhm_path, "rb") as f:
        for t, off, size in fhm_chunks(fhm_path):
            if t == "NDXR":
                out.append((NdxrMesh(read_range(f, off, size)), size))
    if not out:
        raise RuntimeError("no NDXR chunk in %s" % fhm_path)
    return out


# ---------------------------------------------------------------- aircraft

AIRCRAFT = {
    "f22a": {"mesh": "model_id/mech/plyr/p_f22a/p_f22a_pcom.fhm",
             "folder": "model_id/mech/plyr/p_f22a",
             "fallback_tex": "model_id/tdb/mech/airp/o_f22a/01/o_f22a_01_l_col.img"},
    "f15c": {"mesh": "model_id/mech/airp/r_f15c/r_f15c_pcom.fhm",
             "folder": "model_id/mech/airp/r_f15c",
             "fallback_tex": None},
    "f15m": {"mesh": "model_id/mech/airp/d_f15m/d_f15m_pcom.fhm",
             "folder": "model_id/mech/airp/d_f15m",
             "fallback_tex": None},
    "f14d": {"mesh": "model_id/mech/airp/r_f14d/r_f14d_pcom.fhm",
             "folder": "model_id/mech/airp/r_f14d",
             "fallback_tex": None},
}


def convert_aircraft(name):
    spec = AIRCRAFT[name]
    mesh_path = os.path.join(PACK, spec["mesh"])
    log("mesh:  " + spec["mesh"])

    img_by_hash = build_tex_hash_registry(os.path.join(PACK, spec["folder"]))
    tex_cache = {}

    fallback_png = None
    if spec["fallback_tex"]:
        try:
            _h, fallback_png = load_texture(
                open(os.path.join(PACK, spec["fallback_tex"]), "rb").read(),
                spec["fallback_tex"])
        except Exception as e:
            manifest_skip(spec["fallback_tex"], str(e))

    def resolve_png(h):
        if h is None:
            return fallback_png
        if h in tex_cache:
            return tex_cache[h]
        img = img_by_hash.get(h)
        png = None
        if img is not None:
            try:
                _h, png = load_texture(
                    open(os.path.join(PACK, img), "rb").read(), img)
            except Exception as e:
                manifest_skip(img, str(e))
        if png is None:
            png = fallback_png
            if png is None:
                manifest_skip("texture hash %s on %s" % (h, name),
                              "hash not resolved; gray material")
        tex_cache[h] = png
        return png

    meshes = ndxr_meshes(mesh_path)
    log("NDXR chunks: %d (sizes %s)"
        % (len(meshes), [s for _m, s in meshes]))
    manifest_skip("specular maps for %s" % name,
                   "optional per contract; _l_spe.img not emitted")
    if name == "f22a":
        manifest_skip("p_f22a_pcolNN.fhm decal meshes",
                      "skipped per contract for now")
    glb = GlbBuilder()

    mat_by_png_id = {}
    primitives = []
    stats = []

    vert_chunks = []      # (pos, nrm, uv, tris, mat)
    vert_base = 0         # cumulative vertex offset across ALL render groups
    for ci, (mesh, _size) in enumerate(meshes):
        for g in mesh.groups:
            for rg in g["render_groups"]:
                if rg.get("verts") is None or not rg.get("tris"):
                    continue
                h = rg["tex_hashes"][0] if rg["tex_hashes"] else None
                png = resolve_png(h)
                key = id(png) if png is not None else "gray"
                if key not in mat_by_png_id:
                    mat_by_png_id[key] = (glb.add_material(
                        png, gray=png is None), h)
                mat = mat_by_png_id[key][0]
                tri = np.asarray(rg["tris"], dtype=np.uint32).reshape(-1)
                tri += vert_base          # LOCAL -> merged buffer indices
                vert_chunks.append((rg["verts"], rg.get("normals"),
                                    rg.get("uvs"), tri, mat))
                stats.append((("chunk%d:%s" % (ci, g["name"])),
                              len(rg["verts"]), len(tri)))
                vert_base += len(rg["verts"])

    if not vert_chunks:
        raise RuntimeError("no render groups decoded for %s" % name)

    pos = np.concatenate([v[0] for v in vert_chunks]).astype(np.float32)
    has_n = all(v[1] is not None and len(v[1]) == len(v[0]) for v in vert_chunks)
    has_uv = all(v[2] is not None and len(v[2]) == len(v[0]) for v in vert_chunks)
    nrm = (np.concatenate([v[1] for v in vert_chunks]).astype(np.float32)
           if has_n else None)
    uv = (np.concatenate([v[2] for v in vert_chunks]).astype(np.float32)
          if has_uv else None)
    idx = np.concatenate([v[3] for v in vert_chunks])
    mats = np.concatenate([np.full(len(v[3]), v[4], dtype=np.int32)
                           for v in vert_chunks])

    # drop degenerate triangles (strip-restart artifacts): require three
    # distinct indices AND three distinct vertex positions
    tri = idx.reshape(-1, 3)
    mtri = mats.reshape(-1, 3)
    di = (tri[:, 0] != tri[:, 1]) & (tri[:, 1] != tri[:, 2]) & \
         (tri[:, 0] != tri[:, 2])
    p0, p1, p2 = pos[tri[:, 0]], pos[tri[:, 1]], pos[tri[:, 2]]
    dp = ~((p0 == p1).all(axis=1) | (p1 == p2).all(axis=1) |
           (p0 == p2).all(axis=1))
    keep = di & dp
    idx, mats = tri[keep].reshape(-1), mtri[keep].reshape(-1)
    log("degenerate triangles dropped: %d / %d"
        % (int((~keep).sum()), len(keep)))

    for m in sorted(np.unique(mats).tolist()):
        primitives.append(glb.primitive(pos, idx[mats == m],
                                         normals=nrm, uvs=uv, material=int(m)))

    glb.add_mesh("body", primitives)
    out = os.path.join(OUT_ROOT, name + ".glb")
    glb.save(out)
    manifest_file(out, spec["mesh"] + " (all %d NDXR chunks) + tdb textures"
                  % len(meshes))
    for s in stats:
        log("  group %-28s %6d verts %6d tris" % s)
    log("output: %s (%d verts, %d tris, %d primitives)"
        % (out, len(pos), len(idx) // 3, len(primitives)))
    return out


def convert_params():
    src = os.path.join(PACK, "Player/Behavior/param_p_f22a.bin")
    data = open(src, "rb").read()
    u144, u20545 = struct.unpack_from("<HH", data, 0)
    if u144 != 144 or u20545 != 20545:
        raise ValueError("unexpected param header")
    raw = np.frombuffer(data, dtype=np.float32, count=183, offset=4)
    p = [float(v) for v in raw]
    doc = {
        "source": "Player/Behavior/param_p_f22a.bin",
        "raw": p,
        "rotgraph": {
            "speedRot": [p[i * 3:i * 3 + 3] for i in range(10)],
            "rotGravR": [p[30 + i * 3:33 + i * 3] for i in range(10)],
            "speed": p[60:70],
            "diffNoseVelocityR": p[70:80],
        },
        "rot": {
            "addRotR": p[83:86], "decRotR": p[92:95],
            "inputRotAdd": p[95:98], "inputRotDec": p[98:101],
            "standardYaw": p[101], "rotStallR": p[103],
            "pitchUpDownR": p[104], "stdArtificialRoll": p[105],
            "pitchLimitPre": p[106], "pitchLimitMax": p[107],
            "rollLimitPre": p[108], "rollLimitMax": p[109],
            "pitchLimitPreGear": p[110], "pitchLimitMaxGear": p[111],
            "rollLimitPreGear": p[112], "rollLimitMaxGear": p[113],
        },
        "move": {
            "acceleR": p[117], "deceleR": p[118],
            "thrustMinWait": p[119], "afterburnerWait": p[120],
            "thrustMaxWait": p[121], "powerAfterBurnerR": p[122],
            "speedUpperR": p[123], "speedDownerR": p[124],
            "speedRollDownerR": p[125],
            "speedBreak": p[126], "speedMax": p[127], "speedCruising": p[128],
            "speedBuffet": p[129], "speedStall": p[130], "speedMin": p[131],
            "gndSpeedTakeoff": p[132], "gndDrag0": p[133], "gndDrag1": p[134],
        },
        "misc": {"maxHp": p[168]},
        "drift": {
            "addRadStartingPitch": p[170], "addPitchR": p[171],
            "pitchRate": p[172], "yawRate": p[173], "radLimit": p[174],
            "radDecR": p[175], "speedStartDec": p[176], "speedDecR": p[177],
            "speedDecMax": p[178],
            "startInputTime": p[179], "speedMinStart": p[180],
            "speedEnd": p[181], "stopDiffRadian": p[182],
        },
    }
    os.makedirs(os.path.join(OUT_ROOT, "params"), exist_ok=True)
    out = os.path.join(OUT_ROOT, "params", "f22a.json")
    with open(out, "w") as f:
        json.dump(doc, f, indent=2)
    manifest_file(out, "Player/Behavior/param_p_f22a.bin")
    log("output: %s (183 floats decoded)" % out)


# ---------------------------------------------------------------- map ms30

def convert_map(name="ms30"):
    map_dir = os.path.join(OUT_ROOT, name)
    os.makedirs(map_dir, exist_ok=True)
    fhm_path = os.path.join(PACK, "Map", name + ".fhm")
    mpt_path = os.path.join(PACK, "Map", name + "_mpt.fhm")

    chunks = fhm_chunks(fhm_path)
    # engine indexing (phys/physics.cpp:97-102): chunk 4 = height patch ids
    # (location_size^2), chunk 5 = float32 heights.
    assert chunks[4][2] == LOCATION_SIZE * LOCATION_SIZE, \
        "chunk4 size mismatch: %d" % chunks[4][2]
    with open(fhm_path, "rb") as f:
        height_patches = np.frombuffer(
            read_range(f, chunks[4][1], chunks[4][2]), dtype=np.uint8)
        heights = np.frombuffer(
            read_range(f, chunks[5][1], chunks[5][2]), dtype=np.float32)
    log("heights: %d floats, %d unique patches"
        % (len(heights), len(np.unique(height_patches))))

    # ---- patches.bin: raw 256-byte patch-id table (chunk 4) — the physics
    # heightfield is 29 unique 65x65 patches indexed by this 16x16 table,
    # NOT a square grid (phys/physics.cpp world::get_height).
    out_patches = os.path.join(map_dir, "patches.bin")
    with open(out_patches, "wb") as f:
        f.write(height_patches.tobytes())
    manifest_file(out_patches, "Map/%s.fhm chunk 4" % name)
    log("patches.bin: %d bytes (%d unique patch ids)"
        % (height_patches.nbytes, len(np.unique(height_patches))))

    valid = heights[np.isfinite(heights) & (heights > -9000)]
    hmin, hmax = float(valid.min()), float(valid.max())
    sentinel = int((heights < -9000).sum())

    # ---- heightfield.bin / .json
    out_bin = os.path.join(map_dir, "heightfield.bin")
    with open(out_bin, "wb") as f:
        f.write(heights.tobytes())
    manifest_file(out_bin, "Map/%s.fhm chunk 5" % name)
    out_json = os.path.join(map_dir, "heightfield.json")
    with open(out_json, "w") as f:
        json.dump({
            "location_size": LOCATION_SIZE,
            "world_size": WORLD_SIZE,
            "patches": "patches.bin",
            "quad_size": QUAD_SIZE,
            "quad_frags": QUAD_FRAGS,
            "subquads_per_quad": SUBQUADS_PER_QUAD,
            "min_height": hmin,
            "max_height": hmax,
            "sentinel_heights": sentinel,
        }, f, indent=2)
    manifest_file(out_json, "Map/%s.fhm chunks 4/5" % name)
    log("heightfield: min %.2f max %.2f (%d sentinel -9999 samples)"
        % (hmin, hmax, sentinel))

    # ---- full-res heights grid: one sample per subquad corner.
    # World-scale derivation: location_size(16) x quad_size(1024) x
    # quad_frags(8) = 131072 m; grid point s maps to world = s*128 - 65536
    # (see renderer/fhm_location.cpp add_patch / phys/physics.cpp get_height).
    # Full grid is 1025x1025 (128 m spacing) — matches the physics heightfield
    # and building placement exactly. (--terrain-stride no longer affects
    # terrain.glb: the engine-accurate per-quad layout below needs the full
    # 9x9-verts-per-quad grid; heightfield.bin always stays full-res anyway.)
    hpw = QUAD_FRAGS * SUBQUADS_PER_QUAD + 1            # 65
    sub = LOCATION_SIZE * QUAD_FRAGS * SUBQUADS_PER_QUAD  # 1024 subquads/axis
    n = sub + 1
    grid = np.zeros((n, n), dtype=np.float32)
    for gz in range(n):
        for gx in range(n):
            cx, cz = min(gx, sub - 1), min(gz, sub - 1)
            px, pz = cx // (QUAD_FRAGS * SUBQUADS_PER_QUAD), cz // (QUAD_FRAGS * SUBQUADS_PER_QUAD)
            patch = int(height_patches[pz * LOCATION_SIZE + px])
            grid[gz, gx] = heights[patch * hpw * hpw +
                                   (cx % 64) + hpw * (cz % 64)]
    if sentinel:
        grid[grid < -9000] = 0.0
        manifest_skip("terrain.glb sentinel cells",
                      "%d -9999 heights clamped to 0" % sentinel)

    # ---- detail.png from Map/detail_ms30.nut (NTXR)
    detail_png = None
    try:
        nut = open(os.path.join(PACK, "Map", "detail_%s.nut" % name), "rb").read()
        _h, detail_png = load_texture(nut, "Map/detail_%s.nut" % name)
    except Exception as e:
        manifest_skip("Map/detail_%s.nut" % name, str(e))

    # ---- terrain.glb: the engine's real ground texturing (renderer/
    # fhm_location.cpp finish_load_location + add_patch, lines 110-157/361-421).
    # Chunk 8 = per-patch tex offset table (tc_idx = patches[idx] *
    # quad_frags^2), chunk 9 = tex_indices_data: per quad two bytes
    # [tile_idx, texture_idx]. Each 1024 m quad maps ONE atlas tile of the
    # land NTXR texture (texture list order = engine read_ntxr: NTXR chunks
    # with a valid decode / hash > 1e9, in chunk order).
    # Tile rect (add_patch): line_count = tex_w // (tile_size + tile_border);
    # x0 = border + (tile_size + 2*border)*tx; normalized by tex size; the
    # full tile rect maps across the quad's 8x8 cells (9x9 verts per quad,
    # duplicated at quad boundaries — UVs are discontinuous across quads,
    # exactly like the engine's per-patch vertex blocks).
    f = open(fhm_path, "rb")
    tex_patches = np.frombuffer(
        read_range(f, chunks[8][1], chunks[8][2]), dtype=np.uint8)
    tex_indices = np.frombuffer(
        read_range(f, chunks[9][1], chunks[9][2]), dtype=np.uint8)
    f.close()
    assert chunks[8][2] == LOCATION_SIZE * LOCATION_SIZE, \
        "chunk8 size mismatch: %d" % chunks[8][2]

    # land textures in engine read_ntxr order (only hashes > 1e9 are pushed)
    fhm_file = open(fhm_path, "rb")
    land_tex = []          # [(hash, width, height, PIL image)]
    for t, off, size in chunks:
        if t != "NTXR" or size < 256:
            continue
        data = read_range(fhm_file, off, size)
        try:
            h, png = load_texture(data, "land NTXR@%d" % off)
        except Exception as e:
            manifest_skip("land NTXR@%d of %s" % (off, name), str(e))
            continue
        if h is not None and h > 1000000000:
            im = Image.open(io.BytesIO(png)).convert("RGBA")
            land_tex.append((int(h), im.size[0], im.size[1], im))
    fhm_file.close()

    tile_size, tile_border = TILE_SIZE, TILE_BORDER
    log("land textures: %d (tile %d + border %d, patches %d, tex_indices %d)"
        % (len(land_tex), tile_size, tile_border, len(tex_patches),
           len(tex_indices)))

    def tile_rect(tex_idx, tile_idx):
        """Engine add_patch tc rect for (texture, tile) — normalized."""
        th, tw = land_tex[tex_idx][2], land_tex[tex_idx][1]
        line_count = tw // (tile_size + tile_border)
        ty = line_count > 0 and tile_idx // line_count or 0
        tx = tile_idx - ty * line_count
        x0 = tile_border + (tile_size + tile_border * 2) * tx
        y0 = tile_border + (tile_size + tile_border * 2) * ty
        return (x0 / tw, y0 / th, (x0 + tile_size) / tw,
                (y0 + tile_size) / th)

    # per-quad vertex blocks grouped by land texture (engine groups)
    groups = {}             # tex_idx -> [quad records]
    for pz in range(LOCATION_SIZE):
        for px in range(LOCATION_SIZE):
            tc_base = int(tex_patches[pz * LOCATION_SIZE + px]) \
                * QUAD_FRAGS * QUAD_FRAGS
            for qy in range(QUAD_FRAGS):
                for qx in range(QUAD_FRAGS):
                    tc_idx = tc_base + qy * QUAD_FRAGS + qx
                    tex_idx = int(tex_indices[tc_idx * 2 + 1])
                    tile_idx = int(tex_indices[tc_idx * 2])
                    if tex_idx >= len(land_tex):
                        raise RuntimeError("bad texture idx %d" % tex_idx)
                    gq = pz * QUAD_FRAGS + qy
                    gp = px * QUAD_FRAGS + qx
                    groups.setdefault(tex_idx, []).append((gq, gp, tile_idx))

    # full-res heights grid (reuse the engine patch layout above)
    gxs, gzs = np.meshgrid(np.arange(1025), np.arange(1025))

    glb = GlbBuilder()
    prims, mat_of = [], {}
    vcount = icount = 0
    # primitives are chunked so each stays under 65536 verts → uint16
    # indices (engine groups per texture; chunks only split index ranges)
    CHUNK_QUADS = 65535 // ((SUBQUADS_PER_QUAD + 1) ** 2)
    for tex_idx, quads in sorted(groups.items()):
        pos_l, uv_l, tri_l = [], [], []
        def flush():
            nonlocal vcount, icount
            if not pos_l:
                return
            if tex_idx not in mat_of:
                buf = io.BytesIO()
                land_tex[tex_idx][3].save(buf, format="WEBP", quality=65,
                                          method=4)
                mat_of[tex_idx] = glb.add_material(buf.getvalue(),
                                                   mime="image/webp")
            prims.append(glb.primitive(
                np.array(pos_l, dtype=np.float32),
                np.array(tri_l, dtype=np.uint32).reshape(-1, 3),
                uvs=np.array(uv_l, dtype=np.float32),
                material=mat_of[tex_idx]))
            vcount += len(pos_l)
            icount += len(tri_l) * 6
            del pos_l[:], uv_l[:], tri_l[:]
        for qn, (gq, gp, tile_idx) in enumerate(quads):
            if qn and qn % CHUNK_QUADS == 0:
                flush()
            u0, v0, u1, v1 = tile_rect(tex_idx, tile_idx)
            voff = len(pos_l)
            for hy in range(SUBQUADS_PER_QUAD + 1):
                for hx in range(SUBQUADS_PER_QUAD + 1):
                    gxg, gzg = gp * SUBQUADS_PER_QUAD + hx, \
                        gq * SUBQUADS_PER_QUAD + hy
                    pos_l.append((gxg * (QUAD_SIZE / SUBQUADS_PER_QUAD)
                                        - WORLD_SIZE / 2,
                                  float(grid[gzg, gxg]),
                                  gzg * (QUAD_SIZE / SUBQUADS_PER_QUAD)
                                        - WORLD_SIZE / 2))
                    uv_l.append((u0 + (u1 - u0) * hx / SUBQUADS_PER_QUAD,
                                 v0 + (v1 - v0) * hy / SUBQUADS_PER_QUAD))
            w = SUBQUADS_PER_QUAD + 1
            for cyy in range(SUBQUADS_PER_QUAD):
                for cxx in range(SUBQUADS_PER_QUAD):
                    i = voff + cxx + cyy * w
                    tri_l.append((i, i + w, i + 1, i + 1, i + w, i + w + 1))
        flush()
    glb.add_mesh("terrain", prims)
    # normals are computed at load time (computeVertexNormals) — they are
    # not engine data and would add ~16 MB to the glb
    out_terrain = os.path.join(map_dir, "terrain.glb")
    glb.save(out_terrain)
    manifest_file(out_terrain,
                  "Map/%s.fhm heightmap + chunks 8/9 tex_indices + land NTXR "
                  "atlases (engine fhm_location.cpp add_patch)" % name)
    log("terrain: %d verts, %d tris, %d quads over %d land textures "
        "(engine per-quad atlas tiles)"
        % (vcount, icount // 3, sum(len(q) for q in groups.values()),
           len(groups)))

    # ---- terrain_tiles.json: the engine tex_indices mapping, exported for
    # verification (heightfield.json keeps its original fields intact)
    out_tiles = os.path.join(map_dir, "terrain_tiles.json")
    with open(out_tiles, "w") as ft:
        json.dump({
            "location_size": LOCATION_SIZE,
            "quad_size": QUAD_SIZE,
            "quad_frags": QUAD_FRAGS,
            "subquads_per_quad": SUBQUADS_PER_QUAD,
            "tile_size": tile_size,
            "tile_border": tile_border,
            "textures": [{"index": i, "hash": land_tex[i][0],
                          "width": land_tex[i][1], "height": land_tex[i][2]}
                         for i in range(len(land_tex))],
            "patches": [int(v) for v in tex_patches],
            "tex_indices": [int(v) for v in tex_indices],
        }, ft, indent=1)
    manifest_file(out_tiles, "Map/%s.fhm chunks 8/9" % name)
    log("terrain_tiles.json: %d textures, patches table %d bytes, "
        "tex_indices %d bytes" % (len(land_tex), tex_patches.nbytes,
                                  tex_indices.nbytes))

    if detail_png is not None:
        out_png = os.path.join(map_dir, "detail.png")
        with open(out_png, "wb") as f:
            f.write(detail_png)
        manifest_file(out_png, "Map/detail_%s.nut" % name)

    convert_sky(name, map_dir)

    convert_objects(name, map_dir, mpt_path, fhm_path)


# ---------------------------------------------------------------- sky

def _nya_quat_euler(pitch, yaw, roll):
    """nya_math::quat(angle_rad pitch, yaw, roll) — quaternion.cpp:103."""
    p, y, r = pitch / 2.0, yaw / 2.0, roll / 2.0
    sx, cx = math.sin(p), math.cos(p)
    sy, cy = math.sin(y), math.cos(y)
    sz, cz = math.sin(r), math.cos(r)
    return (
        sx * cy * cz + cx * sy * sz,
        cx * sy * cz - sx * cy * sz,
        cx * cy * sz - sx * sy * cz,
        cx * cy * cz + sx * sy * sz,
    )


def _quat_rotate_vec(q, v):
    """q * v * conj(q) (vector part only)."""
    x, y, z, w = q
    vx, vy, vz = v
    # q * (v, 0)
    ux = w * vx + y * vz - z * vy
    uy = w * vy + z * vx - x * vz
    uz = w * vz + x * vy - y * vx
    uw = -x * vx - y * vy - z * vz
    # (q*v) * conj(q), conj(q) = (-x,-y,-z,w)
    return (
        uw * -x + w * ux + uy * -z - uz * -y,
        uw * -y + w * uy + uz * -x - ux * -z,
        uw * -z + w * uz + ux * -y - uy * -x,
    )


def _dir_py(pitch_deg, yaw_deg):
    """params::memory_reader::read_dir_py — quat(pitch, -yaw, 0) rotating +Z."""
    q = _nya_quat_euler(math.radians(pitch_deg), math.radians(-yaw_deg), 0.0)
    return _quat_rotate_vec(q, (0.0, 0.0, 1.0))


def _parse_mapset_txt(name):
    """mapset_<name>.txt → {'<param path>': float} (params::text_params)."""
    out = {}
    with open(os.path.join(PACK, "Map", "mapset_%s.txt" % name),
              encoding="utf-8", errors="replace") as f:
        for line in f:
            parts = line.split()
            if len(parts) >= 4 and parts[0] == "float":
                try:
                    out[parts[1]] = float(parts[3])
                except ValueError:
                    pass
    return out


def convert_sky(name, map_dir):
    """Sky assets for the runtime:
    - sun.png         — Map/sun.nut billboard texture (sky.cpp sun_mesh::init)
    - cloud_flat.png / cloud_obj.png — Effect/<name>/FlatCloud.nut +
      ObjCloud.nut atlas textures (clouds.cpp effect_clouds)
    - sky.json — sun direction/flare size from mapset (text_params values
      match the binary sky.sun_dir / sky.low.sun_flare_size reads exactly) and
      the sky-dome gradient + fog colors from Map/sph_<name>.sph
      (sky.cpp sph::color_table, byte-swapped per 32-bit word like the
      engine's endianness check does).
    - clouds.json — the REAL cloud field, verbatim from the game:
      cloud placements from Effect/<name>/cloud_<name>.BDD (renderer/
      clouds.cpp read_bdd: hiflat positions + obj cloud positions) and the
      5 puff geometries from Effect/<name>/ObjCloud/Level2_[A-E].BOC
      (level_header {count,height,zero} + level_entry {pos,s size,tc[6],
      zero}), plus the .Cloud.* color/light params from mapset txt.
    sun_dir is exported pointing FROM the scene TO the sun: the engine's
    sun_mesh uses -sky.sun_dir for the billboard, i.e. our value.
    """
    txt = _parse_mapset_txt(name)

    sun_dir = _dir_py(txt[".sky1.sun.lrx"], txt[".sky1.sun.lry"])
    sun_dir = [-c for c in sun_dir]  #negated like sun_mesh::apply_location
    flare_size = txt.get(".sky1.low.suneff.flare_size", 150.0)

    #sph color table (block 0; engine swaps whole 32-bit words on LE hosts)
    sph_path = os.path.join(PACK, "Map", "sph_%s.sph" % name)
    sph = open(sph_path, "rb").read()
    if struct.unpack_from("<f", sph, 0)[0] < 1.0:  #endianness, like sky.cpp
        sph = b"".join(sph[i:i + 4][::-1] for i in range(0, 132, 4))
    def sph_color(i):  #colors start at +16, 4 bytes each (r,g,b,unused)
        return [sph[16 + 4 * i], sph[16 + 4 * i + 1], sph[16 + 4 * i + 2]]
    def mix(c0, c1, k):
        return [round(a + k * (b - a)) for a, b in zip(c0, c1)]
    fog = mix(sph_color(10), sph_color(11), 0.87)  #sph::color_table

    sky_doc = {
        "sun_dir": [round(c, 5) for c in sun_dir],
        "sun_flare_size": flare_size,
        "sun_size": txt.get(".sky1.sun.size", 5.0),
        "colors": {
            "top": sph_color(8),
            "horizon": sph_color(9),
            "fog": fog,
        },
    }
    out_json = os.path.join(map_dir, "sky.json")
    with open(out_json, "w") as f:
        json.dump(sky_doc, f, indent=2)
    manifest_file(out_json, "Map/mapset_%s.bin(+txt) sun params + Map/sph_%s.sph colors"
                  % (name, name))
    log("sky: sun_dir %s flare_size %s top %s horizon %s fog %s"
        % (sky_doc["sun_dir"], flare_size,
           sky_doc["colors"]["top"], sky_doc["colors"]["horizon"], fog))

    for label, rel in [("sun", "Map/sun.nut"),
                       ("cloud_flat", "Effect/%s/FlatCloud.nut" % name),
                       ("cloud_obj", "Effect/%s/ObjCloud.nut" % name)]:
        try:
            _h, png = load_texture(open(os.path.join(PACK, rel), "rb").read(), rel)
            out = os.path.join(map_dir, label + ".png")
            with open(out, "wb") as f:
                f.write(png)
            manifest_file(out, rel)
        except Exception as e:
            manifest_skip(rel, str(e))

    convert_clouds(name, map_dir, txt)


def convert_clouds(name, map_dir, txt):
    """Real cloud field from cloud_<name>.BDD + ObjCloud/Level2_[A-E].BOC,
    ported 1:1 from renderer/clouds.cpp (read_bdd + effect_clouds::load).
    Layouts (all little-endian, verified against the pack bytes):
      BDD header 156 B: sign[4] u, then counts at +16 hiflat, +28 type2,
      +40 type3, +56 type4, +68 obj; data at +156: hiflat {2f}, type2-4
      {2f}, obj {int, 2f}.
      BOC: level_header {u count, f height, u zero}, then count ×
      level_entry {3f pos, f size, 6f tc, u zero} (44 B each).
    """
    bdd_path = os.path.join(PACK, "Effect", name, "cloud_%s.BDD" % name)
    d = open(bdd_path, "rb").read()
    if d[:4] != b"BDD ":
        manifest_skip(bdd_path, "bad sign %r" % d[:4])
        return
    u = lambda o: struct.unpack_from("<I", d, o)[0]
    f = lambda o: struct.unpack_from("<f", d, o)[0]
    n_hiflat, n_t2, n_t3, n_t4, n_obj = u(16), u(28), u(40), u(56), u(68)

    off = 156
    hiflat = [[f(o), f(o + 4)] for o in
              range(off, off + 8 * n_hiflat, 8)]
    off += 8 * n_hiflat
    off += 8 * (n_t2 + n_t3 + n_t4)  #type2-4 pos lists — engine ToDo, unused
    obj = []
    for o in range(off, off + 12 * n_obj, 12):
        idx, x, z = struct.unpack_from("<i2f", d, o)
        obj.append([round(x, 2), round(z, 2)])  #level = engine picks i%5
    assert off + 12 * n_obj == len(d)

    levels = []
    for ch in "ABCDE":
        boc = open(os.path.join(PACK, "Effect", name, "ObjCloud",
                                "Level2_%s.BOC" % ch), "rb").read()
        cnt, height = struct.unpack_from("<IfI", boc, 0)[:2]
        entries = []
        for i in range(cnt):
            o = 12 + 44 * i
            pos = struct.unpack_from("<3f", boc, o)
            size = struct.unpack_from("<f", boc, o + 12)[0]
            tc = struct.unpack_from("<6f", boc, o + 16)
            entries.append({
                "pos": [round(v, 3) for v in pos],
                "size": round(size, 2),
                "tc": [round(v, 4) for v in tc],
            })
        levels.append({"height": round(height, 2), "entries": entries})

    def col(path):
        return [txt.get(path + c, 0.0) for c in (".R", ".G", ".B")]

    cloud_params = {
        "altitudes": {
            "hiflat": txt.get(".Cloud.Altitude.HiFlat", 15000.0),
            "obj": txt.get(".Cloud.Altitude.OBJ", 1500.0),
        },
        #height-gradient bounds for the obj-cloud ambient blend (clouds.nsh
        #uniform "obj upper lower"); mapset stores these ×10 vs the puff
        #entry y range, so the runtime divides by 10 (see scene.js)
        "obj_gradient": [txt.get(".Cloud.A.Ambient.OBJ_Upper", 2100.0),
                         txt.get(".Cloud.A.Ambient.OBJ_Lower", 800.0)],
        "ambient_upper": col(".Cloud.Ambient.UpperColor"),
        "ambient_lower": col(".Cloud.Ambient.LowerColor"),
        "ambient_power": txt.get(".Cloud.Ambient.Power", 0.6),
        "intensity": txt.get(".Cloud.SkySphere.intensity", 1.3),
        "diffuse_color": col(".Cloud.Diffuse.Color"),
        "diffuse_power": txt.get(".Cloud.Diffuse.Power", 0.55),
        "diffuse_min": txt.get(".Cloud.Diffuse.Min", 0.82),
        "fade_near": txt.get(".Cloud.FarFade.Near", 15000.0),
        "fade_far": txt.get(".Cloud.FarFade.Far", 20000.0),
        "hiflat_alpha": txt.get(".Cloud.HiFlatAlpha", 114.0),
    }
    out = os.path.join(map_dir, "clouds.json")
    with open(out, "w") as fp:
        json.dump({"hiflat": hiflat, "obj": obj, "levels": levels,
                   "params": cloud_params}, fp)
    manifest_file(out, "Effect/%s/cloud_%s.BDD + ObjCloud/Level2_[A-E].BOC + mapset .Cloud.*"
                  % (name, name))
    log("clouds: %d hiflat + %d obj (5 puff geometries, %d entries total)"
        % (len(hiflat), len(obj), sum(len(l["entries"]) for l in levels)))


def convert_objects(name, map_dir, mpt_path, fhm_path):
    """Static map objects from the mptx chunks of Map/<name>_mpt.fhm.

    Layout calibrated against renderer/fhm_location.cpp::read_mptx and
    phys/physics.cpp:117-145 (which reads instances_count at +128, skips 16,
    then instance_count x {vec3 pos, float yaw} starting at +148):
      +40 tex0 hash, +60 tex1 hash, +120 vert_count, +124 vert_format,
      +128 instances_count, +148 instances, then SoA vertex streams:
      pos[] (3f), tc[] (2f), normal[] (3f), then per-instance color data.
    Vertices are an unindexed triangle soup (drawn as triangle list).

    Output strategy: materials are shared per texture hash (merged draw
    units), geometry is stored once per mptx chunk and instantiated with
    glTF nodes (translation + yaw rotation) instead of duplicating vertex
    data per instance -- otherwise the file balloons to ~80 MB.
    """
    registry = build_png_registry_from_ntxr(fhm_path)
    log("map texture registry: %d NTXR hashes" % len(registry))

    chunks = fhm_chunks(mpt_path)
    glb = GlbBuilder()
    stats = []

    mat_cache = {}

    def get_material(tex0):
        key = tex0 if tex0 else "gray"
        if key in mat_cache:
            return mat_cache[key]
        png = registry.get(tex0) if tex0 else None
        if png is None and tex0:
            manifest_skip("objects texture hash %d" % tex0,
                          "not resolved in NTXR registry; gray material")
        mat = glb.add_material(png, gray=png is None)
        mat_cache[key] = mat
        return mat

    inst_total = 0
    with open(mpt_path, "rb") as f:
        for ci, (t, off, size) in enumerate(chunks):
            if t != "mptx":
                continue
            b = read_range(f, off, size)
            if b[:4] != b"mptx":
                continue
            vert_count, vert_format, inst_count = struct.unpack_from("<III", b, 120)
            if vert_count == 0 or inst_count == 0:
                continue
            tex0 = struct.unpack_from("<I", b, 40)[0]
            p = 148
            insts = []
            for _ in range(inst_count):
                insts.append(struct.unpack_from("<3ff", b, p))
                p += 16
            pos_arr = np.frombuffer(b, dtype=np.float32, count=vert_count * 3,
                                    offset=p).reshape(vert_count, 3).copy()
            p += vert_count * 12
            tc_arr = np.frombuffer(b, dtype=np.float32, count=vert_count * 2,
                                  offset=p).reshape(vert_count, 2).copy()
            p += vert_count * 8
            nrm_arr = np.frombuffer(b, dtype=np.float32, count=vert_count * 3,
                                    offset=p).reshape(vert_count, 3).copy()
            p += vert_count * 12
            bpp = ((len(b) - p) // (vert_count * inst_count)
                   if vert_count * inst_count else 0)
            stats.append((ci, vert_count, inst_count, tex0, bpp))

            mat = get_material(tex0)
            tri = np.arange(vert_count, dtype=np.uint32)
            glb.add_mesh("obj_%03d" % ci, [glb.primitive(
                pos_arr, tri, normals=nrm_arr, uvs=tc_arr, material=mat)],
                own_node=False)
            mesh_idx = len(glb.json["meshes"]) - 1
            for (x, y, z, yaw) in insts:
                glb.json["nodes"].append({
                    "mesh": mesh_idx,
                    "translation": [x, y, z],
                    "rotation": [0.0, np.sin(yaw * 0.5), 0.0, np.cos(yaw * 0.5)],
                })
                glb.json["scenes"][0]["nodes"].append(
                    len(glb.json["nodes"]) - 1)
            inst_total += inst_count

    out = os.path.join(map_dir, "objects.glb")
    glb.save(out)
    manifest_file(out, "Map/%s_mpt.fhm (mptx chunks)" % name)
    log("objects: %d mptx chunks, %d instances, %d unique verts, %d materials"
        % (len(stats), inst_total, sum(s[1] for s in stats),
           len(mat_cache)))
    if any(s[4] for s in stats):
        manifest_skip("mptx per-instance vertex colors",
                      "per-instance RGBA color tables (bpp 4/8/12) not baked "
                      "into the merged output")


# ---------------------------------------------------------------- fx atlases

def convert_fx():
    """Effect atlases + frame layout for the runtime fx module.

    Sources are the two NTXR textures the engine's particle renderers load:
      Effect/Effect.nut       (renderer/particles.cpp   particles_render::init)
      Effect/EffectTrinity.nut (renderer/missile_trail.cpp missile_trails_render::init)

    The frame layout in fx.json is derived from the engine's own tc-index math
    (all rectangles verified against the code, not guessed):
      particles.cpp explosion::draw:
        fire rgb     tc(0, 0,   128,128), frame = (0,0)+128*(idx%16, idx/16),
                     idx = (16*2+1)*min(t/2,1)  → 33 frames over 16x2 grid
        shrapnel rgb tc(0, 512, 128,128), same 16x2 grid of 33 frames
        fire alpha   tc(0, 1920, 128,128) + 128*ti, ti ∈ 0..4  → 5 frames
        shrap A0     tc(1920, 768, 64, 256) + 64*ti, ti ∈ 0..1 → 2 frames
        shrap A1     tc(1664, 768, 128,256) + 128*ti, ti ∈ 0..1 → 2 frames
      missile_trail.cpp missile_trails_render::init (EffectTrinity, .r=trail
        alpha, .a=smoke alpha):
        trail ribbon uv: x = v*0.125+0.375  ∈ [0.25,0.5],
                         y = frac(len*0.5)*0.95+0.025 (scroll)
        smoke puff uv: x = 0.5*(cx+1)*0.25 + f, y = 0.5*(cy+1)*0.25+0.75,
                       f = 0.25*(rand%3) → 3 cells of 0.25 x 0.25 in the
                       bottom strip, columns 0..2
    """
    fx_dir = os.path.join(OUT_ROOT, "fx")
    os.makedirs(fx_dir, exist_ok=True)

    images = {}
    for key, rel in (("effect", "Effect/Effect.nut"),
                      ("effect_trinity", "Effect/EffectTrinity.nut")):
        _h, png = load_texture(open(os.path.join(PACK, rel), "rb").read(), rel)
        out = os.path.join(fx_dir, key + ".png")
        with open(out, "wb") as f:
            f.write(png)
        w, h = Image.open(io.BytesIO(png)).size
        images[key] = {"file": "fx/%s.png" % key, "width": w, "height": h}
        manifest_file(out, rel)
        log("%s: %dx%d → %s" % (key, w, h, out))

    EW = images["effect"]["width"]     # 2048 in the pack
    EH = images["effect"]["height"]

    def frames(x, y, fw, fh, count, cols=None):
        """frame rects in atlas pixels — the engine's tc(idx) math:
        idx → column = idx%cols, row = idx/cols (particles.cpp grid layout)."""
        cols = cols or count
        return [{"x": x + fw * (i % cols), "y": y + fh * (i // cols),
                 "w": fw, "h": fh}
                for i in range(count)]

    # 16x2 grid frames: engine computes tc_idx then ctc += ctc.zw*(idx%16,
    # idx/16); idx reaches (16*2+1)=33 at full life → 34 frames (0..33),
    # covering rows 0..2 of the 128px grid (row 2 only at column 1).
    fire_rgb = frames(0, 0, 128, 128, 34, cols=16)
    shrap_rgb = frames(0, 512, 128, 128, 34, cols=16)
    fire_alpha = frames(0, 1920, 128, 128, 5)
    shrap_alpha0 = frames(1920, 768, 64, 256, 2)
    shrap_alpha1 = frames(1664, 768, 128, 256, 2)

    # layout self-check against the engine tc math (all rects inside the atlas)
    for name, fs in (("fire_rgb", fire_rgb), ("shrap_rgb", shrap_rgb),
                     ("fire_alpha", fire_alpha),
                     ("shrap_alpha0", shrap_alpha0),
                     ("shrap_alpha1", shrap_alpha1)):
        for i, r in enumerate(fs):
            assert r["x"] + r["w"] <= EW and r["y"] + r["h"] <= EH, \
                "%s frame %d out of atlas bounds: %s" % (name, i, r)
    # the 33rd grid frame (idx 32) sits at column 0 row 2, idx 33 at column
    # 1 row 2 — both must stay inside the atlas
    assert shrap_rgb[32] == {"x": 0, "y": 768, "w": 128, "h": 128}
    assert shrap_rgb[33] == {"x": 128, "y": 768, "w": 128, "h": 128}

    doc = {
        "source": "renderer/particles.cpp + renderer/missile_trail.cpp "
                  "(Effect/Effect.nut + Effect/EffectTrinity.nut)",
        "images": images,
        "explosion": {
            "life_time": 5.0,
            "frames": {
                "fire_rgb": fire_rgb,
                "shrapnel_rgb": shrap_rgb,
                "fire_alpha": fire_alpha,
                "shrapnel_alpha0": shrap_alpha0,
                "shrapnel_alpha1": shrap_alpha1,
            },
            "params": {
                "shrapnel_counts": [7, 10],        # random(7,10)
                "shrapnel2_counts": [3, 7],        # random(3,7)
                "shrapnel_size": "min(t/2,1)*radius*1.6",
                "shrapnel_offset": [0.0, -0.9],
                "shrapnel_aspect": [0.4, 0.2],     # set0, set1
                "shrapnel_alpha_fade_after": 1.0,  # a -= t-1
                "fire_counts": [5, 7],             # random(5,7)
                "fire_pos": "pos + dir*t*radius*0.25, t=min(t,1)+nt*0.1",
                "fire_size": "radius*t*0.75",
                "fire_hdr": 1.6,                   # hdr_coeff
                "fire_alpha": 0.9,
                "fire_alpha_fade_after": 1.5,      # a -= (t-1.5)*1.6
                "frame_idx": "(16*2+1)*min(t/2,1)",  # 33 frames
            },
        },
        "missile_trail": {
            "max_trail_points": 240,
            "fragment_minimal_len": 1.0,
            "fade_time": 5.0,
            "max_smoke_points": 500,
            "smoke_interval": 5.0,
            "ribbon_width": "min(0.1 + age*0.6, 1.0) * 10 m half-width",
            "ribbon_uv": "x=v*0.125+0.375 (tex .r = alpha), "
                         "y=frac(len*0.5)*0.95+0.025",
            "smoke_uv": "x=0.5*(cx+1)*0.25+f, y=0.5*(cy+1)*0.25+0.75, "
                        "f=0.25*(rand%3) (tex .a = alpha)",
            "smoke_size": "min(0.5 + age*3.0, 5.0)",
            "alpha_fade": "min(8-age,1)*fade",
        },
    }

    out = os.path.join(fx_dir, "fx.json")
    with open(out, "w") as f:
        json.dump(doc, f, indent=2)
    manifest_file(out, "Effect/Effect.nut + Effect/EffectTrinity.nut frame "
                       "layout (particles.cpp / missile_trail.cpp tc math)")
    log("fx.json: %d fire_rgb, %d shrap_rgb, %d fire_alpha, %d+%d shrap_alpha "
        "frames; layout verified vs engine tc math"
        % (len(fire_rgb), len(shrap_rgb), len(fire_alpha),
           len(shrap_alpha0), len(shrap_alpha1)))


# ---------------------------------------------------------------- mission

def convert_mission(name="air_battle"):
    src = os.path.join(PACK, "missions", "example_%s.zip" % name)
    with zipfile.ZipFile(src) as z:
        info = ET.fromstring(z.read("info.xml"))
        objects = ET.fromstring(z.read("objects.xml"))
        script = z.read("script.lua").decode("utf-8")

    mission = objects if objects.tag == "mission" else objects.find("mission")
    player = dict(mission.find("player").attrib)
    units = []
    for o in mission.findall("object"):
        a = dict(o.attrib)
        unit_name = a.get("name")       # e.g. enemy_lead1 / enemy / ally
        if unit_name and unit_name.startswith("enemy"):
            team = "enemy"
        elif unit_name and unit_name.startswith("ally"):
            team = "ally"
        else:
            team = unit_name
        for el in o:                    # <attribute .../> children
            a.update(el.attrib)
        a["type"] = a.pop("id")
        a["team"] = team
        if unit_name:
            a["unit_name"] = unit_name
        for k in ("x", "y", "z", "yaw", "editor_y"):
            if k in a:
                a[k] = float(a[k])
        units.append(a)

    doc = {
        "name": info.attrib.get("name", name),
        "description": (info.findtext("description") or "").strip(),
        "location": mission.attrib.get("location"),
        "player": {k: (float(v) if k in ("x", "y", "z", "yaw", "editor_y") else v)
                   for k, v in player.items()},
        "units": units,
        "script_lua": script,
    }
    os.makedirs(os.path.join(OUT_ROOT, "mission"), exist_ok=True)
    out = os.path.join(OUT_ROOT, "mission", "%s.json" % name)
    with open(out, "w") as f:
        json.dump(doc, f, indent=2)
    manifest_file(out, "missions/example_%s.zip" % name)
    log("output: %s (%d units)" % (out, len(units)))


# ---------------------------------------------------------------- driver

def ensure_astcdec():
    if os.path.exists(ASTCDEC):
        return
    log("building tools/build/astcdec (one-time)...")
    r = subprocess.run(["zsh", os.path.join(HERE, "build_astcdec.sh")],
                       capture_output=True)
    if r.returncode != 0 or not os.path.exists(ASTCDEC):
        print((r.stdout or b"").decode("latin1"), (r.stderr or b"").decode("latin1"))
        raise RuntimeError("astcdec build failed")


def validate_geometry(glb_name, doc, body):
    """Aircraft glb geometry validation (numpy on our own output).

    Aircraft glbs put every primitive over one shared vertex pool, so each
    primitive's POSITION accessor count == total vertex count.
    """
    bvs, accs = doc["bufferViews"], doc["accessors"]
    idx_all, verts_max = [], 0

    for mesh in doc["meshes"]:
        for prim in mesh["primitives"]:
            pa, ia = prim["attributes"]["POSITION"], prim["indices"]
            pacc, iacc = accs[pa], accs[ia]
            pv, iv = bvs[pacc["bufferView"]], bvs[iacc["bufferView"]]
            pos = np.frombuffer(body, dtype=np.float32,
                                count=pacc["count"] * 3,
                                offset=pv["byteOffset"]).reshape(-1, 3)
            ctype = iacc["componentType"]
            dt = {5122: np.int16, 5123: np.uint16, 5125: np.uint32}[ctype]
            idx = np.frombuffer(body, dtype=dt, count=iacc["count"],
                                offset=iv["byteOffset"]).astype(np.int64)
            verts_max = max(verts_max, pacc["count"])
            idx_all.append(idx)

    assert idx_all and verts_max, "no triangle primitives"
    total_verts = verts_max
    idx = np.concatenate(idx_all)
    idx_max = int(idx.max())
    assert idx_max <= total_verts - 1, \
        "index %d out of range (%d verts)" % (idx_max, total_verts)
    assert idx_max > total_verts * 0.5, \
        "indices cluster in first half (max %d of %d verts)" % (idx_max,
                                                                 total_verts)

    # degenerate + NaN/bbox checks per primitive
    degen = ntri = 0
    ext_max, finite = 0.0, True
    for mesh in doc["meshes"]:
        for prim in mesh["primitives"]:
            pa, ia = prim["attributes"]["POSITION"], prim["indices"]
            pacc, iacc = accs[pa], accs[ia]
            pv, iv = bvs[pacc["bufferView"]], bvs[iacc["bufferView"]]
            pos = np.frombuffer(body, dtype=np.float32,
                                count=pacc["count"] * 3,
                                offset=pv["byteOffset"]).reshape(-1, 3)
            finite = finite and bool(np.isfinite(pos).all())
            ext_max = max(ext_max, float(np.abs(pos).max()))
            ctype = iacc["componentType"]
            dt = {5122: np.int16, 5123: np.uint16, 5125: np.uint32}[ctype]
            idx = np.frombuffer(body, dtype=dt, count=iacc["count"],
                                offset=iv["byteOffset"]).astype(np.int64)
            t = idx.reshape(-1, 3)
            p0, p1, p2 = pos[t[:, 0]], pos[t[:, 1]], pos[t[:, 2]]
            d = ((t[:, 0] == t[:, 1]) | (t[:, 1] == t[:, 2]) |
                 (t[:, 0] == t[:, 2]) |
                 (p0 == p1).all(axis=1) | (p1 == p2).all(axis=1) |
                 (p0 == p2).all(axis=1))
            degen += int(d.sum())
            ntri += len(t)
    assert ntri and degen / ntri < 0.01, \
        "degenerate triangles %.2f%%" % (100.0 * degen / max(ntri, 1))
    assert finite, "NaN/inf in positions"
    assert ext_max <= 25.0, "bbox extent %.2f m exceeds +-25 m sanity bound" % ext_max

    return {"verts": total_verts, "tris": ntri, "idx_max": idx_max,
            "degenerate": degen, "bbox_max_abs": ext_max}


def validate_outputs():
    print("\n== validation ==")
    for e in MANIFEST["files"]:
        if not e["file"].endswith(".glb"):
            continue
        p = os.path.join(OUT_ROOT, e["file"])
        try:
            doc, body = glb_selfcheck(p)
            accs = doc["accessors"]
            print("%-30s OK  (%d meshes, %d accessors, %d images)"
                  % (e["file"], len(doc["meshes"]), len(accs),
                     len(doc["images"])))
            if os.path.dirname(e["file"]) == "":      # aircraft glb
                g = validate_geometry(e["file"], doc, body)
                e["validation"] = "ok"
                e["geometry"] = g
                print("%-30s     geometry: %d verts, %d tris, idx_max %d, "
                      "%.2f%% degenerate, bbox +-%.2f m"
                      % ("", g["verts"], g["tris"], g["idx_max"],
                         100.0 * g["degenerate"] / max(g["tris"], 1),
                         g["bbox_max_abs"]))
            else:
                e["validation"] = "ok"
        except Exception as ex:
            print("%-30s FAIL: %s" % (e["file"], ex))
            e["validation"] = "fail: %s" % ex


# ---------------------------------------------------------------- sound (ACB/HCA)
#
# Cue containers: ios/pack/sound/{common,f15,game_common,game}.acb — CRI @UTF
# tables. Parsing mirrors sound/sound.cpp pack::load (600-639) + load_cues
# (110-140: CueNameTable→CueTable→SynthTable→wave_ids, multiple ids = random
# variants) + containers/cpk.cpp cri_utf_table (64-154) and the CPK parsing
# for the embedded AwbFile. HCA decode is a port of sound/file.cpp (255-780,
# itself from GARbro's AudioHCA.cs) — pure deterministic DSP.

SOUND_PACK = os.path.join(PACK, "sound")
SOUND_ROOT = os.path.join(WEB, "public", "assets", "sound")
ACB_NAMES = ["common", "game_common", "game", "f15"]

# 2D (listener-relative, no positional falloff) per the engine: menu/HUD/
# mission-result cues are played on the 2D bus; everything else is 3D.
CUE_2D_PREFIXES = ("SYS_", "HUD_", "MISSION_")

# known music names (demo.cpp:191, 238-240) — the music lives in DATA10.PAC,
# which is absent from this pack; forward-compat only at runtime.
MUSIC_NAMES = ["BGM_menu", "BGM_ms10_08", "BGM_ms06", "BGM_ms08x",
               "BGM_ms11a", "BGM_ms11b", "BGM_ms12_02"]


class UtfTable:
    """cri_utf_table port (containers/cpk.cpp:64-154). Columns keep values as
    (kind, payload) tuples with kind 'u'/'f'/'s'/'d'."""

    def __init__(self, data):
        if data[:4] != b"@UTF":
            raise ValueError("not an @UTF table")
        p = 4
        self.table_size = struct.unpack_from(">I", data, p)[0]; p += 4
        hoff = p
        rows_off, strings_off, data_off, name_off = \
            struct.unpack_from(">IIII", data, p)
        ncols, rowlen = struct.unpack_from(">HH", data, p + 16)
        self.num_rows = struct.unpack_from(">I", data, p + 20)[0]
        p += 24
        rows_off += hoff
        strings_off += hoff
        data_off += hoff
        self.name = self._cstr(data, strings_off + name_off)
        self.columns = []      # [name, type, storage, values]

        def read_value(t, p):
            if t in (0, 1):
                return p + 1, ("u", data[p])
            if t in (2, 3):
                return p + 2, ("u", struct.unpack_from(">H", data, p)[0])
            if t in (4, 5):
                return p + 4, ("u", struct.unpack_from(">I", data, p)[0])
            if t in (6, 7):
                return p + 8, ("u", struct.unpack_from(">I", data, p + 4)[0])
            if t == 8:
                return p + 4, ("f", struct.unpack_from(">f", data, p)[0])
            if t == 0xA:
                off = struct.unpack_from(">I", data, p)[0] + strings_off
                return p + 4, ("s", self._cstr(data, off))
            if t == 0xB:
                off = struct.unpack_from(">I", data, p)[0]
                sz = struct.unpack_from(">I", data, p + 4)[0]
                return p + 8, ("d", data[data_off + off:data_off + off + sz])
            raise ValueError("bad @UTF type %d" % t)

        for i in range(ncols):
            flags = data[p]; p += 1
            if flags == 0:
                p += 3
                flags = data[p]; p += 1
            noff = struct.unpack_from(">I", data, p)[0] + strings_off
            p += 4
            cname = self._cstr(data, noff)
            storage = flags & 0xF0
            typ = flags & 0x0F
            if storage == 0x30:          # constant
                p, v = read_value(typ, p)
                vals = [v] * self.num_rows
            else:
                vals = [None] * self.num_rows
            self.columns.append([cname, typ, storage, vals])
        for j in range(self.num_rows):
            p = rows_off + j * rowlen
            for c in self.columns:
                if c[2] != 0x50:          # per-row storage
                    continue
                p, v = read_value(c[1], p)
                c[3][j] = v

    @staticmethod
    def _cstr(data, off):
        e = data.index(b"\x00", off)
        return data[off:e].decode("latin1")

    def col(self, name):
        for c in self.columns:
            if c[0] == name:
                return c[3]
        raise KeyError("no column %r in %s" % (name, self.name))

    def value(self, name, row=0):
        return self.col(name)[row]


def cpk_entries(cpk_bytes):
    """CPK header + itoc DataL/DataH → [(id, offset, size)] (cpk.cpp:233-311).
    The embedded AwbFile CPK header fields are little-endian (native reads,
    not swapped) — the engine reads them as-is on LE hosts."""

    class _R:
        def __init__(self, d): self.d, self.p = d, 0
        def u32(self):
            v = struct.unpack_from("<I", self.d, self.p)[0]; self.p += 4
            return v
        def u16(self):
            v = struct.unpack_from("<H", self.d, self.p)[0]; self.p += 2
            return v

    if cpk_bytes[:4] != b"CPK ":
        raise ValueError("not a CPK blob")
    r = _R(cpk_bytes)
    r.p = 4
    r.u32()                       # unknown_ff (0x000000FF here)
    table_size = r.u32()
    r.u32()                        # zero
    table = UtfTable(cpk_bytes[16:16 + table_size])
    content_offset = table.value("ContentOffset")[1]
    align = table.value("Align")[1]
    itoc_offset = table.value("ItocOffset")[1]
    itoc_size = table.value("ItocSize")[1]
    itoc = UtfTable(cpk_bytes[itoc_offset + 16:itoc_offset + itoc_size])
    entries = []
    for dname in ("DataL", "DataH"):
        d = itoc.value(dname)[1]
        sub = UtfTable(d)
        ids = sub.col("ID")
        sizes = sub.col("FileSize")
        for i in range(sub.num_rows):
            entries.append([ids[i][1], 0, sizes[i][1]])
    entries.sort(key=lambda e: e[0])
    offset = content_offset
    for e in entries:
        e[1] = offset
        offset += e[2]
        if align and (e[2] % align):
            offset += align - (e[2] % align)
    return entries


def load_cues(top):
    """sound.cpp:110-140 load_cues port → {cue_name: [wave_ids...]}.
    The C++ pairs names and refs OFFSET: slot i gets wave_ids from
    CueTable ROW i, while the name is written to the slot pointed to by
    CueNameTable's CueIndex (cues[ct_ci[i]].name = cn[i] + cues[i].wave_ids
    = refs(i)) — a name lands on the refs of ROW ct_ci[i], NOT row i.
    With a non-identity CueIndex this matters (wrong cue→waveform pairing)."""
    cnt = UtfTable(top.value("CueNameTable")[1])
    cn = cnt.col("CueName")
    ci = cnt.col("CueIndex")
    ct = UtfTable(top.value("CueTable")[1])
    ct_id = ct.col("CueId")
    ct_ri = ct.col("ReferenceIndex")
    st = UtfTable(top.value("SynthTable")[1])
    st_r = st.col("ReferenceItems")

    def load_refs(idx, col, ids):
        # sound.cpp:92-106 — (type, index) u16 BE pairs; type 2 = recurse,
        # type 1 = wave id
        d = col[idx][1]
        n = len(d) // 4
        for i in range(n):
            t, ind = struct.unpack_from(">HH", d, i * 4)
            if t == 2:
                load_refs(ind, col, ids)
            elif t == 1:
                ids.append(ind)

    #slots by CueTable row: wave_ids from that row's ReferenceItems
    n = len(ct_id)
    slots = []
    for i in range(n):
        wave_ids = []
        load_refs(ct_ri[i][1], st_r, wave_ids)
        slots.append(wave_ids)

    #name from CueNameTable row j lands on slot ci[j]
    cues = {}
    for j in range(n):
        slot = ci[j][1]
        if slot is not None and slot < n:
            cues[cn[j][1]] = slots[slot]
    return cues


# ---- HCA decoder (sound/file.cpp:255-780, GARbro AudioHCA.cs port) ----------

class _BitStream:
    """hsa_bit_stream (file.cpp:14-62)."""

    def __init__(self, data):
        self.data, self.size = data, len(data)
        self.pos = 0
        self.bits = 0
        self.cached = 0

    def get_bits(self, count):
        while self.cached < count:
            if self.pos >= self.size:
                return -1
            b = self.data[self.pos]
            self.pos += 1
            self.bits = (self.bits << 8) | b
            self.cached += 8
        mask = (1 << count) - 1
        self.cached -= count
        return (self.bits >> self.cached) & mask

    def seek(self, offset):
        if offset > 0 and offset <= self.cached:
            self.cached -= offset
            return
        position = max(self.pos * 8 - self.cached + offset, 0)
        self.cached = 0
        self.pos = position // 8
        bp = position & 7
        if bp:
            self.get_bits(bp)


_HCA_SCALE_INDEX = [
    0x0E, 0x0E, 0x0E, 0x0E, 0x0E, 0x0E, 0x0D, 0x0D,
    0x0D, 0x0D, 0x0D, 0x0D, 0x0C, 0x0C, 0x0C, 0x0C,
    0x0C, 0x0C, 0x0B, 0x0B, 0x0B, 0x0B, 0x0B, 0x0B,
    0x0A, 0x0A, 0x0A, 0x0A, 0x0A, 0x0A, 0x0A, 0x09,
    0x09, 0x09, 0x09, 0x09, 0x09, 0x08, 0x08, 0x08,
    0x08, 0x08, 0x08, 0x07, 0x06, 0x06, 0x05, 0x04,
    0x04, 0x04, 0x03, 0x03, 0x03, 0x02, 0x02, 0x02,
    0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]

_HCA_VALUE_TABLE = [
    1.588383e-7, 2.116414e-7, 2.819978e-7, 3.757431e-7, 5.006523e-7, 6.670855e-7, 8.888464e-7, 1.184328e-6,
    1.578037e-6, 2.102628e-6, 2.80161e-6, 3.732956e-6, 4.973912e-6, 6.627403e-6, 8.830567e-6, 1.176613e-5,
    1.567758e-5, 2.088932e-5, 2.783361e-5, 3.708641e-5, 4.941514e-5, 6.584233e-5, 8.773047e-5, 0.0001168949,
    0.0001557546, 0.0002075325, 0.0002765231, 0.0003684484, 0.0004909326, 0.0006541346, 0.0008715902, 0.001161335,
    0.001547401, 0.002061807, 0.002747219, 0.003660484, 0.004877347, 0.006498737, 0.008659128, 0.0115377,
    0.01537321, 0.02048377, 0.02729324, 0.0363664, 0.04845578, 0.06456406, 0.08602725, 0.1146255,
    0.1527307, 0.2035034, 0.2711546, 0.3612952, 0.4814015, 0.641435, 0.8546689, 1.138789,
    1.517359, 2.021779, 2.693884, 3.589418, 4.782658, 6.372569, 8.491017, 11.31371,
]

_HCA_SCALE_TABLE = [
    0, 2.0 / 3, 2.0 / 5, 2.0 / 7, 2.0 / 9, 2.0 / 11, 2.0 / 13, 2.0 / 15,
    2.0 / 31, 2.0 / 63, 2.0 / 127, 2.0 / 255, 2.0 / 511, 2.0 / 1023, 2.0 / 2047, 2.0 / 4095,
]

_HCA_T1 = [0, 2, 3, 3, 4, 4, 4, 4, 5, 6, 7, 8, 9, 10, 11, 12]

_HCA_T2 = [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    1, 1, 2, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    2, 2, 2, 2, 2, 2, 3, 3, 0, 0, 0, 0, 0, 0, 0, 0,
    2, 2, 3, 3, 3, 3, 3, 3, 0, 0, 0, 0, 0, 0, 0, 0,
    3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4,
    3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4,
    3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4,
    3, 3, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4,
]

_HCA_T3 = [
    0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 1, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 1, 1, -1, -1, 2, -2, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 1, -1, 2, -2, 3, -3, 0, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 1, 1, -1, -1, 2, 2, -2, -2, 3, 3, -3, -3, 4, -4,
    0, 0, 1, 1, -1, -1, 2, 2, -2, -2, 3, -3, 4, -4, 5, -5,
    0, 0, 1, 1, -1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6,
    0, 0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7,
]


def _hca_matrix():
    """decode5's 7×64 'table' and 'table2' (file.cpp:561-707) and table3
    (:744-763). 'table2' is a VERBATIM transcription — its sign patterns have
    per-row periods (16/16/16/32/64/64/64) that must NOT be compressed as
    short repeating lists (that inversion was the 'all noise' bug)."""
    t1 = [
        [0.08166019] * 64,
        [0.9807853, 0.8314696] * 32,
        [0.9951847, 0.9569404, 0.8819213, 0.7730104] * 16,
        [0.9987954, 0.9891765, 0.9700313, 0.9415441, 0.9039893, 0.8577286, 0.8032075, 0.7409511] * 8,
        [0.9996988, 0.9972904, 0.9924796, 0.9852777, 0.9757021, 0.9637761, 0.9495282, 0.9329928,
         0.9142098, 0.8932243, 0.870087, 0.8448536, 0.8175848, 0.7883464, 0.7572088, 0.7242471] * 4,
        [0.9999247, 0.9993224, 0.9981181, 0.9963126, 0.993907, 0.9909027, 0.9873014, 0.9831055,
         0.9783174, 0.97294, 0.9669765, 0.9604305, 0.953306, 0.9456073, 0.937339, 0.9285061,
         0.9191139, 0.909168, 0.8986745, 0.8876396, 0.8760701, 0.8639728, 0.8513552, 0.8382247,
         0.8245893, 0.8104572, 0.7958369, 0.7807372, 0.7651672, 0.7491364, 0.7326543, 0.7157308] * 2,
        [0.9999812, 0.9998306, 0.9995294, 0.9990777, 0.9984756, 0.997723, 0.9968203, 0.9957674,
         0.9945646, 0.9932119, 0.9917098, 0.9900582, 0.9882576, 0.9863081, 0.9842101, 0.9819639,
         0.9795698, 0.9770281, 0.9743394, 0.9715039, 0.9685221, 0.9653944, 0.9621214, 0.9587035,
         0.9551412, 0.951435, 0.9475856, 0.9435934, 0.9394592, 0.9351835, 0.9307669, 0.9262102,
         0.921514, 0.9166791, 0.911706, 0.9065957, 0.9013488, 0.8959662, 0.8904487, 0.8847971,
         0.8790122, 0.873095, 0.8670462, 0.860867, 0.854558, 0.8481203, 0.841555, 0.8348629,
         0.8280451, 0.8211025, 0.8140363, 0.8068476, 0.7995372, 0.7921066, 0.7845566, 0.7768885,
         0.7691033, 0.7612024, 0.7531868, 0.7450578, 0.7368166, 0.7284644, 0.7200025, 0.7114322],
    ]
    t2 = [
        [-0.03382476,  0.03382476,  0.03382476, -0.03382476,  0.03382476, -0.03382476, -0.03382476,  0.03382476,  0.03382476, -0.03382476, -0.03382476,  0.03382476, -0.03382476,  0.03382476,  0.03382476, -0.03382476,  0.03382476, -0.03382476, -0.03382476,  0.03382476, -0.03382476,  0.03382476,  0.03382476, -0.03382476, -0.03382476,  0.03382476,  0.03382476, -0.03382476,  0.03382476, -0.03382476, -0.03382476,  0.03382476,  0.03382476, -0.03382476, -0.03382476,  0.03382476, -0.03382476,  0.03382476,  0.03382476, -0.03382476, -0.03382476,  0.03382476,  0.03382476, -0.03382476,  0.03382476, -0.03382476, -0.03382476,  0.03382476, -0.03382476,  0.03382476,  0.03382476, -0.03382476,  0.03382476, -0.03382476, -0.03382476,  0.03382476,  0.03382476, -0.03382476, -0.03382476,  0.03382476, -0.03382476,  0.03382476,  0.03382476, -0.03382476],
        [-0.1950903, -0.5555702,  0.1950903,  0.5555702,  0.1950903,  0.5555702, -0.1950903, -0.5555702,  0.1950903,  0.5555702, -0.1950903, -0.5555702, -0.1950903, -0.5555702,  0.1950903,  0.5555702,  0.1950903,  0.5555702, -0.1950903, -0.5555702, -0.1950903, -0.5555702,  0.1950903,  0.5555702, -0.1950903, -0.5555702,  0.1950903,  0.5555702,  0.1950903,  0.5555702, -0.1950903, -0.5555702,  0.1950903,  0.5555702, -0.1950903, -0.5555702, -0.1950903, -0.5555702,  0.1950903,  0.5555702, -0.1950903, -0.5555702,  0.1950903,  0.5555702,  0.1950903,  0.5555702, -0.1950903, -0.5555702, -0.1950903, -0.5555702,  0.1950903,  0.5555702,  0.1950903,  0.5555702, -0.1950903, -0.5555702,  0.1950903,  0.5555702, -0.1950903, -0.5555702, -0.1950903, -0.5555702,  0.1950903,  0.5555702],
        [-0.09801714, -0.2902847, -0.4713967, -0.6343933,  0.09801714,  0.2902847,  0.4713967,  0.6343933,  0.09801714,  0.2902847,  0.4713967,  0.6343933, -0.09801714, -0.2902847, -0.4713967, -0.6343933,  0.09801714,  0.2902847,  0.4713967,  0.6343933, -0.09801714, -0.2902847, -0.4713967, -0.6343933, -0.09801714, -0.2902847, -0.4713967, -0.6343933,  0.09801714,  0.2902847,  0.4713967,  0.6343933,  0.09801714,  0.2902847,  0.4713967,  0.6343933, -0.09801714, -0.2902847, -0.4713967, -0.6343933, -0.09801714, -0.2902847, -0.4713967, -0.6343933,  0.09801714,  0.2902847,  0.4713967,  0.6343933, -0.09801714, -0.2902847, -0.4713967, -0.6343933,  0.09801714,  0.2902847,  0.4713967,  0.6343933,  0.09801714,  0.2902847,  0.4713967,  0.6343933, -0.09801714, -0.2902847, -0.4713967, -0.6343933],
        [-0.04906768, -0.1467305, -0.2429802, -0.3368899, -0.4275551, -0.5141028, -0.5956993, -0.671559,  0.04906768,  0.1467305,  0.2429802,  0.3368899,  0.4275551,  0.5141028,  0.5956993,  0.671559,  0.04906768,  0.1467305,  0.2429802,  0.3368899,  0.4275551,  0.5141028,  0.5956993,  0.671559, -0.04906768, -0.1467305, -0.2429802, -0.3368899, -0.4275551, -0.5141028, -0.5956993, -0.671559,  0.04906768,  0.1467305,  0.2429802,  0.3368899,  0.4275551,  0.5141028,  0.5956993,  0.671559, -0.04906768, -0.1467305, -0.2429802, -0.3368899, -0.4275551, -0.5141028, -0.5956993, -0.671559, -0.04906768, -0.1467305, -0.2429802, -0.3368899, -0.4275551, -0.5141028, -0.5956993, -0.671559,  0.04906768,  0.1467305,  0.2429802,  0.3368899,  0.4275551,  0.5141028,  0.5956993,  0.671559],
        [-0.02454123, -0.07356457, -0.1224107, -0.1709619, -0.2191012, -0.2667128, -0.3136818, -0.3598951, -0.4052413, -0.4496113, -0.4928982, -0.5349976, -0.5758082, -0.6152316, -0.6531729, -0.6895406,  0.02454123,  0.07356457,  0.1224107,  0.1709619,  0.2191012,  0.2667128,  0.3136818,  0.3598951,  0.4052413,  0.4496113,  0.4928982,  0.5349976,  0.5758082,  0.6152316,  0.6531729,  0.6895406,  0.02454123,  0.07356457,  0.1224107,  0.1709619,  0.2191012,  0.2667128,  0.3136818,  0.3598951,  0.4052413,  0.4496113,  0.4928982,  0.5349976,  0.5758082,  0.6152316,  0.6531729,  0.6895406, -0.02454123, -0.07356457, -0.1224107, -0.1709619, -0.2191012, -0.2667128, -0.3136818, -0.3598951, -0.4052413, -0.4496113, -0.4928982, -0.5349976, -0.5758082, -0.6152316, -0.6531729, -0.6895406],
        [-0.01227154, -0.03680722, -0.06132074, -0.08579731, -0.1102222, -0.1345807, -0.1588582, -0.1830399, -0.2071114, -0.2310581, -0.2548656, -0.2785197, -0.3020059, -0.3253103, -0.3484187, -0.3713172, -0.393992, -0.4164295, -0.4386162, -0.4605387, -0.4821838, -0.5035384, -0.5245897, -0.545325, -0.5657318, -0.5857978, -0.6055111, -0.6248595, -0.6438316, -0.6624158, -0.680601, -0.6983762,  0.01227154,  0.03680722,  0.06132074,  0.08579731,  0.1102222,  0.1345807,  0.1588582,  0.1830399,  0.2071114,  0.2310581,  0.2548656,  0.2785197,  0.3020059,  0.3253103,  0.3484187,  0.3713172,  0.393992,  0.4164295,  0.4386162,  0.4605387,  0.4821838,  0.5035384,  0.5245897,  0.545325,  0.5657318,  0.5857978,  0.6055111,  0.6248595,  0.6438316,  0.6624158,  0.680601,  0.6983762],
        [-0.006135885, -0.01840673, -0.0306748, -0.04293826, -0.05519525, -0.06744392, -0.07968244, -0.09190895, -0.1041216, -0.1163186, -0.1284981, -0.1406582, -0.1527972, -0.1649131, -0.1770042, -0.1890687, -0.2011046, -0.2131103, -0.2250839, -0.2370236, -0.2489276, -0.2607941, -0.2726214, -0.2844075, -0.2961509, -0.3078496, -0.319502, -0.3311063, -0.3426607, -0.3541635, -0.365613, -0.3770074, -0.388345, -0.3996242, -0.4108432, -0.4220003, -0.4330938, -0.4441221, -0.4550836, -0.4659765, -0.4767992, -0.4875502, -0.4982277, -0.5088301, -0.519356, -0.5298036, -0.5401714, -0.550458, -0.5606616, -0.5707808, -0.5808139, -0.5907597, -0.6006165, -0.6103828, -0.6200572, -0.6296383, -0.6391245, -0.6485144, -0.6578067, -0.6669999, -0.6760927, -0.6850837, -0.6939715, -0.7027547],
    ]
    t3 = [
        0.0006905338, 0.001976235, 0.003673865, 0.00572424, 0.008096703, 0.01077318, 0.01374252, 0.01699786,
        0.02053526, 0.0243529, 0.02845052, 0.03282909, 0.03749062, 0.0424379, 0.04767443, 0.0532043,
        0.05903211, 0.06516288, 0.07160201, 0.07835522, 0.08542849, 0.09282802, 0.1005602, 0.1086314,
        0.1170481, 0.125817, 0.1349443, 0.1444365, 0.1542995, 0.1645391, 0.1751607, 0.1861692,
        0.1975687, 0.209363, 0.2215546, 0.2341454, 0.247136, 0.2605258, 0.2743127, 0.2884932,
        0.3030619, 0.3180117, 0.3333333, 0.3490153, 0.3650438, 0.3814027, 0.3980731, 0.4150335,
        0.4322598, 0.449725, 0.4673996, 0.4852512, 0.5032449, 0.5213438, 0.5395085, 0.5576978,
        0.5758689, 0.593978, 0.6119806, 0.6298314, 0.647486, 0.6649002, 0.6820312, 0.6988376,
        -0.7152804, -0.7313231, -0.7469321, -0.7620773, -0.7767318, -0.7908728, -0.8044813, -0.817542,
        -0.8300441, -0.8419802, -0.8533467, -0.8641438, -0.8743748, -0.8840462, -0.8931671, -0.9017491,
        -0.9098061, -0.9173537, -0.924409, -0.9309903, -0.937117, -0.942809, -0.9480868, -0.9529709,
        -0.9574819, -0.9616405, -0.9654669, -0.9689808, -0.9722016, -0.975148, -0.977838, -0.980289,
        -0.9825177, -0.9845399, -0.9863706, -0.9880241, -0.9895141, -0.9908532, -0.9920534, -0.9931263,
        -0.9940821, -0.994931, -0.9956822, -0.9963443, -0.9969255, -0.9974333, -0.9978746, -0.9982561,
        -0.9985837, -0.9988629, -0.9990991, -0.999297, -0.999461, -0.9995952, -0.9997034, -0.9997891,
        -0.9998555, -0.9999056, -0.9999419, -0.9999672, -0.9999836, -0.9999933, -0.999998, -0.9999998,
    ]
    return t1, t2, t3

_HCA_T1M, _HCA_T2M, _HCA_T3M = _hca_matrix()


class HcaChannel:
    """file::hca_data::channel — block/base/value/scale are per-block work
    arrays; sample3 is MDCT overlap state carried across blocks."""

    def __init__(self, count):
        self.count = count
        self.block = [0.0] * 0x80
        self.base = [0.0] * 0x80
        self.value = [0] * 0x80
        self.scale = [0] * 0x80
        self.sample1 = [0.0] * 0x80
        self.sample2 = [0.0] * 0x80
        self.sample3 = [0.0] * 0x80
        self.samples = [[0.0] * 0x80 for _ in range(8)]

    def decode1(self, bits, t):
        v = bits.get_bits(3)
        if v >= 6:
            for i in range(self.count):
                self.value[i] = bits.get_bits(6)
        elif v:
            v1 = bits.get_bits(6)
            v2 = (1 << v) - 1
            v3 = v2 >> 1
            self.value[0] = v1
            for i in range(1, self.count):
                v4 = bits.get_bits(v)
                if v4 != v2:
                    v1 += v4 - v3
                else:
                    v1 = bits.get_bits(6)
                # C++ stores into char (signed truncation), read back
                # sign-extended
                self.value[i] = struct.unpack("<b", struct.pack("<B", v1 & 0xFF))[0] if v1 > 127 or v1 < -128 else v1
        else:
            self.value = [0] * 0x80
        si = _HCA_SCALE_INDEX
        vt = _HCA_VALUE_TABLE
        st = _HCA_SCALE_TABLE
        for i in range(self.count):
            v = self.value[i]
            if v:
                v = ((t + i) >> 8) - ((v * 5) >> 1) + 1
                if v < 0:
                    v = 15
                elif v >= 0x39:
                    v = 1
                else:
                    v = si[v]
            self.scale[i] = v
        for i in range(self.count, 0x80):
            self.scale[i] = 0
        for i in range(self.count):
            self.base[i] = vt[self.value[i]] * st[self.scale[i]]

    def decode2(self, bits):
        t1, t2, t3 = _HCA_T1, _HCA_T2, _HCA_T3
        for i in range(self.count):
            s = self.scale[i]
            bit_size = t1[s]
            v = bits.get_bits(bit_size)
            if s < 8:
                v += s << 4
                bits.seek(t2[v] - bit_size)
                f = t3[v]
            else:
                v = (1 - ((v & 1) << 1)) * (v >> 1)
                if not v:
                    bits.seek(-1)
                f = float(v)
            self.block[i] = self.base[i] * f
        for i in range(self.count, 0x80):
            self.block[i] = 0.0

    def decode5(self, index):
        # butterfly (file.cpp:534-559)
        src = self.block
        dst = self.sample1
        for i in range(7):
            count1 = 1 << i
            count2 = 0x40 >> i
            d1 = 0
            d2 = count2
            s = 0
            for _j in range(count1):
                for _k in range(count2):
                    a = src[s]
                    b = src[s + 1]
                    s += 2
                    dst[d1] = a + b
                    dst[d2] = a - b
                    d1 += 1
                    d2 += 1
                d1 += count2
                d2 += count2
            src, dst = dst, src
        # imdct synthesis (file.cpp:709-780)
        t1m = _HCA_T1M
        t2m = _HCA_T2M
        t3 = _HCA_T3M
        src = self.sample1
        dst = self.block
        for i in range(7):
            count1 = 0x40 >> i
            count2 = 1 << i
            l1 = 0
            l2 = 0
            s1 = 0
            s2 = count2
            d1 = 0
            d2 = count2 * 2 - 1
            ti = t1m[i]
            t2i = t2m[i]
            for _j in range(count1):
                for _k in range(count2):
                    a = src[s1]; s1 += 1
                    b = src[s2]; s2 += 1
                    c = ti[l1]; l1 += 1
                    d = t2i[l2]; l2 += 1
                    dst[d1] = a * c - b * d
                    dst[d2] = a * d + b * c
                    d1 += 1
                    d2 -= 1
                s1 += count2
                s2 += count2
                d1 += count2
                d2 += count2 * 3
            src, dst = dst, src
        sample2 = src
        out = self.samples[index]
        s3 = self.sample3
        s = 0
        w = 0
        s1 = 0x40
        s2 = 0
        for _i in range(0x40):
            out[w] = sample2[s1] * t3[s] + s3[s2]
            s1 += 1; s2 += 1; s += 1; w += 1
        for _i in range(0x40):
            s1 -= 1
            out[w] = t3[s] * sample2[s1] - s3[s2]
            s2 += 1; s += 1; w += 1
        # rewrite sample3 (file.cpp:774-779): s was advanced 128 above
        s1 = 0x3F
        s2 = 0
        for _i in range(0x40):
            s -= 1
            s3[s2] = sample2[s1] * t3[s]
            s1 -= 1; s2 += 1
        for _i in range(0x40):
            s1 += 1
            s -= 1
            s3[s2] = sample2[s1] * t3[s]
            s2 += 1


class HcaDecoder:
    """file::load_hca + hca_data::decode (file.cpp:255-391)."""

    def __init__(self, data):
        self._parse_header(data)

    def _parse_header(self, data):
        p = [0]

        def u32():
            v = struct.unpack_from(">I", data, p[0])[0] & 0x7F7F7F7F
            p[0] += 4
            return v

        def u16():
            v = struct.unpack_from(">H", data, p[0])[0]
            p[0] += 2
            return v

        def u8():
            v = data[p[0]]; p[0] += 1
            return v

        if u32() != 0x48434100:  # 'HCA\0' & 0x7F...
            raise ValueError("not HCA")
        self.version = u16()
        data_offset = u16()
        self.channels_count = 0
        self.sample_rate = 0
        self.block_count = 0
        self.block_size = 0
        self.loop_start = 0
        self.loop_end = 0
        self.loop_fine = 0
        self.has_loop = False
        while p[0] < data_offset:
            sig = u32()
            if not sig:
                break
            tag = struct.pack(">I", sig).decode("latin1").rstrip("\0")
            if tag == "fmt":
                fmt = struct.unpack_from(">I", data, p[0])[0]; p[0] += 4
                self.channels_count = fmt >> 24
                self.sample_rate = fmt & 0xFFFFFF
                self.block_count = struct.unpack_from(">I", data, p[0])[0]; p[0] += 4
                p[0] += 4
            elif tag == "dec":
                self.block_size = u16()
                u1 = u8(); u15 = u8(); count = u8(); count2 = u8()
                step = u8(); u = u8()
                if u1 != 1 or u15 != 15 or count2 or (step not in (0, 1, 3)) or u:
                    raise ValueError("unexpected dec chunk")
                self.dec_count = count + 1
            elif tag == "ath":
                p[0] += 2
            elif tag == "loop":
                self.has_loop = True
                self.loop_start = struct.unpack_from(">I", data, p[0])[0]; p[0] += 4
                self.loop_end = struct.unpack_from(">I", data, p[0])[0] + 1; p[0] += 4
                p[0] += 2
                self.loop_fine = u16() // 2
            elif tag == "ciph":
                if u16() != 0:
                    raise ValueError("encrypted HCA not supported")
            elif tag == "pad":
                pass
            else:
                raise ValueError("unknown HCA section %r" % tag)
        if not self.loop_end:
            self.loop_end = self.block_count
            self.loop_fine = 1024
        raw_size = self.block_count * self.block_size
        self.raw_data = data[data_offset:data_offset + raw_size]
        if len(self.raw_data) != raw_size:
            raise ValueError("HCA data truncated")
        self.channels = [HcaChannel(self.dec_count)
                         for _ in range(self.channels_count)]
        self.limit_channels = 2
        self._pcm = None

    def decode_block(self, buf_idx):
        """Returns interlaced 16-bit PCM for block buf_idx as int16 numpy array
        (limit_channels channels), length = 1024 (or loop_fine for last block)."""
        d = self
        bits = _BitStream(d.raw_data[buf_idx * d.block_size:
                                     (buf_idx + 1) * d.block_size])
        if bits.get_bits(16) != 0xFFFF:
            return None
        t = bits.get_bits(9) << 8
        t -= bits.get_bits(7)
        for c in d.channels:
            c.decode1(bits, t)
        for i in range(8):
            for c in d.channels:
                c.decode2(bits)
            for j, c in enumerate(d.channels):
                if j < d.limit_channels:
                    c.decode5(i)
        count = 1024 if buf_idx + 1 != d.block_count else d.loop_fine
        nch = min(d.channels_count, d.limit_channels)
        chans = [np.concatenate([np.asarray(c.samples[i], dtype=np.float32)
                                 for i in range(8)])[:count]
                 for c in d.channels[:nch]]
        out = np.empty(count * nch, dtype=np.float32)
        for k in range(nch):
            out[k::nch] = chans[k]
        pcm = np.clip(out * 0x7FFF, -0x7FFF, 0x7FFF).astype(np.int16)
        return np.ascontiguousarray(pcm)

    def decode_all(self):
        if self._pcm is None:
            parts = []
            for b in range(self.block_count):
                pcm = self.decode_block(b)
                parts.append(pcm.tobytes() if pcm is not None else b"")
            self._pcm = b"".join(parts)
        return self._pcm

    @property
    def duration_samples(self):
        return (self.block_count - 1) * 1024 + self.loop_fine

    @property
    def duration_s(self):
        total = (self.block_count - 1) * 1024 + self.loop_fine
        return total / self.sample_rate if self.sample_rate else 0.0


def wav_bytes(pcm_int16, sample_rate, channels):
    data = pcm_int16 if isinstance(pcm_int16, (bytes, bytearray)) else pcm_int16.tobytes()
    byte_rate = sample_rate * channels * 2
    return (b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVE" +
            b"fmt " + struct.pack("<IHHIIHH", 16, 1, channels, sample_rate,
                                  byte_rate, channels * 2, 16) +
            b"data" + struct.pack("<I", len(data)) + bytes(data))


def _ffmpeg_available():
    import shutil
    return shutil.which("ffmpeg") is not None


def convert_sound():
    """Export all cues of the four pack ACBs as WAV/OGG + sound.json."""
    os.makedirs(SOUND_ROOT, exist_ok=True)
    #ONLY the cues/variants the game actually plays are exported (user
    #decision: unused sound files are deleted from assets). Keys: cue name;
    #values: wave_ids indices to keep. Lock tone removed per user decision.
    global USED_SOUNDS
    USED_SOUNDS = {
        "NOZZLE_OPEN_SLOW": {1},        #engine loop (user-auditioned, f15 wave 8)
        "JET_REAR_AB": {0},             #afterburner loop
        "ms11b_EXPLO_AIR": {2},         #gun loop (user-auditioned, game wave 28)
        "SHOT_MSL": {0},                #missile launch (user pick)
        "MISL_HIT": {6},                #missile hit (user pick)
        "HUD_WEP_CHANGE_NORMAL": {0},   #weapon switch (Q)
        "MISSION_CLEAR": {0},
        "MISSION_FAILED": {0},
        "PLAYER_CRASH_AIRPLANE": {0},
    }

    use_ogg = _ffmpeg_available()
    ext = "ogg" if use_ogg else "wav"
    log("encoder: %s" % ("ffmpeg (vorbis q4)" if use_ogg
                         else "ffmpeg absent — 16-bit WAV fallback"))

    # ---- orphan cleanup: delete *.wav/*.ogg in the sound dir that are NOT
    # in the about-to-be-written file set (stale exports from earlier runs
    # lingered on disk and mixed into audition/verification sets).
    expected = set()
    for acb in ACB_NAMES:
        _d = open(os.path.join(SOUND_PACK, acb + ".acb"), "rb").read()
        _top = UtfTable(_d)
        _ids = {e[0] for e in cpk_entries(_top.value("AwbFile")[1])}
        for _cue, _wids in load_cues(_top).items():
            if _cue not in USED_SOUNDS:
                continue
            for _n, _wid in enumerate(_wids):
                if _n in USED_SOUNDS[_cue] and _wid in _ids:
                    expected.add("%s.%d.%s" % (_cue, _n, ext))
    removed = 0
    for fn in sorted(os.listdir(SOUND_ROOT)):
        if fn.endswith((".wav", ".ogg")) and fn not in expected:
            os.unlink(os.path.join(SOUND_ROOT, fn))
            removed += 1
    log("orphan cleanup: %d stale files removed, %d expected" %
        (removed, len(expected)))

    cue_counts = {}
    wave_total = 0
    decoded_total = 0
    cue_files = {}
    hca_index = {}     # (acb, wave_id) → HcaDecoder (dedupe decode)
    sample_checks = []

    for acb in ACB_NAMES:
        path = os.path.join(SOUND_PACK, acb + ".acb")
        data = open(path, "rb").read()
        top = UtfTable(data)
        awb = top.value("AwbFile")[1]
        entries = cpk_entries(awb)
        by_id = {e[0]: e for e in entries}
        cues = load_cues(top)
        cue_counts[acb] = len(cues)
        log("acb %-12s cues: %d, awb entries: %d"
            % (acb, len(cues), len(entries)))

        for cue, wave_ids in sorted(cues.items()):
            if cue not in USED_SOUNDS:
                continue
            files = []
            loop_start = loop_end = None
            for n, wid in enumerate(wave_ids):
                if n not in USED_SOUNDS[cue]:
                    continue
                key = (acb, wid)
                if key not in hca_index:
                    e = by_id.get(wid)
                    if e is None:
                        log("  %s: wave id %d absent from CPK" % (cue, wid))
                        continue
                    blob = awb[e[1]:e[1] + e[2]]
                    hca_index[key] = HcaDecoder(blob)
                hca = hca_index[key]
                wave_total += 1
                if loop_start is None and hca.has_loop:
                    loop_start = hca.loop_start * 1024
                    loop_end = min(hca.loop_end * 1024, hca.duration_samples)
                fname = "%s.%d.%s" % (cue, n, ext)
                out = os.path.join(SOUND_ROOT, fname)
                if use_ogg:
                    import tempfile
                    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
                        tf.write(wav_bytes(hca.decode_all(), hca.sample_rate,
                                           min(hca.channels_count, 2)))
                        tmpname = tf.name
                    try:
                        subprocess.run(["ffmpeg", "-y", "-i", tmpname, "-q:a", "4",
                                        out], check=True, capture_output=True)
                    finally:
                        os.unlink(tmpname)
                else:
                    with open(out, "wb") as f:
                        f.write(wav_bytes(hca.decode_all(), hca.sample_rate,
                                         min(hca.channels_count, 2)))
                decoded_total += 1
                manifest_file(out, "sound/%s.acb cue %s wave %d" % (acb, cue, wid))
                files.append(fname)
                if len(sample_checks) < 5 or True:
                    sample_checks.append((acb, cue, n, hca))
            if files:
                cue_files[cue] = {
                    "files": files,
                    "loopStart": loop_start,
                    "loopEnd": loop_end,
                    "type": "2d" if cue.startswith(CUE_2D_PREFIXES) else "3d",
                }

    # decode self-check: PCM duration vs HCA header duration (±10 ms)
    log("decode self-check (PCM duration vs HCA header duration):")
    for acb, cue, n, hca in sample_checks[:5]:
        pcm = hca.decode_all()
        dur = len(pcm) / (2 * min(hca.channels_count, 2) * hca.sample_rate)
        err_ms = abs(dur - hca.duration_s) * 1000
        ok = err_ms <= 10
        log("  %s/%s.%d: %d blocks, pcm %.3fs vs header %.3fs (%.1f ms) %s"
            % (acb, cue, n, hca.block_count, dur, hca.duration_s, err_ms,
               "OK" if ok else "FAIL"))
        if not ok:
            manifest_skip("hca duration check %s/%s" % (acb, cue),
                          "mismatch %.1f ms" % err_ms)

    json_out = os.path.join(SOUND_ROOT, "sound.json")
    with open(json_out, "w") as f:
        json.dump(cue_files, f, indent=1)
    manifest_file(json_out, "ios/pack/sound/*.acb (cue table + HCA decode)")
    total = sum(os.path.getsize(os.path.join(SOUND_ROOT, fn))
               for fn in os.listdir(SOUND_ROOT))
    log("cues exported: %d (per acb: %s), waveforms decoded: %d, "
        "total size: %.1f MB" % (len(cue_files), cue_counts, decoded_total,
                                  total / 1e6))

    # ---- export consistency: on-disk == manifest == sound.json
    on_disk = [fn for fn in os.listdir(SOUND_ROOT)
               if fn.endswith((".wav", ".ogg"))]
    in_manifest = [e["file"] for e in MANIFEST["files"]
                   if e["file"].endswith((".wav", ".ogg"))]
    in_json = [f for v in cue_files.values() for f in v["files"]]
    ok = len(on_disk) == len(in_manifest) == len(in_json)
    log("consistency: on-disk %d == manifest %d == sound.json %d: %s"
        % (len(on_disk), len(in_manifest), len(in_json),
           "OK" if ok else "FAIL"))
    assert ok, "sound export counts diverge (disk/manifest/sound.json)"

    # music: forward-compat note only (DATA10.PAC absent from the pack)
    music_dir = os.path.join(WEB, "public", "assets", "music")
    found = [n for n in MUSIC_NAMES
             if any(os.path.exists(os.path.join(
                 music_dir, "%s.%s" % (n, e)))
                 for e in ("ogg", "wav", "mp3"))]
    if found:
        log("music files found: %s" % found)
    else:
        log("music: none of the 7 BGM names exist under public/assets/music "
            "(needs the original DATA10.PAC) — runtime will run silent with "
            "a clear log line; drop BGM_<name>.(ogg|wav|mp3) in later.")
    return json_out


def summary_table():
    print("\n%-42s %12s  %s" % ("output", "bytes", "source"))
    print("-" * 110)
    for e in MANIFEST["files"]:
        print("%-42s %12d  %s" % (e["file"], e["bytes"], e["source_path"]))
    print("-" * 110)
    print("texture fourCCs seen: %s" % sorted(FOURCCS_SEEN))
    if MANIFEST["skipped"]:
        print("skipped:")
        for s in MANIFEST["skipped"]:
            print("  - %s: %s" % (s["item"], s["reason"]))


def main():
    os.makedirs(OUT_ROOT, exist_ok=True)
    global TERRAIN_STRIDE
    args = sys.argv[1:]
    if "--terrain-stride" in args:
        i = args.index("--terrain-stride")
        if i + 1 >= len(args):
            print("--terrain-stride needs a value")
            sys.exit(2)
        TERRAIN_STRIDE = max(1, int(args[i + 1]))
        del args[i:i + 2]
    if not args or args[0] == "--all":
        jobs = ["aircraft:f22a", "aircraft:f15c", "aircraft:f15m",
                "aircraft:f14d", "map:ms30", "mission:air_battle", "fx:all",
                "sound:all"]
    elif args[0] == "--fx":
        jobs = ["fx:all"]
    elif args[0] == "--sound":
        jobs = ["sound:all"]
    elif args[0] == "--aircraft":
        jobs = ["aircraft:" + a for a in args[1:]]
    elif args[0] == "--map":
        jobs = ["map:" + a for a in args[1:]]
    elif args[0] == "--mission":
        jobs = ["mission:" + a for a in args[1:]]
    else:
        print(__doc__)
        sys.exit(2)

    ensure_astcdec()
    for job in jobs:
        kind, name = job.split(":", 1)
        print("\n== %s %s ==" % (kind, name))
        try:
            if kind == "aircraft":
                convert_aircraft(name)
                if name == "f22a":
                    convert_params()
            elif kind == "map":
                convert_map(name)
            elif kind == "mission":
                convert_mission(name)
            elif kind == "fx":
                convert_fx()
            elif kind == "sound":
                convert_sound()
        except Exception as e:
            import traceback
            traceback.print_exc()
            manifest_skip(job, "conversion failed: %s" % e)

    validate_outputs()
    out = os.path.join(OUT_ROOT, "manifest.json")
    with open(out, "w") as f:
        json.dump(MANIFEST, f, indent=2)
    print("wrote %s" % out)
    summary_table()


if __name__ == "__main__":
    main()
