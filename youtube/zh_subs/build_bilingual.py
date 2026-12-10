#!/usr/bin/env python3
"""Assemble the bilingual Farsi + Traditional Chinese track: one line of each.

Takes the same sentence-level translations as build_srt.py (zh_*.json, in
Simplified) plus the Farsi ones (fa_*.json), and lays each sentence across the
span its English occupied as cues holding ONE Chinese line and ONE Farsi line.
Single lines are deliberate: two languages of two lines each would cover a
third of the frame.

Both languages share every cue's timing. Each viewer reads only their own line,
so the two halves of a cue need not match word for word; what matters is that
each stays with the speech. A long sentence is therefore cut into the same
number of pieces in both languages, each at its own natural break, and timed by
how much of the sentence it carries.

Output is a cues JSON in full-video time ({start,end,zh,fa,en}); render it with
bilingual_ass.py and check it with qa_bilingual.py.
"""
import argparse, json, math, pathlib, re, sys
sys.path.insert(0, str(pathlib.Path(__file__).parent))
import cjk, fa, build_srt
from to_traditional import convert

ZH_MAX      = 22      # Traditional chars per line; ~1400 px at ZH size 90
SEP         = build_srt.SEP
MIN_DUR     = 1.0     # no piece of a split sentence shorter than this

def load(batchdir, lang):
    out = {}
    for p in sorted(pathlib.Path(batchdir).glob(f"{lang}_*.json")):
        for t in json.load(open(p))["translations"]:
            if str(t.get(lang, "")).strip():
                out[int(t["id"])] = t[lang].strip()
    return out

def clean_zh(text):
    # as cjk.cues_for: drop the translator's stray spaces, but keep the space
    # inside a Latin name ("Julie Kim", not "JulieKim")
    text = re.sub(r"\s+", " ", text.strip())
    text = re.sub(r"(?<=[0-9A-Za-z]) (?=[0-9A-Za-z])", "\x00", text)
    return text.replace(" ", "").replace("\x00", " ")

def zh_split(text, n):
    """Cut Chinese into n pieces of similar width.

    cjk.split_text only cuts at punctuation, which suits two-line cues but not
    single lines: a sentence with one comma comes out as one long piece and a
    run of one-character slivers. Here a cut prefers punctuation near each
    target but falls back to any legal point, never inside a Latin word or
    before closing punctuation.
    """
    if n <= 1 or len(text) < 2:
        return [text]
    widths, acc = [], 0.0
    for ch in text:
        acc += cjk.visual_len(ch)
        widths.append(acc)                         # width up to and including text[i]
    total = widths[-1]
    ok = [i for i in range(1, len(text))
          if not cjk._midword(text, i) and text[i] not in cjk.NO_LINE_START
          and text[i - 1] not in cjk.NO_LINE_END]
    cuts, last = [], 0
    for k in range(1, n):
        target, window = total * k / n, total / n * 0.25
        cand = [i for i in ok if i > last and len(text) - i >= n - k]
        if not cand:
            break
        punct = [i for i in cand if text[i - 1] in cjk.BREAK_AFTER
                 and abs(widths[i - 1] - target) <= window]
        best = min(punct or cand, key=lambda i: abs(widths[i - 1] - target))
        cuts.append(best)
        last = best
    bounds = [0] + cuts + [len(text)]
    return [text[a:b] for a, b in zip(bounds, bounds[1:]) if b > a]

# Taiwan and Hong Kong quote with corner brackets. Curly quotes are proportional
# in Noto CJK and leave a visible hole before the next full-width mark.
QUOTES = str.maketrans({"\u201c": "「", "\u201d": "」", "\u2018": "『", "\u2019": "』"})

def overflow(zh_parts, fa_parts, zh_max, fa_max):
    return (any(cjk.visual_len(p) > zh_max for p in zh_parts)
            or any(len(p) > fa_max for p in fa_parts))

def split_pair(zh, fat, dur, zh_max=ZH_MAX, fa_max=fa.MAX_CHARS):
    """Cut one sentence into n (zh, fa, weight) pieces that each fit one line."""
    n = max(1, math.ceil(cjk.visual_len(zh) / zh_max), math.ceil(len(fat) / fa_max))
    # Avoid slivers, but a line too wide for the frame is worse: WrapStyle 2
    # never wraps, so it would run off both edges. Width wins over duration.
    cap = max(n, int(dur / MIN_DUR)) + 2
    while True:
        zp, fp = zh_split(zh, n), fa.split_text(fat, n)
        k = min(len(zp), len(fp))                  # a short side can't split further
        if k < n:
            zp, fp = zh_split(zh, k), fa.split_text(fat, k)
        if not overflow(zp, fp, zh_max, fa_max) or n >= cap or k < n:
            break
        n += 1
    m = min(len(zp), len(fp))
    zp, fp = zp[:m - 1] + ["".join(zp[m - 1:])], fp[:m - 1] + [" ".join(fp[m - 1:])]
    zt, ft = sum(cjk.visual_len(p) for p in zp) or 1, sum(len(p) for p in fp) or 1
    return [(z, f, (cjk.visual_len(z) / zt + len(f) / ft) / 2) for z, f in zip(zp, fp)]

