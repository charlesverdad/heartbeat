"""Extract only the referenced media from the source zips into assets/media/<REF>.<ext>.

Refs: C<n> churchmates, S<n> coc-shoot, G<n> gc-camp, R<n> recap, M<n> more church media, Q<n> the recap album re-downloaded 23 Dec (numbers = contact-sheet numbers),
X<key> Christine's normalised photos (~/work/rip-christine/work/img/<key>.jpg, copied as-is).
Photos are re-encoded to sRGB JPEG, max 2600 px, upright (EXIF rotation applied). Videos are copied.
Usage: python extract_media.py <timeline.json> <sheets_dir> <media_out>
"""
import json, os, shutil, subprocess, sys, zipfile
from PIL import Image, ImageOps

ZIPS = {"C": "Heartbeat Churchmates 2026 (Australia)-1-001.zip", "S": "Sunday Service Photoshoot (CoC)-1-001.zip",
        "G": "Gold Coast Camp 2026-1-001.zip", "R": "Heartbeat 2026 Recap-1-001.zip",
        "M": "more church media-1-001.zip", "Q": "Heartbeat 2026 Recap-1-001 (1).zip"}
SHEETS = {"C": "churchmates", "S": "coc-shoot", "G": "gc-camp", "R": "recap", "M": "more", "Q": "recap2"}
DL = os.path.expanduser("~/Downloads")
CHRISTINE = os.path.expanduser("~/work/rip-christine/work/img")


def refs_in(tl):
    out = set()
    for s in tl["shots"]:
        for k in ("ref", "bg"):
            if s.get(k):
                out.add(s[k])
        out.update(s.get("refs", []))
    return sorted(out)


def main():
    tl, sheets, out = json.load(open(sys.argv[1])), sys.argv[2], sys.argv[3]
    os.makedirs(out, exist_ok=True)
    idx = {k: {i["n"]: i for i in json.load(open(os.path.join(sheets, v, "index.json")))} for k, v in SHEETS.items()}
    zips = {}
    for r in refs_in(tl):
        if any(f.startswith(r + ".") for f in os.listdir(out)):
            continue
        if r[0] == "X":
            shutil.copy(os.path.join(CHRISTINE, r[1:] + ".jpg"), os.path.join(out, r + ".jpg")); continue
        it = idx[r[0]][int(r[1:])]
        z = zips.setdefault(r[0], zipfile.ZipFile(os.path.join(DL, ZIPS[r[0]])))
        ext = os.path.splitext(it["rel"])[1].lower()
        tmp = os.path.join(out, "_tmp" + ext)
        with z.open(it["rel"]) as src, open(tmp, "wb") as dst:
            shutil.copyfileobj(src, dst)
        if it["kind"] == "video":
            os.replace(tmp, os.path.join(out, r + ext))
        else:
            if ext == ".heic":
                subprocess.run(["sips", "-s", "format", "jpeg", tmp, "--out", tmp + ".jpg"], capture_output=True, check=True)
                os.remove(tmp); tmp = tmp + ".jpg"
            im = ImageOps.exif_transpose(Image.open(tmp)).convert("RGB")
            im.thumbnail((2600, 2600), Image.LANCZOS)
            im.save(os.path.join(out, r + ".jpg"), quality=92)
            os.remove(tmp)
        print("extracted", r, it["rel"][-40:], flush=True)


if __name__ == "__main__":
    main()
