#!/usr/bin/env python3
"""Korean-only soft-subtitle SRT from sentences_marked.json + batches/ko_*.json.

Each English sentence's Korean is split at eojeol boundaries into cues of at most
two lines (KO_LINE cells each), timed proportionally over the sentence span.

    python build_ko_srt.py sentences_marked.json batches/ out.ko.srt
"""
import json, math, pathlib, sys
ZH_SUBS = pathlib.Path(__file__).resolve().parents[2] / "zh_subs"
sys.path.insert(0, str(ZH_SUBS))
import cjk, fa
from build_bilingual import load

W = cjk.visual_len
KO_LINE, SEP, KO_CPS = 22, 0.05, 9.0

def ts(t):
    ms = int(round(t * 1000)); h, ms = divmod(ms, 3600000); m, ms = divmod(ms, 60000); s, ms = divmod(ms, 1000)
    return f"{h:02}:{m:02}:{s:02},{ms:03}"

def two_lines(t):
    if W(t) <= KO_LINE:
        return t
    a, b = fa.split_text(t, 2)[:2] if len(fa.split_text(t, 2)) >= 2 else (t, "")
    return f"{a}\n{b}".strip()

def main(marked, batches, out):
    m = json.load(open(marked)); off = m.get("offset", 0.0); sents = m["sentences"]
    ko = load(batches, "ko")
    keep = [i for i, s in enumerate(sents) if s["kind"] == "speech"]
    miss = [i for i in keep if i not in ko]
    if miss:
        sys.exit(f"missing ko for ids {miss}")
    cues = []
    for n, i in enumerate(keep):
        s = sents[i]; t0 = s["start"]
        t1 = s["end"] if n + 1 == len(keep) else min(s["end"], sents[keep[n + 1]]["start"] - SEP)
        text = " ".join(ko[i].split())
        parts = fa.split_text(text, max(1, math.ceil(W(text) / (2 * KO_LINE))))
        tot = sum(W(p) for p in parts) or 1; t = t0
        for k, p in enumerate(parts):
            e = t1 if k == len(parts) - 1 else t + (t1 - t0) * W(p) / tot
            cues.append([t + off, e + off, two_lines(p)])
            t = e
    for k, c in enumerate(cues):  # linger into silence for readability
        need = max(1.0, W(c[2]) / KO_CPS)
        if c[1] - c[0] < need:
            ceil = cues[k + 1][0] - SEP if k + 1 < len(cues) else c[1] + need
            c[1] = max(c[1], min(c[0] + need, ceil))
    with open(out, "w", encoding="utf-8") as f:
        for k, (a, b, t) in enumerate(cues, 1):
            f.write(f"{k}\n{ts(max(a, 0))} --> {ts(b)}\n{t}\n\n")
    print(f"{len(cues)} cues -> {out}")

if __name__ == "__main__":
    main(*sys.argv[1:4])
