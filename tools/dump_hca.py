#!/usr/bin/env python
"""Dump raw HCA blobs for the reference C++ harness diff.

Uses the converter's own ACB/CPK parsing (same code path --sound uses), so a
clean C++ decode of the dumped blob also validates the extraction."""

import sys, os
sys.path.insert(0, os.path.dirname(__file__))
import convert  # noqa: E402


def dump(cue_name, out_path):
    for acb in convert.ACB_NAMES:
        path = os.path.join(convert.SOUND_PACK, acb + ".acb")
        data = open(path, "rb").read()
        top = convert.UtfTable(data)
        awb = top.value("AwbFile")[1]
        entries = convert.cpk_entries(awb)
        by_id = {e[0]: e for e in entries}
        cues = convert.load_cues(top)
        if cue_name not in cues:
            continue
        wids = cues[cue_name]
        print("acb %s cue %s -> wave ids %s" % (acb, cue_name, wids))
        for n, wid in enumerate(wids):
            e = by_id.get(wid)
            blob = awb[e[1]:e[1] + e[2]]
            out = out_path if len(wids) == 1 else out_path.replace(".hca", ".%d.hca" % n)
            with open(out, "wb") as f:
                f.write(blob)
            print("  wrote %s (%d bytes, wave id %d)" % (out, len(blob), wid))
        return True
    print("cue %r not found in any acb" % cue_name)
    return False


if __name__ == "__main__":
    ok = True
    for i in range(1, len(sys.argv), 2):
        ok = dump(sys.argv[i], sys.argv[i + 1]) and ok
    sys.exit(0 if ok else 1)
