"""Remove stumbles from a voice-over clip: writes <new_id>.wav and its vo_index entry (words re-timed).

Usage: python vo_cut.py <vo_dir> <src_id> <new_id> START-END [START-END ...]
Each cut is snapped to the quietest 10 ms within +-60 ms of its ends and joined with a 15 ms crossfade.
"""
import json, os, subprocess, sys
import numpy as np

vo_dir, src, new = sys.argv[1:4]
cuts = [tuple(float(x) for x in c.split("-")) for c in sys.argv[4:]]
SR = 48000
raw = subprocess.run(["ffmpeg", "-v", "error", "-i", os.path.join(vo_dir, src + ".wav"), "-ac", "2", "-ar", str(SR),
                      "-f", "f32le", "-"], capture_output=True, check=True).stdout
a = np.frombuffer(raw, np.float32).reshape(-1, 2)
hop = SR // 100
env = np.sqrt((a[: len(a) // hop * hop].reshape(-1, hop, 2) ** 2).mean(axis=(1, 2)))


def snap(t):
    k = int(t * 100); lo, hi = max(0, k - 6), min(len(env), k + 7)
    return (lo + int(np.argmin(env[lo:hi]))) / 100


cuts = sorted((snap(s), snap(e)) for s, e in cuts)
xf = int(0.015 * SR)
out, pos = [], 0.0
for s, e in cuts:
    out.append(a[int(pos * SR): int(s * SR)]); pos = e
out.append(a[int(pos * SR):])
y = out[0]
for seg in out[1:]:
    n = min(xf, len(y), len(seg))
    ramp = np.linspace(0, 1, n, dtype=np.float32)[:, None]
    y = np.concatenate([y[:-n], y[-n:] * (1 - ramp) + seg[:n] * ramp, seg[n:]])
p = subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ac", "2", "-ar", str(SR), "-i", "-",
                    os.path.join(vo_dir, new + ".wav")], input=y.astype(np.float32).tobytes(), check=True)


def remap(t):
    sh = 0.0
    for s, e in cuts:
        if t >= e: sh += (e - s) - 0.015
        elif t > s: return None
    return round(t - sh, 2)


idx_path = os.path.join(vo_dir, "vo_index.json")
idx = json.load(open(idx_path))
ent = dict(idx[src])
words = []
for w, s, e in ent["words"]:
    s2, e2 = remap(s), remap(e)
    if s2 is not None and e2 is not None:
        words.append([w, s2, e2])
ent.update(words=words, dur=round(len(y) / SR, 2), text=" ".join(w for w, _, _ in words), cuts=cuts)
idx[new] = ent
json.dump(idx, open(idx_path, "w"), indent=1)
print(new, ent["dur"], "s:", ent["text"], "| cuts", cuts)
