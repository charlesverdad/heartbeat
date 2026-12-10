#!/usr/bin/env python3
"""Translation-provider eval: does a cheap Azure deployment translate sermons as well as what we shipped?

The reference is a past bilingual job's cues.json (Claude Opus in-session, lightly
corrected by a person). Cues that share an `id` are one sentence, so they are merged
back into one source line. Contiguous windows are sampled (start / middle / end of the
sermon) so context matters as in production, and each window is translated through
provider.translate_batch exactly as runner stage_translating does it: same brief and
glossary, 3 untranslated lines of context_before, zh converted to Traditional (s2tw).

Nothing here stores sermon text: outputs go wherever --out says (keep it outside the repo).

    # offline: show the sample and the reference's own check results
    python3 eval_provider.py --dry-run --cues A/sermon.fa-zhHant.cues.json B/sermon.fa-zhHant.cues.json --out DIR
    # live (key and endpoint from the environment only)
    python3 eval_provider.py --cues ... --out DIR --candidate gpt-5.4-mini --candidate gpt-4.1-mini

Writes DIR/<lang>.<candidate>.json (lines + checks + summary), DIR/pairwise.<lang>.<candidate>.json
(blind {id, en, A, B}) and DIR/pairwise_key.json (which of A/B is the reference), DIR/summary.json.
"""
import argparse, concurrent.futures, json, pathlib, random, re, sys, time

HERE = pathlib.Path(__file__).parent
sys.path.insert(0, str(HERE))

LINES_PER_WINDOW = 40
CONTEXT = 3                      # as the runner's CONTEXT
# USD per 1M tokens (input, output): Azure Global Standard list prices, looked up 2026-12-11.
PRICES = {"gpt-5.4-mini": (0.75, 4.50), "gpt-4.1-mini": (0.40, 1.60),
          "gpt-6.2-astra": (8.00, 40.00), "gpt-6.2-sol": (2.00, 10.00)}  # astra: OpenAI list; Azure trackers disagree (4/20)
SECTIONS = ("bible_books", "names", "theology", "church")


# ---------------------------------------------------------------- reference

def lines_from_cues(cues):
    """Cue-level reference -> sentence lines [{id, en, fa, zh, start, end}], cues merged by id.
    Order of first appearance is kept. zh pieces join with no space, the rest with one."""
    out, idx = [], {}
    for c in cues:
        k = str(c["id"])
        if k not in idx:
            idx[k] = len(out)
            out.append({"id": k, "start": c["start"], "end": c["end"], "en": [], "fa": [], "zh": []})
        ln = out[idx[k]]
        ln["start"], ln["end"] = min(ln["start"], c["start"]), max(ln["end"], c["end"])
        for f in ("en", "fa", "zh"):
            if c.get(f):
                ln[f].append(c[f].strip())
    return [{**ln, "en": " ".join(ln["en"]), "fa": " ".join(ln["fa"]), "zh": "".join(ln["zh"])}
            for ln in out if any(ln["en"])]


def sample_windows(n, windows=3, size=LINES_PER_WINDOW, seed=7):
    """[(start, stop)] index windows, one at random inside each of `windows` equal parts of
    range(n), so they sit at the start, middle and end. Deterministic for a seed."""
    rng = random.Random(seed)
    size = min(size, n)
    out = []
    for w in range(windows):
        lo, hi = n * w // windows, n * (w + 1) // windows
        a = rng.randint(lo, max(lo, hi - size))
        out.append((a, min(a + size, n)))
    return out


# ---------------------------------------------------------------- checks

def _variants(s):
    """'the LORD / Lord' -> ['the LORD', 'Lord']; 'Father (God)' -> ['Father']; '+' and ',' also split."""
    s = re.sub(r"\([^)]*\)", "", s)
    return [p.strip() for p in re.split(r"\s*[/;,]\s*", s) if p.strip()]


def glossary_entries(glossary, conv=None):
    """[(source variants, target variants)] from a glossary dict (underscore sections skipped)."""
    out = []
    for sec in SECTIONS:
        for src, tgt in (glossary.get(sec) or {}).items():
            if isinstance(tgt, str):
                out.append((_variants(src), [conv(t) if conv else t for t in _variants(tgt)]))
    return out


def glossary_check(en, text, entries):
    """(hits, total): for each glossary source term in `en` (whole word, any case), is any of
    its target forms in `text`? Terms are matched as one regex so a term inside a longer one
    still counts as its own occurrence."""
    hits = total = 0
    missed = []
    for srcs, tgts in entries:
        if any(re.search(r"(?<![A-Za-z])" + re.escape(s) + r"(?![A-Za-z])", en, re.I) for s in srcs):
            total += 1
            if any(t in text for t in tgts):
                hits += 1
            else:
                missed.append(srcs[0])
    return hits, total, missed


