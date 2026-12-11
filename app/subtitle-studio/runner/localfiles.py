"""Folders on the church computer: where recordings are picked up and where finished videos are saved.

Standard library only. Everything here treats a name from outside (the website, a file listing) as
untrusted: files are only ever taken from directly inside the one configured folder, every symlink
in it is refused, and a recording is chosen by an opaque id (a hash of its file name), never by a
path. Opens go through a pinned directory fd with O_NOFOLLOW, and what was opened is checked
(fstat) against what was validated, so a file swapped for a link in between is not followed.
"""
import hashlib, os, pathlib, re, secrets, shutil, stat, subprocess, time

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


def _pin(folder):
    """An fd for the folder itself (O_NOFOLLOW: not through a symlink as its last part), or None
    where this platform cannot open files relative to one (callers then use plain paths with the
    same flags)."""
    if os.open not in os.supports_dir_fd:
        return None
    return os.open(str(folder), os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | os.O_NOFOLLOW)


def _at(dfd, folder, name):
    """(path-or-name, dir_fd kwargs) for `name` inside the pinned folder."""
    return (name, {"dir_fd": dfd}) if dfd is not None else (os.path.join(str(folder), name), {})


def _entries(folder):
    """(name, path, lstat) of the video files directly in `folder`. Dot files, other types,
    sub-folders and symlinks (of any kind) are left out."""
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
            st = os.lstat(root / name)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode):
            continue   # a symlink, or a directory called x.mp4
        out.append((name, root / name, st))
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


def _find_entry(folder, rid):
    """(name, path, lstat) of the recording with this id, or raise. The id is checked first, so
    nothing but a hash ever reaches the file system."""
    if not isinstance(rid, str) or not LOCAL_ID.fullmatch(rid):
        raise RuntimeError("bad recording id")
    for name, real, st in _entries(folder):
        if local_id(name) == rid:
            return name, real, st
    raise RuntimeError("that recording is no longer in the recordings folder")


def find_recording(folder, rid):
    """The path of the recording with this id, or raise."""
    return _find_entry(folder, rid)[1]


def import_recording(folder, rid, dest):
    """Put the recording at `dest` (a path in the job folder): a hard link when both are on one
    disk (no copy, no extra space), else a copy. Returns dest.

    The file is opened with O_NOFOLLOW relative to a pinned folder fd and must be the very file that
    was validated (regular, same device and inode). A hard link made is checked the same way, and a
    copy reads from the open fd, never from the path again."""
    name, _real, vst = _find_entry(folder, rid)
    dest = pathlib.Path(dest)
    root = pathlib.Path(folder).resolve(strict=True)
    dfd = _pin(root)
    try:
        target, kw = _at(dfd, root, name)
        try:
            fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW, **kw)
        except OSError as e:
            raise RuntimeError("that recording is not a plain file in the recordings folder") from e
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode) or (st.st_dev, st.st_ino) != (vst.st_dev, vst.st_ino):
                raise RuntimeError("that recording changed while it was being picked up: not used")
            dest.unlink(missing_ok=True)
            try:
                os.link(target, dest, follow_symlinks=False, **({"src_dir_fd": dfd} if dfd is not None else {}))
            except OSError:
                pass
            else:
                lst = os.lstat(dest)
                if stat.S_ISREG(lst.st_mode) and (lst.st_dev, lst.st_ino) == (st.st_dev, st.st_ino):
                    return dest
                dest.unlink(missing_ok=True)   # the name was swapped between the check and the link
                raise RuntimeError("that recording changed while it was being picked up: not used")
            tmp = dest.with_name(dest.name + ".copying")
            try:
                with open(fd, "rb", closefd=False) as src, open(tmp, "wb") as out:
                    shutil.copyfileobj(src, out, 8 << 20)
                tmp.replace(dest)
            finally:
                tmp.unlink(missing_ok=True)
        finally:
            os.close(fd)
    finally:
        if dfd is not None:
            os.close(dfd)
    return dest


def suffixed(name, n):
    """name.mp4 -> name-2.mp4"""
    stem, dot, ext = name.rpartition(".")
    return f"{stem}-{n}{dot}{ext}" if dot else f"{name}-{n}"


def _md5_fd(fd):
    h = hashlib.md5()
    while True:
        b = os.read(fd, 8 << 20)
        if not b:
            return h.hexdigest()
        h.update(b)


def _has_md5(path, kw, md5):
    """Does the file at `path` (opened without following links) have this MD5?"""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW, **kw)
    except OSError:
        return False
    try:
        return _md5_fd(fd) == md5
    finally:
        os.close(fd)


def deliver(src, folder, name, md5, record=lambda name: None, margin=256 << 20):
    """Save `src` into `folder` as `name`, atomically, and return the final Path.

    The folder is pinned (an fd, not a symlink) and everything below is relative to it. The copy is
    written under an unpredictable dot name created with O_CREAT|O_EXCL|O_NOFOLLOW (a pre-planted
    link cannot be written through), read back and checked against `md5`, and then hard-linked into
    place without following links: that fails (instead of overwriting) if the name is taken, and a
    name collision gets a suffix (-2, -3, ...). A regular file already there with the same MD5 is
    the same delivery repeated and is used as it is. `record(name)` is told each name before it is
    written."""
    if not re.fullmatch(r"[A-Za-z0-9._ -]{1,200}", name) or name.startswith("."):
        raise RuntimeError("bad output file name")
    folder = pathlib.Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    if not os.access(folder, os.W_OK):
        raise RuntimeError(f"cannot write to the output folder {folder}")
    size = os.path.getsize(src)
    if shutil.disk_usage(folder).free < size + margin:
        raise RuntimeError(f"not enough free space in {folder} for this video ({size / 1e9:.1f} GB)")
    root = folder.resolve(strict=True)
    dfd = _pin(root)
    both = {"src_dir_fd": dfd, "dst_dir_fd": dfd} if dfd is not None else {}
    try:
        for n in range(1, 60):
            cand = name if n == 1 else suffixed(name, n)
            final = folder / cand
            fpath, kw = _at(dfd, root, cand)
            try:
                fst = os.stat(fpath, follow_symlinks=False, **kw)
            except FileNotFoundError:
                fst = None
            if fst is not None:
                if stat.S_ISREG(fst.st_mode) and _has_md5(fpath, kw, md5):
                    return final
                continue   # a symlink, a directory, or someone else's file
            record(cand)
            tmp = f".{cand}.{secrets.token_hex(8)}.partial"
            tpath, tkw = _at(dfd, root, tmp)
            fd = os.open(tpath, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, **tkw)
            try:
                try:
                    with open(src, "rb") as a, open(fd, "wb", closefd=False) as b:
                        shutil.copyfileobj(a, b, 8 << 20)
                        b.flush()
                        os.fsync(fd)
                finally:
                    os.close(fd)
                if not _has_md5(tpath, tkw, md5):
                    raise RuntimeError("the saved copy's checksum doesn't match: retry delivery")
                try:
                    os.link(tpath, fpath, follow_symlinks=False, **both)
                except FileExistsError:
                    continue
                except OSError:                  # a volume without hard links: rename, after a last look
                    try:
                        os.stat(fpath, follow_symlinks=False, **kw)
                        continue
                    except FileNotFoundError:
                        pass
                    os.rename(tpath, fpath, **both)
                return final
            finally:
                try:
                    os.unlink(tpath, **tkw)
                except FileNotFoundError:
                    pass
        raise RuntimeError("could not find a free file name in the output folder")
    finally:
        if dfd is not None:
            os.close(dfd)
