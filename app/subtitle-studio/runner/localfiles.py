"""Folders on the church computer: where recordings are picked up and where finished videos are saved.

Standard library only. Everything here treats a name from outside (the website, a file listing) as
untrusted: files are only ever taken from directly inside the one configured folder, a symlink that
leads out of it is refused, and a recording is chosen by an opaque id (a hash of its file name),
never by a path.
"""
import hashlib, os, pathlib, re, shutil, subprocess, time

VIDEO_EXT = (".mp4", ".mov", ".mkv", ".m4v")
LOCAL_ID = re.compile(r"local-[0-9a-f]{32}")
JOB_ID = re.compile(r"[0-9a-f]{32}")
RCLONE_LIKE = re.compile(r"^[A-Za-z0-9_.-]+:")
SETTLE_S = 60          # a file touched in the last minute may still be recording
MAX_LISTED = 100


def local_recordings_dir(raw):
    """SUBS_RECORDINGS as a folder on this computer, or None when it is an rclone path (Drive) or unset."""
    raw = (raw or "").strip()
    if not raw:
        return None
    if raw.startswith("local:"):
        raw = raw[6:]
    elif RCLONE_LIKE.match(raw):
        return None
    if not (raw.startswith("/") or raw.startswith("~")):
        return None
    return pathlib.Path(os.path.abspath(os.path.expanduser(raw)))


def local_id(name):
    return "local-" + hashlib.sha256(name.encode("utf-8", "surrogateescape")).hexdigest()[:32]


def file_md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(8 << 20), b""):
            h.update(b)
    return h.hexdigest()


def probe_duration(path, timeout=10):
    """Seconds, from ffprobe's container header (cheap), or None."""
    try:
        r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                            "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
                           capture_output=True, text=True, timeout=timeout)
        return round(float(r.stdout.strip()), 1) if r.returncode == 0 and r.stdout.strip() else None
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None


def _entries(folder):
    """(name, resolved path, stat) of the video files directly in `folder`. Dot files, other
    types, sub-folders and symlinks that resolve outside the folder are left out."""
    folder = pathlib.Path(folder)
    try:
        root = folder.resolve(strict=True)
    except OSError:
        return []
    out = []
    try:
        names = os.listdir(root)
    except OSError:
        return []
    for name in names:
        if name.startswith(".") or not name.lower().endswith(VIDEO_EXT):
            continue
        try:
            real = (root / name).resolve(strict=True)
            st = real.stat()
        except OSError:
            continue
        if real.parent != root or not real.is_file():
            continue   # a symlink out of the folder, or a directory called x.mp4
        out.append((name, real, st))
    return out


_probe_cache = {}


def list_recordings(folder, probe=probe_duration, now=None, settle=SETTLE_S, limit=MAX_LISTED):
    """The recordings to offer on the website, newest first: {id, name, size, modified, duration, kind}."""
    now = time.time() if now is None else now
    items = []
    for name, real, st in _entries(folder):
        if now - st.st_mtime < settle:
            continue
        key = (name, st.st_size, st.st_mtime)
        if key not in _probe_cache:
            if len(_probe_cache) > 1000:
                _probe_cache.clear()
            _probe_cache[key] = probe(real)
        items.append({"kind": "local", "id": local_id(name), "name": name, "size": st.st_size,
                      "modified": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(st.st_mtime)),
                      "duration": _probe_cache[key], "_m": st.st_mtime})
    items.sort(key=lambda i: i["_m"], reverse=True)
    for i in items:
        del i["_m"]
    return items[:limit]


def find_recording(folder, rid):
    """The real path of the recording with this id, or raise. The id is checked first, so
    nothing but a hash ever reaches the file system."""
    if not isinstance(rid, str) or not LOCAL_ID.fullmatch(rid):
        raise RuntimeError("bad recording id")
    for name, real, _st in _entries(folder):
        if local_id(name) == rid:
            return real
    raise RuntimeError("that recording is no longer in the recordings folder")


def import_recording(folder, rid, dest):
    """Put the recording at `dest` (a path in the job folder): a hard link when both are on one
    disk (no copy, no extra space), else a copy. Returns dest."""
    real = find_recording(folder, rid)
    dest = pathlib.Path(dest)
    dest.unlink(missing_ok=True)
    try:
        os.link(real, dest, follow_symlinks=False)
    except OSError:
        tmp = dest.with_name(dest.name + ".copying")
        try:
            with open(real, "rb") as src, open(tmp, "wb") as out:
                shutil.copyfileobj(src, out, 8 << 20)
            tmp.replace(dest)
        finally:
            tmp.unlink(missing_ok=True)
    return dest


def suffixed(name, n):
    """name.mp4 -> name-2.mp4"""
    stem, dot, ext = name.rpartition(".")
    return f"{stem}-{n}{dot}{ext}" if dot else f"{name}-{n}"


def deliver(src, folder, name, md5, record=lambda name: None, margin=256 << 20):
    """Save `src` into `folder` as `name`, atomically, and return the final Path.

    It is written under a temporary dot name in the same folder, checked against `md5`, and then
    linked into place, which fails (instead of overwriting) if the name is taken: a name collision
    gets a suffix (-2, -3, ...). A file already there with the same MD5 is the same delivery
    repeated and is used as it is. `record(name)` is told each name before it is written."""
    if not re.fullmatch(r"[A-Za-z0-9._ -]{1,200}", name) or name.startswith("."):
        raise RuntimeError("bad output file name")
    folder = pathlib.Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    if not os.access(folder, os.W_OK):
        raise RuntimeError(f"cannot write to the output folder {folder}")
    size = os.path.getsize(src)
    if shutil.disk_usage(folder).free < size + margin:
        raise RuntimeError(f"not enough free space in {folder} for this video ({size / 1e9:.1f} GB)")
    for n in range(1, 60):
        cand = name if n == 1 else suffixed(name, n)
        final = folder / cand
        if final.is_symlink():
            continue
        if final.exists():
            if final.is_file() and file_md5(final) == md5:
                return final
            continue
        record(cand)
        tmp = folder / f".{cand}.{md5[:8]}.partial"
        try:
            with open(src, "rb") as a, open(tmp, "wb") as b:
                shutil.copyfileobj(a, b, 8 << 20)
                b.flush()
                os.fsync(b.fileno())
            if file_md5(tmp) != md5:
                raise RuntimeError("the saved copy's checksum doesn't match: retry delivery")
            try:
                os.link(tmp, final)             # fails if the name was taken meanwhile
            except FileExistsError:
                continue
            except OSError:                      # a volume without hard links: rename, after a last look
                if final.exists():
                    continue
                tmp.replace(final)
            return final
        finally:
            tmp.unlink(missing_ok=True)
    raise RuntimeError("could not find a free file name in the output folder")

