"""The runner payload (0.6): newer runner code without a new .dmg.

The app bundles Python, ffmpeg and a copy of this code. The Worker's heartbeat names the published
payload ({version, sha256, size}); between tasks the daemon downloads it from the Worker (under its
own key), checks the sha256, unpacks it under <workdir>/payload/<version>/, runs its self-test,
points payload/current at it and restarts into it. At every start the bundled daemon looks at
payload/current and switches to it if it is newer than itself.

Falling back: a payload whose self-test fails, or that starts three times without once reaching
the website, is marked bad and never used again; the bundled code runs. A newer .dmg always wins
over an older payload.

The archive mirrors the repo (app/subtitle-studio/runner/..., youtube/zh_subs/...), so paths the
code works out from its own location still hold.
"""
import hashlib, json, os, pathlib, re, shutil, subprocess, sys, tarfile, tempfile

VERSION_RE = re.compile(r"^\d+\.\d+\.\d+(?:-[0-9a-z.]{1,20})?$")
ENTRY = pathlib.Path("app/subtitle-studio/runner/daemon.py")
MAX_BYTES = 200 << 20          # a payload is Python source: anything near this is not one
MAX_STARTS = 3                 # starts without one good heartbeat before a payload is called bad


def vt(v):
    """'0.6.1' or '0.6.1-rc.2' -> a comparable tuple; a pre-release sorts before its release."""
    core, _, pre = str(v).partition("-")
    return tuple(int(x) for x in core.split(".")) + ((0, pre) if pre else (1, ""))


def root(workdir):
    return pathlib.Path(workdir).expanduser() / "payload"


def _bad(r):
    try:
        return set(json.loads((r / "bad.json").read_text()))
    except (OSError, ValueError):
        return set()


def mark_bad(r, version, why=""):
    r.mkdir(parents=True, exist_ok=True)
    bad = _bad(r) | {version}
    (r / "bad.json").write_text(json.dumps(sorted(bad)))
    cur = r / "current"
    if cur.exists() and cur.read_text().strip() == version:
        cur.unlink()
    print(f"runner payload {version} is not used: {why}", file=sys.stderr)


def wanted(manifest, running, r):
    """Should this manifest be installed? Only a well-formed, newer, not-bad version."""
    if not isinstance(manifest, dict):
        return False
    v, sha = str(manifest.get("version", "")), str(manifest.get("sha256", ""))
    if not VERSION_RE.fullmatch(v) or not re.fullmatch(r"[0-9a-f]{64}", sha):
        return False
    return vt(v) > vt(running) and v not in _bad(r)


def safe_extract(archive, dest):
    """Unpack regular files and folders only, every path inside dest (no links, devices, '..')."""
    dest = pathlib.Path(dest).resolve()
    with tarfile.open(archive, "r:gz") as tf:
        for m in tf.getmembers():
            p = (dest / m.name).resolve()
            if not (m.isfile() or m.isdir()) or (p != dest and dest not in p.parents):
                raise ValueError(f"refusing archive member {m.name!r}")
        for m in tf.getmembers():
            p = (dest / m.name).resolve()
            if m.isdir():
                p.mkdir(parents=True, exist_ok=True)
                continue
            p.parent.mkdir(parents=True, exist_ok=True)
            with tf.extractfile(m) as src, open(p, "wb") as out:
                shutil.copyfileobj(src, out)
            os.chmod(p, 0o644)


def selftest(entry, version, timeout=120):
    """Run the new code's own self-test in a fresh interpreter: it must import and know its version."""
    try:
        r = subprocess.run([sys.executable, "-I", str(entry), "--selftest"], capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return "its self-test did not finish"
    if r.returncode != 0 or f"selftest ok {version}" not in r.stdout:
        return f"its self-test failed: {(r.stderr or r.stdout).strip()[-300:]}"
    return None


def install(download, manifest, workdir):
    """download(version, dest_path) fetches the archive. Returns the entry point of the installed
    payload; raises (and marks the version bad when the payload itself is at fault)."""
    r = root(workdir)
    r.mkdir(parents=True, exist_ok=True)
    v, sha = manifest["version"], manifest["sha256"]
    with tempfile.TemporaryDirectory(dir=r) as tmp:
        arc = pathlib.Path(tmp) / "payload.tar.gz"
        download(v, arc)                       # a network failure raises here: try again next time
        size = arc.stat().st_size
        if size > MAX_BYTES:
            mark_bad(r, v, "the archive is too large")
            raise ValueError("payload too large")
        h = hashlib.sha256()
        with open(arc, "rb") as f:
            for b in iter(lambda: f.read(1 << 20), b""):
                h.update(b)
        if h.hexdigest() != sha:
            # Not marked bad: a cut-off download looks the same. The next heartbeat tries again.
            raise ValueError("the payload's sha256 does not match the manifest")
        stage = pathlib.Path(tmp) / "x"
        try:
            safe_extract(arc, stage)
        except (ValueError, tarfile.TarError) as e:
            mark_bad(r, v, str(e))
            raise
        entry = stage / ENTRY
        why = "it has no runner in it" if not entry.is_file() else selftest(entry, v)
        if why:
            mark_bad(r, v, why)
            raise ValueError(why)
        final = r / v
        if final.exists():
            shutil.rmtree(final)
        stage.rename(final)
    (r / "current").write_text(v)
    for old in r.iterdir():   # keep the current payload only
        if old.is_dir() and old.name != v and VERSION_RE.fullmatch(old.name):
            shutil.rmtree(old, ignore_errors=True)
    return final / ENTRY


def healthy(workdir):
    """The payload this process runs reached the website: it is good."""
    v = os.environ.get("SUBS_PAYLOAD")
    if v:
        (root(workdir) / v / ".starts").unlink(missing_ok=True)


def bootstrap(workdir, bundled, argv, execv=os.execv):
    """At start: switch to payload/current if it is newer than the bundled code and not bad."""
    if os.environ.get("SUBS_PAYLOAD"):
        return None                            # already running a payload
    r = root(workdir)
    try:
        v = (r / "current").read_text().strip()
    except OSError:
        return None
    if not VERSION_RE.fullmatch(v) or vt(v) <= vt(bundled) or v in _bad(r):
        return None
    entry = r / v / ENTRY
    if not entry.is_file():
        return None
    starts = r / v / ".starts"
    try:
        n = int(starts.read_text()) if starts.exists() else 0
    except ValueError:
        n = 0
    if n >= MAX_STARTS:
        mark_bad(r, v, f"it started {n} times without reaching the website")
        return None
    starts.write_text(str(n + 1))
    os.environ["SUBS_PAYLOAD"] = v
    execv(sys.executable, [sys.executable, "-u", str(entry), *argv[1:]])   # as the app starts the bundled one
    return entry
