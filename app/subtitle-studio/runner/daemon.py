#!/usr/bin/env python3
"""Subtitle Studio runner: the local computer that does the heavy work for the website.

It polls the Worker for jobs, runs each stage in a child process, and keeps the job's
lease alive while the stage runs. If the lease is lost (this Mac slept, the network
dropped and another runner took over), the child is killed at once: the Worker
would refuse its writes anyway, because of the epoch.

There are two slots. The heavy slot runs one CPU/GPU stage at a time (fetch, Whisper,
build, burn). The light slot runs network-bound stages (translation, delivery)
alongside it.

    python3 daemon.py --base https://live-translate.heartbeatchurch.com.au --name church-mini

The runner key is read from the login keychain (the installer puts it there; the website's
/video/#/setup page makes it). Configuration that is not secret comes from the environment:

    SUBS_WORKDIR        where job folders live (default ~/Library/Application Support/heartbeat-subtitles)
    SUBS_CONTROL        where the menu-bar app leaves pause-<job id> / resume-<job id> files (default <workdir>/control)
    SUBS_RECORDINGS     where recordings are picked up: a folder on this computer (e.g. ~/Movies), or an
                        rclone path of a Drive folder, e.g. "gdrive:HBC Media/Stream Recordings"
    SUBS_DELIVER_TO     where finished videos go, comma separated: "local:<folder>" (default
                        local:~/Movies/Subtitled Sermons), "r2" (uploaded to the website, downloaded from its
                        page), an rclone path for Google Drive, e.g. "gdrive:HBC Media/Translated Sermons"
    SUBS_PROVIDER       worker (default: the website translates, this computer holds no AI key), azure or claude
    SUBS_CANARY_VIDEO   a public YouTube id fetched once a day to prove YouTube still serves this runner
    SUBS_MIN_FREE_GB    free disk (GB) below which heavy stages are not claimed (default 30)
    SUBS_MAX_SOURCE_HOURS  longest recording accepted (default 4)
    SUBS_YT_MAX_FILESIZE, SUBS_YT_TIMEOUT_S   YouTube download size cap (default 12G) and wall-clock limit (default 7200)
"""
import argparse, json, logging, os, pathlib, re, shutil, signal, subprocess, sys, threading, time

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import localfiles  # noqa: E402
from client import Client, StaleEpoch, ApiError, delivery_targets, keychain_token  # noqa: E402
from redact import redact, safe_traceback  # noqa: E402
import stagecache  # noqa: E402
import payload as PL  # noqa: E402

VERSION = "0.6.1"
# Idle: each slot asks for work every POLL_S (two slots, so about one cheap claim every 5 s per computer).
# "Check for work now" (SIGHUP, from the menu-bar app) and Resume wake both slots at once.
POLL_S = 10
RENEW_S = 30
HEARTBEAT_S = 30
RECORDINGS_S = 300
LOCAL_RECORDINGS_S = 60     # listing a local folder is cheap
CANARY_S = 24 * 3600
EXPIRED_S = 3600
KEEP_FREE_GB = 30          # default of SUBS_MIN_FREE_GB
JOB_ID = re.compile(r"[0-9a-f]{32}")
# The Mac app's "Cached jobs: … Clear…" leaves this file in the working folder; the daemon clears and deletes it.
CLEAR_REQUEST = "clear-cache.request"
# The app's "Pause this video" / "Resume <title>" leave an empty file named pause-<job id> or resume-<job id> in
# the control folder (SUBS_CONTROL, default <workdir>/control); the daemon reads and deletes it within 2 s.
CONTROL_FILE = re.compile(r"(pause|resume)-([0-9a-f]{32})")
PAUSED_KEEP_S = 24 * 3600   # how long a paused video stays on offer in the menu
PAUSED_LINE = "Paused on the church computer"

log = logging.getLogger("runner")


def git_commit():
    r = subprocess.run(["git", "-C", str(HERE), "rev-parse", "--short", "HEAD"], capture_output=True, text=True)
    return r.stdout.strip() or "unknown"


def disk_free_gb(path):
    return shutil.disk_usage(path).free / 1e9


