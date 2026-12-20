#!/usr/bin/env python3
"""One job stage, run by daemon.py as a child process:

    stages.py <stage> <job_id> <epoch> --base URL --name RUNNER --workdir DIR

Each stage reads what it needs from the Worker (export), does its work with the
youtube/zh_subs pipeline, writes results back with the job's epoch, and reports
done or failed. A stage can be run again safely: pipeline steps skip outputs that
already exist, and deliveries check their receipts before sending anything.

Exit codes: 0 reported (done or failed), 3 lease lost (the daemon has gone or will go).
"""
import argparse, collections, concurrent.futures, contextlib, hashlib, json, os, pathlib, re, shutil, signal, subprocess, sys, threading, time

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parent.parent.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(REPO / "youtube" / "zh_subs"))
sys.path.insert(0, str(REPO / "youtube" / "captions"))

import localfiles  # noqa: E402
import activity as A  # noqa: E402
from client import ApiError, Client, StaleEpoch, delivery_targets, keychain_token  # noqa: E402
from redact import redact, safe_message, safe_traceback  # noqa: E402
from stagecache import Cache, ckey, file_sha, group_files  # noqa: E402

# What this stage is doing, told to the job page (activity.py). main() swaps in the real one.
ACT = A.Null()

BATCH = 200          # sentences per translation call: back to make_batches.py's 200 now that /llm streams
                     # (80 while the Worker cut calls off at 110 s)
CONTEXT = 3          # untranslated neighbours carried across each seam
PARALLEL = 4         # calls in flight per job, every language's parts together (the Worker's LLM_MAX_INFLIGHT)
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


def run_bounded(cmd, timeout, capture=True, watch=None, max_bytes=None, poll=2.0, on_line=None):
    """subprocess.run with a wall-clock limit, in its own process group so a timeout takes the
    children (yt-dlp's ffmpeg) with it. `watch` is a callable listing files the command writes;
    if they grow past `max_bytes` the command is killed (a backstop for downloads whose size
    yt-dlp cannot know up front). `on_line(text)` gets each line of output (stdout and stderr
    together) as it comes, for progress; an exception it raises (a lost lease) stops the command."""
    if on_line:
        return _run_lines(cmd, timeout, watch, max_bytes, poll, on_line)
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE if capture else None, stderr=subprocess.PIPE if capture else None,
                         text=True, start_new_session=True)
    start = time.monotonic()
    while True:
        try:
            out, err = p.communicate(timeout=poll)
            break
        except subprocess.TimeoutExpired:
            over = _over(cmd, start, timeout, watch, max_bytes)
            if over:
                _kill(p)
                p.communicate()
                raise over
    if p.returncode:
        raise subprocess.CalledProcessError(p.returncode, cmd, out, err)
    return subprocess.CompletedProcess(cmd, 0, out, err)


def _over(cmd, start, timeout, watch, max_bytes):
    if time.monotonic() - start > timeout:
        return subprocess.TimeoutExpired(cmd, timeout)
    if watch and max_bytes and _tree_bytes(watch()) > max_bytes:
        return RuntimeError(f"the download grew past {max_bytes / 1024 ** 3:.0f} GB and was stopped")
    return None


def _kill(p):
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def _run_lines(cmd, timeout, watch, max_bytes, poll, on_line):
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1,
                         errors="replace", start_new_session=True)
    tail = collections.deque(maxlen=60)
    failed = []

    def pump():
        for line in p.stdout:
            line = line.rstrip("\r\n")
            tail.append(line)
            if failed:
                continue
            try:
                on_line(line)
            except BaseException as e:   # a lost lease: the main loop stops the command
                failed.append(e)

    t = threading.Thread(target=pump, daemon=True)
    t.start()
    start = time.monotonic()
    while True:
        try:
            p.wait(timeout=poll)
            break
        except subprocess.TimeoutExpired:
            over = failed[0] if failed else _over(cmd, start, timeout, watch, max_bytes)
            if over:
                _kill(p)
                p.wait()
                t.join(5)
                p.stdout.close()
                raise over
    t.join(5)
    p.stdout.close()
    if failed:
        raise failed[0]
    out = "\n".join(tail)
    if p.returncode:
        raise subprocess.CalledProcessError(p.returncode, cmd, out, None)
    return subprocess.CompletedProcess(cmd, 0, out, None)


# yt-dlp prints this line for every progress tick (--newline --progress-template), numbers or NA.
YT_TEMPLATE = "download:YTPROG %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s"


_YT_REASONS = [
    ("not a bot", "YouTube asked this computer to prove it is not a robot (it does this to some internet addresses, such as VPNs)"),
    ("Private video", "the video is private"),
    ("members-only", "the video is for channel members only"),
    ("Video unavailable", "YouTube says the video is unavailable"),
    ("HTTP Error 403", "YouTube refused the download (403); the YouTube downloader on this computer may need updating"),
    ("HTTP Error 429", "YouTube says this computer asked too often; try again in an hour"),
    ("Requested format is not available", "YouTube did not offer a version of the video this computer can use"),
    ("Unable to download", "the download broke off; try again"),
]


def yt_reason(output):
    """A short, plain reason from yt-dlp's output (its last ERROR line), safe for the job page."""
    text = output or ""
    for needle, words in _YT_REASONS:
        if needle in text:
            return words
    errs = [l for l in text.splitlines() if l.startswith("ERROR:")]
    return redact(errs[-1][6:].strip())[:200] if errs else "no reason given (see the log on the church computer)"


def _num(x):
    try:
        v = float(x)
        return v if v == v else None   # NaN
    except (TypeError, ValueError):
        return None


# Within the fetching stage (src/progress.mjs gives the whole stage its share of the job's bar): the copy or
# download is most of the time, the checks, the sound and the stills the rest.
FETCH_COPY_END = 0.85


