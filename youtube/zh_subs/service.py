#!/usr/bin/env python3
"""The pipeline as a library: plain stage functions with explicit paths.

The runner daemon (app/subtitle-studio) calls these instead of the CLI scripts.
Each takes a source file or a workdir, does one stage, writes its files into the
workdir and is idempotent: if the stage's output is already there it is returned
untouched, so a retried or resumed job never redoes (or renumbers) finished work.
The CLI scripts keep working as before; this module only wires their functions.

Working files, all in `workdir`:
    sermon16k.wav, audio-32k.m4a, frames/NN.jpg   extract_audio, frames
    meta.json, asr_en.json                         extract_audio, transcribe
    sentences.json (+ sentences_marked.json)       make_sentences
    asr_suspects.json, asr_review.md               suspects

Times are seconds into the WHOLE recording (offset 0). The sermon span is a
separate decision (see guess_span), applied later by build_bilingual.build_cues.
"""
import argparse, hashlib, json, os, pathlib, re, subprocess, sys
sys.path.insert(0, str(pathlib.Path(__file__).parent))
import asr, asr_suspects, filter_song, sentences as sentmod

SILENT_LUFS = -50.0      # a real service integrates near -20; silence gates out at -70
TRUNCATED   = 0.02       # more than 2% shorter than expected is a cut-off download

# A recording longer than this is refused (SUBS_MAX_SOURCE_HOURS, default 4): a wrong or hostile
# link must not tie the church computer up for a day. Sermon services run well under two hours.
def max_source_seconds():
    try:
        h = float(os.environ.get("SUBS_MAX_SOURCE_HOURS", "4"))
    except ValueError:
        h = 4.0
    return (h if h > 0 else 4.0) * 3600

class SourceError(ValueError):
    """The source recording is unusable (silent or truncated)."""

def _run(cmd):
    """Single subprocess seam; argument lists only, never a shell."""
    return subprocess.run(cmd, check=True, capture_output=True, text=True)

def _duration(src):
    out = _run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1", str(src)]).stdout.strip()
    return float(out) if out else 0.0

def probe(src):
    """{duration, loudness_lufs}. Loudness is EBU R128 integrated over the whole
    file, so a stream that is silent (or silent after the first minute) shows."""
    r = subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-i", str(src), "-vn",
                        "-af", "ebur128", "-f", "null", "-"], capture_output=True, text=True)
    summary = r.stderr.rsplit("Integrated loudness:", 1)[-1]
    m = re.search(r"I:\s+(-?inf|-?[\d.]+)\s+LUFS", summary)
    if r.returncode or not m:
        raise SourceError(f"cannot measure audio of {src}: {r.stderr.strip()[-200:]}")
    lufs = -70.0 if "inf" in m[1] else float(m[1])
    return {"duration": _duration(src), "loudness_lufs": lufs}

def verify_source(src, expected_duration=None):
    """Fail early and clearly: silent audio makes Whisper loop a "Thank you."
    transcript that looks like a model failure, and a truncated download
    transcribes fine but ends mid-sermon. Returns the probe on success."""
    dur = _duration(src)          # cheap, so a far-too-long file is refused before the loudness pass
    limit = max_source_seconds()
    if dur > limit:
        raise SourceError(f"the recording is {dur / 3600:.1f} hours long; the most allowed is {limit / 3600:g} hours")
    p = probe(src)
    if p["duration"] <= 0:
        raise SourceError("the recording has no duration")
    if p["loudness_lufs"] < SILENT_LUFS:
        raise SourceError(f"the recording is silent ({p['loudness_lufs']:.0f} LUFS); "
                          "the source has no usable audio")
    if expected_duration and p["duration"] < expected_duration * (1 - TRUNCATED):
        raise SourceError(f"the recording is truncated: {p['duration']:.0f}s of an expected "
                          f"{expected_duration:.0f}s")
    return p