def min_free_gb():
    """The disk reserve: below this the runner takes no heavy stage (SUBS_MIN_FREE_GB, default 30)."""
    try:
        v = float(os.environ.get("SUBS_MIN_FREE_GB", KEEP_FREE_GB))
    except ValueError:
        return float(KEEP_FREE_GB)
    return v if v >= 0 else float(KEEP_FREE_GB)


def preflight(workdir):
    """Fail at start, not mid-job, when a tool or font is missing."""
    problems = []
    for tool in ("ffmpeg", "ffprobe"):
        if not shutil.which(tool):
            problems.append(f"{tool} is not installed")
    # rclone is for Google Drive only: a Drive recordings folder, Drive sources, the Drive delivery.
    if not shutil.which("rclone"):
        rec = os.environ.get("SUBS_RECORDINGS")
        if delivery_targets()[2] or (rec and localfiles.local_recordings_dir(rec) is None):
            problems.append("rclone is not installed (SUBS_DELIVER_TO or SUBS_RECORDINGS names a Drive path)")
    if not shutil.which("yt-dlp"):
        log.warning("yt-dlp is not installed: YouTube links will fail (Drive and uploads still work)")
    if os.environ.get("SUBS_ASR", "").strip().lower() == "local":
        import importlib.util
        if importlib.util.find_spec("mlx_whisper") is None:
            problems.append("SUBS_ASR=local but mlx-whisper is not installed (set SUBS_ASR=azure to use Azure)")
    fonts =HERE.parent.parent.parent / "youtube" / "zh_subs" / "fonts"
    if not fonts.is_dir() or not any(fonts.iterdir()):
        problems.append(f"no burn fonts in {fonts}: run youtube/zh_subs/fetch_fonts.py")
    if disk_free_gb(workdir) < min_free_gb() / 2:
        problems.append(f"only {disk_free_gb(workdir):.0f} GB free in {workdir}")
    return problems


def delivers():
    """What this runner can deliver to, for the website's "Where should it go?" panel."""
    local, to_r2, folder = delivery_targets()
    return (["local"] if local else []) + (["r2"] if to_r2 else []) + (["drive"] if folder else [])


def recordings_folder():
    """The local recordings folder (a Path), or None when recordings come from Drive or nowhere."""
    return localfiles.local_recordings_dir(os.environ.get("SUBS_RECORDINGS"))


def version_tuple(v):
    """'0.10.1' -> (0, 10, 1): "0.10.0" is newer than "0.9.0", which a string compare gets wrong."""
    return tuple(int(x) for x in re.findall(r"\d+", str(v)))


def _mtime_size(f):
    try:
        st = f.stat()
        return st.st_mtime, st.st_size
    except FileNotFoundError:   # another process removed it between listing and stat
        return None


def sweep(workdir, keep_job_ids=()):
    """Delete the big files (source video, burns) of FINISHED jobs, oldest first, until
    there's room. A job folder is finished when delivering left a .done marker (a stage
    starting again clears it), so a job that is waiting on a person keeps its media.
    Small files (cues, ASS, logs) stay, for debugging."""
    if disk_free_gb(workdir) >= min_free_gb():
        return
    big = []
    for job_dir in pathlib.Path(workdir).iterdir():
        if not job_dir.is_dir() or job_dir.name in keep_job_ids or not (job_dir / ".done").exists():
            continue
        for f in job_dir.rglob("*"):
            ms = _mtime_size(f)
            if ms and f.is_file() and f.suffix.lower() in (".mp4", ".mov", ".mkv", ".m4v", ".wav", ".webm") and ms[1] > 50e6:
                big.append((ms[0], f))
    for _, f in sorted(big, key=lambda t: t[0]):
        log.info("sweep: deleting %s", f)
        try:
            f.unlink(missing_ok=True)
        except FileNotFoundError:
            pass
        if disk_free_gb(workdir) >= min_free_gb():
            break