class YtProgress:
    """Turns yt-dlp's output into what the job page shows. The picture comes first (most of the
    bytes), then the sound; within the fetching stage the picture runs 0-80% and the sound 80-85%,
    then the checks take it on from there."""

    def __init__(self, act):
        self.act, self.files = act, 0

    def __call__(self, line):
        if line.startswith("[download] Destination:"):
            self.files += 1
            self.act.step("Downloading the video from YouTube" if self.files == 1 else "Downloading the sound from YouTube")
            return
        if line.startswith("[Merger]"):
            self.act.step("Putting the picture and the sound together")
            return
        if line.startswith("[download]") and "has already been downloaded" in line:
            self.act.step("Already downloaded earlier: using that copy")
            return
        if not line.startswith("YTPROG "):
            print(line, flush=True)
            return
        parts = line.split()[1:]
        got, total, est, speed, eta = (_num(x) for x in (parts + ["NA"] * 5)[:5])
        size = total or est
        frac = min(got / size, 1.0) if got is not None and size else None
        part = "video" if self.files <= 1 else "sound"
        bits = []
        if frac is not None:
            bits.append(f"{A.fmt_of(got, size)}")
        elif got is not None:
            bits.append(f"{A.fmt_bytes(got)} so far")
        if speed:
            bits.append(f"at {A.fmt_bytes(speed)}/s")
        if eta is not None and frac is not None and frac < 1:
            bits.append(f"about {A.fmt_secs(eta)} left")
        p = None
        if frac is not None:
            p = 0.80 * frac if self.files <= 1 else 0.80 + (FETCH_COPY_END - 0.80) * frac
        self.act.status(f"Downloading the {part}" + (": " + ", ".join(bits) if bits else ""), p)


@contextlib.contextmanager
def ticker(text_fn, every=20.0):
    """A status line every `every` seconds while a long step with no progress of its own runs,
    so the page shows the computer is still at it. text_fn(seconds_so_far) -> (text, progress)."""
    stop = threading.Event()
    t0 = time.monotonic()
    errors = []

    def run():
        while not stop.wait(every):
            if ACT.quiet_for() < every:   # the step is telling its own progress
                continue
            try:
                ACT.status(*text_fn(time.monotonic() - t0))
            except StaleEpoch as e:
                errors.append(e)
                return
            except Exception:
                pass

    th = threading.Thread(target=run, daemon=True)
    th.start()
    try:
        yield
    finally:
        stop.set()
        th.join(2)
    if errors:
        raise errors[0]


@contextlib.contextmanager
def whisper_progress(audio_sec):
    """mlx-whisper's own progress bar (tqdm over audio frames) fed to the job page. If its insides
    change, this quietly does nothing and the ticker still shows the step is running."""
    try:
        import tqdm as _tq
    except Exception:
        yield
        return
    real = _tq.tqdm
    last = [0.0]

    class Hook(real):
        def update(self, n=1):
            r = super().update(n)
            try:
                if self.total and time.monotonic() - last[0] > 3:
                    last[0] = time.monotonic()
                    frac = min(self.n / self.total, 1.0)
                    done = frac * audio_sec if audio_sec else None
                    text = (f"Writing out the English: {round(done / 60)} of {round(audio_sec / 60)} min listened to" if done
                            else f"Writing out the English: {frac:.0%}")
                    ACT.status(text, 0.02 + 0.97 * frac)
            except StaleEpoch:
                raise
            except Exception:
                pass
            return r

    _tq.tqdm = Hook
    try:
        yield
    finally:
        _tq.tqdm = real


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

def redo_of(job, stage):
    """A person asked for this stage to be done again (src/rewind.mjs): its cache is bypassed."""
    return bool(((job.get("data") or {}).get("redo") or {}).get(stage))


def source_key(job):
    return ckey("source", job["source_kind"], job["source_id"])


def source_gen(cache):
    """Which download of the source the outputs came from: 0 for a copy adopted from before 0.5.2."""
    return (cache.m.get("source") or {}).get("gen", 0)


def ensure_source(job, work, jc):
    """The recording, fetched again if this machine no longer has it (another runner
    ran the earlier stages, or the sweep emptied the folder)."""
    return fetch_source(job, work, jc)[0]


def make_audio(job, work, src):
    """sermon16k.wav, audio-32k.m4a and meta.json from this download of the source (cached)."""
    import service
    cache = Cache(work)
    k = ckey("audio", source_key(job), source_gen(cache))
    files = group_files(work, "audio")
    if not cache.hit("audio", k, files):
        cache.drop("audio")
        service.extract_audio(src, work)
        cache.put("audio", k, files)


def ensure_audio(job, work, jc):
    """sermon16k.wav and meta.json, re-extracted from the source when missing or made from
    another download of it."""
    cache = Cache(work)
    if not cache.hit("audio", ckey("audio", source_key(job), source_gen(cache)), group_files(work, "audio")):
        make_audio(job, work, ensure_source(job, work, jc))
    return work / "sermon16k.wav"


def ensure_asr(job, work, jc):
    """asr_en.json: this computer's copy when it is the English the website has (data.asr_sha, from
    the last transcribing), else the artifact the transcribing stage uploaded, else Whisper again."""
    f = work / "asr_en.json"
    want = (job.get("data") or {}).get("asr_sha")
    if f.exists():
        if not want or file_sha(f) == want:
            return f
        # Another computer wrote out the English again since: this copy and what came from it go.
        ACT.step("The English on this computer is older than the website's: using the website's")
        Cache(work).drop("asr")
    tmp = work / "tmp-asr_en.json"
    try:
        jc.get_file("asr_en.json", tmp)
        tmp.replace(f)
        Cache(work).put("asr", ckey("asr", "website", want), [f])
    except Exception as e:   # an older job never uploaded it: transcribe again
        print(f"asr_en.json not downloadable ({e}); transcribing again")
        import service
        ensure_audio(job, work, jc)
        service.transcribe(work, vocab(jc))
    return f


# ---------------------------------------------------------------- fetching

def fetch_source(job, work, jc, redo=False):
    """Get the recording into work/source.<ext>, reusing this computer's copy of the same source
    unless a person asked for it again (redo). Returns (path, expected_duration or None)."""
    cache = Cache(work)
    k = source_key(job)
    if redo:
        ACT.step("Getting the video again, as asked: the copy on this computer and what was made from it are deleted")
        cache.drop("source")
    have = find_source(work)
    if have:
        if cache.hit("source", k, [have]):
            ACT.step(f"The video is already on this computer ({A.fmt_bytes(have.stat().st_size)})")
            return have, None
        ACT.step("The video on this computer came from another source: getting this one")
        cache.drop("source")
    dest, expected = download_source(job, work, jc)
    cache.put("source", k, [dest], gen=time.time_ns())
    return dest, expected


