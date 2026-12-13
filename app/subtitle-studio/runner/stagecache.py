"""The stage cache: what each stage made, kept in the job's working folder with the inputs it came from.

A stage that runs again (after a person went back, a retry, or a restart) reuses an output whose key
still matches, so going back never downloads or transcribes again unless a person asks for it. A key
is a short hash of the inputs: the source's kind and id, the file it was made from, the model and its
settings. When a key no longer matches, that output and everything made from it are deleted and made
again. "Do this step again" (job.data.redo[stage]) deletes only that stage's outputs and their
dependents.

cache.json in the job folder records {group: {key, files, at}}. A folder from before 0.5.2 has no
cache.json: files already there are adopted under the key of the first stage that looks for them, so
an older job's video and English are reused, not fetched again.

The folder goes when the Worker expires or purges the job (daemon.cleanup_expired), or when a person
clears it from the Mac app's menu (daemon.clear_cache).
"""
import hashlib, json, os, pathlib, time

MANIFEST = "cache.json"

# What each group's outputs are made from: dropping a group drops the groups after it.
DEPENDS = {
    "source": [],
    "audio": ["source"],
    "frames": ["source"],
    "asr": ["audio"],
    "suspects": ["asr"],
    "alts": ["asr"],
}


# The files of each group, by name (a group's record lists them too; these cover a folder with no record).
VIDEO_EXT = (".mp4", ".mov", ".mkv", ".m4v", ".webm")
FILES = {
    "audio": ["sermon16k.wav", "audio-32k.m4a", "meta.json"],
    "asr": ["asr_en.json", "sentences.json", "sentences_marked.json"],
    "suspects": ["asr_suspects.json", "asr_review.md"],
    "alts": ["asr_alts.json"],
}


def group_files(work, group):
    work = pathlib.Path(work)
    if group == "source":
        return [f for f in sorted(work.glob("source*")) if f.suffix.lower() in VIDEO_EXT]
    if group == "frames":
        return sorted((work / "frames").glob("*.jpg"))
    return [work / f for f in FILES.get(group, [])]


def key(*parts):
    """A short, stable hash of the inputs."""
    return hashlib.sha256(json.dumps(parts, sort_keys=True, default=str).encode()).hexdigest()[:16]


ckey = key


def file_sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(8 << 20), b""):
            h.update(b)
    return h.hexdigest()


def dependents(group):
    out, todo = [], [group]
    while todo:
        g = todo.pop()
        for d, needs in DEPENDS.items():
            if g in needs and d not in out:
                out.append(d)
                todo.append(d)
    return out


class Cache:
    def __init__(self, work):
        self.work = pathlib.Path(work)
        self.path = self.work / MANIFEST
        try:
            self.m = json.loads(self.path.read_text(encoding="utf-8"))
            if not isinstance(self.m, dict):
                self.m = {}
        except (OSError, ValueError):
            self.m = {}

    def _save(self):
        tmp = self.work / f"tmp-{MANIFEST}.{os.getpid()}"
        tmp.write_text(json.dumps(self.m, indent=1), encoding="utf-8")
        tmp.replace(self.path)

    def _paths(self, files):
        return [self.work / f if not isinstance(f, pathlib.Path) else f for f in files]

    def hit(self, group, k, files):
        """True when every file is here and was made from inputs with key k. A file with no record
        (a folder from before 0.5.2) is adopted under k."""
        paths = self._paths(files)
        if not paths or not all(p.exists() for p in paths):
            return False
        e = self.m.get(group)
        if e is None:
            self.put(group, k, paths, adopted=True)
            return True
        return e.get("key") == k

    def put(self, group, k, files, adopted=False, **extra):
        paths = self._paths(files)
        self.m[group] = {"key": k, "files": sorted({str(p.relative_to(self.work)) for p in paths}),
                         "at": int(time.time()), **extra}
        if adopted:
            self.m[group]["adopted"] = True
        self._save()

    def drop(self, group):
        """Delete a group's files and those of every group made from it."""
        gone = []
        for g in [group] + dependents(group):
            e = self.m.pop(g, None) or {}
            for p in {self.work / rel for rel in e.get("files", [])} | set(group_files(self.work, g)):
                if p.is_file() and not p.is_symlink():
                    p.unlink(missing_ok=True)
                    gone.append(str(p.relative_to(self.work)))
        self._save()
        return sorted(gone)

    # Renders: {key: file name}, many may be kept (each look and text is its own video).
    def render(self, k):
        name = (self.m.get("renders") or {}).get(k)
        return self.work / name if name else None

    def put_render(self, k, path):
        self.m.setdefault("renders", {})[k] = pathlib.Path(path).name
        self._save()

    def forget_render(self, k):
        (self.m.get("renders") or {}).pop(k, None)
        self._save()


def folder_bytes(path):
    total = 0
    for root, _dirs, files in os.walk(path):
        for f in files:
            try:
                total += os.lstat(os.path.join(root, f)).st_size
            except OSError:
                pass
    return total
