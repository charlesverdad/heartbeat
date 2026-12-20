"""HTTP client for the /video runner API (see ../API.md). Standard library only.

The token is read from the keychain by this process, so it never appears in argv,
a file or a log line.
"""
import json, shutil, subprocess, time, urllib.error, urllib.parse, urllib.request

KEYCHAIN_SERVICE = "heartbeat-subtitle-runner"
UA = "heartbeat-subtitle-runner/1"
LLM_IDLE_S = 90   # the Worker sends a line at least every 10 s while an AI call runs


class StaleEpoch(Exception):
    """The lease is gone: another runner owns the job now. Stop work at once."""


class ApiError(Exception):
    def __init__(self, status, body):
        super().__init__(f"{status}: {body}")
        self.status, self.body = status, body


DEFAULT_LOCAL_DIR = "~/Movies/Subtitled Sermons"


def local_dir_of(raw):
    """The absolute folder for a `local:<folder>` delivery (default ~/Movies/Subtitled Sermons)."""
    import os
    return os.path.abspath(os.path.expanduser(raw or DEFAULT_LOCAL_DIR))


def delivery_targets(raw=None):
    """SUBS_DELIVER_TO: where finished videos go, comma separated.

      local:<folder>   a folder on this computer (the default: ~/Movies/Subtitled Sermons)
      r2               upload to the website's own storage, to be downloaded from its page (opt-in)
      anything else    an rclone path (Google Drive), opt-in: "gdrive:HBC Media/Translated Sermons"

    Returns (local: str | None, r2: bool, folder: str | None). Unset or empty means the default
    local folder. At most one local folder and one rclone path."""
    import os
    raw = os.environ.get("SUBS_DELIVER_TO", "") if raw is None else raw
    items = [x.strip() for x in raw.split(",") if x.strip()] or ["local"]
    locals_ = [x for x in items if x == "local" or x.startswith("local:")]
    folders = [x.rstrip("/") for x in items if x != "r2" and x not in locals_]
    if len(folders) > 1:
        raise SystemExit(f"SUBS_DELIVER_TO names {len(folders)} folders; use at most one rclone path")
    if len(locals_) > 1:
        raise SystemExit("SUBS_DELIVER_TO names more than one local folder; use at most one")
    local = local_dir_of(locals_[0][6:]) if locals_ else None
    return local, "r2" in items, (folders[0] if folders else None)


def keychain_token(name):
    import os
    if os.environ.get("SUBS_DEV_TOKEN"):  # local `wrangler dev` testing only; never a real token
        return os.environ["SUBS_DEV_TOKEN"]
    out = subprocess.run(["security", "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"],
                         capture_output=True, text=True)
    if out.returncode:
        raise SystemExit(f"no runner key in the keychain for '{name}': run the installer again (the website's setup page makes a key)")
    return out.stdout.strip()


