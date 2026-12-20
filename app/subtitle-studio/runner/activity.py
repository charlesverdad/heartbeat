"""What the church computer is doing, told to the job page in plain words.

Two kinds of message:

  step(text)            a milestone ("Checking the sound", "Saved Heartbeat-2026-12-13-...mp4").
                        Becomes a line in the job page's list. Sent at once (lightly rate-limited).
  status(text, p)       a rolling status ("Downloading: 45% of 1.2 GB at 8 MB/s") with the bar's
                        progress p (0..1, or None). Sent at most every STATUS_S seconds as the job's
                        live line (data.now) and the bar; also kept as a list line at most every
                        STATUS_LINE_S seconds, so the list shows it is moving without filling up.

Everything is printed to the stage log too. Text is redacted before it leaves this computer.
A failure to report never stops the work (the lease and the stage's own result matter more),
except a lost lease, which is passed on so the stage stops.
"""
import json, threading, time

from client import StaleEpoch
from redact import redact

STATUS_S = 4.0
STATUS_LINE_S = 30.0
STEP_S = 1.0
RECENT_LINES = 5


def fmt_bytes(n):
    n = float(n or 0)
    for unit in ("bytes", "KB", "MB", "GB", "TB"):
        if n < 1000 or unit == "TB":
            return f"{n:.0f} {unit}" if unit in ("bytes", "KB") else f"{n:.1f} {unit}"
        n /= 1000
    return f"{n:.1f} TB"


def fmt_of(done, total):
    """"1.2 of 3.4 GB": both in the total's unit."""
    total = float(total or 0)
    done = float(done or 0)
    for unit, size in (("GB", 1e9), ("MB", 1e6), ("KB", 1e3)):
        if total >= size:
            return f"{done / size:.1f} of {total / size:.1f} {unit}"
    return f"{done:.0f} of {total:.0f} bytes"


def fmt_secs(s):
    s = int(max(0, s or 0))
    h, m = divmod(s // 60, 60)
    return f"{h} h {m} min" if h else f"{m} min {s % 60} s" if m else f"{s} s"


class Activity:
    def __init__(self, jc, stage, clock=time.monotonic, out=print, status_path=None, title=None):
        self.jc, self.stage, self.clock, self.out = jc, stage, clock, out
        # The menu-bar app reads this (through the daemon): the whole job's % from the Worker, and the live line.
        self.status_path, self.title, self.overall = status_path, title, None
        self.lock = threading.Lock()
        self.lines = []            # steps not sent yet
        self.now_text = None       # the latest status, not sent yet
        self.progress = None
        self.dirty = False
        self.last_send = -1e9
        self.last_status_line = -1e9
        self.last_news = -1e9
        self.recent = []           # the last RECENT_LINES lines, kept here too for the menu-bar app

    # -- what stages call
    def step(self, text):
        text = redact(str(text))
        self.out(f"[step] {text}", flush=True)
        with self.lock:
            self.lines.append(text)
            self.recent = (self.recent + [text])[-RECENT_LINES:]
            self.now_text, self.dirty = text, True
            self.last_news = self.clock()
        self._maybe_send(STEP_S)

    def quiet_for(self):
        """Seconds since the last status or step."""
        return self.clock() - self.last_news

    def status(self, text, progress=None):
        text = redact(str(text))
        with self.lock:
            self.last_news = self.clock()
            self.now_text, self.dirty = text, True
            if progress is not None:
                self.progress = max(0.0, min(float(progress), 0.99))
            t = self.clock()
            if t - self.last_status_line >= STATUS_LINE_S:
                self.lines.append(text)
                self.recent = (self.recent + [text])[-RECENT_LINES:]
                self.last_status_line = t
                self.out(f"[status] {text}", flush=True)
        self._maybe_send(STATUS_S)

    def flush(self):
        self._maybe_send(0)

    # -- sending
    def _maybe_send(self, gap):
        with self.lock:
            if not self.dirty or self.clock() - self.last_send < gap:
                return
            lines, self.lines = self.lines[:5], self.lines[5:]
            now, p = self.now_text, self.progress
            self.dirty = bool(self.lines)
            self.last_send = self.clock()
        body = {"data": {"now": now}}
        if lines:
            body["activity"] = lines
        if p is not None:
            body["progress"] = p
        try:
            r = self.jc.report(self.stage, **body)
            job = (r or {}).get("job") if isinstance(r, dict) else None
            if isinstance(job, dict):
                self.title = job.get("title") or self.title
                if isinstance(job.get("overall"), (int, float)):
                    self.overall = float(job["overall"])
            self.write_status(now)
        except StaleEpoch:
            raise
        except Exception as e:   # the work goes on; the lines wait for the next send
            with self.lock:
                self.lines[:0] = lines
                del self.lines[:-20]     # a long outage keeps only the latest lines
                self.dirty = True
            self.out(f"[activity] could not report: {redact(e)}", flush=True)


    def write_status(self, now):
        """status.json in the job's folder: what the menu-bar app shows for this job. Written whole, then
        renamed, so a reader never sees half a file."""
        if not self.status_path:
            return
        try:
            tmp = self.status_path.with_name("tmp-status.json")
            tmp.write_text(json.dumps({"job": getattr(self.jc, "id", None), "title": self.title, "stage": self.stage,
                                       "overall": self.overall, "now": now, "lines": list(self.recent),
                                       "at": time.time()}), encoding="utf-8")
            tmp.replace(self.status_path)
        except OSError:
            pass


class Null:
    """For stages run without a job page (tests, manual runs)."""
    def step(self, text):
        print(f"[step] {text}", flush=True)

    def status(self, text, progress=None):
        pass

    def quiet_for(self):
        return 1e9

    def flush(self):
        pass