def _atomic(cmd_tail, out):
    """ffmpeg into a temp name then rename, so a killed run leaves no half file."""
    out = pathlib.Path(out); tmp = out.with_name("tmp-" + out.name)
    _run(["ffmpeg", "-nostdin", "-v", "error", "-y", *cmd_tail, str(tmp)])
    tmp.replace(out)

def extract_audio(src, workdir):
    """16 kHz mono WAV of the whole recording (what Whisper wants) and a 32 kbps
    mono m4a for the web editor. Also writes meta.json (offset 0) for asr.py."""
    work = pathlib.Path(workdir); work.mkdir(parents=True, exist_ok=True)
    wav, m4a = work / "sermon16k.wav", work / "audio-32k.m4a"
    if not wav.exists():
        _atomic(["-i", str(src), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
                 "-f", "wav"], wav)
    if not m4a.exists():
        _atomic(["-i", str(src), "-vn", "-ac", "1", "-c:a", "aac", "-b:a", "32k",
                 "-movflags", "+faststart", "-f", "ipod"], m4a)
    dur = _duration(wav)
    meta = work / "meta.json"
    if not meta.exists():
        meta.write_text(json.dumps({"offset": 0.0, "sermon_end": dur, "stream_duration": dur,
                                    "audio_sec": dur}, indent=1), encoding="utf-8")
    return {"wav": wav, "m4a": m4a, "duration": dur}

def frames(src, workdir, n=12):
    """n JPEGs, 1280 wide, evenly spaced through the recording (not the very
    ends), for the UI's style preview and the contact sheets' reference."""
    out = pathlib.Path(workdir) / "frames"; out.mkdir(parents=True, exist_ok=True)
    dur = _duration(src)
    paths = []
    for k in range(n):
        p = out / f"{k + 1:02d}.jpg"
        if not p.exists():
            _atomic(["-ss", f"{dur * (k + 1) / (n + 1):.2f}", "-i", str(src), "-frames:v", "1",
                     "-vf", "scale=1280:-2", "-q:v", "3", "-f", "image2"], p)
        paths.append(p)
    return paths

def transcribe(workdir, vocab, model=None):
    """Whole-recording ASR into asr_en.json, with the church word list as
    Whisper's initial prompt (asr_suspects.vocab_prompt). Returns the segments."""
    work = pathlib.Path(workdir); out = work / "asr_en.json"
    if out.exists():
        return json.loads(out.read_text(encoding="utf-8"))["segments"]
    meta = json.loads((work / "meta.json").read_text()) if (work / "meta.json").exists() else {}
    prompt = asr_suspects.vocab_prompt(", ".join(vocab))
    r = asr.transcribe(work / "sermon16k.wav", model, "en", initial_prompt=prompt)
    segs = asr.segments_of(r)
    if not sum(len(s["words"]) for s in segs):
        raise RuntimeError("no word timestamps in the ASR output; the pipeline needs word timings")
    tmp = work / "tmp-asr_en.json"
    tmp.write_text(json.dumps({"offset": meta.get("offset", 0.0), "prompt": prompt, "segments": segs},
                              ensure_ascii=False), encoding="utf-8")
    tmp.replace(out)
    return segs

def text_hash(text):
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:12]

def make_sentences(workdir):
    """Sentences with STABLE ids. `sid` ("s0001"...) is assigned once, here, and
    never renumbered: edits, translations and suggestions in the Worker all key
    on it, so a re-run returns the existing file untouched. Song and hallucination
    lines are KEPT with their `kind` so a person can bring one back. `hash` is
    sha1(text)[:12], what an edit's base_hash is checked against."""
    work = pathlib.Path(workdir); out = work / "sentences.json"
    if out.exists():
        return json.loads(out.read_text(encoding="utf-8"))["sentences"]
    asr_json = json.loads((work / "asr_en.json").read_text(encoding="utf-8"))
    sents = filter_song.mark(sentmod.sentences(sentmod.flatten(asr_json)))
    for n, s in enumerate(sents, 1):
        s["sid"] = f"s{n:04d}"
        s["hash"] = text_hash(s["text"])
    doc = json.dumps({"offset": asr_json.get("offset", 0.0), "sentences": sents},
                     ensure_ascii=False, indent=1)
    # asr_suspects.py and make_batches.py read this name, and index by position
    (work / "sentences_marked.json").write_text(doc, encoding="utf-8")
    out.write_text(doc, encoding="utf-8")
    return sents