def split_one(text, dur, is_zh, zh_max=ZH_MAX, fa_max=fa.MAX_CHARS):
    """A one-language job: cut one sentence into (text, weight) pieces that fit a line."""
    wid = cjk.visual_len if is_zh else len
    n = max(1, math.ceil(wid(text) / (zh_max if is_zh else fa_max)))
    parts = zh_split(text, n) if is_zh else fa.split_text(text, n)
    tot = sum(wid(p) for p in parts) or 1
    return [(p, wid(p) / tot) for p in parts]

def build(marked, zh, fat, offset, variant="tw", zh_max=ZH_MAX, fa_max=fa.MAX_CHARS, linger=0.0):
    """zh or fat may be None for a one-language job; that language's key is then
    absent from every cue. With both given, the output is what it always was."""
    sents = marked["sentences"]
    keep = [i for i, s in enumerate(sents) if s["kind"] == "speech"
            and (zh is None or i in zh) and (fat is None or i in fat)]
    cues = []
    for n, i in enumerate(keep):
        s = sents[i]
        t1 = s["end"]
        if n + 1 < len(keep):                      # never run into the next sentence
            t1 = min(t1, sents[keep[n + 1]]["start"] - SEP)
        t0, t1 = s["start"], max(t1, s["start"] + 0.01)
        words = s.get("text", "").split()
        z = None if zh is None else convert(clean_zh(zh[i]), variant).translate(QUOTES)
        f = None if fat is None else fa.normalise(fat[i])
        if z is not None and f is not None:
            pieces = split_pair(z, f, t1 - t0, zh_max, fa_max)
        elif z is not None:
            pieces = [(p, None, w) for p, w in split_one(z, t1 - t0, True, zh_max, fa_max)]
        else:
            pieces = [(None, p, w) for p, w in split_one(f, t1 - t0, False, zh_max, fa_max)]
        t, w0, acc = t0, 0, 0.0
        for k, (zp, fp, weight) in enumerate(pieces):
            acc += weight
            end = t1 if k == len(pieces) - 1 else t0 + (t1 - t0) * acc
            w1 = len(words) if k == len(pieces) - 1 else round(len(words) * acc)
            cues.append([t + offset, end + offset, zp, fp, " ".join(words[w0:w1]), i])
            t, w0 = end, w1
    cues.sort(key=lambda c: c[0])
    # hold a short cue long enough to read either line, borrowing silence only
    for k, c in enumerate(cues):
        need = max(1.0, cjk.visual_len(c[2] or "") / cjk.CHARS_PER_SEC, len(c[3] or "") / fa.CHARS_PER_SEC)
        if c[1] - c[0] >= need:
            continue
        ceiling = (cues[k + 1][0] - SEP) if k + 1 < len(cues) else c[1] + need
        c[1] = max(c[1], min(c[0] + need, ceiling))
    # linger: keep each cue up a little into the pause after it, so a line
    # doesn't vanish the instant the words end (never into the next cue)
    if linger > 0:
        for k, c in enumerate(cues):
            nxt = cues[k + 1][0] - SEP if k + 1 < len(cues) else c[1] + linger
            c[1] = max(c[1], min(c[1] + linger, nxt))
    cues = _merge_slivers(build_srt._enforce_order(cues), zh_max=zh_max, fa_max=fa_max)
    return [{"start": round(c[0], 3), "end": round(c[1], 3),
             **({"zh": c[2]} if c[2] is not None else {}),
             **({"fa": c[3]} if c[3] is not None else {}),
             "en": c[4], "id": c[5]} for c in cues]

def _in_span(sentences, span):
    """Sentences overlapping span, with times clipped to it. A cut that lands inside
    a sentence (98-105 s, span from 100) keeps that sentence's tail instead of
    dropping a line the viewer can hear."""
    if span is None:
        return list(sentences)
    out = []
    for s in sentences:
        if s["end"] <= span[0] + 1e-6 or s["start"] >= span[1]:
            continue
        if s["start"] < span[0] or s["end"] > span[1]:
            s = {**s, "start": max(s["start"], span[0]), "end": min(s["end"], span[1])}
        out.append(s)
    return out

