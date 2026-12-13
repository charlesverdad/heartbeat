#!/usr/bin/env python3
"""Render a bilingual cues JSON to ASS, and optionally burn it into the video.

House style, chosen 2026-10-25 for an older Chinese reader and an Iranian
viewer: white text with a black outline and a soft drop shadow (VLC's default
look), no grey box. One Farsi line at the top of the frame and one Traditional
Chinese line at the bottom (`--layout split`, the default since 2026-11-01).
`stacked` puts the Farsi directly above the Chinese, both at the bottom.

Unlike bake_subs.py this script writes its own ASS with PlayResY 1080, so sizes
and margins here ARE pixels at 1080p, and alignment uses ASS v4+ numpad numbers
(2 bottom centre, 8 top centre). Fonts come from ./fonts (fetch_fonts.py), so
libass never silently falls back to boxes.

    python bilingual_ass.py cues.json out.ass --start 2243
    python bilingual_ass.py cues.json out.ass --start 2243 --end 4594 \\
        --video source1080.mp4 --out sermon.fa-zhHant.mp4
    python bilingual_ass.py cues.json out.ass --start 2243 --style style.json

--style takes the Subtitle Studio style JSON (see app/subtitle-studio/API.md):
layout split|stacked|custom and, per language, size M|L|XL, pos top|bottom,
look outline|box, color white|yellow. It is validated against those enums and
nothing else reaches the ASS; it replaces --layout and the size flags. With two
subs, split and stacked fix the positions and custom uses each sub's pos; with
one sub its own pos is used. Cues may hold one language only.
"""
import argparse, json, pathlib, subprocess, sys
sys.path.insert(0, str(pathlib.Path(__file__).parent))
import fa

FONTS   = pathlib.Path(__file__).parent / "fonts"
ZH_FONT = "Noto Sans CJK TC Medium"
FA_FONT = "Vazirmatn SemiBold"
ZH_SIZE, FA_SIZE = 90, 94      # libass size = font line height; Farsi's low x-height wants a bit more
BOTTOM, GAP, TOP = 22, -12, 36

