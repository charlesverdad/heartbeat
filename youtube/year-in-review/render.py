"""Render the year-in-review video from timeline.json.

Usage (heartbeat nix-shell): python render.py <timeline.json> <out.mp4> [--jobs 6] [--only 3,4] [--preview] [--debug-ids]

The timeline lists shots (title / photo / grid / video / stat / black). Each shot is rendered frame by frame
with PIL into its own mp4 segment (cached by a hash of the shot + global overlays), then the segments are
concatenated and muxed with an audio mix built in numpy: music pieces, Pastor Josh's voice-over lines, and the
real sound of video clips, with the music ducked under speech.
On-screen captions come from the voice-over word timings (assets/vo/vo_index.json).
"""
import hashlib, json, math, os, subprocess, sys
from multiprocessing import Pool

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

FPS, W, H, SR = 30, 1920, 1080, 48000
S = 1  # scale: 2 renders 3840x2160 (--4k); every pixel size below goes through px()


def px(v):
    return int(round(v * S))
TL = None  # timeline (global for workers)
ROOT = None


# ---------- helpers ----------
def font(name, size):
    return ImageFont.truetype(os.path.join(ROOT, "assets", "fonts", f"Satoshi-{name}.otf"), px(size))


def ease(x):
    x = min(1.0, max(0.0, x))
    return x * x * (3 - 2 * x)


def media(ref):
    d = os.path.join(ROOT, "assets", "media")
    for f in os.listdir(d):
        if f.startswith(ref + "."):
            return os.path.join(d, f)
    raise FileNotFoundError(ref)


def cover_box(iw, ih, w, h, det=None):
    """Crop box in source pixels that fills w x h, keeping every head in it when it can."""
    if not det:
        bw = min(iw, ih * w / h); bh = bw * h / w
        return (max(0.0, (iw - bw) / 2), max(0.0, (ih - bh) / 2), min(float(iw), (iw + bw) / 2), min(float(ih), (ih + bh) / 2)), True
    kp, aim = frame_of(iw, ih, det, w / h)
    return fit_box(iw, ih, 1.0, aim, kp, w / h)


def cover(im, w, h, det=None):
    """Scale+crop to fill w x h, framed on the people when detections are given."""
    box, _ = cover_box(im.width, im.height, w, h, det)
    return im.resize((w, h), Image.LANCZOS, box=box)


def load(ref):
    return ImageOps.exif_transpose(Image.open(media(ref))).convert("RGB")


FIX = {"i": "I", "god": "God", "jesus": "Jesus", "christ": "Christ", "god's": "God's", "his": "His", "he": "He",
       "christine": "Christine", "heartbeat": "Heartbeat", "sunday": "Sunday", "i'm": "I'm", "i've": "I've",
       "2026": "2026", "2027": "2027", "amen": "amen", "queensland": "Queensland", "sydney": "Sydney", "holy": "Holy", "spirit": "Spirit", "father": "Father", "son": "Son",
       "lord": "Lord"}


def casing(words):
    out = []
    for i, w in enumerate(words):
        w2 = FIX.get(w, w)
        if i == 0:
            w2 = w2[:1].upper() + w2[1:]
        out.append(w2)
    return out


def caption_chunks():
    """Global caption list: (start, end, text, tag-or-None, tag).
    Hand-corrected sermon-style cues in assets/vo/captions.json win; otherwise chunks of the Whisper words."""
    vi = json.load(open(os.path.join(ROOT, "assets", "vo", "vo_index.json")))
    cp = os.path.join(ROOT, "assets", "vo", "captions.json")
    cues = json.load(open(cp)) if os.path.exists(cp) else {}
    caps = []
    for v in TL.get("vo", []):
        if v["id"] in cues and not v.get("no_caption"):
            sk, un = v.get("skip", 0.0), v.get("until", 1e9)
            cl = [c for c in cues[v["id"]] if c[0] >= sk - 0.05 and c[0] < un]
            for k, (cs, ce, text) in enumerate(cl):
                s = v["at"] + cs
                nxt = v["at"] + cl[k + 1][0] if k + 1 < len(cl) else None
                e = v["at"] + min(ce + 0.6, un)  # hold a beat after the last word, but never into the next cue
                if nxt is not None:
                    e = min(max(e, s + 1.0), nxt) if nxt - (v["at"] + ce) < 0.8 else min(e, nxt)
                caps.append((s, e, text, v.get("tag") if k == 0 else None, v.get("tag")))
            continue
        info = vi.get(v["id"])
        if not info or v.get("no_caption"):
            continue
        sk, un = v.get("skip", 0.0), v.get("until", 1e9)  # play only [skip, until) of the clip
        ws = [w for w in info["words"] if w[1] >= sk - 0.05 and w[1] < un]
        if not ws:
            continue
        toks = casing([w[0] for w in ws])
        chunks, cur = [], []
        for i, w in enumerate(ws):
            cur.append(i)
            text = " ".join(toks[j] for j in cur)
            if len(text) > 34 or i == len(ws) - 1:
                chunks.append(cur); cur = []
        for k, ch in enumerate(chunks):
            s = v["at"] + ws[ch[0]][1]
            e = v["at"] + (ws[chunks[k + 1][0]][1] if k + 1 < len(chunks) else min(ws[ch[-1]][2] + 0.5, un))
            caps.append((s, e, " ".join(toks[j] for j in ch), v.get("tag") if k == 0 else None, v.get("tag")))
    # sound-on video shots carry their own captions: "caps": [[start, end, text], ...] relative to the shot
    t = 0.0
    for sh in TL["shots"]:
        for cs, ce, text in sh.get("caps", []):
            caps.append((t + cs, t + min(ce, sh["dur"]), text, sh.get("tag"), sh.get("tag")))
        t += sh["dur"]
    return one_line(sorted(caps, key=lambda c: c[0]))


