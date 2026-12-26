"""Make labelled contact sheets for a folder of photos and videos.

Usage: python contact_sheets.py <media_dir_or_zip> <out_dir> [--per 30]
A zip is read one member at a time (extract to a temp file, thumbnail, delete), so it never
needs the unpacked size on disk.
Photos are thumbnailed with sips (HEIC works); videos get 3 frames (10/50/90%) via ffmpeg.
"""
import json, os, shutil, subprocess, sys, tempfile, zipfile
from PIL import Image, ImageDraw, ImageFont

IMG = {".jpg", ".jpeg", ".heic", ".png"}
VID = {".mp4", ".mov", ".m4v"}
W = 360
EXIFTOOL = os.environ.get("EXIFTOOL", "exiftool")
MERRYLANDS = (-33.836, 150.989)  # Heartbeat Sydney campus


def meta(path):
    """Date taken and GPS (if any) via exiftool; distance in km from Merrylands."""
    try:
        r = json.loads(subprocess.run([EXIFTOOL, "-j", "-n", "-DateTimeOriginal", "-CreateDate",
                                       "-GPSLatitude", "-GPSLongitude", path], capture_output=True, text=True).stdout)[0]
    except Exception:
        return {}
    m = {"date": r.get("DateTimeOriginal") or r.get("CreateDate")}
    if isinstance(r.get("GPSLatitude"), (int, float)) and isinstance(r.get("GPSLongitude"), (int, float)):
        lat, lon = r["GPSLatitude"], r["GPSLongitude"]
        m.update(lat=lat, lon=lon, km_merrylands=round((((lat - MERRYLANDS[0]) * 111) ** 2 + ((lon - MERRYLANDS[1]) * 92) ** 2) ** 0.5, 1))
    return m

def members(media):
    """Yield (rel, path) for every file; for a zip, path is a temp copy deleted after use."""
    if zipfile.is_zipfile(media):
        tmp = tempfile.mkdtemp(prefix="cs_")
        with zipfile.ZipFile(media) as z:
            for info in sorted(z.infolist(), key=lambda i: i.filename):
                if info.is_dir():
                    continue
                out = os.path.join(tmp, "m" + os.path.splitext(info.filename)[1])
                with z.open(info) as src, open(out, "wb") as dst:
                    shutil.copyfileobj(src, dst)
                yield info.filename, out
                os.remove(out)
        shutil.rmtree(tmp, ignore_errors=True)
    else:
        for root, _, files in os.walk(media):
            for f in sorted(files):
                p = os.path.join(root, f)
                yield os.path.relpath(p, media), p


def thumbs(media, tdir):
    items = []
    for rel, p in members(media):
            ext = os.path.splitext(rel)[1].lower()
            key = rel.replace("/", "__")
            if ext in IMG:
                out = os.path.join(tdir, key + ".jpg")
                if not os.path.exists(out):
                    subprocess.run(["sips", "-s", "format", "jpeg", "-Z", str(W), p, "--out", out], capture_output=True)
                items.append({"rel": rel, "kind": "photo", "thumbs": [out], **meta(p)})
            elif ext in VID:
                try:
                    dur = float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", p], capture_output=True, text=True).stdout.strip())
                except ValueError:
                    dur = 0
                outs = []
                for frac in (0.1, 0.5, 0.9):
                    out = os.path.join(tdir, f"{key}.{int(frac*100)}.jpg")
                    if not os.path.exists(out):
                        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", str(dur * frac), "-i", p, "-frames:v", "1", "-vf", f"scale={W}:-2", out], capture_output=True)
                    outs.append(out)
                items.append({"rel": rel, "kind": "video", "dur": round(dur, 1), "thumbs": outs, **meta(p)})
    return items

def sheets(items, out_dir, per):
    font = ImageFont.load_default()
    cols, cell_h = 6, 300
    for n in range(0, len(items), per):
        chunk = items[n:n + per]
        rows = (len(chunk) + cols - 1) // cols
        sheet = Image.new("RGB", (cols * W, rows * cell_h), "white")
        d = ImageDraw.Draw(sheet)
        for i, it in enumerate(chunk):
            x, y = (i % cols) * W, (i // cols) * cell_h
            ths = [t for t in it["thumbs"] if os.path.exists(t)]
            if it["kind"] == "photo" and ths:
                im = Image.open(ths[0]); im.thumbnail((W - 6, cell_h - 22)); sheet.paste(im, (x + 3, y + 3))
            elif ths:  # video: stack the 3 frames small
                for j, t in enumerate(ths):
                    im = Image.open(t); im.thumbnail(((W - 6) // 3, cell_h - 22)); sheet.paste(im, (x + 3 + j * (W // 3), y + 40))
            near = " SYD" if it.get("km_merrylands") is not None and it["km_merrylands"] < 1.5 else ""
            label = f"#{n + i + 1} " + (it.get("date") or "")[:10] + near + " " + os.path.basename(it["rel"])[:24] + (f" VIDEO {it['dur']}s" if it["kind"] == "video" else "")
            d.rectangle([x, y + cell_h - 20, x + W, y + cell_h], fill="black")
            d.text((x + 4, y + cell_h - 17), label, fill="yellow" if it["kind"] == "video" else "white", font=font)
        sheet.save(os.path.join(out_dir, f"sheet_{n // per + 1:02d}.jpg"), quality=80)

if __name__ == "__main__":
    media, out = sys.argv[1], sys.argv[2]
    per = int(sys.argv[sys.argv.index("--per") + 1]) if "--per" in sys.argv else 30
    tdir = os.path.join(out, "thumbs"); os.makedirs(tdir, exist_ok=True)
    items = thumbs(media, tdir)
    for i, it in enumerate(items): it["n"] = i + 1
    json.dump(items, open(os.path.join(out, "index.json"), "w"), indent=1)
    sheets(items, out, per)
    print(len(items), "items")