def download_source(job, work, jc):
    kind, sid = job["source_kind"], job["source_id"]
    if kind == "drive":
        ACT.step("Copying the recording from Google Drive")
        remote = os.environ.get("SUBS_DRIVE_REMOTE", "gdrive:")
        tmp = work / "tmp-drive"
        tmp.mkdir(exist_ok=True)
        with ticker(lambda s: (f"Copying from Google Drive: {A.fmt_bytes(_tree_bytes(tmp.rglob('*')))} so far", None)):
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
        try:
            size = real.stat().st_size
        except OSError:
            size = 0
        ACT.step(f"Copying {real.name} ({A.fmt_bytes(size)}) from the recordings folder")
        with ticker(lambda s: (f"Copying the recording: {A.fmt_of(_tree_bytes([tmp]), size)}",
                               FETCH_COPY_END * min(_tree_bytes([tmp]) / size, 1.0) if size else None), every=5):
            localfiles.import_recording(folder, sid, tmp)
        tmp.replace(dest)
        return dest, None
    if kind == "upload":
        if not re.fullmatch(r"source\.(mp4|mov|m4v|mkv)", sid):
            raise RuntimeError("bad upload key")
        tmp = work / ("tmp-" + sid)
        ACT.step("Downloading the uploaded video from the website")

        def on_bytes(done, total):
            ACT.status(f"Downloading the uploaded video: " + (A.fmt_of(done, total) if total else f"{A.fmt_bytes(done)} so far"),
                       FETCH_COPY_END * done / total if total else None)
        jc.get_file(sid, tmp, on_bytes=on_bytes)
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
        ACT.step("Asking YouTube about the video")
        dur = subprocess.run(base + ["--print", "duration", "--skip-download", url], capture_output=True, text=True, timeout=180)
        try:
            expected = float(dur.stdout.strip()) if dur.returncode == 0 and dur.stdout.strip() else None
        except ValueError:
            expected = None
        if expected is None:
            if dur.returncode:
                print(redact((dur.stderr or "").strip()[-600:]), flush=True)
                raise RuntimeError("YouTube would not give this computer the video's details: " + yt_reason(dur.stderr))
            raise RuntimeError("YouTube did not say how long this video is, so it was not downloaded (a live stream still running?)")
        if expected > cap:
            raise RuntimeError(f"the video is {expected / 3600:.1f} hours long; the most allowed is {cap / 3600:g} hours")
        # H.264 so the burn and any browser preview can read it; DASH, never the muxed progressive format.
        # Bounds: size (yt-dlp skips what it knows is bigger; the watcher stops what it could not know),
        # length again as a filter, and a wall-clock timeout.
        limit = yt_max_filesize()
        ACT.step(f"The video is {A.fmt_secs(expected)} long: downloading it")
        try:
            run_bounded(base + ["--max-filesize", limit, "--match-filter", f"duration<={int(cap)}",
                                "-f", "bv*[height<=1080][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=1080]+ba",
                                "--merge-output-format", "mp4", "-o", str(work / "tmp-yt.%(ext)s"),
                                "--newline", "--progress-template", YT_TEMPLATE, url],
                        timeout=yt_timeout_s(), capture=False,
                        watch=lambda: list(work.glob("tmp-yt*")), max_bytes=int(size_bytes(limit) * 1.1),
                        on_line=YtProgress(ACT))
        except subprocess.CalledProcessError as e:
            raise RuntimeError("YouTube stopped the download: " + yt_reason(e.output)) from e
        got = next((f for f in work.glob("tmp-yt.*") if f.suffix.lower() in VIDEO_EXT), None)
        if not got:
            raise RuntimeError(f"yt-dlp did not download a video (it skips videos over {limit} or {cap / 3600:g} hours)")
        dest = work / "source.mp4"
        got.replace(dest)
        return dest, expected
    raise RuntimeError(f"unknown source kind {kind}")


def stage_fetching(jc, job, work):
    import service
    src, expected = fetch_source(job, work, jc, redo=redo_of(job, "fetching"))
    ACT.step(f"Got the video ({A.fmt_bytes(src.stat().st_size)}). Checking it is complete and has sound")
    ACT.status("Checking the video", 0.86)
    with ticker(lambda s: (f"Checking the sound: {A.fmt_secs(s)} so far", None)):
        p = service.verify_source(src, expected)
    ACT.step(f"The video is fine: {A.fmt_secs(p['duration'])} long, sound level {p.get('loudness_lufs', 0):.0f} LUFS")
    ACT.step("Taking out the sound")
    ACT.status("Taking out the sound", 0.88)
    with ticker(lambda s: (f"Taking out the sound: {A.fmt_secs(s)} so far", 0.88)):
        make_audio(job, work, src)
    a = {"m4a": work / "audio-32k.m4a"}
    ACT.status("Sending the sound to the website", 0.9)
    jc.put_file("audio-32k.m4a", a["m4a"], "audio/mp4")
    ACT.step("Taking still pictures for the style preview")
    cache = Cache(work)
    fk = ckey("frames", source_key(job), source_gen(cache))
    if not cache.hit("frames", fk, group_files(work, "frames")):
        cache.drop("frames")
    shots = service.frames(src, work)
    cache.put("frames", fk, shots)
    for i, f in enumerate(shots):
        jc.put_file(f"frames/{i + 1:02d}.jpg", f, "image/jpeg")
        ACT.status(f"Still pictures: {i + 1} of 12 sent", 0.9 + 0.09 * (i + 1) / 12)
    ACT.flush()
    # An uploaded source stays in R2 under tmp/ (the Worker expires it after 90 days), so a
    # swept copy can be fetched again.
    jc.report("fetching", ok=True, data={"duration": p["duration"], "loudness_lufs": p.get("loudness_lufs")})


# ---------------------------------------------------------------- transcribing

def have_local_whisper():
    import importlib.util
    return importlib.util.find_spec("mlx_whisper") is not None


def asr_engine():
    """SUBS_ASR: 'local' (Whisper on this Mac: the default, decided by Charles 2026-12-13) or 'azure'
    (Azure fast transcription through the website). Unset: local when mlx-whisper is installed."""
    v = os.environ.get("SUBS_ASR", "").strip().lower()
    if v in ("azure", "local"):
        return v
    return "local" if have_local_whisper() else "azure"


WHISPER_MODEL = "mlx-community/whisper-large-v3-turbo"         # transcribing (asr.DEFAULT_MLX)
REHEAR_MODELS = ("mlx-community/whisper-large-v3-mlx", WHISPER_MODEL)   # the second listen (asr_suspects)