class Client:
    def __init__(self, base, token, opener=None):
        self.base = base.rstrip("/") + "/video/api/runner"
        self._auth = f"Bearer {token}"
        self._open = opener or urllib.request.urlopen

    def _req(self, method, path, body=None, headers=None, raw=None, timeout=60, retries=3):
        h = {"Authorization": self._auth, "User-Agent": UA, **(headers or {})}
        data = raw
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        for attempt in range(retries + 1):
            req = urllib.request.Request(self.base + path, data=data, method=method, headers=h)
            try:
                with self._open(req, timeout=timeout) as res:
                    payload = res.read()
                    if res.status == 204:
                        return None
                    ctype = res.headers.get("content-type", "")
                    return json.loads(payload) if "json" in ctype else payload
            except urllib.error.HTTPError as e:
                text = e.read().decode(errors="replace")[:500]
                if e.code == 409 and "stale_epoch" in text:
                    raise StaleEpoch(text)
                if e.code >= 500 and attempt < retries:
                    time.sleep(2 ** attempt)
                    continue
                raise ApiError(e.code, text)
            except (urllib.error.URLError, TimeoutError, ConnectionError):
                if attempt < retries and (raw is None or isinstance(raw, (bytes, bytearray))):
                    time.sleep(2 ** attempt)
                    continue
                raise

    # -- runner-wide
    def heartbeat(self, **info):
        return self._req("POST", "/heartbeat", info)

    def payload(self, version, dest):
        """Download the runner payload archive (0.6) to dest; payload.install checks its sha256."""
        req = urllib.request.Request(f"{self.base}/payload/{urllib.parse.quote(version)}",
                                     headers={"Authorization": self._auth, "User-Agent": UA})
        with self._open(req, timeout=600) as res, open(dest, "wb") as out:
            shutil.copyfileobj(res, out, 1 << 20)
        return dest

    def claim(self, heavy_ok, version):
        r = self._req("POST", "/claim", {"heavy_ok": heavy_ok, "version": version, "protocol": 2})
        if not r:
            return None, None
        job = r["job"]
        if r.get("task") and job:   # 0.6 Worker: what to do (a copy of it rides on the job dict as "_task")
            job = {**job, "_task": r["task"]}
        return job, r["epoch"]

    def expired(self):
        """Ids of jobs the Worker expired (idle too long) or purged (text deleted): their working folders can go."""
        return (self._req("GET", "/expired") or {}).get("ids", [])

    def pause(self, job_id):
        """Pause a job (only while it is in a machine stage): the job stops where it is and waits for a person."""
        return self._req("POST", f"/jobs/{job_id}/pause", {}, retries=1)

    def resume(self, job_id):
        """Start a paused job's stage again."""
        return self._req("POST", f"/jobs/{job_id}/resume", {}, retries=1)

    def self_info(self):
        return self._req("GET", "/self")

    def put_recordings(self, items):
        return self._req("PUT", "/recordings", {"items": items})

    def words(self):
        return self._req("GET", "/words")["words"]

    # -- one job
    def job(self, job_id, epoch):
        return JobClient(self, job_id, epoch)


