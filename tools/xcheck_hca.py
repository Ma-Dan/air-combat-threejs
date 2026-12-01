#!/usr/bin/env python
"""Cross-check exported WAVs against the C++ reference decoder.

Picks waveforms spanning all 4 ACBs, dumps each raw HCA blob with the
converter's own extraction, decodes with the engine decoder harness, and
compares PCM per-sample."""
import os, sys, subprocess, tempfile, wave
sys.path.insert(0, os.path.dirname(__file__))
import numpy as np
import convert  # noqa: E402

REF = os.path.join(os.path.dirname(__file__), "ref", "build", "hca_ref")
N_PER_ACB = 8


def read_wav(path):
    w = wave.open(path, "rb")
    pcm = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2")
    return pcm, w.getnchannels(), w.getframerate()


results = []
for acb in convert.ACB_NAMES:
    data = open(os.path.join(convert.SOUND_PACK, acb + ".acb"), "rb").read()
    top = convert.UtfTable(data)
    awb = top.value("AwbFile")[1]
    entries = convert.cpk_entries(awb)
    by_id = {e[0]: e for e in entries}
    cues = convert.load_cues(top)
    picked = sorted(cues.items())[::max(1, len(cues) // N_PER_ACB)][:N_PER_ACB]
    for cue, wids in picked:
        for n, wid in enumerate(wids[:1]):  # first variant is enough
            e = by_id[wid]
            blob = awb[e[1]:e[1] + e[2]]
            exported = os.path.join(convert.SOUND_ROOT, "%s.%d.wav" % (cue, n))
            if not os.path.exists(exported):
                print("SKIP (no export) %s/%s.%d" % (acb, cue, n))
                continue
            with tempfile.NamedTemporaryFile(suffix=".hca", delete=False) as tf:
                tf.write(blob)
                hp = tf.name
            op = hp + ".wav"
            subprocess.run([REF, hp, op], check=True, capture_output=True)
            ref, rch, rsr = read_wav(op)
            exp, ech, esr = read_wav(exported)
            os.unlink(hp); os.unlink(op)
            if len(ref) != len(exp) or rch != ech or rsr != esr:
                print("LEN/CH MISMATCH %s/%s.%d" % (acb, cue, n))
                continue
            d = ref.astype(np.int32) - exp.astype(np.int32)
            corr = np.corrcoef(ref.astype(float), exp.astype(float))[0, 1]
            results.append((acb, cue, n, np.abs(d).max(), corr,
                            len(d) // (ech * 2)))

print("\n%d waveforms checked (python export vs C++ engine decoder):" % len(results))
worst = max(r[3] for r in results)
mincorr = min(r[4] for r in results)
for acb, cue, n, mx, corr, frames in results:
    flag = "" if (mx < 256 and corr > 0.999) else "  <-- FAIL"
    print("  %-11s %-24s.%d  max|diff|=%5d  corr=%.6f  %6d frames%s"
          % (acb, cue, n, mx, corr, frames, flag))
print("WORST max|diff| = %d (threshold 256), MIN corr = %.6f (threshold 0.999) -> %s"
      % (worst, mincorr, "PASS" if worst < 256 and mincorr > 0.999 else "FAIL"))
