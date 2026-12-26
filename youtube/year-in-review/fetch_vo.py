"""Fetch Pastor Josh voice-over lines from the 2026 streams and trim each to its exact words.

Usage (heartbeat nix-shell): python fetch_vo.py <vo.json> <out_dir>
For each entry: download ~len s of audio around t, transcribe with word timestamps (mlx-whisper, one clip
at a time), locate the `first` and `last` phrases, trim with a little air, loudness-normalise to -16 LUFS.
Writes <out>/<id>.wav and <out>/vo_index.json (text + duration). Skips ids already done.
"""
import json, os, re, subprocess, sys

PAD_IN, PAD_OUT = 0.12, 0.35
WORD = re.compile(r"[a-z0-9']+")


def words_of(s):
    return WORD.findall(s.lower())


def find(seq, phrase, start=0, last=False):
    p = words_of(phrase)
    hits = [i for i in range(start, len(seq) - len(p) + 1) if seq[i:i + len(p)] == p]
    if not hits:  # loose: first word only
        hits = [i for i in range(start, len(seq)) if seq[i] == p[0 if not last else -1]]
        if not hits:
            return None
        return (hits[0] if not last else hits[-1]), 1
    return (hits[0] if not last else hits[-1]), len(p)


def main():
    spec, out = json.load(open(sys.argv[1])), sys.argv[2]
    raw = os.path.join(out, "raw"); os.makedirs(raw, exist_ok=True)
    idx_path = os.path.join(out, "vo_index.json")
    idx = json.load(open(idx_path)) if os.path.exists(idx_path) else {}
    import mlx_whisper
    for v in spec:
        if v["id"] in idx and "words" in idx[v["id"]] and os.path.exists(os.path.join(out, v["id"] + ".wav")):
            continue
        t0 = max(0, v["t"] - 4)
        a = os.path.join(raw, v.get("raw", v["id"]) + ".m4a")
        if not os.path.exists(a):
            subprocess.run(["yt-dlp", "-q", "--no-warnings", "-f", "ba[ext=m4a]/ba", "--download-sections",
                            f"*{t0}-{v['t'] + v['len'] + 4}", "-o", a, f"https://www.youtube.com/watch?v={v['vid']}"], check=True)
        r = mlx_whisper.transcribe(a, path_or_hf_repo="mlx-community/whisper-large-v3-turbo", language="en", word_timestamps=True)
        ws = [w for s in r["segments"] for w in s.get("words", [])]
        toks = []  # (token, start, end)
        for w in ws:
            for tk in words_of(w["word"]):
                toks.append((tk, w["start"], w["end"]))
        seq = [x[0] for x in toks]
        f = find(seq, v["first"])
        if not f:
            print("!! first not found", v["id"], " ".join(seq)[:300]); continue
        l = find(seq, v["last"], f[0], last=v.get("last_occ", "last") == "last")
        if not l:
            print("!! last not found", v["id"], " ".join(seq)[:300]); continue
        s, e = toks[f[0]][1] - PAD_IN, toks[l[0] + l[1] - 1][2] + PAD_OUT
        text = " ".join(seq[f[0]:l[0] + l[1]])
        dst = os.path.join(out, v["id"] + ".wav")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{max(0, s):.2f}", "-to", f"{e:.2f}", "-i", a,
                        "-af", "loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:d=0.05", "-ar", "48000", "-ac", "2", dst], check=True)
        s0 = max(0, s)
        words = [[tk, round(ts - s0, 2), round(te - s0, 2)] for tk, ts, te in toks[f[0]:l[0] + l[1]]]
        idx[v["id"]] = {"text": text, "dur": round(e - s0, 2), "src": f"{v['vid']}@{t0 + s:.1f}", "words": words}
        json.dump(idx, open(idx_path, "w"), indent=1)
        print(f"{v['id']} {idx[v['id']]['dur']}s: {text}", flush=True)


if __name__ == "__main__":
    main()