def ts(t):
    t = max(t, 0); h = int(t // 3600); m = int(t % 3600 // 60); s = t % 60
    return f"{h}:{m:02d}:{s:05.2f}"

SIZES = {"M": 70, "L": 90, "XL": 112}      # zh px at 1080p; Farsi gets FA_BONUS more
FA_BONUS = FA_SIZE - ZH_SIZE
COLORS = {"white": "&H00FFFFFF", "yellow": "&H0000FFFF"}     # &HAABBGGRR
STYLE_ENUMS = {"size": tuple(SIZES), "pos": ("top", "bottom"),
               "look": ("outline", "box"), "color": tuple(COLORS)}
LAYOUTS = ("split", "stacked", "custom")

def validate_style(style):
    """Strict check of the Studio style JSON: enums only, 1-2 subs, no repeated
    language, no extra keys. Raises ValueError; returns ({lang: sub}, layout)."""
    if not isinstance(style, dict) or set(style) != {"layout", "subs"}:
        raise ValueError("style must be an object with exactly layout and subs")
    if style["layout"] not in LAYOUTS:
        raise ValueError(f"layout must be one of {LAYOUTS}")
    subs = style["subs"]
    if not isinstance(subs, list) or not 1 <= len(subs) <= 2:
        raise ValueError("subs must be a list of 1 or 2 entries")
    out = {}
    for sub in subs:
        if not isinstance(sub, dict) or set(sub) != {"lang", *STYLE_ENUMS}:
            raise ValueError("each sub needs exactly lang, size, pos, look, color")
        if sub["lang"] not in ("fa", "zh"):
            raise ValueError("lang must be fa or zh")
        if sub["lang"] in out:
            raise ValueError(f"duplicate language {sub['lang']}")
        for k, allowed in STYLE_ENUMS.items():
            if not isinstance(sub[k], str) or sub[k] not in allowed:
                raise ValueError(f"{k} must be one of {allowed}")
        out[sub["lang"]] = sub
    return out, style["layout"]

def esc(text):
    """ASS text is markup: '{' opens an override block and a backslash starts a
    code. Braces get libass's own escape; a backslash has none, so it becomes
    the full-width one. A newline would end the Dialogue line."""
    return (text.replace("\\", "＼").replace("{", "\\{").replace("}", "\\}")
                .replace("\r", " ").replace("\n", " "))

def _specs(layout, zh_size, fa_size, bottom, style):
    """Per-language ASS style fields, {lang: dict}. With no style this is the
    house style exactly as it has always been."""
    base = dict(colour="&H00FFFFFF", bs=1, outline="3.5", shadow="3", back="&H90000000")
    if style is None:
        fa_align, fa_margin = (8, TOP) if layout == "split" else (2, bottom + int(zh_size * 1.15) + GAP)
        return {"zh": dict(base, font=ZH_FONT, size=zh_size, align=2, margin=bottom, enc=1),
                "fa": dict(base, font=FA_FONT, size=fa_size, align=fa_align, margin=fa_margin, enc=-1)}
    subs, lay = validate_style(style)
    out = {}
    for lang, sub in subs.items():
        look = (base if sub["look"] == "outline"
                else dict(base, bs=3, outline="8", shadow="0", back="&H99000000"))
        out[lang] = dict(look, colour=COLORS[sub["color"]], font=FA_FONT if lang == "fa" else ZH_FONT,
                         size=SIZES[sub["size"]] + (FA_BONUS if lang == "fa" else 0),
                         enc=-1 if lang == "fa" else 1, pos=sub["pos"])
    if len(out) == 2 and lay == "split":
        out["fa"]["pos"], out["zh"]["pos"] = "top", "bottom"
    elif len(out) == 2 and lay == "stacked":
        out["fa"]["pos"] = out["zh"]["pos"] = "bottom"
    for o in out.values():
        o["align"], o["margin"] = (8, TOP) if o.pop("pos") == "top" else (2, bottom)
    if len(out) == 2 and out["fa"]["align"] == out["zh"]["align"]:   # same edge: Farsi on the outer side
        f, z = out["fa"], out["zh"]
        if f["align"] == 2:
            f["margin"] = bottom + int(z["size"] * 1.15) + GAP
        else:
            z["margin"] = TOP + int(f["size"] * 1.15) + GAP
    return out

def ass(cues, t0=0.0, layout="split", zh_size=ZH_SIZE, fa_size=FA_SIZE, bottom=BOTTOM, style=None):
    sp = _specs(layout, zh_size, fa_size, bottom, style)
    rows = "\n".join(
        f"Style: {n},{o['font']},{o['size']},{o['colour']},{o['colour']},&H00000000,{o['back']},"
        f"0,0,0,0,100,100,0,0,{o['bs']},{o['outline']},{o['shadow']},{o['align']},60,60,{o['margin']},{o['enc']}"
        for n, o in (("ZH", sp.get("zh")), ("FA", sp.get("fa"))) if o)
    # colours are &HAABBGGRR; the drop shadow is drawn in BackColour.
    # Encoding -1 lets libass pick each line's base direction, so Farsi
    # punctuation lands on the correct (left) end.
    head = f"""[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
{rows}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    lines = []
    for c in cues:
        if c["end"] <= t0:
            continue
        a, b = ts(c["start"] - t0), ts(c["end"] - t0)
        if "zh" in sp and "zh" in c:
            lines.append(f"Dialogue: 0,{a},{b},ZH,,0,0,0,,{esc(c['zh'])}")
        # RLM: a line opening with a Latin name would otherwise lay out left to right
        if "fa" in sp and "fa" in c:
            lines.append(f"Dialogue: 0,{a},{b},FA,,0,0,0,,{fa.RLM}{esc(c['fa'])}")
    return head + "\n".join(lines) + "\n"

def ass_filter(path):
    return f"ass={path}:fontsdir={FONTS}"

def check_fonts():
    have = {p.name for p in FONTS.glob("*")}
    need = {"NotoSansCJKtc-Medium.otf", "Vazirmatn-SemiBold.ttf"}
    if not need <= have:
        sys.exit(f"missing fonts in {FONTS}: {sorted(need - have)}\n  run: python fetch_fonts.py")

def burn(video, assfile, out, start, end=None, height=1080, bitrate=None, crf=20, preset="veryfast", on_progress=None):
    """Burn the subtitles in. on_progress(seconds_done), if given, is called as ffmpeg goes
    (from its -progress output); without it the command is exactly as before."""
    check_fonts()
    vf = ass_filter(assfile) + ("" if height == 1080 else f",scale=-2:{height}")
    rate = ["-b:v", bitrate, "-maxrate", bitrate, "-bufsize", "2M"] if bitrate else ["-crf", str(crf)]
    cmd = ["ffmpeg", "-y", "-v", "error", "-stats", "-ss", str(start)]
    if end:
        cmd += ["-to", str(end)]
    cmd += ["-i", str(video), "-vf", vf, "-c:v", "libx264", "-preset", preset, *rate,
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", str(out)]
    if on_progress is None:
        subprocess.run(cmd, check=True)
        return
    cmd[1:1] = ["-progress", "pipe:1", "-nostats"]
    cmd.remove("-stats")
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE, text=True, errors="replace")
    try:
        for line in p.stdout:
            if line.startswith("out_time_us=") or line.startswith("out_time_ms="):
                v = line.split("=", 1)[1].strip()
                if v.isdigit():
                    on_progress(int(v) / 1e6)
    except BaseException:
        p.kill()
        p.wait()
        raise
    if p.wait():
        raise subprocess.CalledProcessError(p.returncode, cmd)

if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cues")
    ap.add_argument("ass_out")
    ap.add_argument("--start", type=float, default=0.0, help="cut start; cue times are rebased onto it")
    ap.add_argument("--end", type=float)
    ap.add_argument("--layout", choices=["stacked", "split"], default="split")
    ap.add_argument("--zh-size", type=int, default=ZH_SIZE)
    ap.add_argument("--fa-size", type=int, default=FA_SIZE)
    ap.add_argument("--bottom", type=int, default=BOTTOM, help="Chinese baseline margin, px at 1080p")
    ap.add_argument("--style", help="Studio style JSON file (replaces --layout and the size flags)")
    ap.add_argument("--video", help="source video; with --out, burn the subtitles in")
    ap.add_argument("--out")
    ap.add_argument("--height", type=int, default=1080, help="720 for a phone preview")
    ap.add_argument("--bitrate", help="target video bitrate (e.g. 900k) instead of CRF")
    ap.add_argument("--crf", type=int, default=20, help="x264 CRF; 18 for a high-bitrate source")
    ap.add_argument("--preset", default="veryfast", help="x264 preset; medium is sharper, ~2x slower")
    a = ap.parse_args()

    cues = json.load(open(a.cues))
    if a.end:
        cues = [c for c in cues if c["start"] < a.end]
    style = json.load(open(a.style)) if a.style else None
    try:
        text = ass(cues, a.start, a.layout, a.zh_size, a.fa_size, a.bottom, style)
    except ValueError as e:
        sys.exit(f"bad --style: {e}")
    pathlib.Path(a.ass_out).write_text(text, encoding="utf-8")
    print(f"wrote {a.ass_out} ({len(cues)} cues, layout {a.layout})")
    if a.video and a.out:
        burn(a.video, a.ass_out, a.out, a.start, a.end, a.height, a.bitrate, a.crf, a.preset)
        print(f"wrote {a.out}")