def build_cues(sentences, translations, langs, span=None, variant="tw",
               zh_max=ZH_MAX, fa_max=fa.MAX_CHARS, linger=0.0):
    """Cues for the service: sentences keyed by stable `sid`, translations by sid.

    langs is any non-empty subset of ("fa", "zh"); the cue holds a key only for
    the languages asked for. Sentence times are full-recording time (offset 0),
    so cues come out in full-video time; `span` = (start, end) keeps the
    sentences that overlap the sermon, clipped to it. A sentence missing a chosen
    language's translation is skipped, as in the CLI. `id` in each cue is the sid.
    """
    langs = list(dict.fromkeys(langs))
    if not langs or any(l not in ("fa", "zh") for l in langs):
        raise ValueError(f"langs must be a non-empty subset of fa, zh: {langs!r}")
    sents = _in_span(sentences, span)
    pick = lambda lang: ({i: translations[lang][s["sid"]] for i, s in enumerate(sents)
                          if str(translations.get(lang, {}).get(s["sid"], "")).strip()}
                         if lang in langs else None)
    cues = build({"sentences": sents}, pick("zh"), pick("fa"), 0.0, variant,
                 zh_max, fa_max, linger)
    for c in cues:
        c["id"] = sents[c["id"]]["sid"]
    return cues

def _merge_slivers(cues, min_dur=0.7, max_gap=0.45, zh_max=ZH_MAX, fa_max=fa.MAX_CHARS):
    """Join a cue too short to read to a neighbour when both lines still fit.

    Rapid-fire interjections ("Yeah." "Right.") have no silence after them to
    borrow, so lengthening cannot help; a 0.3 s subtitle is simply unread.
    """
    k = 0
    while k < len(cues):
        c = cues[k]
        if c[1] - c[0] >= min_dur:
            k += 1
            continue
        for j in (k + 1, k - 1):                   # prefer merging forward
            if not 0 <= j < len(cues):
                continue
            a, b = sorted((k, j))
            zh = None if cues[a][2] is None else cues[a][2] + cues[b][2]
            fat = None if cues[a][3] is None else cues[a][3] + " " + cues[b][3]
            if (cues[b][0] - cues[a][1] <= max_gap
                    and cjk.visual_len(zh or "") <= zh_max and len(fat or "") <= fa_max):
                cues[a] = [cues[a][0], cues[b][1], zh, fat,
                           (cues[a][4] + " " + cues[b][4]).strip(), cues[a][5]]
                del cues[b]
                k = max(a - 1, 0)
                break
        else:
            k += 1
    return cues

if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("marked",  help="sentences_marked.json (or sentences_edited.json)")
    ap.add_argument("batches", help="directory holding zh_*.json and fa_*.json")
    ap.add_argument("out",     help="output cues JSON, e.g. sermon.fa-zhHant.cues.json")
    ap.add_argument("--variant", default="tw", choices=["tw", "hk"])
    ap.add_argument("--zh-max", type=int, default=ZH_MAX,
                    help="Chinese chars per line; 27 fits 1920px at size 90 (measured 2026-11-15, ~62 px/char)")
    ap.add_argument("--fa-max", type=int, default=fa.MAX_CHARS,
                    help="Farsi chars per line; 72 fits 1920px at size 94 (~22 px/char). Wider is fine with --layout split")
    ap.add_argument("--linger", type=float, default=0.0, help="seconds a cue may stay into the following silence")
    ap.add_argument("--fa-overrides", help="JSON {id: farsi} -- human Farsi, used verbatim")
    a = ap.parse_args()

    marked = json.load(open(a.marked))
    zh, fat = load(a.batches, "zh"), load(a.batches, "fa")
    if a.fa_overrides:
        fat.update({int(k): v for k, v in json.load(open(a.fa_overrides)).items() if v.strip()})
    speech = [i for i, s in enumerate(marked["sentences"]) if s["kind"] == "speech"]
    cues = build(marked, zh, fat, marked.get("offset", 0.0), a.variant, a.zh_max, a.fa_max, a.linger)
    pathlib.Path(a.out).write_text(json.dumps(cues, ensure_ascii=False, indent=1), encoding="utf-8")

    print(f"speech sentences : {len(speech)}")
    for lang, d in (("zh", zh), ("fa", fat)):
        miss = [i for i in speech if i not in d]
        print(f"  {lang} coverage    : {100 * (len(speech) - len(miss)) / max(len(speech), 1):.1f}%"
              + (f"  missing {miss[:10]}" if miss else ""))
    print(f"cues written     : {len(cues)}")
    if cues:
        print(f"track spans      : {cues[0]['start']:.1f}s .. {cues[-1]['end']:.1f}s (full-video time)")
    print(f"wrote {a.out}")