def _dir_bytes(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.lstat(os.path.join(root, f)).st_size
            except OSError:
                pass
    return total


def ensure_model(repo, every=4.0):
    """A Whisper model in the Hugging Face cache (HF_HOME; the Mac app points it at its Application
    Support folder), downloaded on first use with its progress on the job page. Returns its folder."""
    from huggingface_hub import snapshot_download
    try:
        return snapshot_download(repo, local_files_only=True)
    except Exception:
        pass
    from huggingface_hub import HfApi, constants
    try:
        total = sum(s.size or 0 for s in HfApi().model_info(repo, files_metadata=True).siblings)
    except Exception:
        total = 0
    where = pathlib.Path(constants.HF_HUB_CACHE) / ("models--" + repo.replace("/", "--"))
    short = repo.split("/")[-1]
    ACT.step(f"Downloading the speech model {short}" + (f" ({A.fmt_bytes(total)})" if total else "")
             + ": first time only")
    got = {}

    def fetch():
        try:
            got["path"] = snapshot_download(repo)
        except Exception as e:   # noqa: BLE001 (reported below)
            got["error"] = e
    th = threading.Thread(target=fetch, daemon=True)
    th.start()
    while th.is_alive():
        th.join(every)
        if th.is_alive():
            have = _dir_bytes(where)
            pct = f" ({min(99, int(have * 100 / total))}%)" if total else ""
            ACT.status(f"Downloading the speech model {short}: "
                       + (A.fmt_of(have, total) if total else A.fmt_bytes(have)) + pct + ", first time only", None)
    if "error" in got:
        raise RuntimeError(f"could not download the speech model {short}: {redact(str(got['error']))[:200]}")
    ACT.step(f"The speech model {short} is ready")
    return got["path"]


def transcribe_azure(jc, work, audio, vs):
    """asr_en.json from Azure fast transcription, run by the Worker on the uploaded audio-32k.m4a."""
    out = work / "asr_en.json"
    if out.exists():
        return
    ACT.step(f"Sending {A.fmt_secs(audio)} of sound to Azure (through the website) to write out the English")
    est = 30 + audio / 12   # fast transcription runs well above real time; this only paces the bar
    with ticker(lambda s: (f"Azure is writing out the English: {A.fmt_secs(s)} so far", min(0.95, s / est)), every=10):
        r = jc.transcribe(vs)
    segs = r.get("segments") or []
    if not sum(len(s.get("words") or []) for s in segs):
        raise RuntimeError("Azure sent back no words: is there speech in this video?")
    meta = json.loads((work / "meta.json").read_text()) if (work / "meta.json").exists() else {}
    tmp = work / "tmp-asr_en.json"
    tmp.write_text(json.dumps({"offset": meta.get("offset", 0.0), "prompt": "", "engine": r.get("model", "azure"),
                               "segments": segs}, ensure_ascii=False), encoding="utf-8")
    tmp.replace(out)
    ACT.step(f"Azure wrote out the English in {A.fmt_secs(r.get('seconds') or 0)}")


def stage_transcribing(jc, job, work, thin=False):
    """thin (a 0.6 `transcribe` task): stop after asr_en.json is uploaded and say so; the Worker builds
    the sentences and the span guess from it when it gets the report."""
    import service
    cache = Cache(work)
    if redo_of(job, "transcribing"):
        ACT.step("Writing out the English again, as asked: the English on this computer is deleted")
        cache.drop("asr")
    ensure_audio(job, work, jc)
    meta = json.loads((work / "meta.json").read_text())
    audio = meta.get("audio_sec") or 0
    vs = vocab(jc)
    engine = asr_engine()
    ak = ckey("asr", engine, WHISPER_MODEL if engine != "azure" else "azure", sorted(vs))
    if (work / "asr_en.json").exists():
        if cache.hit("asr", ak, [work / "asr_en.json"]):
            ACT.step("The English was already written out on this computer: using it")
        else:
            cache.drop("asr")
    if engine == "azure" and not (work / "asr_en.json").exists():
        try:
            transcribe_azure(jc, work, audio, vs)
        except ApiError as e:
            if "asr_unconfigured" not in str(e.body) or not have_local_whisper():
                raise
            ACT.step("Azure speech to text is not set up on the website: using Whisper on this computer")
            engine = "local"
    if not (work / "asr_en.json").exists():
        if not have_local_whisper():
            raise RuntimeError("Whisper is not installed on this computer: choose Azure in the app's Transcription menu")
        ensure_model(WHISPER_MODEL)
        ACT.step(f"Listening to {A.fmt_secs(audio)} of sound and writing out the English (Whisper, on this computer)")
    with whisper_progress(audio), ticker(lambda s: (f"Writing out the English: {A.fmt_secs(s)} so far", None), every=60):
        service.transcribe(work, vs)
    cache.put("asr", ak, [work / "asr_en.json"])
    ACT.step("Sending the English to the website")
    jc.put_file("asr_en.json", work / "asr_en.json", "application/json")   # so another runner can resolve
    if thin:
        ACT.flush()
        jc.report("transcribing", ok=True, data={"duration": meta["audio_sec"], "asr_sha": file_sha(work / "asr_en.json")})
        return
    sents = service.make_sentences(work)
    span = service.guess_span(sents)
    got = jc.put_sentences([{"sid": s["sid"], "start": s["start"], "end": s["end"], "kind": s["kind"], "text": s["text"]}
                            for s in sents])
    ACT.step(f"{len(sents)} sentences. The sermon looks like {A.fmt_secs(span[0])} to {A.fmt_secs(span[1])} (you can change this)")
    if isinstance(got, dict) and (got.get("kept") or got.get("lost")):
        ACT.step(f"Kept {got.get('kept', 0)} of your edits"
                 + (f"; {got['lost']} were on lines that changed too much to keep (they are in the edit history)" if got.get("lost") else ""))
    ACT.flush()
    dur = meta["audio_sec"]
    jc.report("transcribing", ok=True, data={"duration": dur, "span_guess": [round(span[0], 2), round(span[1], 2)],
                                             "sentences": len(sents), "asr_sha": file_sha(work / "asr_en.json")})


# ---------------------------------------------------------------- resolving

def resolver_reason(err):
    """A ProviderError in plain words, for the activity list."""
    t = str(err)
    if "did not answer in time" in t or "timed out" in t.lower():
        return "the AI service timed out"
    if "could not be reached" in t:
        return "the website could not be reached"
    if " 429" in t or "busy" in t:
        return "the AI service was busy"
    if " 402" in t or "budget" in t:
        return "this video's AI budget is used up"
    return redact(t)[:160]


def stage_resolving(jc, job, work):
    import service, provider as P
    vs = vocab(jc)
    ensure_asr(job, work, jc)
    rehear = have_local_whisper()
    cache = Cache(work)
    asr_f = work / "asr_en.json"
    sk = ckey("suspects", file_sha(asr_f) if asr_f.exists() else None, rehear, REHEAR_MODELS)
    if (work / "asr_suspects.json").exists():
        if cache.hit("suspects", sk, [work / "asr_suspects.json"]):
            ACT.step("The second listen was already done on this computer: using it")
        else:
            cache.drop("suspects")
    if rehear and not (work / "asr_suspects.json").exists():
        try:
            for m in REHEAR_MODELS:
                ensure_model(m)
        except RuntimeError as e:   # the second listen is a help, not a must
            ACT.step(f"Not listening again: {e}")
            rehear = False
    if rehear:
        ensure_audio(job, work, jc)   # the suspects pass re-hears the audio
        ACT.step("Listening again to the lines we were unsure of (names and Bible words)")
    else:
        ACT.step("Marking the words we were unsure of (no Whisper on this computer to listen again)")
    with ticker(lambda s: (f"Listening again: {A.fmt_secs(s)} so far", None), every=30):
        sus = service.suspects(work, vs, rehear=rehear)
    cache.put("suspects", sk, [work / "asr_suspects.json"])
    ACT.step(f"{len(sus)} lines may have a misheard word")
    sents = service.make_sentences(work)
    # "Run the AI check again": a line a person already changed (or left out) is theirs: not asked
    # about, not fixed, its suggestion left as it was.
    try:
        cur = jc.export().get("sentences") or []
    except StaleEpoch:
        raise
    except Exception:
        cur = []
    locked = {s["sid"] for s in cur if s.get("text") != s.get("base") or s.get("kind") == "dropped"}
    # Until the AI has answered for a line, its unsure words need a look (as before 0.5.1).
    suggestions = {sid: {"words": v["words"], "decision": "unchecked"} for sid, v in sus.items() if sid not in locked}
    fixes = []
    try:
        prov = provider(jc)
    except Exception as e:  # no key configured: suspects alone still help the person
        prov = None
        print(f"resolver skipped: {e}")
    if prov:
        guard(prov, jc)      # outside the try above: a lost lease must stop the stage, not skip the resolver
        lines = []
        for s in sents:
            if s["kind"] != "speech" or s["sid"] in locked:
                continue
            v = sus.get(s["sid"], {})
            toks = [t.strip(".,!?;:\"'").lower() for t in s["text"].split()]
            low = [[k, w, 0.0] for k, w in enumerate(s["text"].split()) if toks[k] in {x.lower() for x in v.get("words", [])}]
            lines.append({"sid": s["sid"], "start": s["start"], "text": s["text"], "low": low, "alts": v.get("alts") or {}})
        nparts = max(1, -(-len(lines) // P.RESOLVE_CHUNK))
        ACT.step(f"Asking the AI for likely fixes ({len(lines):,} lines in {nparts} part{'s' if nparts > 1 else ''})")

        live = {"part": 1, "n": nparts, "tokens": 0}
        if hasattr(prov, "on_progress"):   # the answer streams in: show it is alive
            prov.on_progress = lambda n: live.update(tokens=n)

        def on_part(i, n, err):
            # Only suggestions: a part the AI could not do is skipped, never the job.
            if err is not None:
                ACT.step(f"AI suggestions skipped for part {i} of {n}: {resolver_reason(err)}")
            live.update(part=min(i + 1, n), n=n, tokens=0)
            ACT.status(f"Asking the AI for likely fixes: {i} of {n} parts done", i / n * 0.95)

        def alive(_s):
            p, n, t = live["part"], live["n"], live["tokens"]
            what = f"writing ({t:,} tokens so far)" if t else "thinking"
            return (f"AI checking part {p} of {n}: {what}", None)

        checked, res = set(), {}
        # Names first, over the whole sermon (a name met in one part fixes its variants in another).
        # Only suggestions: a failed names call is skipped with a line, never the job.
        service = P.service_block(job.get("title"), (job.get("data") or {}).get("notes"))
        nm = []
        cur_text = {s["sid"]: s.get("text") for s in cur}
        all_lines = [{"sid": s["sid"], "text": cur_text.get(s["sid"]) or s["text"]} for s in sents if s["kind"] == "speech"]
        try:
            with ticker(lambda _s: ("AI listing the names in the sermon", None), every=5):
                nm = P.names(prov, all_lines, vs, service)
            ACT.step(f"{len(nm)} name{'s' if len(nm) != 1 else ''} found to check" if nm else "No misheard names found")
        except BudgetExceeded:
            ACT.step("The names check stopped: this video's AI budget is used up")
        except P.ProviderError as e:
            ACT.step(f"Names check skipped: {resolver_reason(e)}")
        try:
            with ticker(alive, every=5):
                res = P.resolve(prov, lines, vs, on_part=on_part, checked=checked, names=nm, service=service)
        except BudgetExceeded:
            ACT.step("AI suggestions stopped: this video's AI budget is used up (the unsure words are still marked)")
        if nm:
            P.merge_name_fixes(res, lines, nm)
        for sid in checked:
            if suggestions.get(sid, {}).get("decision") == "unchecked":
                suggestions[sid]["decision"] = "keep"   # the AI read it and found it fine
        text_of = {ln["sid"]: ln["text"] for ln in lines}
        for sid, fix in res.items():
            entry = suggestions.setdefault(sid, {})
            entry.update(fix)
            if fix["decision"] == "fix":
                entry["from"] = text_of[sid]
                fixes.append({"sid": sid, "from": text_of[sid], "text": fix["suggest"]})
        n_ask = sum(1 for v in suggestions.values() if v.get("decision") in ("ask", "unchecked"))
        ACT.step(f"AI check: {len(fixes)} fixed by the AI, {n_ask} need a look, "
                 f"{sum(1 for v in suggestions.values() if v.get('decision') == 'keep')} unsure words were fine")
    ACT.flush()
    r = jc.put_suggestions([{"sid": sid, "suggest": v} for sid, v in suggestions.items()], fixes) or {}
    jc.report("resolving", ok=True, data={
        "suspects": len(sus), "suggestions": sum(1 for v in suggestions.values() if "suggest" in v),
        "ai_fixed": len((r or {}).get("fixed", [])) if isinstance(r, dict) else 0,
        "needs_look": sum(1 for v in suggestions.values() if v.get("decision") in ("ask", "unchecked"))})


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
    if hasattr(prov, "call_kind"):
        prov.call_kind = "translate"   # the Worker sets the reasoning effort for translation
    total = sum(len(v) for v in todo.values()) or 1
    done = 0
    missing = {}
    LANG_WORDS = {"fa": "Farsi", "zh": "Chinese"}
    # Every language's parts go into one pool, PARALLEL at a time (0.5.2: languages were one after another).
    parts = []
    all_lines = sum(len(v) for v in todo.values()) or 1
    rounds = -(-all_lines // int(BATCH * 1.1 * PARALLEL))   # a part may run 10% over BATCH to save a round
    n_parts = rounds * PARALLEL
    for lang, sids in todo.items():
        if not sids:
            continue
        brief, glossary = P.load_brief(lang)
        n_before = len(parts)
        # Even parts, as many as fill the slots in whole rounds (two languages of 854 lines: 8 parts of
        # ~214, two rounds of 4), so no slot waits on a short last part.
        size = -(-len(sids) // max(1, round(n_parts * len(sids) / all_lines)))
        for i in range(0, len(sids), size):
            chunk = sids[i:i + size]
            first = pos.get(chunk[0], 0)
            parts.append((lang, brief, glossary,
                          {"context_before": [s["text"] for s in speech[max(0, first - CONTEXT):first]],
                           "sentences": [{"sid": sid, "start": by_sid[sid]["start"], "end": by_sid[sid]["end"],
                                          "en": by_sid[sid]["text"]} for sid in chunk]}))
        n = len(parts) - n_before
        ACT.step(f"Translating {len(sids)} lines into {LANG_WORDS.get(lang, lang)} in {n} part{'s' if n != 1 else ''}")
    t_start = time.monotonic()
    with concurrent.futures.ThreadPoolExecutor(PARALLEL) as pool:
        futs = {pool.submit(P.translate_batch, prov, lang, b, brief, glossary): (lang, b) for lang, brief, glossary, b in parts}
        parts_done = 0
        for f in concurrent.futures.as_completed(futs):
            lang, b = futs[f]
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
            parts_done += 1
            ACT.status(f"Translating: {done:,} of {total:,} lines ({parts_done} of {len(parts)} parts)", min(done / total, 0.99))
    ACT.step(f"Translated in {A.fmt_secs(time.monotonic() - t_start)}")
    for lang, sids in missing.items():
        # Not a failure (0.5.2): asking again gives the same gap. The translation check marks these lines
        # "No translation yet" and Send waits until a person has typed them.
        ACT.step(f"{len(sids)} line{'s' if len(sids) != 1 else ''} got no {LANG_WORDS.get(lang, lang)} translation, "
                 "even asked one by one: they are marked on the translation check for you to type")
    ACT.flush()
    u = getattr(prov, "usage", None) or {}
    jc.report("translating", ok=True,
              data={"usage": {"input_tokens": u.get("input", 0), "output_tokens": u.get("output", 0)},
                    "untranslated": {k: sorted(v)[:200] for k, v in missing.items()}})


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
    ACT.step(f"Checked the text of {len(cues)} subtitles: {len(issues)} problem{'s' if len(issues) != 1 else ''}, {len(warnings)} warning{'s' if len(warnings) != 1 else ''}")
    src = ensure_source(job, work, jc)
    style = job["style"]
    # Contact sheets in the job's own style: a person must look at these (collisions
    # with burned-in English, the camera inset, tofu boxes are invisible to code).
    ACT.step("Making sample pictures with the subtitles on")
    with ticker(lambda s: (f"Making sample pictures: {A.fmt_secs(s)} so far", 0.2)):
        sheets = qa_bilingual.frames(cues, src, work / "qa", "split", 8, style=style)
    for i, sh in enumerate(sheets):
        jc.put_file(f"qa/sheet_{i + 1}.jpg", sh, "image/jpeg")
    # A 20-second test clip around the widest cue, burned exactly as the full video will be.
    widest = max(cues, key=lambda c: max(len(c.get("fa", "")), 2 * len(c.get("zh", ""))))
    t0 = max(0.0, widest["start"] - 8)
    ass = work / "preview.ass"
    ass.write_text(bilingual_ass.ass(cues, t0, style=style), encoding="utf-8")
    clip = work / "preview-720p.mp4"
    ACT.step("Making a 20-second test clip")
    ACT.status("Making a 20-second test clip", 0.4)
    bilingual_ass.burn(src, ass, clip, t0, t0 + 20, height=720, bitrate="1500k")
    jc.put_file("previews/test-720p.mp4", clip, "video/mp4")
    sync_median = None
    if os.environ.get("SUBS_SYNC_CHECK", "1") == "1":
        wav = ensure_audio(job, work, jc)     # a missing wav is re-extracted, never a silent skip
        ACT.step("Checking the subtitles line up with the speech")
        ACT.status("Checking the timing", 0.7)
        try:
            scores = sorted(qa_bilingual.sync(cues, wav, 12))
            sync_median = scores[len(scores) // 2] if scores else None
        except Exception as e:
            raise RuntimeError(f"the sync check is on (SUBS_SYNC_CHECK=1) but could not run: {e}") from e
    if sync_median is not None and sync_median < 0.6:
        # A warning, not an issue: no text edit fixes an offset, so it must not block Send.
        warnings.append(f"sync: only {sync_median:.0%} of sampled cues' English is heard under them (offset problem?)")
    ACT.flush()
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
    start, end = job["span_start"], job["span_end"]
    rk = ckey("render", cues, job["style"], start, end, source_key(job), source_gen(Cache(work)))

    def write_ass():
        ass = work / f"render-r{rev}.ass"
        ass.write_text(bilingual_ass.ass(cues, start, style=job["style"]), encoding="utf-8")
        return ass
    out = burn_render(jc, job, work, rev, start, end, rk, write_ass)
    (work / f"render-r{rev}.cues.json").write_text(json.dumps(cues, ensure_ascii=False), encoding="utf-8")
    ACT.flush()
    jc.report("rendering", ok=True, data={"render": {"rev": rev, "name": out_name(job), "bytes": out.stat().st_size}})


def burn_render(jc, job, work, rev, start, end, rk, write_ass):
    """Burn start..end of the source with the .ass that write_ass() puts in the folder, unless an
    earlier burn with the same render key (rk) is good. Returns the video's path."""
    import bilingual_ass
    out = work / f"render-r{rev}.mp4"
    done = work / f"render-r{rev}.done"
    cache = Cache(work)
    if redo_of(job, "rendering"):
        ACT.step("Making the video again, as asked")
        cache.forget_render(rk)
        out.unlink(missing_ok=True)
        done.unlink(missing_ok=True)
    elif not render_is_good(out, done, end - start):
        prev = cache.render(rk)
        if prev and prev != out and render_is_good(prev, prev.with_suffix(".done"), end - start):
            # The same text, look and video as an earlier burn: use it instead of burning again.
            out.unlink(missing_ok=True)
            try:
                os.link(prev, out)
            except OSError:
                shutil.copyfile(prev, out)
            done.write_text(str(out.stat().st_size), encoding="utf-8")
            ACT.step(f"This text and look were made into a video earlier ({prev.name}): using it")
    src = None if render_is_good(out, done, end - start) else ensure_source(job, work, jc)
    ass = write_ass()
    if src is not None:
        out.unlink(missing_ok=True)
        done.unlink(missing_ok=True)
        # The epoch is in the name so an orphaned stage from an older lease can never
        # write into (or rename) this burn's file.
        tmp = work / f"tmp-render-r{rev}-e{jc.epoch}.mp4"
        length = max(end - start, 1.0)
        ACT.step(f"Making the {A.fmt_secs(length)} video with the subtitles burned in (the longest step)")
        t_start = time.monotonic()

        def on_progress(sec):
            frac = min(sec / length, 1.0)
            spent = time.monotonic() - t_start
            left = spent / frac - spent if frac > 0.02 else None
            ACT.status(f"Making the video: {round(sec / 60)} of {round(length / 60)} min done" + (f", about {A.fmt_secs(left)} left" if left is not None else ""), frac)
        # The skill's delivered-burn settings; VideoToolbox only once an A/B says it's as good.
        bilingual_ass.burn(src, ass, tmp, start, end, crf=18, preset="medium", on_progress=on_progress)
        tmp.replace(out)
        done.write_text(str(out.stat().st_size), encoding="utf-8")   # only after the atomic rename
        ACT.step(f"The video is made ({A.fmt_bytes(out.stat().st_size)})")
    else:
        ACT.step("The video was already made earlier: using it")
    cache.put_render(rk, out)
    return out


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
            ACT.step(f"Saving the video in the finished-videos folder ({local})")
            final = localfiles.deliver(out, local, name, md5, record=lambda n: jc.delivery("local", n, "intent"))
            jc.delivery("local", final.name, "done", ref=str(final), size=final.stat().st_size, md5=md5)
            ACT.step(f"Saved as {final.name}")
            result["local"] = str(final)
    if to_r2:
        if r2_done:
            result["r2"] = r2_receipt["key"]
        else:
            ACT.step(f"Uploading the video ({A.fmt_bytes(out.stat().st_size)}) to the website")
            res = r2_upload(jc, out, out_name(job), md5)
            ACT.step("Uploaded to the website")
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
            ACT.step("Copying the video to Google Drive")
            with ticker(lambda s: (f"Copying to Google Drive: {A.fmt_secs(s)} so far", None)):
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
            ACT.step(f"Adding the {TRACK_LANG[lang]} caption track to the YouTube video (as a draft)")
            # upload() lists first and updates our own track in place: a retry never duplicates.
            res = yt_captions.upload(yt, job["source_id"], f, TRACK_LANG[lang], "Heartbeat", confirm=True, draft=True)
            jc.delivery("yt", TRACK_LANG[lang], "done", lang=lang, ref=res["id"])
            result[f"yt_{lang}"] = res["id"]
    (work / ".done").write_text(str(rev), encoding="utf-8")   # the sweep may now take the big files
    ACT.flush()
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


# ---------------------------------------------------------------- tasks (0.6: a thin runner)
# A 0.6 Worker's claim carries a task {kind, inputs: {name: artifact key}, params, outputs}: only labour
# is done here; sentences, suspects, the AI check, translation, the cues, QA and the .ass files are the
# Worker's. Without a task (an older Worker), main() runs the stage function for the job's state.

def audio16k(work):
    """sermon16k.wav as the float array mlx_whisper hears (a seam for tests)."""
    from mlx_whisper.audio import load_audio
    return load_audio(str(work / "sermon16k.wav"))


def task_transcribe(jc, job, work, task):
    stage_transcribing(jc, job, work, thin=True)


def task_listen_again(jc, job, work, task):
    """Re-hear params.windows with params.decoders and params.prompt; upload asr_alts.json (the contract in
    src/pipeline/suspects.mjs): per window {a, b, heard: {decoder name: [[start, end, " word"], ...]}} with
    absolute times, windows in the order sent, a decoder that failed simply missing."""
    import asr_suspects
    prm = task.get("params") or {}
    wins = [{"a": float(w["a"]), "b": float(w["b"])} for w in prm.get("windows") or []]
    decoders = [d for d in prm.get("decoders") or [] if d.get("name") and d.get("model")]
    prompt = prm.get("prompt") or ""
    cache = Cache(work)
    out = work / "asr_alts.json"
    if not wins or not decoders or not have_local_whisper():
        if wins and decoders:
            ACT.step("No Whisper on this computer to listen again: the AI check goes ahead without the second listen")
        empty = work / "tmp-asr_alts.json"
        empty.write_text(json.dumps({"windows": []}), encoding="utf-8")
        jc.put_file("asr_alts.json", empty, "application/json")
        empty.unlink(missing_ok=True)
        ACT.flush()
        jc.report("resolving", ok=True)
        return
    asr_f = ensure_asr(job, work, jc)
    ak = ckey("alts", file_sha(asr_f), wins, decoders, prompt)
    if redo_of(job, "resolving"):
        cache.drop("alts")
    if out.exists():
        if cache.hit("alts", ak, [out]):
            ACT.step("The second listen was already done on this computer: using it")
        else:
            cache.drop("alts")
    if not out.exists():
        usable = []
        for d in decoders:
            try:
                ensure_model(d["model"])
                usable.append(d)
            except Exception as e:   # the second listen is a help, not a must
                ACT.step(f"Not listening again with {d['name']}: {safe_message(e)}")
        ensure_audio(job, work, jc)
        audio = audio16k(work)
        ACT.step(f"Listening again to {len(wins)} part{'s' if len(wins) != 1 else ''} of the sermon (names and Bible words)")
        heard = [{"a": w["a"], "b": w["b"], "heard": {}} for w in wins]
        with ticker(lambda s: (f"Listening again: {A.fmt_secs(s)} so far", None), every=30):
            for d in usable:
                for i, w in enumerate(wins):
                    try:
                        got = asr_suspects.rehear(audio, [{**w, "ids": [i]}], d["model"], prompt)
                        words = got[i][1]
                    except Exception as e:   # one window of one decoder: it is simply missing
                        ACT.step(f"{d['name']} could not listen again at {A.fmt_secs(w['a'])}: {safe_message(e)}")
                        continue
                    heard[i]["heard"][d["name"]] = [[round(float(x[0]), 3), round(float(x[1]), 3), x[2]] for x in words]
        tmp = work / "tmp-asr_alts.json"
        tmp.write_text(json.dumps({"windows": heard}, ensure_ascii=False), encoding="utf-8")
        tmp.replace(out)
        cache.put("alts", ak, [out])
    jc.put_file("asr_alts.json", out, "application/json")
    ACT.flush()
    jc.report("resolving", ok=True)


def task_preview(jc, job, work, task):
    """The test pictures (params.frames burned with inputs.qa_ass), the 20-second clip (params.clip with
    inputs.clip_ass) and the timing check (params.sync); the Worker already stored the text QA."""
    import bilingual_ass, qa_bilingual
    prm = task.get("params") or {}
    ins = task.get("inputs") or {}
    job = jc.export()["job"]
    qa_ass, clip_ass = work / "qa.ass", work / "preview.ass"
    jc.get_file(ins["qa_ass"], qa_ass)
    jc.get_file(ins["clip_ass"], clip_ass)
    src = ensure_source(job, work, jc)
    ACT.step("Making sample pictures with the subtitles on")
    with ticker(lambda s: (f"Making sample pictures: {A.fmt_secs(s)} so far", 0.2)):
        sheets = qa_bilingual.frames_at(qa_ass, src, prm.get("frames") or [], work / "qa")
    for i, sh in enumerate(sheets):
        jc.put_file(f"qa/sheet_{i + 1}.jpg", sh, "image/jpeg")
    t0, t1 = (prm.get("clip") or [0.0, 20.0])[:2]
    clip = work / "preview-720p.mp4"
    ACT.step("Making a 20-second test clip")
    ACT.status("Making a 20-second test clip", 0.4)
    bilingual_ass.burn(src, clip_ass, clip, t0, t1, height=720, bitrate="1500k")
    jc.put_file("previews/test-720p.mp4", clip, "video/mp4")
    sync_median = None
    sample = prm.get("sync") or []
    if os.environ.get("SUBS_SYNC_CHECK", "1") != "0" and sample:
        wav = ensure_audio(job, work, jc)     # a missing wav is re-extracted, never a silent skip
        ACT.step("Checking the subtitles line up with the speech")
        ACT.status("Checking the timing", 0.7)
        try:
            scores = sorted(qa_bilingual.sync(sample, wav, len(sample)))
            sync_median = scores[len(scores) // 2] if scores else None
        except Exception as e:
            raise RuntimeError(f"the sync check is on (SUBS_SYNC_CHECK=1) but could not run: {e}") from e
    # The Worker merges data one level deep: send the whole qa it stored with what this adds.
    qa = dict((job.get("data") or {}).get("qa") or {})
    qa.update({"sheets": len(sheets), "sync_median": sync_median, "preview_at": t0})
    if sync_median is not None and sync_median < 0.6:
        # A warning, not an issue: no text edit fixes an offset, so it must not block Send.
        qa["warnings"] = (list(qa.get("warnings") or []) + [f"sync: only {sync_median:.0%} of sampled cues' English is heard under them (offset problem?)"])[:200]
    ACT.flush()
    jc.report("building", ok=True, data={"qa": qa})


def task_burn(jc, job, work, task):
    """The whole video with inputs.ass burned over params.start..params.end."""
    prm = task.get("params") or {}
    job = jc.export()["job"]
    rev = prm.get("rev", job["render_rev"])
    start, end = prm.get("start", job["span_start"]), prm.get("end", job["span_end"])
    ass = work / f"render-r{rev}.ass"
    jc.get_file(task["inputs"]["ass"], ass)
    rk = ckey("render", file_sha(ass), start, end, source_key(job), source_gen(Cache(work)))
    out = burn_render(jc, job, work, rev, start, end, rk, lambda: ass)
    ACT.flush()
    jc.report("rendering", ok=True, data={"render": {"rev": rev, "name": out_name(job), "bytes": out.stat().st_size}})


TASKS = {
    "fetch": lambda jc, job, work, task: stage_fetching(jc, job, work),
    "transcribe": task_transcribe,
    "listen_again": task_listen_again,
    "preview": task_preview,
    "burn": task_burn,
    "deliver": lambda jc, job, work, task: stage_delivering(jc, job, work),
    "publish": lambda jc, job, work, task: stage_publishing(jc, job, work),
}


def run_task(jc, job, work, task):
    fn = TASKS.get(task.get("kind"))
    if not fn:
        raise RuntimeError(f"this runner does not know the task {task.get('kind')!r}: it needs updating")
    fn(jc, job, work, task)


STAGES = {k[6:]: v for k, v in globals().items() if k.startswith("stage_")}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("stage", choices=sorted(STAGES))
    ap.add_argument("job_id")
    ap.add_argument("epoch", type=int)
    ap.add_argument("--base", required=True)
    ap.add_argument("--name", required=True)
    ap.add_argument("--workdir", required=True)
    ap.add_argument("--task", help="task.json the daemon wrote from the claim (0.6 Worker); without it the stage runs as before")
    a = ap.parse_args()
    if not localfiles.JOB_ID.fullmatch(a.job_id):
        sys.exit("bad job id")
    secrets_into_env()
    jc = Client(a.base, keychain_token(a.name)).job(a.job_id, a.epoch)
    work = pathlib.Path(a.workdir)
    global ACT
    ACT = A.Activity(jc, a.stage, status_path=work / "status.json")
    try:
        job = jc.export()["job"]
        ACT.title = job.get("title")
        task = json.loads(pathlib.Path(a.task).read_text(encoding="utf-8")) if a.task else None
        if task:
            run_task(jc, job, work, task)
        else:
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