SONG_BRIDGE = 60.0     # a "song" shorter than this inside speech is a slow quotation
SPEECH_GAP  = 120.0    # this much silence between speech lines ends a stretch

def guess_span(sentences):
    """First guess at the sermon: (start, end) seconds in the recording.

    It is the longest stretch of speech after the first song block: speech
    stretches are split by song blocks (a block under SONG_BRIDGE s is treated
    as a slow quotation, not a song) and by SPEECH_GAP s of silence, and the
    longest one that starts after the first real song block wins, so the
    announcements before worship and any trailing song fall outside it. With no
    song at all, the longest stretch overall. This is only a guess: the person
    on the English screen confirms or moves both ends, and nothing downstream
    may treat it as truth. No speech at all gives (0, end of last sentence)."""
    live = [s for s in sentences if s["kind"] != "halluc"]
    speech = [s for s in live if s["kind"] == "speech"]
    if not speech:
        return (0.0, max((s["end"] for s in sentences), default=0.0))
    blocks = []                                   # [kind, first, last, sentences]
    for s in live:
        if blocks and blocks[-1][0] == s["kind"]:
            blocks[-1][2] = s["end"]; blocks[-1][3].append(s)
        else:
            blocks.append([s["kind"], s["start"], s["end"], [s]])
    songs = [b for b in blocks if b[0] == "song" and b[2] - b[1] >= SONG_BRIDGE]
    first_song = songs[0][1] if songs else None
    stretches, cur = [], []
    for b in blocks:
        if b[0] == "song" and b[2] - b[1] >= SONG_BRIDGE:
            if cur: stretches.append(cur)
            cur = []
        elif b[0] == "speech":
            for s in b[3]:
                if cur and s["start"] - cur[-1]["end"] >= SPEECH_GAP:
                    stretches.append(cur); cur = []
                cur.append(s)
    if cur: stretches.append(cur)
    pool = [c for c in stretches if first_song is None or c[0]["start"] >= first_song] or stretches
    best = max(pool, key=lambda c: c[-1]["end"] - c[0]["start"])
    return (best[0]["start"], best[-1]["end"])

def suspects(workdir, vocab, model=None, model2=None, rehear=True):
    """Re-hear the lines Whisper was unsure of (asr_suspects.py) and return them
    per sid: {sid: {words:[...], mean_p, alts:{decoder: text}, en}}. Run after
    make_sentences and extract_audio. The raw files stay in the workdir.
    rehear=False (no Whisper on this computer): the unsure words are marked, no alts."""
    work = pathlib.Path(workdir); raw = work / "asr_suspects.json"
    sents = make_sentences(work)
    if not raw.exists():
        d = argparse.Namespace(
            workdir=str(work), vocab=", ".join(vocab), low_p=0.45, mean_p=0.75,
            model=(model or "mlx-community/whisper-large-v3-mlx") if rehear else None,
            model2=("mlx-community/whisper-large-v3-turbo" if model2 is None else model2) if rehear else None)
        asr_suspects.main(d)
    got = json.loads(raw.read_text(encoding="utf-8"))["suspects"]
    return {sents[int(i)]["sid"]: {"words": [w for _, w, _ in v.get("low", [])],
                                   "mean_p": v["mean_p"], "alts": v.get("alts", {}), "en": v["en"]}
            for i, v in got.items()}