class JobClient:
    """Everything a stage may do to its job. Every write carries the epoch."""

    def __init__(self, client, job_id, epoch):
        self.c, self.id, self.epoch = client, job_id, int(epoch)
        self.p = f"/jobs/{job_id}"

    def renew(self):
        return self.c._req("POST", self.p + "/renew", {"epoch": self.epoch}, retries=1)

    def report(self, stage, ok=None, progress=None, error=None, data=None, goto=None, activity=None):
        body = {"epoch": self.epoch, "stage": stage}
        if activity:           # plain lines for the job page's "What the church computer is doing"
            body["activity"] = activity
        if ok is not None:
            body["ok"] = ok
        if progress is not None:
            body["progress"] = progress
        if error is not None:
            body["error"] = error
        if data is not None:
            body["data"] = data
        if goto is not None:   # ok=True plus goto: send the job to an earlier stage instead of onward
            body["goto"] = goto
        return self.c._req("POST", self.p + "/report", body)

    def usage(self, tokens=0):
        """Add LLM tokens (input + output) to the job's persistent total. tokens=0 reads it.
        Returns {used, budget, remaining}."""
        return self.c._req("POST", self.p + "/usage", {"epoch": self.epoch, "tokens": int(tokens)})

    def export(self):
        return self.c._req("GET", self.p + "/export", headers={"X-Epoch": str(self.epoch)})

    def put_sentences(self, sentences):
        return self.c._req("PUT", self.p + "/sentences", {"epoch": self.epoch, "sentences": sentences}, timeout=300)

    def put_suggestions(self, items, fixes=()):
        """Suggestions per line, and the fixes the AI check applies itself ({sid, from, text}: the
        Worker applies each only if the line is still `from`, and audits it as by "AI")."""
        body = {"epoch": self.epoch, "items": items}
        if fixes:
            body["fixes"] = list(fixes)
        return self.c._req("PUT", self.p + "/suggestions", body, timeout=300)

    def put_translations(self, lang, items):
        return self.c._req("PUT", self.p + "/translations", {"epoch": self.epoch, "lang": lang, "items": items}, timeout=300)

    # -- R2 delivery of the finished video: start (resumable), parts, complete
    def video_start(self, name, size, md5):
        return self.c._req("POST", self.p + "/video", {"epoch": self.epoch, "name": name, "size": size, "md5": md5})

    def video_part(self, n, data, md5):
        return self.c._req("PUT", f"{self.p}/video/parts/{n}", raw=data, timeout=900,
                           headers={"X-Epoch": str(self.epoch), "X-Part-MD5": md5,
                                    "Content-Type": "application/octet-stream"})

    def video_complete(self):
        return self.c._req("POST", self.p + "/video/complete", {"epoch": self.epoch}, timeout=300)

    def delivery(self, kind, key, state, lang="", ref=None, size=None, md5=None):
        body = {"epoch": self.epoch, "kind": kind, "lang": lang, "key": key, "state": state, "ref": ref}
        if size is not None:   # a local receipt says what was saved
            body["size"], body["md5"] = size, md5
        return self.c._req("POST", self.p + "/delivery", body)

    def llm(self, body, on_progress=None):
        """Translation through the Worker: the chat request a provider would have sent
        (messages, max_completion_tokens, response_format, kind). The Worker adds the model and key,
        and charges the job's token budget. Returns the Azure-shaped reply plus a `budget` object.

        The answer is streamed (Worker 0.5.1+): NDJSON lines {"progress": {"tokens": n}} at least every
        10 s while the model works, then {"done": reply} or {"error": {status, code, message}}.
        on_progress(tokens_so_far) hears each progress line. A Worker that answers with one JSON
        object (older) is read as before. The timeout is per read, so it is an idle timeout."""
        c = self.c
        h = {"Authorization": c._auth, "User-Agent": UA, "Content-Type": "application/json",
             "Accept": "application/x-ndjson, application/json"}
        req = urllib.request.Request(c.base + self.p + "/llm", data=json.dumps({"epoch": self.epoch, **body}).encode(),
                                     method="POST", headers=h)
        try:
            res = c._open(req, timeout=LLM_IDLE_S)
        except urllib.error.HTTPError as e:
            text = e.read().decode(errors="replace")[:500]
            if e.code == 409 and "stale_epoch" in text:
                raise StaleEpoch(text)
            raise ApiError(e.code, text)
        with res:
            if "ndjson" not in res.headers.get("content-type", ""):
                return json.loads(res.read())
            for raw in res:
                if not raw.strip():
                    continue
                msg = json.loads(raw)
                if "progress" in msg:
                    if on_progress:
                        try:
                            on_progress(int((msg["progress"] or {}).get("tokens") or 0))
                        except Exception:
                            pass   # a progress line must never fail the call
                elif "done" in msg:
                    return msg["done"]
                elif "error" in msg:
                    err = msg["error"] or {}
                    text = json.dumps({"error": str(err.get("message", ""))[:300], "code": err.get("code")})
                    if err.get("code") == "stale_epoch":
                        raise StaleEpoch(text)
                    raise ApiError(int(err.get("status") or 502), text)
        raise ApiError(503, json.dumps({"error": "the website's answer was cut off"}))

    def transcribe(self, vocab=()):
        """Speech to text through the Worker (Azure fast transcription) of the audio-32k.m4a this job
        already uploaded. Returns {segments, model, seconds} with segments in asr.py's shape."""
        return self.c._req("POST", self.p + "/transcribe", {"epoch": self.epoch, "vocab": list(vocab)[:1000]},
                           timeout=960, retries=0)

    def deliveries(self):
        return self.c._req("GET", self.p + "/deliveries", headers={"X-Epoch": str(self.epoch)})["deliveries"]

    def put_file(self, key, path, ctype="application/octet-stream"):
        with open(path, "rb") as f:
            data = f.read()
        return self.c._req("PUT", f"{self.p}/artifact/{key}", raw=data, timeout=600,
                           headers={"X-Epoch": str(self.epoch), "Content-Type": ctype})

    def get_file(self, key, dest, chunk=8 << 20, on_bytes=None):
        """Stream an artifact (e.g. an uploaded source) to disk. on_bytes(done, total or None)."""
        req = urllib.request.Request(f"{self.c.base}{self.p}/artifact/{key}",
                                     headers={"Authorization": self.c._auth, "User-Agent": UA,
                                              "X-Epoch": str(self.epoch)})
        with self.c._open(req, timeout=600) as res, open(dest, "wb") as out:
            try:
                total = int(res.headers.get("content-length") or 0) or None
            except (TypeError, ValueError, AttributeError):
                total = None
            done = 0
            while True:
                b = res.read(chunk)
                if not b:
                    break
                out.write(b)
                done += len(b)
                if on_bytes:
                    on_bytes(done, total)
        return dest

    def delete_file(self, key):
        return self.c._req("DELETE", f"{self.p}/artifact/{key}", headers={"X-Epoch": str(self.epoch)})