def untranslated(lang, en, text):
    """True when the line is empty, is the English, or has no characters of the target script."""
    t = (text or "").strip()
    if not t or t.lower() == en.strip().lower():
        return True
    pat = r"[؀-ۿ]" if lang == "fa" else r"[一-鿿]"
    return not re.search(pat, t)


def line_problems(lang, text, raw=None):
    """Short strings. fa: fa.problems register checks; both: the on-screen width limits
    qa_bilingual.text_checks enforces. (The brief has zh translated in Simplified and
    converted afterwards, so Simplified in the raw output is not a problem; `raw` is kept
    in the signature for callers.)"""
    out = []
    if lang == "fa":
        import fa
        out += fa.problems(text)
        if len(text) > fa.MAX_CHARS + 8:
            out.append(f"fa {len(text)} chars wide (limit {fa.MAX_CHARS + 8})")
    else:
        import cjk, qa_bilingual
        w = cjk.visual_len(text)
        if w > qa_bilingual.ZH_MAX + 2:
            out.append(f"zh {w:.0f} chars wide (limit {qa_bilingual.ZH_MAX + 2})")
    return out


def summarise(rows, lang):
    """Aggregate the per-line checks of one candidate (or the reference)."""
    n = len(rows)
    h = sum(r["gloss"][0] for r in rows); t = sum(r["gloss"][1] for r in rows)
    ratios = [r["ratio"] for r in rows if r["ratio"] is not None]
    return {"lines": n,
            "problems": sum(len(r["problems"]) for r in rows),
            "glossary_hits": h, "glossary_total": t,
            "glossary_pct": round(100 * h / t, 1) if t else None,
            "mean_len_ratio": round(sum(ratios) / len(ratios), 3) if ratios else None,
            "empty_or_untranslated": sum(1 for r in rows if r["untranslated"])}


def check_lines(lang, lines, texts, entries, ref_key, raws=None, ref=False):
    rows = []
    for ln in lines:
        txt = texts.get(ln["id"], "")
        rl = len(ln[ref_key]) or 1
        rows.append({"id": ln["id"], "problems": line_problems(lang, txt, (raws or {}).get(ln["id"])) if txt else [],
                     "gloss": glossary_check(ln["en"], txt, entries)[:2],
                     "gloss_missed": glossary_check(ln["en"], txt, entries)[2],
                     "ratio": None if ref or not txt else round(len(txt) / rl, 3),
                     "untranslated": untranslated(lang, ln["en"], txt)})
    return rows


# ---------------------------------------------------------------- translation (as stage_translating)

def translate_window(prov, lang, lines, all_lines, a, b, brief, glossary, to_trad):
    batch = {"context_before": [x["en"] for x in all_lines[max(0, a - CONTEXT):a]],
             "sentences": [{"sid": x["id"], "start": x["start"], "end": x["end"], "en": x["en"]}
                           for x in lines]}
    import provider as P
    got = P.translate_batch(prov, lang, batch, brief, glossary)
    raws = dict(got)
    return ({k: (to_trad(v) if lang == "zh" else v) for k, v in got.items()}, raws)


def blind_pairs(lines, ref_key, ref_texts, cand_texts, rng):
    """[{id,en,A,B}] and key {id: 'A'|'B' = which side is the reference}."""
    pairs, key = [], {}
    for ln in lines:
        r, c = ref_texts.get(ln["id"], ""), cand_texts.get(ln["id"], "")
        ref_is_a = rng.random() < .5
        pairs.append({"id": ln["id"], "en": ln["en"], "A": r if ref_is_a else c, "B": c if ref_is_a else r})
        key[ln["id"]] = "A" if ref_is_a else "B"
    return pairs, key


def http_timeout(seconds=120):
    """Transport with a shorter timeout than the provider default (300s); a hung request
    is retried by Provider.complete as a 5xx-like failure instead of stalling the run."""
    import provider as P
    def http(url, headers, body):
        t0 = time.time()
        try:
            st, raw = P.urllib_http(url, headers, body, timeout=seconds)
        except OSError:                       # socket timeout / reset
            st, raw = 503, b"timeout"
        print(f"  call: HTTP {st}, {time.time() - t0:.0f}s, {len(raw)} bytes", file=sys.stderr, flush=True)
        return st, raw
    return http