def split_line(text, n):
    """Balanced pieces of at most n characters, breaking after punctuation when near the middle."""
    if len(text) <= n or " " not in text:
        return [text]
    words = text.split(" ")
    best, bscore = None, 1e9
    for i in range(1, len(words)):
        a, b = " ".join(words[:i]), " ".join(words[i:])
        score = abs(len(a) - len(b)) - (8 if a[-1] in ",.;:?!…" else 0)
        if score < bscore:
            best, bscore = (a, b), score
    return split_line(best[0], n) + split_line(best[1], n)


def one_line(caps, n=None):
    """Never two lines (a second line runs into the month ribbon): a cue longer than one line becomes
    consecutive single-line cues, its time shared by length."""
    n = n or CAP_LINE
    out = []
    for s, e, text, tag, tag_any in caps:
        parts = split_line(text, n)
        tot = sum(len(p) for p in parts); t = s
        for j, ptxt in enumerate(parts):
            pe = e if j == len(parts) - 1 else t + (e - s) * len(ptxt) / tot
            out.append((t, pe, ptxt, tag if j == 0 else None, tag_any)); t = pe
    return out


TAG_HOLD = 3.2


def speaker_tags(caps):
    """(start, end, tag): each speaker tag shown once, from the first line of its voice-over, for TAG_HOLD s."""
    out = []
    for s, e, text, tag, tag_any in caps:
        if tag:
            if out and out[-1][2] == tag and s < out[-1][1] + 1.0:  # same voice continuing: don't flash it again
                continue
            out.append((s, s + TAG_HOLD, tag))
    return out


def shot_times():
    t, out = 0.0, []
    for s in TL["shots"]:
        out.append(t); t += s["dur"]
    return out, t


# ---------- overlays ----------
_text_cache = {}


