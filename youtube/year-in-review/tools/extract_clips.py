"""Pull video clips out of a media zip as compact 1080p-max H.264 mezzanines, one at a time (disk-light).

Usage: python extract_clips.py <sheets_dir> <sheet_name> <prefix> <zip> <media_out> N[:max_s] [N ...]
Each clip N (contact-sheet number) is streamed to a temp file, re-encoded (first max_s seconds, default 60),
written as <media_out>/<prefix><N>.mp4 and the temp file is deleted. Already-present outputs are skipped.
"""
import json, os, shutil, subprocess, sys, tempfile, zipfile

sheets, name, prefix, zpath, out = sys.argv[1:6]
idx = {i["n"]: i for i in json.load(open(os.path.join(sheets, name, "index.json")))}
z = zipfile.ZipFile(zpath)
members = {m.filename.lstrip("/"): m for m in z.infolist()}
for spec in sys.argv[6:]:
    n, _, mx = spec.partition(":")
    n = int(n); mx = float(mx or 60)
    dst = os.path.join(out, f"{prefix}{n}.mp4")
    if os.path.exists(dst):
        print("have", dst); continue
    rel = idx[n]["rel"].lstrip("/")
    m = members.get(rel) or next(v for k, v in members.items() if k.endswith(rel))
    with tempfile.NamedTemporaryFile(suffix=os.path.splitext(rel)[1]) as tmp:
        with z.open(m) as f:
            shutil.copyfileobj(f, tmp, 1 << 20)
        tmp.flush()
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", tmp.name, "-t", str(mx),
                        "-vf", "scale='if(gt(iw,ih),min(1920,iw),-2)':'if(gt(iw,ih),-2,min(1920,ih))'",
                        "-c:v", "libx264", "-crf", "20", "-preset", "fast", "-pix_fmt", "yuv420p",
                        "-c:a", "aac", "-b:a", "128k", dst], check=True)
    print("wrote", dst, round(os.path.getsize(dst) / 1e6, 1), "MB")
