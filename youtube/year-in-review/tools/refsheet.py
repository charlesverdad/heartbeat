"""Contact sheet from refs like C123 (churchmates), S45 (coc-shoot), G12 (gc-camp), R3 (recap).
Usage: python refsheet.py <sheets_dir> <out.jpg> REF [REF ...]"""
import json, os, sys
from PIL import Image, ImageDraw, ImageFont
SRC = {"C": "churchmates", "S": "coc-shoot", "G": "gc-camp", "R": "recap"}
W, H, COLS = 320, 260, 6
def main():
    d, out, refs = sys.argv[1], sys.argv[2], sys.argv[3:]
    idx = {k: {i["n"]: i for i in json.load(open(os.path.join(d, v, "index.json")))} for k, v in SRC.items()}
    rows = (len(refs) + COLS - 1) // COLS
    sheet = Image.new("RGB", (COLS * W, rows * H), "white"); dr = ImageDraw.Draw(sheet)
    for k, r in enumerate(refs):
        it = idx[r[0]][int(r[1:])]; x, y = (k % COLS) * W, (k // COLS) * H
        th = [t if os.path.isabs(t) else os.path.join(os.getcwd(), t) for t in it["thumbs"]]
        th = [t for t in th if os.path.exists(t)]
        if th:
            im = Image.open(th[len(th) // 2]); im.thumbnail((W - 4, H - 20)); sheet.paste(im, (x + 2, y + 2))
        lab = f"{r} {(it.get('date') or '')[5:10]}" + (f" V{it.get('dur')}s" if it["kind"] == "video" else "")
        dr.rectangle([x, y + H - 18, x + W, y + H], fill="black"); dr.text((x + 3, y + H - 16), lab, fill="yellow", font=ImageFont.load_default())
    sheet.save(out, quality=80)
if __name__ == "__main__":
    main()