def kill_group(pid, wait=5):
    """SIGTERM a stage's process group, then SIGKILL what is left."""
    try:
        os.killpg(pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError):
        return
    for _ in range(int(wait * 10)):
        time.sleep(0.1)
        try:
            os.killpg(pid, 0)
        except (ProcessLookupError, PermissionError):
            return
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def kill_stale_stage(job_dir, marker="stages.py"):
    """Kill a previous stage process of this job that is still running (an orphan from a
    lost lease). The pid file names it; `ps` confirms the pid still belongs to a stage
    runner and wasn't recycled for something else."""
    pidf = job_dir / "stage.pid"
    try:
        pid = int(pidf.read_text().strip())
    except (OSError, ValueError):
        return False
    pidf.unlink(missing_ok=True)
    cmd = subprocess.run(["ps", "-o", "command=", "-p", str(pid)], capture_output=True, text=True).stdout
    if marker not in cmd:
        return False
    log.warning("killing the previous stage of %s (pid %s) before starting a new one", job_dir.name[:8], pid)
    kill_group(pid)
    return True


class Runner:
    def __init__(self, args):
        self.args = args
        self.workdir = pathlib.Path(args.workdir).expanduser()
        self.workdir.mkdir(parents=True, exist_ok=True)
        self.client = Client(args.base, keychain_token(args.name))
        self.stop = threading.Event()
        # Pause (SIGUSR1) and resume (SIGUSR2), from the menu-bar app: a paused runner finishes the stage it is
        # in and takes no new one.
        self.paused = threading.Event()
        self.wake_gen = 0          # bumped by wake(): a napping slot sees it and asks for work at once
        self.last_ok = None        # time.time() of the last heartbeat the website answered
        self.problem = None        # a short problem the menu-bar app shows (e.g. "the website wants a newer runner")
        self.busy_heavy = False
        self.active = set()
        self._cache_info = None
        self.children = set()   # pids of running stage processes (each leads its own group)
        self.lock = threading.Lock()
        self._init_control()
        # Runner payload (0.6): a newer runner code the website named; installed between tasks.
        self.updating = threading.Event()
        self.slots_busy = 0     # slots between "about to claim" and "task done"
        self.pending_payload = None
        self.payload_ok_said = False

    def _init_control(self):
        self.running = {}       # job id -> (stage child, its JobClient, stage), for the app's "Pause this video"
        self.pausing = set()    # jobs paused from the app: their stage was stopped on purpose
        self.paused_jobs = {}   # job id -> {id, title, at}: paused here recently, offered for Resume
        self.notes = {}         # job id -> lines only this computer says (e.g. "Paused on the church computer")

    def low_disk(self):
        return disk_free_gb(self.workdir) < min_free_gb()

    def cleanup_expired(self):
        """Delete the working folders of jobs the Worker expired (idle too long) or purged (text deleted after 30 days; the delivered video is not in the working folder). Only
        folders named like a job id, and never one a stage is running in."""
        n = 0
        for jid in self.client.expired():
            if not isinstance(jid, str) or not JOB_ID.fullmatch(jid):
                continue
            with self.lock:
                if jid in self.active:
                    continue
            d = self.workdir / jid
            if d.is_dir() and not d.is_symlink():
                kill_stale_stage(d)
                log.info("expired or purged job %s: deleting its working folder", jid[:8])
                shutil.rmtree(d, ignore_errors=True)
                n += 1
        return n

    def job_folders(self):
        """The job folders in the working folder (named like a job id, real folders only)."""
        try:
            return [d for d in self.workdir.iterdir() if JOB_ID.fullmatch(d.name) and d.is_dir() and not d.is_symlink()]
        except OSError:
            return []

    def cache_info(self, max_age=60):
        """{bytes, jobs}: what the job folders (the stage cache) hold, for the app's menu. Walked at
        most once a minute, or at once after a clear."""
        now = time.time()
        if getattr(self, "_cache_info", None) is None or now - self._cache_info[0] > max_age:
            folders = self.job_folders()
            self._cache_info = (now, {"bytes": sum(stagecache.folder_bytes(d) for d in folders), "jobs": len(folders)})
        return self._cache_info[1]

    def clear_cache(self):
        """The app's "Cached jobs: … Clear…": delete every job folder no stage is running in. A job
        that runs again later gets its video and English from the website (or its source) again."""
        n = 0
        for d in self.job_folders():
            with self.lock:
                if d.name in self.active:
                    continue
            kill_stale_stage(d)
            log.info("clearing the cache: deleting the working folder of job %s", d.name[:8])
            shutil.rmtree(d, ignore_errors=True)
            n += 1
        self._cache_info = None
        return n

    def clear_requested(self):
        """The app asks for a clear by leaving CLEAR_REQUEST in the working folder."""
        req = self.workdir / CLEAR_REQUEST
        if req.exists():
            req.unlink(missing_ok=True)
            log.info("cache cleared: %d job folders", self.clear_cache())

    def cleanup_loop(self):
        while not self.stop.is_set():
            try:
                self.cleanup_expired()
            except Exception as e:
                log.warning("cleanup: %s", redact(e))
            self.stop.wait(EXPIRED_S)

    # -- background chores
    def heartbeat_loop(self):
        while not self.stop.is_set():
            try:
                r = self.client.heartbeat(version=VERSION, commit=git_commit(), busy_heavy=self.busy_heavy,
                                          disk_free_gb=round(disk_free_gb(self.workdir), 1),
                                          low_disk=self.low_disk(), delivers=delivers(),
                                          local_dir=delivery_targets()[0],
                                          recordings_dir=str(recordings_folder() or "") or None)
                self.last_ok, self.problem = time.time(), None
                if not self.payload_ok_said:
                    PL.healthy(self.workdir)   # this code reached the website: it is a good payload
                    self.payload_ok_said = True
                if r and PL.wanted(r.get("payload"), VERSION, PL.root(self.workdir)):
                    self.pending_payload = r["payload"]
                    self.maybe_update()
                if r and r.get("min_version") and version_tuple(r["min_version"]) > version_tuple(VERSION):
                    log.error("the server wants runner %s or newer (this is %s): pull and restart", r["min_version"], VERSION)
                    self.problem = f"The website wants a newer version of this app ({r['min_version']}). Download it again from the setup page."
            except ApiError as e:
                log.warning("heartbeat: %s", redact(e))
                self.problem = "The website refused this computer's key. Set the key again from the menu." if e.status in (401, 403) else f"The website answered {e.status}."
            except Exception as e:  # keep beating through network blips
                log.warning("heartbeat: %s", redact(e))
                self.problem = "Can't reach the website. Is the internet on?"
            self.stop.wait(HEARTBEAT_S)

    def recordings_loop(self):
        src = os.environ.get("SUBS_RECORDINGS")
        if not src:
            log.info("SUBS_RECORDINGS not set: the website won't list recordings")
            return
        folder = recordings_folder()
        if folder:
            return self.local_recordings_loop(folder)
        while not self.stop.is_set():
            try:
                out = subprocess.run(["rclone", "lsjson", "--files-only", "--no-mimetype", src],
                                     capture_output=True, text=True, timeout=120, check=True).stdout
                items = [{"id": f.get("ID"), "name": f["Name"], "size": f.get("Size"), "modified": f.get("ModTime")}
                         for f in json.loads(out)
                         if f.get("ID") and f["Name"].lower().endswith((".mp4", ".mov", ".mkv", ".m4v"))]
                items.sort(key=lambda f: f["modified"] or "", reverse=True)
                self.client.put_recordings(items[:100])
            except Exception as e:
                log.warning("recordings: %s", redact(e))
            self.stop.wait(RECORDINGS_S)

    def local_recordings_loop(self, folder):
        """Tell the website which videos sit in the recordings folder (never their paths)."""
        warned = False
        while not self.stop.is_set():
            try:
                if not folder.is_dir():
                    if not warned:
                        log.warning("recordings folder %s does not exist: nothing to list", folder)
                        warned = True
                else:
                    warned = False
                    self.client.put_recordings(localfiles.list_recordings(folder))
            except Exception as e:
                log.warning("recordings: %s", redact(e))
            self.stop.wait(LOCAL_RECORDINGS_S)

    def canary_loop(self):
        vid = os.environ.get("SUBS_CANARY_VIDEO")
        if not vid or not shutil.which("yt-dlp"):
            return
        while not self.stop.is_set():
            r = subprocess.run(["yt-dlp", "--simulate", "--quiet", "--no-warnings", "-f", "bestaudio",
                                f"https://www.youtube.com/watch?v={vid}"], capture_output=True, text=True, timeout=300)
            if r.returncode:
                log.error("CANARY: YouTube is refusing this runner: %s", redact((r.stderr or "").strip()[-300:]))
            else:
                log.info("canary: YouTube ok")
            self.stop.wait(CANARY_S)

    # -- jobs
    def wake(self, *_):
        """Ask for work now (SIGHUP from the app's "Check for work now", and Resume)."""
        self.wake_gen = getattr(self, "wake_gen", 0) + 1

    def nap(self, seconds):
        """Wait up to `seconds`, ending early on stop or wake(). Returns True when woken."""
        gen = getattr(self, "wake_gen", 0)
        end = time.monotonic() + seconds
        while not self.stop.is_set():
            if getattr(self, "wake_gen", 0) != gen:
                return True
            left = end - time.monotonic()
            if left <= 0:
                return False
            self.stop.wait(min(0.25, left))
        return False

    def slot_loop(self, heavy):
        name = "heavy" if heavy else "light"
        while not self.stop.is_set():
            try:
                self.slot_once(heavy, name)
            except Exception:   # one bad iteration must not end this slot for good
                log.error("%s slot: iteration failed, carrying on\n%s", name, safe_traceback())
                self.stop.wait(POLL_S)

    def slot_once(self, heavy, name):
        paused = getattr(self, "paused", None)   # tests build a bare Runner
        if paused is not None and paused.is_set():
            self.nap(2)
            return
        updating = getattr(self, "updating", None)
        if updating is not None and updating.is_set():   # new runner code is going in: no new task
            self.nap(2)
            return
        if hasattr(self, "slots_busy"):
            with self.lock:
                self.slots_busy += 1
            try:
                return self._slot_once(heavy, name)
            finally:
                with self.lock:
                    self.slots_busy -= 1
        return self._slot_once(heavy, name)

    def _slot_once(self, heavy, name):
        if heavy and self.low_disk():
            # Free what the sweep may take; if there is still no room, take no heavy work at all
            # (a download or burn could fill the disk the rest of the machine lives on).
            try:
                with self.lock:
                    keep = set(self.active)
                sweep(self.workdir, keep)
            except Exception:
                log.error("sweep failed\n%s", safe_traceback())
            if self.low_disk():
                log.warning("only %.0f GB free (reserve %.0f GB): not claiming heavy stages", disk_free_gb(self.workdir), min_free_gb())
                self.nap(POLL_S)
                return
        try:
            job, epoch = self.client.claim(heavy_ok=heavy, version=VERSION)
        except ApiError as e:
            log.error("%s claim: %s", name, e)
            self.stop.wait(60)
            return
        except Exception as e:
            log.warning("%s claim: %s", name, e)
            self.nap(POLL_S)
            return
        if not job:
            self.nap(POLL_S)
            return
        if heavy:
            self.busy_heavy = True
        try:
            self.run_stage(job, epoch)
        finally:
            if heavy:
                self.busy_heavy = False
            try:
                with self.lock:
                    keep = set(self.active)
                sweep(self.workdir, keep)
            except Exception:
                log.error("sweep failed\n%s", safe_traceback())

    def run_stage(self, job, epoch):
        task = job.pop("_task", None) if isinstance(job, dict) else None
        jid, stage = job["id"], job["state"]
        if not isinstance(jid, str) or not JOB_ID.fullmatch(jid):
            # The id becomes a folder name: never take anything but 32 hex digits from the network.
            log.error("refusing a job with a malformed id")
            return
        jc = self.client.job(jid, epoch)
        job_dir = self.workdir / jid
        job_dir.mkdir(exist_ok=True)
        # This run owns the job from here (before the stale stage is killed): an older run's cleanup
        # compares against this token and leaves the job's entries alone once it is not the owner.
        token = object()
        with self.lock:
            if not hasattr(self, "owners"):
                self.owners = {}
            self.owners[jid] = token
            self.active.add(jid)
        kill_stale_stage(job_dir)
        (job_dir / ".done").unlink(missing_ok=True)   # work is under way: hands off the media
        logf = open(job_dir / f"{stage}.log", "ab")
        log.info("job %s: %s (epoch %s)", jid[:8], stage, epoch)
        cmd = [sys.executable, str(HERE / "stages.py"), stage, jid, str(epoch),
               "--base", self.args.base, "--name", self.args.name, "--workdir", str(job_dir)]
        # A 0.6 Worker names the labour as a task: the stage child reads it from task.json (and runs
        # nothing else); without one it runs the stage function for the state, as before 0.6.
        task_f = job_dir / "task.json"
        if task:
            tmp = job_dir / "tmp-task.json"
            tmp.write_text(json.dumps(task), encoding="utf-8")
            tmp.replace(task_f)
            cmd += ["--task", str(task_f)]
        else:
            task_f.unlink(missing_ok=True)
        child = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT, start_new_session=True)
        (job_dir / "stage.pid").write_text(str(child.pid))
        if not hasattr(self, "running"):   # tests build a bare Runner
            self._init_control()
        with self.lock:
            self.children.add(child.pid)
            self.running[jid] = (child, jc, stage)
        lost = False
        try:
            while True:
                try:
                    child.wait(timeout=RENEW_S)
                    break
                except subprocess.TimeoutExpired:
                    pass
                try:
                    jc.renew()
                except StaleEpoch:
                    log.error("job %s: lease lost during %s, stopping the stage", jid[:8], stage)
                    lost = True
                    self.kill(child)
                    break
                except Exception as e:  # a blip: the lease has 90 s, keep trying
                    log.warning("renew: %s", e)
        finally:
            logf.close()
            with self.lock:
                self.children.discard(child.pid)
                # A newer run of the same job (resumed and claimed again while this one was being
                # stopped) owns the job's entries and stage.pid now: leave them to it.
                mine = self.owners.get(jid) is token
                if mine:
                    self.owners.pop(jid, None)
                    self.active.discard(jid)
                    self.running.pop(jid, None)
                    try:
                        if (job_dir / "stage.pid").read_text().strip() == str(child.pid):
                            (job_dir / "stage.pid").unlink(missing_ok=True)
                    except OSError:
                        pass
                stopped_on_purpose = jid in self.pausing
                if mine:
                    self.pausing.discard(jid)
        if lost or stopped_on_purpose:
            return
        if child.returncode not in (0, None):
            # The stage reports its own failures; this covers a crash before it could.
            # Short and redacted: the job page is readable by the whole team.
            tail = redact((job_dir / f"{stage}.log").read_bytes()[-600:].decode(errors="replace"))[-300:]
            try:
                jc.report(stage, ok=False, error=f"{stage} crashed (exit {child.returncode}). Last lines: {tail}")
            except (StaleEpoch, ApiError):
                pass
            except Exception as e:
                log.warning("report crash: %s", redact(e))

    def status(self):
        """What the menu-bar app shows: online or not, paused, a problem, and each job being worked on (its
        stage's status.json: title, stage, the whole job's % from the website, the live line)."""
        if not hasattr(self, "running"):
            self._init_control()
        with self.lock:
            active = sorted(self.active)
        jobs = []
        for jid in active:
            try:
                j = json.loads((self.workdir / jid / "status.json").read_text(encoding="utf-8"))
            except (OSError, ValueError):
                j = {}
            j["job"] = j["id"] = jid
            j["lines"] = (j.get("lines") or []) + list(self.notes.get(jid, []))
            j["lines"] = j["lines"][-5:]
            jobs.append(j)
        now = time.time()
        paused = [{"id": p["id"], "title": p["title"]} for p in list(self.paused_jobs.values())
                  if now - p["at"] < PAUSED_KEEP_S]
        online = self.last_ok is not None and time.time() - self.last_ok < 3 * HEARTBEAT_S
        return {"version": VERSION, "name": self.args.name, "online": online, "paused": self.paused.is_set(),
                "problem": self.problem, "jobs": jobs, "paused_jobs": paused, "low_disk": self.low_disk(), "cache": self.cache_info(),
                "at": time.time()}

    def control_dir(self):
        return pathlib.Path(os.environ.get("SUBS_CONTROL") or self.workdir / "control").expanduser()

    def process_controls(self):
        """The app's requests: pause-<id> / resume-<id> files in the control folder. Each is deleted first, then
        acted on, so a request is never run twice. Only names of exactly that shape are looked at."""
        if not hasattr(self, "running"):
            self._init_control()
        d = self.control_dir()
        try:
            names = sorted(os.listdir(d))
        except OSError:
            return 0
        n = 0
        for name in names:
            m = CONTROL_FILE.fullmatch(name)
            if not m:
                continue
            try:
                (d / name).unlink()
            except OSError:
                continue
            n += 1
            try:
                (self.pause_job if m.group(1) == "pause" else self.resume_job)(m.group(2))
            except Exception as e:
                log.warning("%s %s: %s", m.group(1), m.group(2)[:8], redact(e))
        return n

    def pause_job(self, jid):
        """Pause on the website, then stop this job's stage at once (not at its next renew)."""
        with self.lock:
            entry = self.running.get(jid)
        if not entry:
            log.info("pause %s: no stage of it is running here", jid[:8])
            return False
        child, jc, stage = entry
        title = None
        try:
            title = json.loads((self.workdir / jid / "status.json").read_text(encoding="utf-8")).get("title")
        except (OSError, ValueError):
            pass
        try:
            jc.report(stage, activity=[PAUSED_LINE])   # while the lease still lets this computer write
        except Exception as e:
            log.debug("pause note: %s", redact(e))
        self.client.pause(jid)   # refused (not in a machine stage, already moved on): nothing is stopped
        with self.lock:
            self.pausing.add(jid)
            self.paused_jobs[jid] = {"id": jid, "title": title or "a video", "at": time.time()}
            self.notes.setdefault(jid, []).append(PAUSED_LINE)
        log.info("job %s: paused from the app, stopping %s", jid[:8], stage)
        self.kill(child)
        return True

    def resume_job(self, jid):
        self.client.resume(jid)
        with self.lock:
            self.paused_jobs.pop(jid, None)
            self.notes.pop(jid, None)
        log.info("job %s: resumed from the app", jid[:8])
        self.wake()
        return True

    def status_loop(self):
        """runner-status.json, every 2 s (SUBS_STATUS_FILE, default next to the job folders)."""
        path = pathlib.Path(os.environ.get("SUBS_STATUS_FILE") or self.workdir / "runner-status.json").expanduser()
        while not self.stop.is_set():
            try:
                self.clear_requested()
            except Exception as e:
                log.warning("clearing the cache: %s", redact(e))
            try:
                self.process_controls()
            except Exception as e:
                log.warning("control requests: %s", redact(e))
            try:
                tmp = path.with_name("tmp-" + path.name)
                tmp.write_text(json.dumps(self.status()), encoding="utf-8")
                tmp.replace(path)
            except Exception as e:
                log.debug("status: %s", e)
            self.stop.wait(2)

    @staticmethod
    def kill(child):
        try:
            os.killpg(child.pid, signal.SIGTERM)
            child.wait(timeout=20)
        except Exception:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except Exception:
                pass

    def maybe_update(self, wait_s=None, execv=os.execv):
        """Install the pending payload once no task is running, then restart into it. Tasks are not
        interrupted: new claims stop, and the update waits (up to wait_s; then tries next heartbeat)."""
        m = self.pending_payload
        if not m or self.stop.is_set():
            return False
        self.updating.set()
        try:
            deadline = time.time() + (HEARTBEAT_S if wait_s is None else wait_s)
            while True:
                with self.lock:
                    idle = not self.active and not self.slots_busy
                if idle:
                    break
                if time.time() > deadline:
                    return False
                self.stop.wait(1)
            log.info("installing runner code %s (this is %s)", m["version"], VERSION)
            try:
                entry = PL.install(self.client.payload, m, self.workdir)
            except Exception as e:
                log.warning("runner code %s not installed: %s", m["version"], redact(e))
                if m["version"] in PL._bad(PL.root(self.workdir)):
                    self.pending_payload = None
                return False
            log.info("restarting into runner code %s", m["version"])
            os.environ["SUBS_PAYLOAD"] = m["version"]
            (PL.root(self.workdir) / m["version"] / ".starts").write_text("1")
            self.shutdown()
            execv(sys.executable, [sys.executable, "-u", str(entry), *sys.argv[1:]])
            return True
        finally:
            self.updating.clear()

    def shutdown(self, *_):
        """SIGTERM/SIGINT: take the stage processes down with us. They run in their own
        sessions, so without this they would outlive the daemon as orphans that keep burning."""
        self.stop.set()
        with self.lock:
            pids = list(self.children)
        for pid in pids:
            kill_group(pid, wait=3)

    def main(self):
        local = delivery_targets()[0]
        if local:
            try:
                pathlib.Path(local).mkdir(parents=True, exist_ok=True)
            except OSError as e:
                log.error("cannot create the output folder %s: %s", local, e)
        try:
            self.control_dir().mkdir(parents=True, exist_ok=True)
        except OSError as e:
            log.warning("cannot make the control folder: %s", e)
        problems = preflight(self.workdir)
        if problems:
            for p in problems:
                log.error("preflight: %s", p)
            self.problem = "Can't start: " + "; ".join(problems)
            try:
                path = pathlib.Path(os.environ.get("SUBS_STATUS_FILE") or self.workdir / "runner-status.json").expanduser()
                path.write_text(json.dumps(self.status()), encoding="utf-8")
            except Exception:
                pass
            sys.exit(1)
        threads = [threading.Thread(target=f, daemon=True) for f in
                   (self.heartbeat_loop, self.recordings_loop, self.canary_loop, self.cleanup_loop)]
        threads += [threading.Thread(target=self.slot_loop, args=(True,), daemon=True),
                    threading.Thread(target=self.slot_loop, args=(False,), daemon=True)]
        for t in threads:
            t.start()
        signal.signal(signal.SIGTERM, self.shutdown)
        signal.signal(signal.SIGINT, self.shutdown)
        signal.signal(signal.SIGUSR1, lambda *_: (self.paused.set(), log.info("paused: no new work is taken")))
        signal.signal(signal.SIGUSR2, lambda *_: (self.paused.clear(), self.wake(), log.info("resumed")))
        signal.signal(signal.SIGHUP, lambda *_: (self.wake(), log.info("checking for work now")))
        if os.environ.get("SUBS_START_PAUSED") == "1":   # the menu-bar app remembers Pause across restarts
            self.paused.set()
        threading.Thread(target=self.status_loop, daemon=True).start()
        # Started by the menu-bar app: stop with it, even if it crashed and could not say so.
        parent = os.environ.get("SUBS_PARENT_PID", "")
        while not self.stop.is_set():
            if parent.isdigit() and os.getppid() != int(parent):
                log.info("the Subtitle Studio app has gone: stopping")
                self.shutdown()
                break
            self.stop.wait(1)


if __name__ == "__main__":
    if sys.argv[1:] == ["--selftest"]:
        # A new payload proves it can start before the daemon switches to it.
        import stages  # noqa: F401
        print(f"selftest ok {VERSION}")
        sys.exit(0)
    _wd = sys.argv[sys.argv.index("--workdir") + 1] if "--workdir" in sys.argv[:-1] else None
    PL.bootstrap(_wd or os.environ.get("SUBS_WORKDIR", "~/Library/Application Support/heartbeat-subtitles"), VERSION, sys.argv)
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--base", required=True, help="https://live-translate.heartbeatchurch.com.au")
    ap.add_argument("--name", required=True, help="this runner's name (the part of its key before the dot)")
    ap.add_argument("--workdir", default=os.environ.get("SUBS_WORKDIR", "~/Library/Application Support/heartbeat-subtitles"))
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    Runner(ap.parse_args()).main()
