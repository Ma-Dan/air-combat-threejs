#!/usr/bin/env python3
"""cue_compare.py — diff the C++ cue oracle against the python load_cues port.

Usage: game/bin/python tools/cue_compare.py [oracle_output.txt]
Runs tools/ref/build/cue_oracle (engine's actual cri_utf_table + load_cues)
over the four pack ACBs and compares with convert.py's load_cues, per cue:
name -> [wave ids]. Exits non-zero on any difference.
"""
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PACK = "/Users/dan/game/open-horizon-ios-pack/ios/pack/sound"
ORACLE = os.path.join(HERE, "ref", "build", "cue_oracle")
ACB_NAMES = ["common", "game_common", "game", "f15"]

sys.path.insert(0, HERE)
import convert  # noqa: E402


def oracle_tables():
    out = {}
    r = subprocess.run([ORACLE] + [os.path.join(PACK, a + ".acb")
                                    for a in ACB_NAMES],
                        capture_output=True, text=True, check=True)
    cur = None
    for line in r.stdout.splitlines():
        if line.startswith("### "):
            cur = os.path.basename(line.split()[-1]).rsplit(".", 1)[0]
            out[cur] = {}
            continue
        if not line.strip():
            continue
        slot, name, *ids = line.split()
        ids = [int(x) for x in ids]
        if name:
            # first occurrence wins (engine vector order); dupes recorded too
            out[cur].setdefault(name, []).append((int(slot), ids))
    return out


def python_tables():
    out = {}
    for acb in ACB_NAMES:
        data = open(os.path.join(PACK, acb + ".acb"), "rb").read()
        top = convert.UtfTable(data)
        out[acb] = {n: ids for n, ids in convert.load_cues(top).items()}
    return out


def main():
    o, p = oracle_tables(), python_tables()
    diffs = 0
    for acb in ACB_NAMES:
        oc, pc = o[acb], p[acb]
        onames = [n for n, _ in oc.items()]
        # oracle: name -> [(slot, ids)]; python: name -> ids (slots lost)
        for name in sorted(set(onames) | set(pc)):
            orec = oc.get(name)
            pids = pc.get(name)
            if orec is None or pids is None:
                print("%s: ONLY-%s %r (oracle=%s python=%s)"
                      % (acb, "ORACLE" if pids is not None else "PYTHON",
                         name, orec, pids))
                diffs += 1
                continue
            if len(orec) > 1:
                print("%s: DUPLICATE cue name in oracle: %r -> %s"
                      % (acb, name, orec))
                diffs += 1
            if orec[0][1] != pids:
                print("%s: MISMATCH %r: oracle slot %d ids %s, python ids %s"
                      % (acb, name, orec[0][0], orec[0][1], pids))
                diffs += 1
    print("%s: %d cue names compared across %d ACBs, %d differences"
          % ("IDENTICAL" if not diffs else "DIFFERS",
             sum(len(v) for v in p.values()), len(ACB_NAMES), diffs))
    return 1 if diffs else 0


if __name__ == "__main__":
    sys.exit(main())
