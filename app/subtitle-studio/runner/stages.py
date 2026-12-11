#!/usr/bin/env python3
"""One job stage, run by daemon.py as a child process:

    stages.py <stage> <job_id> <epoch> --base URL --name RUNNER --workdir DIR

Each stage reads what it needs from the Worker (export), does its work with the
youtube/zh_subs pipeline, writes results back with the job's epoch, and reports
done or failed. A stage can be run again safely: pipeline steps skip outputs that
already exist, and deliveries check their receipts before sending anything.

Exit codes: 0 reported (done or failed), 3 lease lost (the daemon has gone or will go).
"""
import argparse, concurrent.futures, hashlib, json, os, pathlib, re, shutil, signal, subprocess, sys, threading, time

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parent.parent.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(REPO / "youtube" / "zh_subs"))
sys.path.insert(0, str(REPO / "youtube" / "captions"))

import localfiles  # noqa: E402
from client import ApiError, Client, StaleEpoch, delivery_targets, keychain_token  # noqa: E402
from redact import redact, safe_message, safe_traceback  # noqa: E402

BATCH = 200          # sentences per translation batch, as make_batches.py
CONTEXT = 3          # untranslated neighbours carried across each seam
PARALLEL = 2         # batches in flight per language
VIDEO_EXT = (".mp4", ".mov", ".mkv", ".m4v", ".webm")
TRACK_LANG = {"fa": "fa", "zh": "zh-Hant"}
FILE_LANG = {"fa": "fa", "zh": "zhHant"}


# ---------------------------------------------------------------- bounds (DESIGN.md "Security review")

def yt_max_filesize():
    """yt-dlp --max-filesize value (SUBS_YT_MAX_FILESIZE, default 12G)."""
    return os.environ.get("SUBS_YT_MAX_FILESIZE", "12G")


def size_bytes(text):
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*([KMGT]?)i?B?", str(text).strip(), re.I)
    if not m:
        raise ValueError(f"bad size {text!r}")
    return int(float(m[1]) * 1024 ** ("", "K", "M", "G", "T").index(m[2].upper()))


def yt_timeout_s():
    """Wall-clock limit for one YouTube download (SUBS_YT_TIMEOUT_S, default 2 hours)."""
    try:
        return float(os.environ.get("SUBS_YT_TIMEOUT_S", "7200"))
    except ValueError:
        return 7200.0


def _tree_bytes(paths):
    n = 0
    for p in paths:
        try:
            n += p.stat().st_size
        except OSError:
            pass
    return n


