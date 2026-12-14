#!/usr/bin/env python3
"""Generate the parity fixtures for src/pipeline/*.mjs by running the Python pipeline
(youtube/zh_subs) on real inputs. Run:

    python3 -I app/subtitle-studio/test/fixtures/gen_pipeline.py [WORK_DIR]

WORK_DIR defaults to ../../../../youtube/work of the main checkout (untracked; it holds the
recordings). The committed fixtures are what the tests read, so this only has to be re-run
when the Python changes. Needs the repo's Python deps (opencc-python-reimplemented); installs
nothing.

Privacy: the repo is public, so the fixtures hold only worship lyrics and generic teaching
text. Chinese lines containing a Latin letter (names) are dropped from the s2tw sample, and
the sermon window is chosen to avoid personal stories. The Farsi lines are borrowed from
another, unrelated sentence of a generic passage: parity does not need them to match.

Writes (next to this file): s2tw.json, pipeline.json.
"""
import glob, json, pathlib, random, re, sys, tempfile

HERE = pathlib.Path(__file__).resolve().parent
ZH = HERE.parents[3] / "youtube" / "zh_subs"
sys.path.insert(0, str(ZH))
WORK = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else "/Users/charles/work/heartbeat/youtube/work")

import asr_suspects, bilingual_ass, build_bilingual, cjk, fa, filter_song, qa_bilingual, service
import sentences as sentmod
import to_traditional

rnd = random.Random(20261213)
has_latin = re.compile(r"[A-Za-z]")

