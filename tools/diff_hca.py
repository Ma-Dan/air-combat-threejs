#!/usr/bin/env python
"""Stage-localizing diff: per HCA block, compare python decode1 state
(value/scale) and decoded float samples against the C++ debug dumps."""
import sys, os
sys.path.insert(0, os.path.dirname(__file__))
import numpy as np
import convert  # noqa: E402


def run(hca_path, ref_wav):
    blob = open(hca_path, "rb").read()
    h = convert.HcaDecoder(blob)
    dbg = np.frombuffer(open(ref_wav + ".dbg", "rb").read(), dtype=np.int8)
    f32 = np.frombuffer(open(ref_wav + ".f32", "rb").read(), dtype="<f4")

    nch = min(h.channels_count, 2)
    per_block = nch * (0x80 * 2)
    nblocks = len(dbg) // per_block
    print("%s: %d blocks, %d ch — comparing decode1 state + float samples" %
          (os.path.basename(hca_path), nblocks, nch))

    bad_stage = {"value": -1, "scale": -1, "samples": -1}
    bad_block = {"value": -1, "scale": -1, "samples": -1}

    for b in range(nblocks):
        bits = convert._BitStream(
            h.raw_data[b * h.block_size:(b + 1) * h.block_size])
        if bits.get_bits(16) != 0xFFFF:
            print("  block %d: no 0xFFFF sync" % b)
            break
        t = bits.get_bits(9) << 8
        t -= bits.get_bits(7)
        for c in h.channels:
            c.decode1(bits, t)
        # compare decode1 state
        for k in range(nch):
            c = h.channels[k]
            base = b * per_block + k * (0x80 * 2)
            cv = dbg[base:base + 0x80]
            cs = dbg[base + 0x80:base + 0x80 * 2]
            dv = np.array(c.value, dtype=np.int8)
            ds = np.array(c.scale, dtype=np.int8)
            if bad_stage["value"] < 0 and not np.array_equal(dv[:c.count], cv[:c.count]):
                bad_stage["value"] = b
                bad_block["value"] = (b, k)
                idx = np.nonzero(dv[:c.count] != cv[:c.count])[0]
                i = idx[0]
                print("  FIRST value divergence block %d ch %d idx %d: py=%d ref=%d (py[0:8]=%s ref[0:8]=%s)" %
                      (b, k, i, dv[i], cv[i], list(dv[:8]), list(cv[:8])))
            if bad_stage["scale"] < 0 and not np.array_equal(ds[:c.count], cs[:c.count]):
                bad_stage["scale"] = b
                idx = np.nonzero(ds[:c.count] != cs[:c.count])[0]
                i = idx[0]
                print("  FIRST scale divergence block %d ch %d idx %d: py=%d ref=%d" %
                      (b, k, i, ds[i], cs[i]))
        # run decode2/decode5 as the real decoder would
        for i in range(8):
            for c in h.channels:
                c.decode2(bits)
            for j, c in enumerate(h.channels):
                if j < h.limit_channels:
                    c.decode5(i)
        # compare float samples
        for k in range(nch):
            c = h.channels[k]
            ref_samples = f32[b * nch * 8 * 0x80 + k * 8 * 0x80:
                              b * nch * 8 * 0x80 + (k + 1) * 8 * 0x80]
            pys = np.array([x for sub in c.samples for x in sub], dtype=np.float32)
            if bad_stage["samples"] < 0 and not np.allclose(pys, ref_samples, rtol=0, atol=1e-9):
                bad_stage["samples"] = b
                idx = np.nonzero(pys != ref_samples)[0]
                i = idx[0]
                print("  FIRST sample divergence block %d ch %d subframe %d idx %d: py=%.9g ref=%.9g" %
                      (b, k, i // 0x80, i % 0x80, pys[i], ref_samples[i]))
                lo = max(0, i - 4)
                print("    py  : %s" % list(pys[lo:i + 8]))
                print("    ref : %s" % list(ref_samples[lo:i + 8]))
    print("  first divergence per stage: value=%s scale=%s samples=%s" %
          (bad_stage["value"], bad_stage["scale"], bad_stage["samples"]))


for hp, rp in [("/tmp/mc0.hca", "/tmp/mc0_ref.wav"),
               ("/tmp/jet.0.hca", "/tmp/jet0_ref.wav")]:
    run(hp, rp)