def cost(usage, deployment):
    p = PRICES.get(deployment)
    if not p:
        return None
    return round((usage["input"] * p[0] + usage["output"] * p[1]) / 1e6, 5)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--cues", nargs="+", required=True, help="reference *.cues.json files (one per sermon)")
    ap.add_argument("--out", required=True, help="output dir (keep it outside the repo)")
    ap.add_argument("--candidate", action="append", default=[], help="Azure deployment name; repeatable")
    ap.add_argument("--langs", default="fa,zh")
    ap.add_argument("--windows", type=int, default=3)
    ap.add_argument("--size", type=int, default=LINES_PER_WINDOW)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--dry-run", action="store_true", help="sample and score the reference only; no API calls")
    a = ap.parse_args(argv)
    out = pathlib.Path(a.out); out.mkdir(parents=True, exist_ok=True)
    langs = a.langs.split(",")
    import provider as P
    from to_traditional import convert
    to_trad = lambda t: convert(t, "tw")

    # sample: [(sermon, window#, a, b, all_lines)]
    sample = []
    for path in a.cues:
        allv = lines_from_cues(json.load(open(path)))
        sermon = pathlib.Path(path).parent.name
        for w, (x, y) in enumerate(sample_windows(len(allv), a.windows, a.size, a.seed)):
            sample.append((sermon, w, x, y, allv))
    chosen = [ln for s, w, x, y, allv in sample for ln in allv[x:y]]
    print(f"{len(sample)} windows, {len(chosen)} source lines")

    def _load(name):
        f = out / name
        return json.loads(f.read_text()) if f.exists() and not a.dry_run else {}
    summary, keys = _load("summary.json"), _load("pairwise_key.json")
    for lang in langs:
        key = "zh" if lang == "zh" else "fa"
        brief, gloss_txt = P.load_brief(lang)
        entries = glossary_entries(json.loads(gloss_txt), to_trad if lang == "zh" else None)
        # the reference's own checks are the baseline
        ref_texts = {f"{s}:{ln['id']}": ln[key] for s, w, x, y, allv in sample for ln in allv[x:y]}
        uid = lambda s, ln: f"{s}:{ln['id']}"
        lines = [{**ln, "id": uid(s, ln), "w": f"{s}/{w}"} for s, w, x, y, allv in sample for ln in allv[x:y]]
        ref_rows = check_lines(lang, lines, ref_texts, entries, key, ref=True)
        summary[f"{lang}.reference"] = summarise(ref_rows, lang)
        if a.dry_run:
            continue
        for dep in a.candidate:
            prov = P.AzureProvider(deployment=dep, http=http_timeout())
            t0 = time.time()
            cand, raws, errs = {}, {}, []

            def run(item):
                s, w, x, y, allv = item
                ls = [{**ln, "id": uid(s, ln)} for ln in allv[x:y]]
                ctx_all = [{**ln, "id": uid(s, ln)} for ln in allv]
                return translate_window(prov, lang, ls, ctx_all, x, y, brief, gloss_txt, to_trad)
            with concurrent.futures.ThreadPoolExecutor(2) as pool:
                futs = [pool.submit(run, it) for it in sample]
                for f in futs:
                    try:
                        c, r = f.result(); cand.update(c); raws.update(r)
                    except Exception as e:      # a 404 deployment etc.: record, carry on
                        errs.append(f"{type(e).__name__}: {str(e)[:300]}")
            wall = round(time.time() - t0, 1)
            rows = check_lines(lang, lines, cand, entries, key, raws=raws)
            sm = summarise(rows, lang)
            sm.update({"tokens_in": prov.usage["input"], "tokens_out": prov.usage["output"],
                       "cost_usd": cost(prov.usage, dep), "wall_s": wall, "errors": errs})
            summary[f"{lang}.{dep}"] = sm
            rng = random.Random(f"{a.seed}-{lang}-{dep}")
            pairs, k = blind_pairs(lines, key, ref_texts, cand, rng)
            keys[f"{lang}.{dep}"] = k
            (out / f"{lang}.{dep}.json").write_text(json.dumps({
                "lang": lang, "candidate": dep, "summary": sm,
                "lines": [{"id": ln["id"], "window": ln["w"], "en": ln["en"], "reference": ln[key],
                           "candidate": cand.get(ln["id"], ""), "problems": r["problems"],
                           "gloss": r["gloss"], "gloss_missed": r["gloss_missed"], "ratio": r["ratio"],
                           "untranslated": r["untranslated"]} for ln, r in zip(lines, rows)]},
                ensure_ascii=False, indent=1), encoding="utf-8")
            (out / f"pairwise.{lang}.{dep}.json").write_text(json.dumps(pairs, ensure_ascii=False, indent=1), encoding="utf-8")
            (out / "pairwise_key.json").write_text(json.dumps(keys, indent=1), encoding="utf-8")   # incremental: a long run may be cut
            (out / "summary.json").write_text(json.dumps(summary, indent=1), encoding="utf-8")
    if keys:
        (out / "pairwise_key.json").write_text(json.dumps(keys, indent=1), encoding="utf-8")
    (out / "summary.json").write_text(json.dumps(summary, indent=1), encoding="utf-8")
    print(json.dumps(summary, indent=1))


if __name__ == "__main__":
    main()