def run_bounded(cmd, timeout, capture=True, watch=None, max_bytes=None, poll=2.0):
    """subprocess.run with a wall-clock limit, in its own process group so a timeout takes the
    children (yt-dlp's ffmpeg) with it. `watch` is a callable listing files the command writes;
    if they grow past `max_bytes` the command is killed (a backstop for downloads whose size
    yt-dlp cannot know up front)."""
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE if capture else None, stderr=subprocess.PIPE if capture else None,
                         text=True, start_new_session=True)
    start = time.monotonic()
    while True:
        try:
            out, err = p.communicate(timeout=poll)
            break
        except subprocess.TimeoutExpired:
            over = None
            if time.monotonic() - start > timeout:
                over = subprocess.TimeoutExpired(cmd, timeout)
            elif watch and max_bytes and _tree_bytes(watch()) > max_bytes:
                over = RuntimeError(f"the download grew past {max_bytes / 1024 ** 3:.0f} GB and was stopped")
            if over:
                try:
                    os.killpg(p.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
                p.communicate()
                raise over
    if p.returncode:
        raise subprocess.CalledProcessError(p.returncode, cmd, out, err)
    return subprocess.CompletedProcess(cmd, 0, out, err)


class BudgetExceeded(RuntimeError):
    """The job has used its LLM token budget: no more paid calls."""


class Budget:
    """The job's LLM token budget, kept by the Worker in D1 (it survives runner restarts and
    retries). `check` runs before every paid call, `charge` after it with the tokens it used."""

    def __init__(self, jc):
        self.jc, self.lock = jc, threading.Lock()
        self._set(jc.usage(0))

    def _set(self, r):
        self.used, self.budget, self.remaining = r["used"], r["budget"], r["remaining"]

    def check(self):
        with self.lock:
            if self.remaining <= 0:
                raise BudgetExceeded(f"This video has used up its AI budget ({self.used:,} of {self.budget:,} tokens), "
                                     "so no more translating or checking is done for it. An admin can raise JOB_TOKEN_BUDGET if more is wanted.")

    def charge(self, tokens):
        if tokens:
            r = self.jc.usage(int(tokens))
            with self.lock:
                self._set(r)


def guard(prov, jc):
    """Put the job's budget in front of every paid call the provider makes. A provider that goes
    through the Worker (server_metered) is charged by the Worker itself, from the reply's usage:
    charging again here would count every call twice, so it only keeps its pre-check current."""
    b = Budget(jc)
    prov.before_call = b.check
    if getattr(prov, "server_metered", False):
        prov.after_call, prov.on_budget = None, b._set
    else:
        prov.after_call = b.charge
    return prov


def secrets_into_env():
    """LLM keys from the keychain into this process's environment only. Only the local providers
    (azure, claude) need one; the default, worker, holds no key on this computer."""
    if os.environ.get("SUBS_PROVIDER", "worker") == "worker":
        return
    for env, svc in (("AZURE_OPENAI_KEY", "heartbeat-subtitles-azure-openai-key"),
                     ("ANTHROPIC_API_KEY", "heartbeat-subtitles-anthropic-key")):
        if os.environ.get(env):
            continue
        r = subprocess.run(["security", "find-generic-password", "-s", svc, "-w"], capture_output=True, text=True)
        if r.returncode == 0 and r.stdout.strip():
            os.environ[env] = r.stdout.strip()


def provider(jc=None):
    """The LLM provider: `worker` (the default) asks the website to translate, azure and claude
    call the service directly with a key from the keychain (local use)."""
    import provider as P
    name = os.environ.get("SUBS_PROVIDER", "worker")
    if name == "worker":
        return P.make_provider("worker", post=jc.llm)
    return P.make_provider(name)


def find_source(work):
    for f in sorted(work.glob("source*")):
        if f.suffix.lower() in VIDEO_EXT and not f.name.startswith("tmp-"):
            return f
    return None


def vocab(jc):
    base = [l.strip() for l in (REPO / "youtube/zh_subs/asr_vocab.txt").read_text(encoding="utf-8").splitlines()
            if l.strip() and not l.startswith("#")]
    extra = [w["to_text"] for w in jc.c.words()]
    return list(dict.fromkeys(base + extra))


# ---------------------------------------------------------------- inputs

def ensure_source(job, work, jc):
    """The recording, fetched again if this machine no longer has it (another runner
    ran the earlier stages, or the sweep emptied the folder)."""
    return fetch_source(job, work, jc)[0]


def ensure_audio(job, work, jc):
    """sermon16k.wav and meta.json, re-extracted from the source when missing."""
    import service
    if not (work / "sermon16k.wav").exists() or not (work / "meta.json").exists():
        service.extract_audio(ensure_source(job, work, jc), work)
    return work / "sermon16k.wav"


def ensure_asr(job, work, jc):
    """asr_en.json, from the artifact the transcribing stage uploaded, else re-run Whisper."""
    f = work / "asr_en.json"
    if f.exists():
        return f
    tmp = work / "tmp-asr_en.json"
    try:
        jc.get_file("asr_en.json", tmp)
        tmp.replace(f)
    except Exception as e:   # an older job never uploaded it: transcribe again
        print(f"asr_en.json not downloadable ({e}); transcribing again")
        import service
        ensure_audio(job, work, jc)
        service.transcribe(work, vocab(jc))
    return f


# ---------------------------------------------------------------- fetching

def fetch_source(job, work, jc):
    """Get the recording into work/source.<ext>. Returns (path, expected_duration or None)."""
    have = find_source(work)
    kind, sid = job["source_kind"], job["source_id"]
    if have:
        return have, None
    if kind == "drive":
        remote = os.environ.get("SUBS_DRIVE_REMOTE", "gdrive:")
        tmp = work / "tmp-drive"
        tmp.mkdir(exist_ok=True)
        subprocess.run(["rclone", "backend", "copyid", remote, sid, str(tmp) + "/"], check=True)
        got = [f for f in tmp.iterdir() if f.suffix.lower() in VIDEO_EXT]
        if not got:
            raise RuntimeError("the Drive file is not a video")
        dest = work / ("source" + got[0].suffix.lower())
        got[0].replace(dest)
        shutil.rmtree(tmp, ignore_errors=True)
        return dest, None
    if kind == "local":
        folder = localfiles.local_recordings_dir(os.environ.get("SUBS_RECORDINGS"))
        if folder is None:
            raise RuntimeError("this computer has no recordings folder (SUBS_RECORDINGS is not a local folder)")
        real = localfiles.find_recording(folder, sid)
        dest = work / ("source" + real.suffix.lower())
        tmp = work / ("tmp-local" + real.suffix.lower())
        localfiles.import_recording(folder, sid, tmp)
        tmp.replace(dest)
        return dest, None
    if kind == "upload":
        if not re.fullmatch(r"source\.(mp4|mov|m4v|mkv)", sid):
            raise RuntimeError("bad upload key")
        tmp = work / ("tmp-" + sid)
        jc.get_file(sid, tmp)
        dest = work / sid
        tmp.replace(dest)
        return dest, None
    if kind == "youtube":
        if not re.fullmatch(r"[A-Za-z0-9_-]{11}", sid):
            raise RuntimeError("bad YouTube id")
        import service
        url = f"https://www.youtube.com/watch?v={sid}"
        rt = next((r for r in ("deno", "node", "bun") if shutil.which(r)), None)
        base = ["yt-dlp"] + (["--js-runtimes", rt] if rt else [])
        cap = service.max_source_seconds()
        # Probe first: a video that is too long (or whose length YouTube won't say, like a live
        # stream still running) is never downloaded.
        dur = subprocess.run(base + ["--print", "duration", "--skip-download", url], capture_output=True, text=True, timeout=180)
        try:
            expected = float(dur.stdout.strip()) if dur.returncode == 0 and dur.stdout.strip() else None
        except ValueError:
            expected = None
        if expected is None:
            raise RuntimeError("YouTube did not say how long this video is, so it was not downloaded (a live stream still running?)")
        if expected > cap:
            raise RuntimeError(f"the video is {expected / 3600:.1f} hours long; the most allowed is {cap / 3600:g} hours")
        # H.264 so the burn and any browser preview can read it; DASH, never the muxed progressive format.
        # Bounds: size (yt-dlp skips what it knows is bigger; the watcher stops what it could not know),
        # length again as a filter, and a wall-clock timeout.
        limit = yt_max_filesize()
        run_bounded(base + ["--max-filesize", limit, "--match-filter", f"duration<={int(cap)}",
                            "-f", "bv*[height<=1080][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=1080]+ba",
                            "--merge-output-format", "mp4", "-o", str(work / "tmp-yt.%(ext)s"), url],
                    timeout=yt_timeout_s(), capture=False,
                    watch=lambda: list(work.glob("tmp-yt*")), max_bytes=int(size_bytes(limit) * 1.1))
        got = next((f for f in work.glob("tmp-yt.*") if f.suffix.lower() in VIDEO_EXT), None)
        if not got:
            raise RuntimeError(f"yt-dlp did not download a video (it skips videos over {limit} or {cap / 3600:g} hours)")
        dest = work / "source.mp4"
        got.replace(dest)
        return dest, expected
    raise RuntimeError(f"unknown source kind {kind}")


def stage_fetching(jc, job, work):
    import service
    src, expected = fetch_source(job, work, jc)
    p = service.verify_source(src, expected)
    a = service.extract_audio(src, work)
    jc.report("fetching", progress=0.6)
    jc.put_file("audio-32k.m4a", a["m4a"], "audio/mp4")
    for i, f in enumerate(service.frames(src, work)):
        jc.put_file(f"frames/{i + 1:02d}.jpg", f, "image/jpeg")
    # An uploaded source stays in R2 under tmp/ (the Worker expires it after 90 days), so a
    # swept copy can be fetched again.
    jc.report("fetching", ok=True, data={"duration": p["duration"], "loudness_lufs": p.get("loudness_lufs")})


# ---------------------------------------------------------------- transcribing

def stage_transcribing(jc, job, work):
    import service
    ensure_audio(job, work, jc)
    service.transcribe(work, vocab(jc))
    jc.put_file("asr_en.json", work / "asr_en.json", "application/json")   # so another runner can resolve
    sents = service.make_sentences(work)
    span = service.guess_span(sents)
    jc.put_sentences([{"sid": s["sid"], "start": s["start"], "end": s["end"], "kind": s["kind"], "text": s["text"]}
                      for s in sents])
    dur = json.loads((work / "meta.json").read_text())["audio_sec"]
    jc.report("transcribing", ok=True, data={"duration": dur, "span_guess": [round(span[0], 2), round(span[1], 2)],
                                             "sentences": len(sents)})


# ---------------------------------------------------------------- resolving

def stage_resolving(jc, job, work):
    import service, provider as P
    vs = vocab(jc)
    ensure_asr(job, work, jc)
    ensure_audio(job, work, jc)   # the suspects pass re-hears the audio
    sus = service.suspects(work, vs)
    sents = service.make_sentences(work)
    suggestions = {sid: {"words": v["words"]} for sid, v in sus.items()}
    try:
        prov = provider(jc)
    except Exception as e:  # no key configured: suspects alone still help the person
        prov = None
        print(f"resolver skipped: {e}")
    if prov:
        guard(prov, jc)      # outside the try above: a lost lease must stop the stage, not skip the resolver
        lines = []
        for s in sents:
            if s["kind"] != "speech":
                continue
            v = sus.get(s["sid"], {})
            toks = [t.strip(".,!?;:\"'").lower() for t in s["text"].split()]
            low = [[k, w, 0.0] for k, w in enumerate(s["text"].split()) if toks[k] in {x.lower() for x in v.get("words", [])}]
            lines.append({"sid": s["sid"], "start": s["start"], "text": s["text"], "low": low, "alts": v.get("alts") or {}})
        for sid, fix in P.resolve(prov, lines, vs).items():
            suggestions.setdefault(sid, {}).update(fix)
    jc.put_suggestions([{"sid": sid, "suggest": v} for sid, v in suggestions.items()])
    jc.report("resolving", ok=True, data={"suspects": len(sus), "suggestions": sum(1 for v in suggestions.values() if "suggest" in v)})


# ---------------------------------------------------------------- translating

def to_traditional(text):
    from to_traditional import convert
    return convert(text, "tw")


def stage_translating(jc, job, work):
    import provider as P
    ex = jc.export()
    todo, sents = ex["todo"], ex["sentences"]
    by_sid = {s["sid"]: s for s in sents}
    speech = [s for s in sents if s["kind"] == "speech"]
    pos = {s["sid"]: i for i, s in enumerate(speech)}
    prov = guard(provider(jc), jc)
    total = sum(len(v) for v in todo.values()) or 1
    done = 0
    missing = {}
    for lang, sids in todo.items():
        if not sids:
            continue
        brief, glossary = P.load_brief(lang)
        batches = []
        for i in range(0, len(sids), BATCH):
            chunk = sids[i:i + BATCH]
            first = pos.get(chunk[0], 0)
            batches.append({"context_before": [s["text"] for s in speech[max(0, first - CONTEXT):first]],
                            "sentences": [{"sid": sid, "start": by_sid[sid]["start"], "end": by_sid[sid]["end"],
                                           "en": by_sid[sid]["text"]} for sid in chunk]})
        with concurrent.futures.ThreadPoolExecutor(PARALLEL) as pool:
            futs = {pool.submit(P.translate_batch, prov, lang, b, brief, glossary): b for b in batches}
            for f in concurrent.futures.as_completed(futs):
                b = futs[f]
                got = f.result()
                items = []
                for s in b["sentences"]:
                    t = got.get(s["sid"])
                    if not t:
                        missing.setdefault(lang, []).append(s["sid"])
                        continue
                    # Stored as the viewer reads it (zh-Hant), tied to the English it came from.
                    items.append({"sid": s["sid"], "text": to_traditional(t) if lang == "zh" else t,
                                  "en_hash": by_sid[s["sid"]]["hash"]})
                if items:
                    jc.put_translations(lang, items)
                done += len(b["sentences"])
                jc.report("translating", progress=min(done / total, 0.99))
    if missing:
        n = sum(len(v) for v in missing.values())
        raise RuntimeError(f"{n} lines came back without a translation ({', '.join(f'{k}: {len(v)}' for k, v in missing.items())}); "
                           "retry translates only those")
    u = getattr(prov, "usage", None) or {}
    jc.report("translating", ok=True,
              data={"usage": {"input_tokens": u.get("input", 0), "output_tokens": u.get("output", 0)}})


# ---------------------------------------------------------------- building

def current_cues(ex):
    """Cues from the Worker's current English and translations (people's edits included)."""
    from build_bilingual import build_cues
    job = ex["job"]
    langs = job["langs"]
    sents = [s for s in ex["sentences"] if s["kind"] == "speech"]
    hashes = {s["sid"]: s["hash"] for s in sents}
    tr = {lang: {} for lang in langs}
    for t in ex["translations"]:
        if t["lang"] in tr and hashes.get(t["sid"]) == t["en_hash"]:
            tr[t["lang"]][t["sid"]] = t["text"]
    return fix_overlaps(build_cues(sents, tr, langs, span=(job["span_start"], job["span_end"])))


def fix_overlaps(cues):
    """Trim a cue's end back to the next cue's start. Nobody can fix an overlap by
    editing text, so it must not be a blocking issue; the later cue keeps its timing."""
    for a, b in zip(cues, cues[1:]):
        if a["end"] > b["start"]:
            a["end"] = max(b["start"], a["start"] + 0.01)
            if a["end"] > b["start"]:      # same start: nudge the later cue instead
                b["start"] = a["end"]
    return cues


def text_qa(cues):
    import qa_bilingual
    return qa_bilingual.text_checks(cues)


def stage_building(jc, job, work):
    import bilingual_ass, qa_bilingual, service
    ex = jc.export()
    job = ex["job"]
    cues = current_cues(ex)
    if not cues:
        raise RuntimeError("no cues: is the sermon span right, and is anything translated?")
    (work / "cues.json").write_text(json.dumps(cues, ensure_ascii=False, indent=1), encoding="utf-8")
    jc.put_file("cues.json", work / "cues.json", "application/json")
    issues, warnings = text_qa(cues)
    src = ensure_source(job, work, jc)
    style = job["style"]
    # Contact sheets in the job's own style: a person must look at these (collisions
    # with burned-in English, the camera inset, tofu boxes are invisible to code).
    sheets = qa_bilingual.frames(cues, src, work / "qa", "split", 8, style=style)
    for i, sh in enumerate(sheets):
        jc.put_file(f"qa/sheet_{i + 1}.jpg", sh, "image/jpeg")
    # A 20-second test clip around the widest cue, burned exactly as the full video will be.
    widest = max(cues, key=lambda c: max(len(c.get("fa", "")), 2 * len(c.get("zh", ""))))
    t0 = max(0.0, widest["start"] - 8)
    ass = work / "preview.ass"
    ass.write_text(bilingual_ass.ass(cues, t0, style=style), encoding="utf-8")
    clip = work / "preview-720p.mp4"
    bilingual_ass.burn(src, ass, clip, t0, t0 + 20, height=720, bitrate="1500k")
    jc.put_file("previews/test-720p.mp4", clip, "video/mp4")
    sync_median = None
    if os.environ.get("SUBS_SYNC_CHECK", "1") == "1":
        wav = ensure_audio(job, work, jc)     # a missing wav is re-extracted, never a silent skip
        try:
            scores = sorted(qa_bilingual.sync(cues, wav, 12))
            sync_median = scores[len(scores) // 2] if scores else None
        except Exception as e:
            raise RuntimeError(f"the sync check is on (SUBS_SYNC_CHECK=1) but could not run: {e}") from e
    if sync_median is not None and sync_median < 0.6:
        # A warning, not an issue: no text edit fixes an offset, so it must not block Send.
        warnings.append(f"sync: only {sync_median:.0%} of sampled cues' English is heard under them (offset problem?)")
    jc.report("building", ok=True, data={"qa": {"issues": issues[:200], "warnings": warnings[:200], "sheets": len(sheets),
                                                "sync_median": sync_median, "cues": len(cues), "preview_at": t0}})


# ---------------------------------------------------------------- rendering

def out_name(job):
    langs = "-".join(FILE_LANG[l] for l in job["langs"])
    date = job.get("date") or "undated"
    return f"Heartbeat-{date}-sermon-{langs}-1080p.mp4"


def probe_duration(path):
    import service
    return service._duration(path)


def render_is_good(out, done, expected, tolerance=1.0):
    """A finished burn: the file, the marker written after its rename, and a length that
    matches the span. A half-written or wrong-span file is burned again."""
    if not (out.exists() and done.exists()):
        return False
    try:
        return abs(probe_duration(out) - expected) <= tolerance
    except Exception:
        return False


def stage_rendering(jc, job, work):
    import bilingual_ass
    ex = jc.export()
    job = ex["job"]
    cues = current_cues(ex)
    issues, warnings = text_qa(cues)
    if issues:
        # Back to the check screen with the list, for a person to fix. Not a failure.
        jc.report("rendering", ok=True, goto="check",
                  data={"qa": {"issues": issues[:200], "warnings": warnings[:200], "cues": len(cues)}})
        return
    rev = job["render_rev"]
    src = ensure_source(job, work, jc)
    ass = work / f"render-r{rev}.ass"
    start, end = job["span_start"], job["span_end"]
    ass.write_text(bilingual_ass.ass(cues, start, style=job["style"]), encoding="utf-8")
    out = work / f"render-r{rev}.mp4"
    done = work / f"render-r{rev}.done"
    if not render_is_good(out, done, end - start):
        out.unlink(missing_ok=True)
        done.unlink(missing_ok=True)
        # The epoch is in the name so an orphaned stage from an older lease can never
        # write into (or rename) this burn's file.
        tmp = work / f"tmp-render-r{rev}-e{jc.epoch}.mp4"
        # The skill's delivered-burn settings; VideoToolbox only once an A/B says it's as good.
        bilingual_ass.burn(src, ass, tmp, start, end, crf=18, preset="medium")
        tmp.replace(out)
        done.write_text(str(out.stat().st_size), encoding="utf-8")   # only after the atomic rename
    (work / f"render-r{rev}.cues.json").write_text(json.dumps(cues, ensure_ascii=False), encoding="utf-8")
    jc.report("rendering", ok=True, data={"render": {"rev": rev, "name": out_name(job), "bytes": out.stat().st_size}})


# ---------------------------------------------------------------- delivering

def rclone_size(path):
    r = subprocess.run(["rclone", "lsjson", path], capture_output=True, text=True)
    if r.returncode:
        return None
    items = json.loads(r.stdout or "[]")
    return items[0]["Size"] if items else None


def file_md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(8 << 20), b""):
            h.update(b)
    return h.hexdigest()


def is_remote(path):
    return bool(re.match(r"^[A-Za-z0-9_.-]+:", str(path))) and not os.path.exists(path)


def remote_md5(path):
    """MD5 of the file at `path`, or None if it isn't there (or the backend has no hash).
    Equal sizes prove nothing; Drive keeps an MD5 for every uploaded file."""
    if not is_remote(path):
        return file_md5(path) if os.path.isfile(path) else None
    r = subprocess.run(["rclone", "md5sum", path], capture_output=True, text=True)
    parts = r.stdout.split() if r.returncode == 0 else []
    return parts[0].lower() if parts and re.fullmatch(r"[0-9a-fA-F]{32}", parts[0]) else None


def tag_name(name, tag):
    """Heartbeat-...-1080p.mp4 -> Heartbeat-...-<tag>-1080p.mp4 (before the resolution tag)."""
    if name.endswith("-1080p.mp4"):
        return name[:-len("-1080p.mp4")] + f"-{tag}-1080p.mp4"
    stem, dot, ext = name.rpartition(".")
    return f"{stem}-{tag}{dot}{ext}" if dot else f"{name}-{tag}"


def name_taken(e):
    return isinstance(e, ApiError) and e.status == 409 and "name_taken" in str(e.body)


def record_intent(jc, name):
    """Record the Drive receipt intent. Another job may hold this file name: retry once
    with this job's id in it."""
    try:
        jc.delivery("drive", name, "intent")
        return name
    except ApiError as e:
        if not name_taken(e):
            raise
    name = tag_name(name, jc.id[:6])
    jc.delivery("drive", name, "intent")
    return name


def srt(cues, lang, t0):
    def ts(t):
        t = max(0.0, t - t0)
        ms = int(round(t * 1000))
        return f"{ms // 3600000:02d}:{ms // 60000 % 60:02d}:{ms // 1000 % 60:02d},{ms % 1000:03d}"
    rows = [c for c in cues if c.get(lang)]
    return "\n".join(f"{i}\n{ts(c['start'])} --> {ts(c['end'])}\n{c[lang]}\n" for i, c in enumerate(rows, 1))


def bytes_md5(data):
    return hashlib.md5(data).hexdigest()


def r2_upload(jc, path, name, md5, part_retries=3, restarts=1):
    """Upload the finished video to the website's own storage, in resumable parts. The Worker
    verifies each part's MD5 before storing it and reports which parts it already holds, so a
    runner that restarts mid-upload sends only what is missing. Returns {key, size, md5}."""
    try:
        return _r2_upload(jc, path, name, md5, part_retries)
    except ApiError as e:
        # 410 upload_gone: R2 dropped the multipart (7-day expiry). The Worker cleared its rows;
        # start the video again, once.
        if e.status == 410 and "upload_gone" in str(e.body) and restarts > 0:
            return r2_upload(jc, path, name, md5, part_retries, restarts - 1)
        raise


def _r2_upload(jc, path, name, md5, part_retries):
    size = os.path.getsize(path)
    s = jc.video_start(name, size, md5)
    if s.get("done"):
        return s
    part_size, parts, have = s["part_size"], s["parts"], s.get("have", {})
    with open(path, "rb") as f:
        for n in range(1, parts + 1):
            f.seek((n - 1) * part_size)
            data = f.read(part_size)
            pm = bytes_md5(data)
            if have.get(str(n)) != pm:
                for attempt in range(part_retries):
                    try:
                        jc.video_part(n, data, pm)
                        break
                    except ApiError as e:
                        # 422: damaged in transit; send that part again. Anything else is not ours to retry.
                        if e.status != 422 or attempt == part_retries - 1:
                            raise
            jc.report("delivering", progress=round(n / parts, 3))
    done = jc.video_complete()
    if done.get("size") != size or done.get("md5") != md5:
        raise RuntimeError("the stored video does not match the file (size or MD5): retry delivery")
    return done


def stage_delivering(jc, job, work):
    ex = jc.export()
    job = ex["job"]
    rev = job["render_rev"]
    out = work / f"render-r{rev}.mp4"
    receipts = {(d["kind"], d["lang"]): d for d in jc.deliveries() if d["rev"] == rev}
    local, to_r2, folder = delivery_targets()
    result = {}

    r2_receipt = receipts.get(("r2", ""))
    r2_done = bool(r2_receipt and r2_receipt["state"] == "done")
    d = receipts.get(("drive", ""))
    drive_done = bool(d and d["state"] == "done")
    lc = receipts.get(("local", ""))
    local_done = bool(lc and lc["state"] == "done")
    pending = (local and not local_done) or (to_r2 and not r2_done) or (folder and not drive_done)
    if pending and not out.exists():
        # Another runner rendered it, or the sweep took it: ask for a re-render.
        jc.report("delivering", ok=True, goto="rendering")
        return
    md5 = file_md5(out) if pending else None

    if local:
        if local_done:
            result["local"] = lc["ref"]
        else:
            # Saved in a folder on this computer: written under a temporary name and moved into
            # place, so a half-written file never has the final name. The Worker gets the receipt.
            name = lc["key"] if lc else out_name(job)
            final = localfiles.deliver(out, local, name, md5, record=lambda n: jc.delivery("local", n, "intent"))
            jc.delivery("local", final.name, "done", ref=str(final), size=final.stat().st_size, md5=md5)
            result["local"] = str(final)
    if to_r2:
        if r2_done:
            result["r2"] = r2_receipt["key"]
        else:
            res = r2_upload(jc, out, out_name(job), md5)
            result["r2"] = res["key"]

    if folder and drive_done:
        result["drive"] = d["ref"]
    elif folder:
        name = d["key"] if d else out_name(job)
        there = remote_md5(f"{folder}/{name}")
        if there is not None and there != md5 and not d:
            # Never overwrite a delivered file: this revision gets its own name.
            name = tag_name(name, f"r{rev}")
        name = record_intent(jc, name)
        there = remote_md5(f"{folder}/{name}")
        if there != md5:
            subprocess.run(["rclone", "copyto", str(out), f"{folder}/{name}"], check=True)
            got = remote_md5(f"{folder}/{name}")
            # Same bytes, by hash. A backend with no hash falls back to the size.
            if got != md5 and not (got is None and rclone_size(f"{folder}/{name}") == out.stat().st_size):
                raise RuntimeError("the Drive copy's checksum doesn't match: retry delivery")
        jc.delivery("drive", name, "done", ref=f"{folder}/{name}")
        result["drive"] = f"{folder}/{name}"

    # Caption tracks only when the source IS the YouTube video: a Drive recording's clock
    # need not match the YouTube copy's.
    if job["source_kind"] == "youtube" and os.environ.get("SUBS_YOUTUBE_TRACKS", "1") == "1":
        import yt_captions
        cues = json.loads((work / f"render-r{rev}.cues.json").read_text(encoding="utf-8"))
        yt = yt_captions.client()
        for lang in job["langs"]:
            r = receipts.get(("yt", lang))
            if r and r["state"] == "done":
                result[f"yt_{lang}"] = r["ref"]
                continue
            f = work / f"track-r{rev}.{lang}.srt"
            f.write_text(srt(cues, lang, 0.0), encoding="utf-8")
            jc.delivery("yt", TRACK_LANG[lang], "intent", lang=lang)
            # upload() lists first and updates our own track in place: a retry never duplicates.
            res = yt_captions.upload(yt, job["source_id"], f, TRACK_LANG[lang], "Heartbeat", confirm=True, draft=True)
            jc.delivery("yt", TRACK_LANG[lang], "done", lang=lang, ref=res["id"])
            result[f"yt_{lang}"] = res["id"]
    (work / ".done").write_text(str(rev), encoding="utf-8")   # the sweep may now take the big files
    jc.report("delivering", ok=True, data={"delivered": result})


def stage_publishing(jc, job, work):
    import yt_captions
    ex = jc.export()
    job = ex["job"]
    yt = yt_captions.client()
    ids = [d["ref"] for d in jc.deliveries() if d["kind"] == "yt" and d["state"] == "done" and d["rev"] == job["render_rev"]]
    for tid in ids:
        yt.captions().update(part="snippet", body={"id": tid, "snippet": {"isDraft": False}}).execute()
    jc.report("publishing", ok=True, data={"published_tracks": ids})


STAGES = {k[6:]: v for k, v in globals().items() if k.startswith("stage_")}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("stage", choices=sorted(STAGES))
    ap.add_argument("job_id")
    ap.add_argument("epoch", type=int)
    ap.add_argument("--base", required=True)
    ap.add_argument("--name", required=True)
    ap.add_argument("--workdir", required=True)
    a = ap.parse_args()
    if not localfiles.JOB_ID.fullmatch(a.job_id):
        sys.exit("bad job id")
    secrets_into_env()
    jc = Client(a.base, keychain_token(a.name)).job(a.job_id, a.epoch)
    work = pathlib.Path(a.workdir)
    try:
        job = jc.export()["job"]
        STAGES[a.stage](jc, job, work)
    except StaleEpoch:
        print("lease lost; stopping")
        sys.exit(3)
    except Exception as e:
        # Logs and the job page get redacted text only: a subprocess error carries its argv,
        # which can hold credentials.
        print(safe_traceback(), flush=True)
        try:
            jc.report(a.stage, ok=False, error=safe_message(e))
        except StaleEpoch:
            sys.exit(3)


if __name__ == "__main__":
    main()