def text_layer(text, size, weight="Bold", fill=(255, 255, 255), shadow=True, tracking=0):
    key = (text, size, weight, fill, shadow, tracking)
    if key in _text_cache:
        return _text_cache[key]
    f = font(weight, size)
    tracking = px(tracking)
    if tracking:  # no tracking after the last letter, so tracked text centres on its ink
        widths = [f.getlength(c) + tracking for c in text]
        tw = int(sum(widths) - tracking) + 4
    else:
        tw = int(f.getlength(text)) + 4
    asc, desc = f.getmetrics()
    pad = px(30)
    layer = Image.new("RGBA", (tw + pad * 2, asc + desc + pad * 2), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    def draw(dd, col):
        if tracking:
            x = pad
            for c in text:
                dd.text((x, pad), c, font=f, fill=col); x += f.getlength(c) + tracking
        else:
            dd.text((pad, pad), text, font=f, fill=col)
    if shadow:
        sh = Image.new("RGBA", layer.size, (0, 0, 0, 0))
        draw(ImageDraw.Draw(sh), (0, 0, 0, 190))
        sh = sh.filter(ImageFilter.GaussianBlur(px(10)))
        layer = Image.alpha_composite(layer, sh)
        d = ImageDraw.Draw(layer)
    draw(d, fill + (255,))
    if tracking:  # trim to the ink (+ shadow room) so centring is by what you see, not the font box
        bb = layer.getchannel("A").point(lambda v: 255 if v > 40 else 0).getbbox()
        if bb:
            layer = layer.crop((max(0, bb[0] - px(24)), max(0, bb[1] - px(24)), min(layer.width, bb[2] + px(24)), min(layer.height, bb[3] + px(24))))
    _text_cache[key] = layer
    return layer


def paste_center(frame, layer, cx, cy, alpha=1.0, dy=0):
    if alpha <= 0:
        return
    if alpha < 1:
        layer = layer.copy(); layer.putalpha(layer.getchannel("A").point(lambda a: int(a * alpha)))
    frame.alpha_composite(layer, (int(cx - layer.width / 2), int(cy - layer.height / 2 + dy)))


MONTHS = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split()


def overlays(frame, t, shot, local_t):
    """Captions, speaker tag, chapter tag and month ribbon on an RGBA frame."""
    # month ribbon
    m = shot.get("month")
    if m:
        mi = MONTHS.index(m[:3].upper())
        y = H - px(34)
        d = ImageDraw.Draw(frame)
        d.line([(px(80), y), (W - px(80), y)], fill=(255, 255, 255, 70), width=px(2))
        x = px(80) + (W - px(160)) * (mi + 0.5) / 12
        d.line([(px(80), y), (x, y)], fill=(255, 255, 255, 220), width=px(3))
        d.ellipse([x - px(6), y - px(6), x + px(6), y + px(6)], fill=(255, 255, 255, 255))
        lay = text_layer(f"{MONTHS[mi]} 2026", 26, "Bold", tracking=4)
        frame.alpha_composite(lay, (int(min(max(x - lay.width / 2, px(40)), W - lay.width - px(40))), y - px(58 + 30 - 20)))
    # chapter tag (first 3 s of a shot that starts a chapter)
    if shot.get("chapter"):
        a = ease(local_t / 0.5) * (1 - ease((local_t - 2.6) / 0.5))
        lay = text_layer(shot["chapter"].upper(), 34, "Black", tracking=6)
        frame.alpha_composite(_fade(lay, a), (px(80 - 30), px(70 - 30)))
        if shot.get("chapter_sub"):
            lay2 = text_layer(shot["chapter_sub"], 30, "Medium")
            frame.alpha_composite(_fade(lay2, a), (px(80 - 30), px(118 - 30)))
    # a soft dark gradient under the captions, held across a whole voice-over run (no flicker between lines)
    for s0, e0 in CAP_RUNS:
        if s0 - 0.4 <= t < e0 + 0.4:
            a = ease((t - s0 + 0.4) / 0.4) * (1 - ease((t - e0) / 0.4))
            frame.alpha_composite(_fade(_capband(), a), (0, H - _capband().height))
            break
    # captions in the sermon-subtitle house style: white, black outline + soft drop shadow, no box, low in frame
    base = H - px(104 if m else 62)  # sit above the month ribbon and its label when one is on screen
    for s, e, text, tag, tag_any in CAPS:
        if s - 0.05 <= t < e:
            a = ease((t - s) / 0.08) * (1 - ease((t - e + 0.08) / 0.08))
            lay = caption_layer(text)
            frame.alpha_composite(_fade(lay, a), (int(W / 2 - lay.width / 2), int(base - lay.height + CAP_PAD)))
            break
    # speaker tag: once when a voice starts, held a few seconds, then faded; not tied to each caption line
    for s, e, tag in TAGS:
        if s <= t < e:
            a = ease((t - s) / 0.3) * (1 - ease((t - e + 0.6) / 0.6))
            lay2 = text_layer(tag.upper(), 22, "Bold", fill=(255, 214, 120), tracking=4)
            paste_center(frame, lay2, W / 2, base - caption_layer("Ag").height + 2 * CAP_PAD - px(26), a * 0.9)
            break


CAP_PAD, CAP_SIZE, CAP_LINE = 20, 42, 84  # v37: wider line, sentences stay whole  # quieter, sermon-subtitle size
_cap_cache = {}


def wrap2(text, n=CAP_LINE):
    """One line if it fits, else two lines balanced around the middle, breaking after punctuation if near."""
    if len(text) <= n:
        return [text]
    words = text.split(" ")
    best, bscore = None, 1e9
    for i in range(1, len(words)):
        a, b = " ".join(words[:i]), " ".join(words[i:])
        score = abs(len(a) - len(b)) - (6 if a[-1] in ",.;:?!…" else 0) + (100 if max(len(a), len(b)) > n + 8 else 0)
        if score < bscore:
            best, bscore = [a, b], score
    return best


def caption_layer(text):
    if text in _cap_cache:
        return _cap_cache[text]
    f = font("Medium", CAP_SIZE)
    lines = wrap2(text)
    asc, desc = f.getmetrics(); lh = int((asc + desc) * 1.08)
    tw = int(max(f.getlength(l) for l in lines)) + 2 * CAP_PAD
    th = lh * len(lines) + 2 * CAP_PAD
    def draw(col, stroke, sfill):
        im = Image.new("RGBA", (tw, th), (0, 0, 0, 0)); d = ImageDraw.Draw(im)
        for k, l in enumerate(lines):
            x = (tw - f.getlength(l)) / 2
            d.text((x, CAP_PAD + k * lh), l, font=f, fill=col, stroke_width=stroke, stroke_fill=sfill)
        return im
    shadow = draw((0, 0, 0, 120), px(3), (0, 0, 0, 120)).filter(ImageFilter.GaussianBlur(px(4)))
    layer = Image.new("RGBA", (tw, th), (0, 0, 0, 0))
    layer.alpha_composite(shadow, (px(2), px(2)))
    layer.alpha_composite(draw((255, 255, 255, 235), px(2), (0, 0, 0, 200)))
    _cap_cache[text] = layer
    return layer


_BAND = []
_CAPBAND = []


def _capband():
    """Bottom 22% of the frame, clear at the top to ~45% black at the bottom edge."""
    if not _CAPBAND:
        h = int(H * 0.22)
        a = (np.linspace(0, 1, h) ** 1.4 * 115).astype(np.uint8)
        b = Image.new("RGBA", (W, h), (0, 0, 0, 255)); b.putalpha(Image.fromarray(np.repeat(a[:, None], W, axis=1), "L"))
        _CAPBAND.append(b)
    return _CAPBAND[0]


def cap_runs(caps, gap=1.2):
    runs = []
    for s, e, *_ in caps:
        if runs and s - runs[-1][1] < gap:
            runs[-1][1] = max(runs[-1][1], e)
        else:
            runs.append([s, e])
    return runs


def _band():
    if not _BAND:
        a = (np.linspace(0, 1, 420) ** 1.6 * 150).astype(np.uint8)
        alpha = Image.fromarray(np.repeat(a[:, None], W, axis=1), "L")
        b = Image.new("RGBA", (W, 420), (0, 0, 0, 255)); b.putalpha(alpha); _BAND.append(b)
    return _BAND[0]


def _fade(layer, a):
    if a >= 1:
        return layer
    l2 = layer.copy(); l2.putalpha(l2.getchannel("A").point(lambda v: int(v * max(0, a)))); return l2


# ---------- shot renderers (yield RGB PIL frames) ----------
def r_black(s, n):
    im = Image.new("RGB", (W, H), (0, 0, 0))
    for _ in range(n):
        yield im


def r_title(s, n):
    bg = Image.new("RGB", (W, H), (8, 8, 10))
    if s.get("bg"):
        bg = cover(load(s["bg"]), W, H).filter(ImageFilter.GaussianBlur(px(14)))
        bg = Image.blend(bg, Image.new("RGB", (W, H), (0, 0, 0)), 0.55)
    big = text_layer(s["text"], s.get("size", 150), "Black", tracking=s.get("tracking", 18))
    sub = text_layer(s["sub"], s.get("sub_size", 44), "Medium", fill=(235, 225, 205), tracking=2) if s.get("sub") else None
    # stack title and subtitle as one block centred on the frame, a fixed gap between their ink
    gap = px(s.get("gap", 34) - 48)  # both layers carry 24 px of shadow room top and bottom
    hb, hs = big.height, (sub.height if sub else 0)
    top = (H - (hb + (gap + hs if sub else 0))) / 2
    cy_big, cy_sub = top + hb / 2, top + hb + gap + hs / 2
    for i in range(n):
        lt = i / FPS
        f = bg.convert("RGBA")
        a = ease((lt - 0.2) / 0.8)
        out = 1 - ease((lt - (s["dur"] - 0.6)) / 0.6) if s.get("fade_out_text", True) else 1
        paste_center(f, big, W / 2, cy_big, a * out, dy=(1 - a) * px(30))
        if sub:
            a2 = ease((lt - 0.8) / 0.8)
            paste_center(f, sub, W / 2, cy_sub, a2 * out, dy=(1 - a2) * px(20))
        yield f


def focus_of(det, snug=False):
    """(cx, cy, keep) in normalised coords from Vision detections: the middle of the group, and the box that
    must stay in frame. keep is the union of the heads (face boxes grown for hair and chin), ignoring faces much
    smaller than the main ones (background strangers); without faces, the top of each person; else saliency."""
    if not det:
        return 0.5, 0.45, None
    faces = [f for f in det.get("faces", []) if f[2] * f[3] > 0.0004]
    if faces:
        big = max(f[3] for f in faces)
        faces = [f for f in faces if f[3] >= big * 0.45]
        mx, mt, mb = (0.05, 0.3, 1.0) if snug else (0.3, 0.6, 1.25)  # snug: just the face and a little hair
        boxes = [(f[0] - f[2] * mx, f[1] - f[3] * mt, f[0] + f[2] * (1 + mx), f[1] + f[3] * mb) for f in faces]
    elif det.get("people"):
        boxes = [(b[0], b[1] - 0.01, b[0] + b[2], b[1] + b[3] * 0.35) for b in det["people"]]
    elif det.get("salient"):
        boxes = [(b[0], b[1], b[0] + b[2], b[1] + b[3]) for b in det["salient"]]
    else:
        return 0.5, 0.45, None
    x0 = max(0.0, min(b[0] for b in boxes)); y0 = max(0.0, min(b[1] for b in boxes))
    x1 = min(1.0, max(b[2] for b in boxes)); y1 = min(1.0, max(b[3] for b in boxes))
    return (x0 + x1) / 2, (y0 + y1) / 2, (x0, y0, x1, y1)


def fit_box(iw, ih, z, want, keep, ar):
    """Crop box (x0,y0,x1,y1) of aspect ar at zoom z (1 = largest that fits), centred as near `want` (pixels) as
    it can be while the keep box (pixels) stays inside. Returns (box, ok); ok is False when keep can't fit."""
    bw = iw / z; bh = bw / ar
    if bh > ih / z:
        bh = ih / z; bw = bh * ar
    ok = True
    def axis(c, k0, k1, size, full):
        nonlocal ok
        if k0 is not None:
            lo, hi = k1 - size / 2, k0 + size / 2
            if lo <= hi:
                c = min(max(c, lo), hi)
            else:  # too tall/wide to keep whole: keep its top/middle, report it
                ok = False; c = (k0 + size / 2) if full == ih else (k0 + k1) / 2
        return min(max(c, size / 2), full - size / 2)
    k = keep or (None, None, None, None)
    x = axis(want[0], k[0], k[2], bw, iw); y = axis(want[1], k[1], k[3], bh, ih)
    return (max(0.0, x - bw / 2), max(0.0, y - bh / 2), min(float(iw), x + bw / 2), min(float(ih), y + bh / 2)), ok


def frame_of(iw, ih, det, ar, snug=False):
    """Keep box in pixels with a little air around the heads, and where to aim: the group's middle,
    heads a touch above centre."""
    cx, cy, keep = focus_of(det, snug)
    if not keep:
        return None, (iw / 2, ih * 0.45)
    kx0, ky0, kx1, ky1 = keep[0] * iw, keep[1] * ih, keep[2] * iw, keep[3] * ih
    m = 0.02 * ih
    kp = (max(0, kx0 - m), max(0, ky0 - m), min(iw, kx1 + m), min(ih, ky1 + m))
    return kp, (cx * iw, cy * ih + 0.08 * ih)


def _kb_box(iw, ih, move, p, det=None, info=None, aim=None, zmax=None):
    """Crop box (x0,y0,x1,y1) in a W:H aspect for progress p in [0,1].
    A slow push toward the group ("in") or a pull back from it ("out"); every head stays in frame, and a
    centred group gets a straight push, not a drift to one side."""
    kp, aim0 = frame_of(iw, ih, det, W / H)
    aim = (aim[0] * iw, aim[1] * ih) if aim else aim0  # a shot's own "aim" wins where detection missed people
    wide, ok = fit_box(iw, ih, 1.0, (iw / 2, ih / 2) if not kp else ((iw / 2 + aim[0]) / 2, (ih / 2 + aim[1]) / 2), kp, W / H)
    # always some push: full head room first, then just the faces, then a small push on the group's middle
    # (a big group that fills the frame would otherwise sit still)
    kps = frame_of(iw, ih, det, W / H, snug=True)[0] if kp else None
    tight = None
    for keep_box in (kp, kps):
        for z in [z for z in (1.10, 1.07, 1.05) if z <= (zmax or 1.10)] or [zmax]:
            t, tok = fit_box(iw, ih, z, aim, keep_box, W / H)
            if tok or not keep_box:
                tight = t; break
        if tight:
            break
    if tight is None:
        tight, _ = fit_box(iw, ih, min(zmax or 1.05, 1.05), aim, None, W / H)
    if info is not None:
        info["ok"] = ok
    a, b = (wide, tight) if move != "out" else (tight, wide)
    return tuple(a[k] + (b[k] - a[k]) * p for k in range(4))


def crowd(det):
    """A group shot (3+ faces, or only small faces) reads better cropped to landscape around the faces
    than shown whole on a blurred background, where the faces end up tiny."""
    if not det:
        return False
    faces = [f for f in det.get("faces", []) if f[2] * f[3] > 0.0004]
    people = det.get("people", [])
    return len(faces) >= 3 or len(people) >= 3 or (len(faces) >= 2 and max(f[3] for f in faces) < 0.08)


def r_photo(s, n):
    im = load(s["ref"])
    det = s.get("det")
    if s.get("frame"):  # [cx, cy, zoom]: hand-set 16:9 crop (zoom 1 = the widest one), then a plain centred push
        cx, cy, z = s["frame"]
        bw = min(im.width, im.height * W / H) / z; bh = bw * H / W
        x0 = min(max(0.0, cx * im.width - bw / 2), im.width - bw)
        y0 = min(max(0.0, cy * im.height - bh / 2), im.height - bh)
        im = im.crop((round(x0), round(y0), round(x0 + bw), round(y0 + bh)))
        det = None
    portrait = s.get("fit") == "pad" or (not s.get("frame") and im.width / im.height < 1.25 and not crowd(det))
    if not portrait and s.get("fit") != "cover" and not s.get("frame"):  # heads that a landscape crop would cut: show the whole photo
        info = {}; _kb_box(im.width, im.height, "in", 0, det, info)
        portrait = not info["ok"]
    if portrait:
        bg = cover(im, W, H).filter(ImageFilter.GaussianBlur(px(40)))
        bg = Image.blend(bg, Image.new("RGB", (W, H), (0, 0, 0)), 0.35)
        fh = H - px(120)
        fg = im.resize((round(im.width * fh / im.height), fh), Image.LANCZOS)
        e = px(40)
        shadow = Image.new("RGBA", (fg.width + 2 * e, fg.height + 2 * e), (0, 0, 0, 0))
        ImageDraw.Draw(shadow).rectangle([e, e, e + fg.width, e + fg.height], fill=(0, 0, 0, 150))
        shadow = shadow.filter(ImageFilter.GaussianBlur(px(18)))
        for i in range(n):
            p = i / max(1, n - 1)
            z = 1.0 + 0.05 * p
            f = bg.copy()
            g = fg.resize((round(fg.width * z), round(fg.height * z)), Image.BILINEAR)
            x, y = (W - g.width) // 2, (H - g.height) // 2
            sr = shadow.resize((g.width + 2 * e, g.height + 2 * e))
            f.paste(sr, (x - e, y - px(30)), sr)
            f.paste(g, (x, y))
            yield f
    else:
        src = im if im.width >= px(2200) else im.resize((px(2400), round(im.height * px(2400) / im.width)), Image.LANCZOS)
        for i in range(n):
            p = ease(i / max(1, n - 1)) * 0.6 + (i / max(1, n - 1)) * 0.4
            yield src.resize((W, H), Image.BILINEAR, box=_kb_box(src.width, src.height, s.get("move", "in"), p, det,
                                                                   aim=s.get("aim"), zmax=s.get("zoom")))


def grid_tile(im, w, h, det, pad=False, frame=None):
    """A grid cell: cropped to fill when every head fits, else the whole photo on a blurred fill.
    frame = [cx, cy, zoom] (normalised centre, zoom >= 1 over the fill crop) sets the crop by hand."""
    if frame:
        cx, cy, z = frame
        bw = min(im.width, im.height * w / h) / z; bh = bw * h / w
        x0 = min(max(0.0, cx * im.width - bw / 2), im.width - bw)
        y0 = min(max(0.0, cy * im.height - bh / 2), im.height - bh)
        return im.resize((w, h), Image.LANCZOS, box=(x0, y0, x0 + bw, y0 + bh))
    box, ok = cover_box(im.width, im.height, w, h, det)
    if ok and not pad:
        return im.resize((w, h), Image.LANCZOS, box=box)
    bg = cover(im, w, h).filter(ImageFilter.GaussianBlur(px(24)))
    bg = Image.blend(bg, Image.new("RGB", (w, h), (0, 0, 0)), 0.35)
    r = min(w / im.width, h / im.height)
    fg = im.resize((round(im.width * r), round(im.height * r)), Image.LANCZOS)
    bg.paste(fg, ((w - fg.width) // 2, (h - fg.height) // 2))
    return bg


def r_grid(s, n):
    refs = s["refs"]
    cols = s.get("cols", 3 if len(refs) > 4 else 2)
    rows = math.ceil(len(refs) / cols)
    gap = px(14)
    tw, th = (W - gap * (cols + 1)) // cols, (H - gap * (rows + 1)) // rows
    dets = s.get("dets") or [None] * len(refs)
    frames = s.get("frame", {})
    tiles = [grid_tile(load(r), tw, th, d, r in s.get("pad", []), frames.get(r)) for r, d in zip(refs, dets)]
    stagger = s.get("stagger", 0.12)
    bg = Image.new("RGB", (W, H), (12, 12, 14))
    for i in range(n):
        lt = i / FPS
        f = bg.copy().convert("RGBA")
        for k, tile in enumerate(tiles):
            a = ease((lt - k * stagger) / 0.35)
            if a <= 0:
                continue
            z = 0.9 + 0.1 * a + 0.03 * (lt / s["dur"])
            t2 = tile.resize((round(tw * z), round(th * z)), Image.BILINEAR)
            x = gap + (k % cols) * (tw + gap) + (tw - t2.width) // 2
            y = gap + (k // cols) * (th + gap) + (th - t2.height) // 2
            t2 = t2.convert("RGBA"); t2.putalpha(int(255 * a))
            f.alpha_composite(t2, (x, y))
        yield f


def r_video(s, n):
    path = media(s["ref"])
    vf = (f"split[a][b];[a]scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},boxblur={px(30)}:3,"
          f"eq=brightness=-0.12[bg];[b]scale=-2:{H}:force_original_aspect_ratio=decrease[fg];"
          f"[bg][fg]overlay=(W-w)/2:(H-h)/2,fps={FPS}") if s.get("fit") == "pad" else \
         f"scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},fps={FPS}"
    if s.get("crop"):  # [x, y, w, h] normalised: punch in on a wide stream shot
        x, y, w, h = s["crop"]
        vf = f"crop=iw*{w}:ih*{h}:iw*{x}:ih*{y}," + vf
    p = subprocess.Popen(["ffmpeg", "-v", "error", "-ss", str(s.get("in", 0)), "-i", path, "-t", str(s["dur"]),
                          "-filter_complex", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], stdout=subprocess.PIPE)
    last = None
    for i in range(n):
        buf = p.stdout.read(W * H * 3)
        if len(buf) == W * H * 3:
            last = Image.frombuffer("RGB", (W, H), buf)
        yield last if last is not None else Image.new("RGB", (W, H))
    p.stdout.close(); p.wait()


def r_vsplit(s, n):
    """Two or three clips side by side (portrait phone videos fill a 16:9 frame this way). Silent."""
    refs, ins = s["refs"], s.get("ins", [0] * len(s["refs"]))
    k, gap = len(refs), px(12)
    tw = (W - gap * (k - 1)) // k
    args, chains = [], []
    for j, (r, t0) in enumerate(zip(refs, ins)):
        args += ["-ss", str(t0), "-t", str(s["dur"] + 0.5), "-i", media(r)]
        pad = f",pad={tw + gap}:{H}:0:0:color=0x0c0c0e" if j < k - 1 else ""
        chains.append(f"[{j}:v]scale={tw}:{H}:force_original_aspect_ratio=increase,crop={tw}:{H},setsar=1,"
                      f"fps={FPS},tpad=stop_mode=clone:stop_duration=5{pad}[v{j}]")
    fc = ";".join(chains) + ";" + "".join(f"[v{j}]" for j in range(k)) + f"hstack=inputs={k},pad={W}:{H}:0:0:color=0x0c0c0e"
    p = subprocess.Popen(["ffmpeg", "-v", "error", *args, "-filter_complex", fc, "-frames:v", str(n),
                          "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], stdout=subprocess.PIPE)
    last = None
    for i in range(n):
        buf = p.stdout.read(W * H * 3)
        if len(buf) == W * H * 3:
            last = Image.frombuffer("RGB", (W, H), buf)
        yield last if last is not None else Image.new("RGB", (W, H))
    p.stdout.close(); p.wait()


def r_stat(s, n):
    bg = Image.new("RGB", (W, H), (10, 10, 12))
    if s.get("bg"):
        bg = cover(load(s["bg"]), W, H).filter(ImageFilter.GaussianBlur(px(18)))
        bg = Image.blend(bg, Image.new("RGB", (W, H), (0, 0, 0)), 0.6)
    items = s["items"]
    cols = len(items)
    for i in range(n):
        lt = i / FPS
        f = bg.convert("RGBA")
        for k, (num, label) in enumerate(items):
            a = ease((lt - 0.25 * k) / 0.5)
            cx = W * (k + 0.5) / cols
            try:
                target = int(num); shown = str(round(target * ease((lt - 0.25 * k) / 1.4)))
            except ValueError:
                shown = num
            paste_center(f, text_layer(shown, 150, "Black"), cx, H / 2 - px(40), a, dy=(1 - a) * px(30))
            paste_center(f, text_layer(label.upper(), 30, "Bold", fill=(255, 214, 120), tracking=5), cx, H / 2 + px(70), a)
        yield f


RENDER = {"vsplit": r_vsplit, "black": r_black, "title": r_title, "photo": r_photo, "grid": r_grid, "video": r_video, "stat": r_stat}


DEBUG_IDS = os.environ.get("YIR_DEBUG_IDS") == "1"
STYLE_VERSION = 9  # bump when drawing code changes (titles, captions, labels) so cached segments re-render


def debug_ids(rgb, s, i):
    """Burn the shot number and each media ref (clip in-point too) onto the frame, for review notes."""
    d = ImageDraw.Draw(rgb)
    def tag(x, y, text):
        lay = text_layer(text, 26, "Bold", fill=(255, 255, 0))
        d.rectangle([x, y, x + lay.width + 4, y + lay.height + 4], fill=(0, 0, 0))
        rgb.paste(lay, (x + 2, y + 2), lay)
    k = s["kind"]
    if k == "grid":
        refs = s["refs"]; cols = s.get("cols", 3 if len(refs) > 4 else 2); rows = math.ceil(len(refs) / cols)
        gap = 14; tw, th = (W - gap * (cols + 1)) // cols, (H - gap * (rows + 1)) // rows
        for j, r in enumerate(refs):
            tag(gap + (j % cols) * (tw + gap) + 8, gap + (j // cols) * (th + gap) + 8, r)
    elif k == "vsplit":
        n = len(s["refs"])
        for j, (r, t) in enumerate(zip(s["refs"], s.get("ins", [0] * n))):
            tag(int(W * j / n) + 8, 8, f"{r}@{t:g}")
    elif s.get("ref"):
        tag(8, 8, s["ref"] + (f"@{s['in']:g}" if "in" in s else ""))
    tag(W - 110, 8, f"#{i}")
    return rgb


def render_shot(i):
    s = TL["shots"][i]
    t0 = STARTS[i]
    n = round(s["dur"] * FPS)
    key = hashlib.md5(json.dumps([STYLE_VERSION, S, s, t0, [c for c in CAPS if c[1] > t0 and c[0] < t0 + s["dur"]], [g for g in TAGS if g[1] > t0 and g[0] < t0 + s["dur"]]],
                                 sort_keys=True, default=str).encode()).hexdigest()[:12]
    seg = os.path.join(ROOT, "build", seg_dir(), f"{i:03d}_{key}.mp4")
    if os.path.exists(seg):
        return seg
    tmp = seg + ".tmp.mp4"
    enc = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}",
                            "-r", str(FPS), "-i", "-", "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
                            "-pix_fmt", "yuv420p", "-r", str(FPS), tmp], stdin=subprocess.PIPE)
    fi, fo = s.get("fade_in", 0), s.get("fade_out", 0)
    xf, prev_rgb = s.get("xfade", 0), None
    if xf and i > 0:  # dissolve in from the previous shot's last frame (its captions included)
        p = TL["shots"][i - 1]
        npv = round(p["dur"] * FPS)
        for last in RENDER[p["kind"]](p, npv):
            pass
        last = last.convert("RGBA") if last.mode != "RGBA" else last
        overlays(last, STARTS[i - 1] + (npv - 1) / FPS, p, (npv - 1) / FPS)
        prev_rgb = last.convert("RGB")
    for k, fr in enumerate(RENDER[s["kind"]](s, n)):
        lt = k / FPS
        fr = fr.convert("RGBA") if fr.mode != "RGBA" else fr
        overlays(fr, t0 + lt, s, lt)
        rgb = fr.convert("RGB")
        g = 1.0
        if fi and lt < fi:
            g = ease(lt / fi)
        if fo and lt > s["dur"] - fo:
            g = min(g, ease((s["dur"] - lt) / fo))
        if g < 1:
            rgb = Image.blend(Image.new("RGB", (W, H)), rgb, g)
        if prev_rgb is not None and lt < xf:
            rgb = Image.blend(prev_rgb, rgb, ease(lt / xf))
        if DEBUG_IDS:
            rgb = debug_ids(rgb, s, i)
        enc.stdin.write(rgb.tobytes())
    enc.stdin.close(); enc.wait()
    os.replace(tmp, seg)
    return seg


# ---------- audio ----------
def decode(path, start=0.0, dur=None):
    cmd = ["ffmpeg", "-v", "error", "-ss", str(start), "-i", path]
    if dur:
        cmd += ["-t", str(dur)]
    cmd += ["-f", "f32le", "-ac", "2", "-ar", str(SR), "-"]
    return np.frombuffer(subprocess.run(cmd, capture_output=True).stdout, np.float32).reshape(-1, 2).copy()


def fade(a, fi, fo):
    n = len(a)
    if fi:
        k = min(n, int(fi * SR)); a[:k] *= np.linspace(0, 1, k)[:, None]
    if fo:
        k = min(n, int(fo * SR)); a[n - k:] *= np.linspace(1, 0, k)[:, None]
    return a


def place(bus, a, at):
    i = int(at * SR)
    if i >= len(bus):
        return
    a = a[: len(bus) - i]
    bus[i:i + len(a)] += a


def mix(total, out_wav):
    n = int(total * SR) + SR
    music, speech = np.zeros((n, 2), np.float32), np.zeros((n, 2), np.float32)
    for m in TL.get("music", []):
        a = decode(os.path.join(ROOT, "assets", "music", m["file"]), m["src_in"], m["src_out"] - m["src_in"])
        a = fade(a, m.get("fade_in", 0), m.get("fade_out", 0)) * 10 ** (m.get("gain", 0) / 20)
        place(music, a, m["at"])
    vi = json.load(open(os.path.join(ROOT, "assets", "vo", "vo_index.json")))
    for v in TL.get("vo", []):
        sk = v.get("skip", 0.0)
        a = decode(os.path.join(ROOT, "assets", "vo", v["id"] + ".wav"), sk, (v["until"] - sk) if "until" in v else None)
        place(speech, fade(a, 0.03, 0.15) * 10 ** (v.get("gain", 0) / 20), v["at"] + sk)
    for i, s in enumerate(TL["shots"]):
        if s["kind"] == "video" and s.get("audio", 0) > 0:
            a = decode(media(s["ref"]), s.get("in", 0), s["dur"])
            a = fade(a, 0.25, 0.4) * s["audio"]
            place(speech, a, STARTS[i])
    # duck music under speech (envelope follower, 10 ms hop)
    hop = SR // 100
    env = np.sqrt(np.mean(speech[: len(speech) // hop * hop].reshape(-1, hop, 2) ** 2, axis=(1, 2)))
    active = (env > 0.01).astype(np.float32)
    # look-ahead: the timeline knows where speech is, so duck from 0.4 s before each voice clip / sound-on video
    # and hold through pauses inside it (a reactive duck let the music swallow a first word or a word after a pause)
    spans = []
    for v in TL.get("vo", []):
        d = vi.get(v["id"], {}).get("dur", 0.0)
        sk = v.get("skip", 0.0); un = min(v.get("until", d), d)
        spans.append((v["at"] + sk, v["at"] + un))
    for i, s in enumerate(TL["shots"]):
        if s["kind"] == "video" and s.get("audio", 0) > 0:
            spans.append((STARTS[i], STARTS[i] + s["dur"]))
    for a0, a1 in spans:
        active[max(0, int((a0 - 0.4) * 100)): int((a1 + 0.1) * 100)] = 1.0
    # hold + smooth: attack 150 ms, release 600 ms
    sm = np.zeros_like(active); g = 0.0
    for k, x in enumerate(active):
        g = g + (x - g) * (0.12 if x > g else 0.017); sm[k] = g
    duck = 10 ** (TL.get("duck_db", -12) * sm / 20)
    duck = np.repeat(duck, hop)[: len(music)]
    music[: len(duck)] *= duck[:, None]
    # optional music automation: [[t, dB], ...] piecewise linear over the timeline
    auto = TL.get("music_auto")
    if auto:
        ts = np.arange(len(music)) / SR
        g = np.interp(ts, [a[0] for a in auto], [a[1] for a in auto], left=auto[0][1], right=auto[-1][1])
        music *= (10 ** (g / 20)).astype(np.float32)[:, None]
    out = music + speech
    peak = np.max(np.abs(out)) or 1
    out = out / max(1.0, peak / 0.95)
    out[int(total * SR):] = 0
    raw = os.path.join(ROOT, "build", "mix_raw.f32")
    out[: int(total * SR)].astype(np.float32).tofile(raw)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ac", "2", "-ar", str(SR), "-i", raw,
                    "-af", "loudnorm=I=-14:TP=-1.0:LRA=11", "-ar", str(SR), out_wav], check=True)
    os.remove(raw)


def seg_dir():
    return ("seg_dbg" if DEBUG_IDS else "seg") + ("" if S == 1 else f"_x{S}")


def init(tl_path):
    global TL, ROOT, CAPS, STARTS, TAGS, CAP_RUNS, S, W, H, CAP_PAD
    S = int(os.environ.get("YIR_SCALE", "1"))
    W, H, CAP_PAD = 1920 * S, 1080 * S, 20 * S
    TL = json.load(open(tl_path))
    ROOT = os.path.dirname(os.path.abspath(tl_path)) if not TL.get("root") else TL["root"]
    STARTS, _ = shot_times()
    CAPS = caption_chunks()
    TAGS = speaker_tags(CAPS)
    CAP_RUNS = cap_runs(CAPS)


def main():
    tl_path, out = sys.argv[1], sys.argv[2]
    jobs = int(sys.argv[sys.argv.index("--jobs") + 1]) if "--jobs" in sys.argv else 6
    if "--debug-ids" in sys.argv:  # env so the worker processes see it too
        os.environ["YIR_DEBUG_IDS"] = "1"; globals()["DEBUG_IDS"] = True
    if "--4k" in sys.argv:  # 3840x2160, every size scaled (env so the workers see it too)
        os.environ["YIR_SCALE"] = "2"
    init(tl_path)
    _, total = shot_times()
    SEG = os.path.join(ROOT, "build", seg_dir())
    os.makedirs(SEG, exist_ok=True)
    idx = list(range(len(TL["shots"])))
    if "--only" in sys.argv:
        idx = [int(x) for x in sys.argv[sys.argv.index("--only") + 1].split(",")]
    print(f"{len(TL['shots'])} shots, {total:.1f}s", flush=True)
    with Pool(jobs, initializer=init, initargs=(tl_path,)) as pool:
        segs = pool.map(render_shot, idx)
    if "--only" in sys.argv:
        print("\n".join(segs)); return
    lst = os.path.join(ROOT, "build", "concat.txt")
    open(lst, "w").write("".join(f"file '{s}'\n" for s in segs))
    wav = os.path.join(ROOT, "build", "mix.wav")
    mix(total, wav)
    # concat the segments and mux the mix in one pass (no intermediate video file: 4K is big and disk is tight)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", lst, "-i", wav, "-map", "0:v", "-map", "1:a",
                    "-c:v", "copy", "-c:a", "aac", "-b:a", "256k", "-shortest", "-movflags", "+faststart", out], check=True)
    # drop segments no longer referenced by this timeline
    keep = set(os.path.basename(s) for s in segs)
    for f in os.listdir(SEG):
        if f not in keep:
            os.remove(os.path.join(SEG, f))
    print("wrote", out, f"{total:.1f}s", flush=True)


if __name__ == "__main__":
    main()
