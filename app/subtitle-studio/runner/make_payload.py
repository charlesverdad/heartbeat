#!/usr/bin/env python3
"""Build the runner payload (0.6): the church computer's Python code as one archive, for the app to
update itself without a new .dmg (see payload.py).

    python3 app/subtitle-studio/runner/make_payload.py [--out DIR]

Takes the git-tracked files the runner runs (runner/, youtube/zh_subs/, youtube/captions/; tests
left out), writes <version>.tar.gz byte-for-byte reproducibly (sorted, fixed times and owners) and
manifest.json, and prints the two commands that publish them. The version is daemon.VERSION: bump
it first, or the runners will not take the payload (they only move forward).

Publishing is a person's step; this script never uploads anything.
"""
import argparse, gzip, hashlib, io, json, pathlib, re, subprocess, sys, tarfile

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parent.parent.parent
DIRS = ["app/subtitle-studio/runner", "youtube/zh_subs", "youtube/captions"]
# Single files from elsewhere: the names pass reads the common-word list the Studio pages use.
EXTRA = ["app/subtitle-studio/public/video/commonwords.js"]
LEAVE_OUT = re.compile(r"(^|/)(test_[^/]*\.py|tests?/.*|[^/]*\.md|__pycache__/.*|install\.command\.in|launchd\.plist)$")


def version():
    m = re.search(r'^VERSION = "([^"]+)"', (HERE / "daemon.py").read_text(), re.M)
    return m.group(1)


def files():
    out = subprocess.run(["git", "-C", str(REPO), "ls-files", "-z", "--", *DIRS, *EXTRA], capture_output=True, check=True).stdout
    return sorted(f for f in out.decode().split("\0") if f and not LEAVE_OUT.search(f) and (REPO / f).is_file())


def build(paths):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.PAX_FORMAT) as tf:
        for rel in paths:
            data = (REPO / rel).read_bytes()
            ti = tarfile.TarInfo(rel)
            ti.size, ti.mtime, ti.mode, ti.uid, ti.gid, ti.uname, ti.gname = len(data), 0, 0o644, 0, 0, "", ""
            tf.addfile(ti, io.BytesIO(data))
    gz = io.BytesIO()
    with gzip.GzipFile(fileobj=gz, mode="wb", mtime=0, compresslevel=9) as g:
        g.write(raw.getvalue())
    return gz.getvalue()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=str(REPO / "app/subtitle-studio/dist/payload"))
    a = ap.parse_args()
    v, paths = version(), files()
    blob = build(paths)
    sha = hashlib.sha256(blob).hexdigest()
    out = pathlib.Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / f"{v}.tar.gz").write_bytes(blob)
    (out / "manifest.json").write_text(json.dumps({"version": v, "sha256": sha, "size": len(blob)}) + "\n")
    print(f"runner payload {v}: {len(paths)} files, {len(blob):,} bytes, sha256 {sha}")
    print("Publish (archive first, then the manifest that names it):")
    print(f"  npx wrangler r2 object put hb-subtitle-studio/runner-payload/{v}.tar.gz --remote --file {out / (v + '.tar.gz')}")
    print(f"  npx wrangler r2 object put hb-subtitle-studio/runner-payload/manifest.json --remote --file {out / 'manifest.json'}")


if __name__ == "__main__":
    sys.exit(main())
