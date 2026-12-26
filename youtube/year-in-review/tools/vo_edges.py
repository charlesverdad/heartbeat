"""Move VO clip edges to the nearest pause. Outward edges re-extract from the raw sermon audio; inward edges trim
the existing wav. Backs up each wav to vofix/ first, shifts word timings, updates dur."""
import json, os, shutil, subprocess, sys
import numpy as np
VO = sys.argv[1]; BK = sys.argv[2]
idx = json.load(open(f"{VO}/vo_index.json"))
SR = 48000
def load(path, ss=None, to=None):
    a = ["ffmpeg", "-v", "error"] + (["-ss", f"{ss:.3f}", "-to", f"{to:.3f}"] if ss is not None else []) + ["-i", path, "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"]
    return np.frombuffer(subprocess.run(a, capture_output=True, check=True).stdout, np.float32)
def rms_db(x, t):  # 20 ms window centred at t (s)
    i = int(t * SR); h = int(0.01 * SR); seg = x[max(0, i - h): i + h]
    return 20 * np.log10(np.sqrt(np.mean(seg ** 2)) + 1e-9) if len(seg) else -120
def quiet(x, lo, hi, prefer):  # a pause point in [lo, hi]: first/last below -42 dB, else the quietest
    ts = np.arange(max(lo, 0.01), min(hi, len(x) / SR - 0.01), 0.005)
    if not len(ts): return lo if prefer == "first" else hi
    d = np.array([rms_db(x, t) for t in ts])
    ok = ts[d < -42]
    if len(ok): return float(ok[0] if prefer == "first" else ok[-1])
    return float(ts[int(np.argmin(d))])
# id: (raw file, raw t0, head mode, tail mode); mode: out = extend to pause, in = trim to pause, keep
PLAN = {
    "v00_john10": ("v00_john10", 6033, "out", "keep"),
    "v00_fulllife": ("v00_fulllife", 6046, "keep", "out"),
    "v04_camp": ("v04_camp", 2534, "out", "keep"),
    "v05_church": ("v05_church", 1574, "out", "keep"),
    "v12_place": ("v12_place", 5595, "out", "out"),
    "v07c_leaders": (None, None, "in", "in"),
    "v08_multiply": (None, None, "keep", "in"),
}
for vid, (raw, t0, hm, tm) in PLAN.items():
    e = idx[vid]; wav = f"{VO}/{vid}.wav"
    if not os.path.exists(f"{BK}/{vid}.wav"): shutil.copy(wav, f"{BK}/{vid}.wav")
    w = e["words"]; dur = e["dur"]
    if raw:
        S = float(e["src"].split("@")[1]); rs = S - t0  # clip start within the raw file
        x = load(f"{VO}/raw/{raw}.m4a")
        ns = quiet(x, rs - 0.7, rs, "last") if hm == "out" else rs
        ne = quiet(x, rs + dur, rs + dur + 0.7, "first") if tm == "out" else rs + dur
        if hm == "out": ns = max(0, ns - 0.03)
        if tm == "out": ne = ne + 0.05
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{ns:.3f}", "-to", f"{ne:.3f}", "-i", f"{VO}/raw/{raw}.m4a",
                        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:d=0.04,areverse,afade=t=in:d=0.06,areverse",
                        "-ar", "48000", "-ac", "2", wav], check=True)
        shift = rs - ns; e["src"] = e["src"].split("@")[0] + f"@{t0 + ns:.1f}"
    else:
        x = load(f"{BK}/{vid}.wav")
        ns = quiet(x, w[0][1] - 0.3, w[0][1] + 0.02, "last") if hm == "in" else 0.0
        ne = quiet(x, w[-1][2] - 0.02, w[-1][2] + 0.3, "first") if tm == "in" else dur
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{ns:.3f}", "-to", f"{ne:.3f}", "-i", f"{BK}/{vid}.wav",
                        "-af", "afade=t=in:d=0.04,areverse,afade=t=in:d=0.06,areverse", "-ar", "48000", "-ac", "2", wav], check=True)
        shift = -ns
    newdur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", wav], capture_output=True, text=True).stdout)
    e["words"] = [[t, round(a + shift, 3), round(b + shift, 3)] for t, a, b in w]
    e["dur"] = round(newdur, 2)
    y = load(wav)
    print(f"{vid}: {dur:.2f}s -> {newdur:.2f}s  head {rms_db(y, 0.05):.0f} dB  tail {rms_db(y, len(y)/SR-0.05):.0f} dB")
json.dump(idx, open(f"{VO}/vo_index.json", "w"), indent=1)