def dump(name, obj):
    (HERE / name).write_text(json.dumps(obj, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {name}  {(HERE / name).stat().st_size / 1024:.0f} KB")

# ---- 1. s2tw ---------------------------------------------------------------------------
# Lines that could be about a person (family, health, grief, names, roles) are left out, and
# so are two recordings whose sermons were personal. Only generic teaching text is committed.
SKIP_DIRS = {"T2gyxvhC2T4", "20261122-prerec"}
SENSITIVE_HANS = re.compile("抑郁|自杀|离世|去世|癌|葬|死|病|父亲|母亲|妈|爸|儿子|女儿|丈夫|妻|太太|老公|婚|孕|失业|债|牧师|挣扎|一位|朋友|同工|老师|弟兄|姊妹|姐妹|医院|悲伤|哭")
SENSITIVE_HANT = re.compile("憂鬱|抑鬱|自殺|離世|去世|癌|葬|死|病|父親|母親|媽|爸|兒子|女兒|丈夫|妻|太太|老公|婚|孕|失業|債|牧師|掙扎|一位|朋友|同工|老師|弟兄|姊妹|姐妹|醫院|悲傷|哭")
corpus = []
for p in sorted(WORK.glob("*/batches/zh_*.json")):
    if p.parts[-3] in SKIP_DIRS:
        continue
    for t in json.load(open(p))["translations"]:
        z = t.get("zh", "").strip()
        if z:
            corpus.append(z)
corpus = [z for z in dict.fromkeys(corpus) if not has_latin.search(z) and not SENSITIVE_HANS.search(z)]
# Hant lines too (the QA pass converts finished Traditional text and expects no change)
hant = []
for p in sorted(WORK.glob("*/sermon.zh-Hant.srt")):
    if p.parts[-2] in SKIP_DIRS:
        continue
    for b in re.split(r"\n\s*\n", p.read_text(encoding="utf-8").strip()):
        hant += [l for l in b.split("\n")[2:] if l.strip() and not has_latin.search(l) and not SENSITIVE_HANT.search(l)]
hant = list(dict.fromkeys(hant))
print("corpus lines (no Latin):", len(corpus), " Hant lines:", len(hant))

def conv_rows(lines, variant):
    return [[l, to_traditional.convert(l, variant)] for l in lines]

sample = rnd.sample(corpus, 520)
# every line whose conversion hinges on a known-ambiguous character is worth keeping
hot = [l for l in corpus if re.search("[里后干只几余表面发周象托]", l)]
sample = list(dict.fromkeys(sample + rnd.sample(hot, 160)))
rows_tw = conv_rows(sample, "tw")
rows_hk = conv_rows(rnd.sample(corpus, 120), "hk")
hant_rows = conv_rows(rnd.sample(hant, 60), "tw")
locative = [[s, to_traditional.fix_locative_li(s)] for s in
            ["教會里面", "拉里來了", "走了三公里", "聖經里說", "書里有", "我家里", "心里平安", "世界里"]]
dump("s2tw.json", {"note": "Python opencc-python-reimplemented s2tw/s2hk output", "tw": rows_tw, "hk": rows_hk,
                   "hant_tw": hant_rows, "locative": locative})

# ---- 2. a realistic ~100 sentence recording ---------------------------------------------
def words_of(asr):
    return sentmod.flatten(asr)

def slice_words(asr, t0, t1, drop=()):
    """Words of asr with start in [t0,t1), minus the (a,b) spans in drop, as segments of <=1 sentence-ish."""
    segs = []
    for s in asr["segments"]:
        ws = [w for w in s.get("words", []) if t0 <= w["s"] < t1 and not any(a <= w["s"] < b for a, b in drop)]
        if ws:
            segs.append({**{k: s[k] for k in ("avg_logprob", "no_speech_prob") if k in s},
                         "start": ws[0]["s"], "end": ws[-1]["e"],
                         "text": "".join(w["w"] for w in ws), "words": [dict(w) for w in ws]})
    return segs

def shifted(segs, start_at):
    d = start_at - segs[0]["start"]
    out = []
    for s in segs:
        out.append({**s, "start": round(s["start"] + d, 3), "end": round(s["end"] + d, 3),
                    "words": [{**w, "s": round(w["s"] + d, 3), "e": round(w["e"] + d, 3)} for w in s["words"]]})
    return out

a_t2 = json.load(open(WORK / "T2gyxvhC2T4" / "asr_en.json"))
a_gr = json.load(open(WORK / "GrJrEeRagdg" / "asr_en.json"))
a_3a = json.load(open(WORK / "3A0lSUV2-84" / "asr_en.json"))
c_halluc = shifted(slice_words(a_t2, 0, 130), 0.0)                        # "Thank you." loops
c_song = slice_words(a_gr, 1166, 1830)                                    # worship lyrics
c_talk = slice_words(a_3a, 2362, 2850, drop=[(2721, 2736), (2774.5, 2776), (2425, 2440), (2799.5, 2803)])  # generic teaching
segs, t = list(c_halluc), c_halluc[-1]["end"] + 40.0
for part in (c_song, c_talk):
    sh = shifted(part, t)
    segs += sh
    t = sh[-1]["end"] + 15.0
asr = {"offset": 0.0, "elapsed_sec": 0.0, "segments": segs}
words = words_of(asr)
print("synthetic recording:", len(segs), "segments", len(words), "words")

work = pathlib.Path(tempfile.mkdtemp(prefix="gen_pipeline_"))
(work / "asr_en.json").write_text(json.dumps(asr, ensure_ascii=False), encoding="utf-8")
sents = service.make_sentences(work)              # the real function, on a real workdir
from collections import Counter
print("sentences:", len(sents), dict(Counter(s["kind"] for s in sents)))
span = service.guess_span(sents)
print("guess_span:", span)

def span_case(name, ss):
    return {"name": name, "sentences": ss, "span": list(service.guess_span(ss))}
def mk(kind, a, b, text="x y"):
    return {"kind": kind, "start": a, "end": b, "text": text}
span_cases = [
    span_case("real", sents),
    span_case("no speech", [mk("song", 0, 100), mk("halluc", 100, 110)]),
    span_case("empty", []),
    span_case("no song: longest stretch", [mk("speech", 0, 50), mk("speech", 60, 70), mk("speech", 400, 700), mk("speech", 710, 720)]),
    span_case("bridge: short song inside speech", [mk("speech", 0, 100), mk("song", 100, 130), mk("speech", 130, 400)]),
    span_case("first real song picks the later stretch", [mk("speech", 0, 900), mk("song", 900, 1000), mk("speech", 1000, 1100), mk("song", 1100, 1200), mk("speech", 1200, 1400)]),
    span_case("tie goes to the first", [mk("speech", 0, 100), mk("song", 100, 200), mk("speech", 200, 300), mk("song", 300, 400), mk("speech", 400, 500)]),
]

hash_cases = [[t, service.text_hash(t)] for t in ["", "a", "Thank you.", "你好，世界", "emoji \U0001F600 test", "x" * 200, "é à ü"]]

# ---- 3. suspects -----------------------------------------------------------------------
vocab_txt = (ZH / "asr_vocab.txt").read_text()
extra = "Exodus 17, Amalek, Heartbeat Church"
prompt = asr_suspects.vocab_prompt(extra)
dur = words[-1]["e"] + 3.0

def heard(a, b, kind):
    """A plausible re-hearing of audio[a:b]: Whisper words with absolute times."""
    out = []
    for k, w in enumerate(words):
        if not (a <= w["s"] < b):
            continue
        if kind == "A":
            txt = w["w"] if k % 9 else " " + w["w"].strip().upper()
            out.append([round(w["s"], 2), round(w["e"], 2), txt])
        else:
            if k % 11 == 0:
                continue                              # drops a word
            out.append([round(w["s"] + 0.07, 2), round(w["e"] + 0.07, 2), w["w"]])
    return out

def suspect_set(low_p, mean_p):
    ids = [i for i, s in enumerate(sents) if asr_suspects.suspect(s, low_p, mean_p)]
    wins = asr_suspects.windows(sents, ids, dur)
    print(f"suspects at {low_p}/{mean_p}:", len(ids), "windows:", len(wins))
    asr_alts = {"windows": [{"a": w["a"], "b": w["b"], "heard": {"large-v3+vocab": heard(w["a"], w["b"], "A"),
                                                                  "turbo+vocab": heard(w["a"], w["b"], "B")}}
                            for w in wins]}
    # what asr_suspects.main + service.suspects do with those hearings (Whisper itself is not run here)
    alts = {}
    for name in ("large-v3+vocab", "turbo+vocab"):
        for w, got in zip(wins, asr_alts["windows"]):
            ws = [tuple(x) for x in got["heard"][name]]
            for i in w["ids"]:
                alts.setdefault(i, {})[name] = asr_suspects.words_in(ws, sents[i]["start"], sents[i]["end"])
    mine = lambda i, al: {"words": [w for _, w, _ in sents[i].get("low", [])], "mean_p": sents[i]["mean_p"],
                          "alts": al, "en": sents[i].get("en", sents[i]["text"])}
    return {"low_p": low_p, "mean_p": mean_p, "ids": ids, "windows": wins, "asr_alts": asr_alts,
            "expected": {sents[i]["sid"]: mine(i, alts.get(i, {})) for i in ids},
            "expected_no_alts": {sents[i]["sid"]: mine(i, {}) for i in ids}}

low_p, mean_p = 0.45, 0.75
suspect_sets = [suspect_set(0.45, 0.75), suspect_set(0.8, 0.93), suspect_set(0.97, 0.99)]
suspect_cases = [[s, asr_suspects.suspect(s, low_p, mean_p)] for s in
                 [{"kind": "speech", "min_p": 0.4, "mean_p": 0.9}, {"kind": "speech", "min_p": 0.5, "mean_p": 0.7},
                  {"kind": "speech", "min_p": 0.5, "mean_p": 0.8}, {"kind": "song", "min_p": 0.1, "mean_p": 0.1},
                  {"kind": "speech"}, {"kind": "speech", "min_p": 0.45, "mean_p": 0.75}]]
words_in_cases = [{"words": [[1.0, 1.4, " Hello"], [1.4, 1.8, "  there,"], [2.0, 2.4, " world"], [9.0, 9.5, " far"]],
                   "s": s, "e": e, "out": asr_suspects.words_in([(1.0, 1.4, " Hello"), (1.4, 1.8, "  there,"), (2.0, 2.4, " world"), (9.0, 9.5, " far")], s, e)}
                  for s, e in [(1.0, 2.4), (1.5, 1.6), (2.4, 2.5), (8, 10), (3, 4)]]

# ---- 4. translations for the cues ------------------------------------------------------
marked3 = json.load(open(WORK / "3A0lSUV2-84" / "sentences_marked.json"))["sentences"]
zh3 = {}
for p in sorted(glob.glob(str(WORK / "3A0lSUV2-84" / "batches" / "zh_*.json"))):
    for t in json.load(open(p))["translations"]:
        zh3[t["id"]] = t["zh"].strip()
by_start = {round(m["start"], 1): zh3.get(i) for i, m in enumerate(marked3)}
t2m = json.load(open(WORK / "T2gyxvhC2T4" / "sentences_marked.json"))["sentences"]
fa2 = {}
for p in sorted(glob.glob(str(WORK / "T2gyxvhC2T4" / "batches" / "fa_*.json"))):
    for t in json.load(open(p))["translations"]:
        fa2[t["id"]] = t["fa"].strip()
# generic Farsi lines to borrow (sermon body, no names or personal stories)
bad = re.compile(r"Christine|funeral|wife|husband|mom|dad|my son|died|death|SBO|hospital|\bJames\b|Kevin|Judy|Asha|Alex|Rachel|Johan", re.I)
# only the John 10 passage and the teaching around it (sentence numbers checked by hand)
fa_pool = [fa2[i] for i in list(range(476, 500)) + list(range(520, 546))
           if i in fa2 and not bad.search(t2m[i]["text"]) and not has_latin.search(fa2[i])]
print("farsi pool:", len(fa_pool))

# the sentences that came from the teaching slice: match their original start in 3A0l by text
orig_text = {m["text"].strip(): zh3.get(i) for i, m in enumerate(marked3)}
zh_t, fa_t = {}, {}
k = 0
for s in sents:
    if s["kind"] != "speech":
        continue
    z = orig_text.get(s["text"].strip())
    # opencc-python-reimplemented and opencc-js differ on a few characters (dictionary versions,
    # see s2tw.json); the cue parity test must not trip on those, so such lines are left out here
    if z and not has_latin.search(z) and not SENSITIVE_HANS.search(z) and not re.search("[象周里发托只霉伙]", z):
        zh_t[s["sid"]] = z
    if z:
        fa_t[s["sid"]] = fa_pool[k % len(fa_pool)]
        k += 1
speech_sids = [s["sid"] for s in sents if s["kind"] == "speech"]
# edge cases: a missing zh, a blank fa, curly quotes, the Latin-name space rule
zh_t.pop(speech_sids[3], None)
fa_t[speech_sids[5]] = "   "
if speech_sids[7] in zh_t:
    zh_t[speech_sids[7]] = "他说“你要来”，‘好’。 Dallas Willard 说： 习惯 很重要"
translations = {"zh": zh_t, "fa": fa_t}
print("translated speech lines: zh", len(zh_t), "fa", len(fa_t), "of", len(speech_sids))

mid = span[0] + 0.5 * (span[1] - span[0])
cue_cases = []
for name, langs, sp, kw in [
    ("both, no span", ["fa", "zh"], None, {}),
    ("both, span clipped mid-sentence", ["fa", "zh"], [span[0] + 7.3, mid], {}),
    ("zh only, hk", ["zh"], list(span), {"variant": "hk"}),
    ("fa only", ["fa"], list(span), {}),
    ("both, wide lines, linger", ["zh", "fa"], list(span), {"zh_max": 27, "fa_max": 72, "linger": 0.3}),
    ("both, narrow lines", ["fa", "zh"], list(span), {"zh_max": 12, "fa_max": 28}),
]:
    cues = build_bilingual.build_cues(sents, translations, langs, tuple(sp) if sp else None, **kw)
    cue_cases.append({"name": name, "langs": langs, "span": sp, "kw": kw, "cues": cues})
    print(f"cues[{name}]: {len(cues)}")

# ---- 5. ass + qa -----------------------------------------------------------------------
base_cues = cue_cases[0]["cues"]
odd = [
    {"start": 5.0, "end": 7.5, "zh": "括號 {這樣} 和反斜線\\N在這裡", "fa": "سلام {دنیا} \\N خط", "en": "x", "id": "s1"},
    {"start": 7.6, "end": 8.0, "zh": "短", "fa": "کوتاه", "en": "x", "id": "s2"},
    {"start": 8.0, "end": 12.0, "zh": "只有中文一行", "en": "x", "id": "s3"},
    {"start": 12.0, "end": 14.0, "fa": "Hello مرحبا Latin first", "en": "x", "id": "s4"},
    {"start": 3661.5, "end": 3662.999, "zh": "過一個小時", "fa": "یک ساعت", "en": "x", "id": "s5"},
    {"start": 1.0, "end": 2.0, "zh": "多行\n文字", "fa": "خط\r\nدو", "en": "x", "id": "s6"},
]
styles = [None,
          {"layout": "split", "subs": [{"lang": "fa", "size": "L", "pos": "top", "look": "outline", "color": "white"}, {"lang": "zh", "size": "L", "pos": "bottom", "look": "outline", "color": "white"}]},
          {"layout": "stacked", "subs": [{"lang": "zh", "size": "XL", "pos": "top", "look": "box", "color": "yellow"}, {"lang": "fa", "size": "M", "pos": "top", "look": "outline", "color": "white"}]},
          {"layout": "custom", "subs": [{"lang": "fa", "size": "XL", "pos": "top", "look": "box", "color": "yellow"}, {"lang": "zh", "size": "M", "pos": "top", "look": "outline", "color": "white"}]},
          {"layout": "custom", "subs": [{"lang": "zh", "size": "L", "pos": "bottom", "look": "outline", "color": "white"}, {"lang": "fa", "size": "L", "pos": "bottom", "look": "box", "color": "white"}]},
          {"layout": "custom", "subs": [{"lang": "zh", "size": "M", "pos": "top", "look": "box", "color": "yellow"}]},
          {"layout": "split", "subs": [{"lang": "fa", "size": "XL", "pos": "bottom", "look": "outline", "color": "white"}]}]
ass_cases = []
for cues_name, cues in (("pipeline", base_cues), ("odd", odd)):
    for st in (styles if cues_name == "odd" else [None, styles[2]]):
        for t0 in (0.0, 6.0):
            ass_cases.append({"cues": cues_name, "style": st, "t0": t0, "out": bilingual_ass.ass(cues, t0, style=st)})
    for lay in ("split", "stacked"):
        ass_cases.append({"cues": cues_name, "layout": lay, "t0": 2243.0, "zh_size": 80, "fa_size": 84, "bottom": 30,
                          "out": bilingual_ass.ass(cues, 2243.0, lay, 80, 84, 30)})
bad_styles = [None, [], {}, {"layout": "split"}, {"layout": "wide", "subs": []}, {"layout": "split", "subs": []},
              {"layout": "split", "subs": [{"lang": "zh"}]},
              {"layout": "split", "subs": [{"lang": "xx", "size": "L", "pos": "top", "look": "outline", "color": "white"}]},
              {"layout": "split", "subs": [{"lang": "zh", "size": "L", "pos": "top", "look": "outline", "color": "white"}] * 2},
              {"layout": "split", "subs": [{"lang": "zh", "size": "HUGE", "pos": "top", "look": "outline", "color": "white"}]},
              {"layout": "split", "subs": [{"lang": "zh", "size": "L", "pos": "top", "look": "outline", "color": "white", "extra": 1}]},
              {"layout": "split", "subs": [{"lang": "zh", "size": 90, "pos": "top", "look": "outline", "color": "white"}]},
              {"layout": "split", "subs": [{"lang": "fa", "size": "L", "pos": "top", "look": "outline", "color": "red"}]}]
style_errors = []
for st in bad_styles:
    try:
        bilingual_ass.validate_style(st)
        style_errors.append({"style": st, "error": None})
    except ValueError as e:
        style_errors.append({"style": st, "error": str(e)})
ts_cases = [[t, bilingual_ass.ts(t)] for t in (-1, 0, 0.004, 0.005, 0.015, 0.025, 1.005, 59.994, 59.995, 59.999, 61.5, 3599.999, 3600, 7322.255, 1e5 + 0.125)]
esc_cases = [[s, bilingual_ass.esc(s)] for s in ["plain", "{a}", "\\N", "a\r\nb", "混合{x}\\y"]]

qa_cues = [
    {"start": 0.0, "end": 3.0, "zh": "正常的一行字幕", "fa": "یک خط معمولی", "en": "x"},
    {"start": 2.5, "end": 2.9, "zh": "这行里有简体字", "fa": "اين نوشته عربي است ك", "en": "x"},       # overlap, short, simplified, Arabic forms
    {"start": 3.0, "end": 5.0, "zh": "字" * 30, "fa": "ف" * 70, "en": "x"},                          # too wide
    {"start": 5.0, "end": 5.5, "zh": "太快太快太快太快太快太快太快太快", "fa": "ف" * 40, "en": "x"},   # too fast
    {"start": 6.0, "end": 9.0, "zh": "  ", "fa": "", "en": "x"},                                       # empty
    {"start": 9.5, "end": 12.0, "fa": "الله و مسجد و نماز و حضرت عیسی", "en": "x"},                    # avoid words, one language
    {"start": 12.0, "end": 14.0, "zh": "ABC" * 4 + "加" * 11, "en": "x"},                              # half-width counting: 22.5 wide
    {"start": 14.0, "end": 14.5, "zh": "繁體字沒問題", "en": "x"},
]
qa_cases = []
for name, cues in (("pipeline", base_cues), ("synthetic", qa_cues), ("odd", odd)):
    for zmax, fmax in ((22, 50), (12, 28)):
        issues, warn = qa_bilingual.text_checks(cues, zmax, fmax)
        qa_cases.append({"cues": name, "zh_max": zmax, "fa_max": fmax, "issues": issues, "warn": warn})

constants = {"fa_avoid": fa.AVOID, "fa_break_after": fa.BREAK_AFTER, "fa_rlm": fa.RLM, "fa_max": fa.MAX_CHARS,
             "fa_cps": fa.CHARS_PER_SEC, "cjk": {"BREAK_AFTER": cjk.BREAK_AFTER, "NO_LINE_START": cjk.NO_LINE_START,
                                                "NO_LINE_END": cjk.NO_LINE_END, "CHARS_PER_SEC": cjk.CHARS_PER_SEC},
             "zh_max": build_bilingual.ZH_MAX, "sep": build_bilingual.build_srt.SEP,
             "locative": to_traditional.LOCATIVE_BEFORE_LI}
fa_cases = [[t, fa.normalise(t)] for t in ["ي ك ى", "  a \t b\n c  ", "‏سلام‎", "سلام"]]
fa_split = [[t, n, fa.split_text(t, n)] for t in fa_pool[:25] for n in (1, 2, 3, 5)]
zh_split = [[t, n, build_bilingual.zh_split(t, n)] for t in
            [z for z in list(zh_t.values())[:40]] + ["Practicing the Way 是一本书", "他说「好」。然后走了，不回头！"] for n in (1, 2, 3, 4)]

dump("pipeline.json", {
    "asr": asr, "sentences": sents, "span": list(span), "span_cases": span_cases, "hash_cases": hash_cases,
    "vocab_txt": vocab_txt, "vocab_extra": extra, "prompt": prompt,
    "suspects": {"dur": dur, "sets": suspect_sets, "cases": suspect_cases, "words_in": words_in_cases},
    "translations": translations, "cue_cases": cue_cases,
    "odd_cues": odd, "qa_cues": qa_cues, "styles": styles, "ass_cases": ass_cases, "style_errors": style_errors,
    "ts_cases": ts_cases, "esc_cases": esc_cases, "qa_cases": qa_cases, "constants": constants,
    "fa_normalise": fa_cases, "fa_split": fa_split, "zh_split": zh_split,
})
