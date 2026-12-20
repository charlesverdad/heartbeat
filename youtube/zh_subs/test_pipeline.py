#!/usr/bin/env python3
"""Regression tests for the subtitle pipeline.

The failure this guards against is not a crash. It is a track that builds
cleanly and is two seconds out, or attached to the wrong sentence -- nobody
notices until it is on a screen in front of a congregation. So most of these
assert timing invariants rather than outputs.

    python3 test_pipeline.py
"""
import os, re, json, pathlib, subprocess, sys, tempfile, threading, urllib.request, urllib.error

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import cjk, build_srt, bake_subs

PASS, FAIL = [], []

def check(name, cond, detail=""):
    (PASS if cond else FAIL).append(name)
    print(f"  {'ok  ' if cond else 'FAIL'} {name}" + (f"  -- {detail}" if detail and not cond else ""))

# ---------------------------------------------------------------- cjk
def test_cjk():
    print("\ncjk: line breaking and cue layout")
    long_zh = "我们在基督里的丰盛生命是神所赐的恩典，不是靠自己的努力赚来的，这一点非常重要。"
    for t in (long_zh, "短句。", "阿们。", "一位DJ把剩下的面包边放到eBay上卖了一千多美元。"):
        lines = cjk.wrap(t).split("\n")
        check(f"wrap fits box: {t[:12]}...",
              len(lines) <= cjk.MAX_LINES and all(cjk.visual_len(l) <= cjk.MAX_CHARS_PER_LINE for l in lines)
              or not cjk.fits(t),
              f"{len(lines)} lines, widths {[cjk.visual_len(l) for l in lines]}")

    # every cue cues_for emits must fit the box and stay inside the span
    cues = cjk.cues_for(long_zh, 10.0, 14.0)
    check("cues_for stays in span", all(10.0 <= a and b <= 14.0 + 1e-6 for a, b, _ in cues),
          str([(a, b) for a, b, _ in cues]))
    check("cues_for is ordered and non-overlapping",
          all(cues[i][1] <= cues[i+1][0] + 1e-9 for i in range(len(cues) - 1)))
    check("cues_for parts all fit", all(cjk.fits(t) for _, _, t in cues))
    check("cues_for emits something", len(cues) >= 1)
    check("cues_for on empty text emits nothing", cjk.cues_for("   ", 0, 1) == [])
    # a zero-length span must not produce a zero or negative duration cue
    z = cjk.cues_for("短句。", 5.0, 5.0)
    check("zero-length span survives", all(b >= a for a, b, _ in z), str(z))

    # Chinese carries no spaces, so cues_for strips them -- but a Latin name is
    # two words and stays two words. "JoshuaChoi" on screen is how this was found.
    for src, want in (("我叫 Joshua Choi。",            "我叫Joshua Choi。"),
                      ("宝宝叫Hannah Bow，",            "宝宝叫Hannah Bow，"),
                      ("我们  今天   要讲。",            "我们今天要讲。"),
                      ("John Mark Comer 说过。",        "John Mark Comer说过。")):
        got = "".join(t.replace("\n", "") for _, _, t in cjk.cues_for(src, 0, 20))
        check(f"name spacing survives: {want}", got == want, f"got {got!r}")

    # ... and the line break must not land inside one either. These three are
    # the cues that shipped as "Practi / cing", "Kevin Ki / m", "Na / than Choi".
    for t in ("两周之后，我们要开始一个叫Practicing the Way的课程。",
              "墨尔本的Pius、黄金海岸的Kevin Kim，还有悉尼的Joshua Lee。",
              "我知道你们有些人认识黄金海岸的Nathan Choi，"):
        lines = [ln for _, _, part in cjk.cues_for(t, 0, 20) for ln in part.split("\n")]
        # breaking at the space in "Kevin Kim" is fine; breaking "Kim" is not,
        # so the invariant is per word, not per adjacent character pair
        words = re.findall(r"[A-Za-z][0-9A-Za-z'.]*", t)
        lost  = [w for w in words if not any(w in ln for ln in lines)]
        check(f"no mid-word break: {t[:10]}...", not lost, f"{lost} split across {lines}")

# ---------------------------------------------------------------- build_srt
def _marked(sents, offset=100.0):
    return {"offset": offset,
            "sentences": [{"start": s, "end": e, "kind": k, "text": "x", "en": "x"}
                          for s, e, k in sents]}

def test_build():
    print("\nbuild_srt: timing invariants")
    marked = _marked([(0.0, 3.0, "speech"), (3.2, 6.0, "speech"),
                      (6.1, 6.4, "speech"), (7.0, 20.0, "song"), (21.0, 24.0, "speech")])
    zh = {0: "第一句话在这里。", 1: "第二句话也在这里。", 2: "是的。", 4: "最后一句。"}
    cues = build_srt.build(marked, zh, marked["offset"])

    check("no overlapping cues", all(cues[i][1] <= cues[i+1][0] + 1e-9 for i in range(len(cues) - 1)))
    check("all durations positive", all(b > a for a, b, _ in cues))
    check("offset applied", cues[0][0] >= marked["offset"],
          f"first cue at {cues[0][0]}, offset {marked['offset']}")
    check("song sentence produced no cue",
          not any(107.0 <= a < 120.0 for a, _, _ in cues), str([c[0] for c in cues]))
    check("every cue text fits the box", all(cjk.fits(t) for _, _, t in cues))

    # a sentence with no translation must be skipped, not emitted blank
    cues2 = build_srt.build(marked, {0: "只有这一句。"}, 0.0)
    check("untranslated sentences are skipped", len(cues2) >= 1 and all(t.strip() for _, _, t in cues2))

    # dropped lines must not appear
    m3 = _marked([(0.0, 3.0, "dropped"), (4.0, 7.0, "speech")], offset=0.0)
    c3 = build_srt.build(m3, {0: "不该出现。", 1: "应该出现。"}, 0.0)
    check("dropped sentences emit no cue", all("不该出现" not in t for _, _, t in c3), str(c3))

def test_provenance():
    print("\nbuild_srt: translation provenance")
    with tempfile.TemporaryDirectory() as d:
        b = pathlib.Path(d)
        (b / "zh_0.json").write_text(json.dumps({"translations": [{"id": 1, "zh": "旧的翻译。"}]}), encoding="utf-8")
        (b / "zh_retrans.json").write_text(json.dumps({"translations": [{"id": 1, "zh": "新的翻译。"}]}), encoding="utf-8")
        zh, origin = build_srt.load_translations(b)
        check("retranslation wins over the stale batch", zh[1] == "新的翻译。", zh.get(1))
        check("provenance identifies the retranslation", "retrans" in origin[1], origin.get(1))

# ---------------------------------------------------------------- shift_srt
def test_shift():
    print("\nbake_subs: re-basing onto a cut")
    srt = ("1\n00:00:10,000 --> 00:00:12,000\n甲\n\n"
           "2\n00:00:20,000 --> 00:00:22,000\n乙\n\n"
           "3\n00:00:30,000 --> 00:00:32,000\n丙\n")
    with tempfile.TemporaryDirectory() as d:
        p = pathlib.Path(d) / "t.srt"; p.write_text(srt, encoding="utf-8")
        out, n = bake_subs.shift_srt(p, 15.0, 25.0)
        check("cues outside the cut are dropped", n == 1, f"kept {n}")
        check("kept cue is re-based to the cut", "00:00:05,000 --> 00:00:07,000" in out, out)
        out2, n2 = bake_subs.shift_srt(p, 0.0, None)
        check("a no-op cut keeps everything", n2 == 3, f"kept {n2}")
        out3, n3 = bake_subs.shift_srt(p, 11.0, None)
        # cue 1 (10->12) straddles the cut: its tail must survive, re-based to 0, never negative
        check("a cue straddling the cut start is clamped to zero",
              out3.split("\n")[1] == "00:00:00,000 --> 00:00:01,000", out3.split("\n")[1])
        check("no negative timestamps anywhere", "-0" not in out3.replace("-->", ""), out3)
        check("straddling cue keeps its text", out3.split("\n")[2] == "\u7532", out3.split("\n")[2])

# ---------------------------------------------------------------- range server
def test_eval_provider():
    import eval_provider as E
    cues = [{"id": 1, "start": 0, "end": 2, "en": "God is", "fa": "خدا", "zh": "神"},
            {"id": 1, "start": 2, "end": 4, "en": "good.", "fa": "نیکوست", "zh": "是好的"},
            {"id": 2, "start": 4, "end": 6, "en": "Amen.", "fa": "آمین", "zh": "阿們"}]
    ls = E.lines_from_cues(cues)
    check("eval merges cues sharing an id", len(ls) == 2 and ls[0]["en"] == "God is good."
          and ls[0]["fa"] == "خدا نیکوست" and ls[0]["zh"] == "神是好的" and ls[0]["end"] == 4)
    w = E.sample_windows(300, 3, 40, seed=7)
    check("eval windows: 3 contiguous, one per third, fixed seed",
          len(w) == 3 and all(b - a == 40 for a, b in w) and all(w[i][1] <= 100 * (i + 1) for i in range(3))
          and w == E.sample_windows(300, 3, 40, seed=7))
    ents = E.glossary_entries({"names": {"the LORD / Lord": "خداوند", "Jesus": "عیسی"}, "_avoid": {"x": "y"}})
    check("eval glossary check counts hits and misses",
          E.glossary_check("Jesus is Lord", "عیسی خداست", ents)[:2] == (1, 2)
          and E.glossary_check("Jesus is Lord", "عیسی خداوند است", ents)[:2] == (2, 2)
          and E.glossary_check("Jesuss", "x", ents)[:2] == (0, 0))
    check("eval flags empty/English/wrong-script lines",
          E.untranslated("fa", "Hi", "") and E.untranslated("zh", "Hi", "Hi")
          and E.untranslated("zh", "Hi", "سلام") and not E.untranslated("fa", "Hi", "سلام"))
    pairs, key = E.blind_pairs([{"id": "a", "en": "x"}] * 1, "fa", {"a": "REF"}, {"a": "CAND"}, __import__("random").Random(1))
    check("eval blind pairs keep the key", pairs[0][key["a"]] == "REF")

def test_range_server():
    print("\nmake_editor: byte-range HTTP")
    import make_editor, functools, socketserver, socket
    with tempfile.TemporaryDirectory() as d:
        blob = bytes(range(256)) * 400          # 102400 bytes
        (pathlib.Path(d) / "f.bin").write_bytes(blob)

        class S(socketserver.ThreadingTCPServer):
            allow_reuse_address = True; daemon_threads = True
        h = functools.partial(make_editor.RangeHandler, directory=d)
        srv = S(("127.0.0.1", 0), h)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{port}/f.bin"

        def get(rng=None):
            req = urllib.request.Request(url)
            if rng: req.add_header("Range", rng)
            try:
                with urllib.request.urlopen(req, timeout=10) as r:
                    return r.status, r.headers, r.read()
            except urllib.error.HTTPError as e:
                return e.code, e.headers, e.read()

        st, hd, body = get("bytes=100-199")
        check("206 for a closed range", st == 206, str(st))
        check("closed range returns exactly those bytes", body == blob[100:200], f"{len(body)} bytes")
        check("Content-Range is correct", hd.get("Content-Range") == f"bytes 100-199/{len(blob)}",
              hd.get("Content-Range"))
        check("Content-Length matches body", int(hd.get("Content-Length")) == len(body))

        st, hd, body = get("bytes=0-")
        check("open-ended range returns the whole file", st == 206 and body == blob, f"{st}, {len(body)}")

        st, hd, body = get("bytes=-50")
        check("suffix range returns the last N bytes", st == 206 and body == blob[-50:], f"{st}, {len(body)}")

        st, hd, _ = get(f"bytes={len(blob)+10}-{len(blob)+20}")
        check("416 past the end", st == 416, str(st))
        check("416 carries Content-Range with the size",
              (hd.get("Content-Range") or "").endswith(f"/{len(blob)}"), hd.get("Content-Range"))

        st, hd, body = get()
        check("plain GET still works", st == 200 and body == blob, f"{st}, {len(body)}")
        check("Accept-Ranges advertised exactly once",
              len(hd.get_all("Accept-Ranges") or []) == 1, str(hd.get_all("Accept-Ranges")))

        # keep-alive must not desynchronise: two ranges down one connection
        c = socket.create_connection(("127.0.0.1", port), timeout=10)
        c.sendall(b"GET /f.bin HTTP/1.1\r\nHost: x\r\nRange: bytes=0-9\r\n\r\n"
                  b"GET /f.bin HTTP/1.1\r\nHost: x\r\nRange: bytes=10-19\r\nConnection: close\r\n\r\n")
        got = b""
        while True:
            chunk = c.recv(65536)
            if not chunk: break
            got += chunk
        c.close()
        check("two pipelined ranges both answered on one connection",
              got.count(b"206 Partial Content") == 2, f"saw {got.count(b'206 Partial Content')}")
        srv.shutdown()

# ---------------------------------------------------------------- apply_edits
def test_apply_edits():
    print("\napply_edits: reviewer edit precedence")
    import apply_edits
    with tempfile.TemporaryDirectory() as d:
        w = pathlib.Path(d); (w / "batches").mkdir()
        marked = _marked([(0.0, 2.0, "speech")] * 4, offset=0.0)
        for i, s in enumerate(marked["sentences"]):
            s["text"] = s["en"] = f"english {i}"
        (w / "sentences_marked.json").write_text(json.dumps(marked), encoding="utf-8")
        edits = {"edits": {
            "0": {"zh": "人手写的中文。"},                                   # zh only -> verbatim
            "1": {"en": "fixed english", "retranslate": True},              # en only -> queue
            "2": {"en": "fixed too", "zh": "也改了中文。", "retranslate": True},  # both, en newer -> queue
            "3": {"drop": True},
        }}
        ef = w / "e.json"; ef.write_text(json.dumps(edits), encoding="utf-8")
        queued = apply_edits.main(w, ef)

        ov = json.loads((w / "overrides_zh.json").read_text())
        q  = json.loads((w / "batches" / "retranslate.json").read_text())["sentences"]
        ed = json.loads((w / "sentences_edited.json").read_text())["sentences"]
        qids = {s["id"] for s in q}

        check("zh-only edit becomes a verbatim override", ov.get("0") == "人手写的中文。", str(ov))
        check("zh-only edit is NOT queued for retranslation", 0 not in qids, str(qids))
        check("en-only edit is queued", 1 in qids, str(qids))
        check("en-only edit is not also an override", "1" not in ov, str(ov))
        check("corrected english reaches the sentence file", ed[1]["en"] == "fixed english", ed[1]["en"])
        check("en_edited flag is set for the stale-check", ed[1].get("en_edited") is True)
        check("retranslate wins when english was edited last", 2 in qids and "2" not in ov,
              f"queued={qids} overrides={list(ov)}")
        check("dropped line is marked dropped", ed[3]["kind"] == "dropped", ed[3]["kind"])
        check("queue count is reported", queued == 2, str(queued))

# ---------------------------------------------------------------- review regressions
def test_no_overlap_ever():
    """Randomised timings. The extension and merge passes both move cue ends
    after the point where overlaps used to be checked, so the invariant has to
    be enforced last -- a fixed example set will not catch that."""
    print("\nbuild_srt: overlap invariant under randomised timings")
    import random
    random.seed(7)
    ZH = ["对吗？", "阿们。", "是的。", "这就是福音的核心。", "你有没有想过这个问题呢？",
          "神的恩典是白白赐给我们的。",
          "我们今天要讲的这段经文其实非常重要，值得仔细思考它的含义和应用。"]
    overlaps = bad_order = short = 0
    for _ in range(4000):
        n, t, sents = random.randint(2, 5), 0.0, []
        for _i in range(n):
            dur = random.choice([0.05, 0.08, 0.12, 0.3, 1.0, 2.5])
            gap = random.choice([0.061, 0.07, 0.1, 0.141, 0.3, 0.8])
            sents.append({"start": round(t, 3), "end": round(t + dur, 3),
                          "kind": "speech", "text": "x", "en": "x"})
            t += dur + gap
        zh = {i: random.choice(ZH) for i in range(n)}
        cues = build_srt.build({"offset": 0.0, "sentences": sents}, zh, 0.0)
        for k in range(len(cues) - 1):
            if cues[k][1] > cues[k+1][0] + 1e-9: overlaps += 1
            if cues[k][0] > cues[k+1][0]: bad_order += 1
        for a, b, _t in cues:
            if b <= a: short += 1
    check("no cue ever runs into the next", overlaps == 0, f"{overlaps} overlaps")
    check("cues stay in start order", bad_order == 0, f"{bad_order} out of order")
    check("no zero or negative duration cue", short == 0, f"{short} bad durations")

    # the specific shape that used to fail: a fast interjection immediately
    # before the next translated sentence
    marked = _marked([(0.0, 0.08, "speech"), (0.141, 3.0, "speech")], offset=0.0)
    cues = build_srt.build(marked, {0: "对吗？", 1: "我们今天要讲的是这个。"}, 0.0)
    check("fast interjection does not overlap its neighbour",
          all(cues[k][1] <= cues[k+1][0] + 1e-9 for k in range(len(cues) - 1)),
          str([(round(a,3), round(b,3)) for a, b, _ in cues]))

def test_416_keepalive():
    """A 416 with no Content-Length is framed by connection close -- but this
    server keeps the socket open, so the next request on it would stall."""
    print("\nmake_editor: a 416 does not poison the connection")
    import make_editor, functools, socketserver, socket
    with tempfile.TemporaryDirectory() as d:
        blob = bytes(range(256)) * 40
        (pathlib.Path(d) / "f.bin").write_bytes(blob)

        class S(socketserver.ThreadingTCPServer):
            allow_reuse_address = True; daemon_threads = True
        srv = S(("127.0.0.1", 0), functools.partial(make_editor.RangeHandler, directory=d))
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()

        c = socket.create_connection(("127.0.0.1", port), timeout=10)
        c.sendall(f"GET /f.bin HTTP/1.1\r\nHost: x\r\nRange: bytes={len(blob)+5}-{len(blob)+9}\r\n\r\n"
                  f"GET /f.bin HTTP/1.1\r\nHost: x\r\nRange: bytes=0-9\r\nConnection: close\r\n\r\n"
                  .encode())
        got = b""
        try:
            while True:
                chunk = c.recv(65536)
                if not chunk: break
                got += chunk
        except socket.timeout:
            got += b"<<TIMED OUT>>"
        c.close(); srv.shutdown()

        check("416 declares a zero-length body",
              b"416" in got and b"Content-Length: 0" in got, got[:160].decode(errors="replace"))
        check("the request after a 416 is still answered",
              b"206 Partial Content" in got, got[:200].decode(errors="replace"))
        check("connection did not stall", b"<<TIMED OUT>>" not in got)

def test_apply_edits_exit_code():
    """Exit code has to mean something, or `apply_edits && build_srt` builds a
    track from translations the reviewer already superseded."""
    print("\napply_edits: exit code reflects pending re-translation")
    import subprocess
    def run(edits):
        with tempfile.TemporaryDirectory() as d:
            w = pathlib.Path(d); (w / "batches").mkdir()
            marked = _marked([(0.0, 2.0, "speech")] * 2, offset=0.0)
            for i, sn in enumerate(marked["sentences"]): sn["text"] = sn["en"] = f"english {i}"
            (w / "sentences_marked.json").write_text(json.dumps(marked), encoding="utf-8")
            ef = w / "e.json"; ef.write_text(json.dumps({"edits": edits}), encoding="utf-8")
            return subprocess.run([sys.executable, str(pathlib.Path(__file__).parent / "apply_edits.py"),
                                   str(w), str(ef)], capture_output=True, text=True).returncode
    check("queued re-translation exits non-zero",
          run({"0": {"en": "fixed", "retranslate": True}}) != 0)
    check("nothing queued exits zero",
          run({"0": {"zh": "人手写的中文。"}}) == 0)

def test_preview_cleans_up():
    """preview() shells out per size with check=True; a failure used to escape
    before the temp dir was removed."""
    print("\nbake_subs: preview cleans up when ffmpeg fails")
    import tempfile as _tf
    made = []
    real_mkdtemp, real_sh = _tf.mkdtemp, bake_subs.sh
    def spy_mkdtemp(*a, **k):
        d = real_mkdtemp(*a, **k); made.append(d); return d
    def boom(*a, **k): raise subprocess.CalledProcessError(1, "ffmpeg")
    bake_subs.tempfile.mkdtemp, bake_subs.sh = spy_mkdtemp, boom
    try:
        try:
            bake_subs.preview("v.mp4", "s.srt", "Font", [22], 40, 10, "out.html")
        except Exception:
            pass
    finally:
        bake_subs.tempfile.mkdtemp, bake_subs.sh = real_mkdtemp, real_sh
    check("temp dir was created during preview", len(made) == 1, str(made))
    check("temp dir removed despite the failure",
          all(not pathlib.Path(m).exists() for m in made), str(made))

def test_preview_uses_absolute_timeline():
    """preview() seeks the UNCUT source with -copyts, so the frame keeps its
    absolute PTS. Hand it the re-based track and libass draws the sentence that
    sits at that number in the cut, over a frame from somewhere else -- off by
    exactly --start. Verified visually once; this locks it with a stub ffmpeg."""
    print("\nbake_subs: preview frame and subtitle share one clock")
    import os
    with tempfile.TemporaryDirectory() as d:
        w = pathlib.Path(d)
        srt = w / "full.srt"
        srt.write_text("1\n00:00:30,000 --> 00:00:35,000\nCUE030\n\n"
                       "2\n00:05:20,000 --> 00:05:30,000\nCUE320\n", encoding="utf-8")
        (w / "v.mp4").write_bytes(b"\x00" * 16)
        bindir = w / "bin"; bindir.mkdir()
        log = w / "argv.log"
        body = ("#!/bin/sh\n"
                'printf "%s\\n" "$@" >> ' + str(log) + "\n"
                'for a in "$@"; do\n'
                '  case "$a" in\n'
                '    subtitles=*) p=${a#subtitles=}; p=${p%%:*};'
                '      echo "---TRACK---" >> ' + str(log) + '; cat "$p" >> ' + str(log) + ' ;;\n'
                "  esac\n"
                "  out=\"$a\"\n"
                "done\n"
                'printf x > "$out"\n')
        fake = bindir / "ffmpeg"; fake.write_text(body); fake.chmod(0o755)

        env = dict(os.environ, PATH=f"{bindir}:{os.environ['PATH']}")
        subprocess.run([sys.executable, str(pathlib.Path(__file__).parent / "bake_subs.py"),
                        "--video", str(w / "v.mp4"), "--srt", str(srt), "--start", "200",
                        "--preview", "--preview-sizes", "22", "--preview-at", "320",
                        "--out", str(w / "p.html")], capture_output=True, text=True, env=env)

        args = log.read_text(encoding="utf-8").splitlines() if log.exists() else []
        ss = args[args.index("-ss") + 1] if "-ss" in args else None
        track = "\n".join(args[args.index("---TRACK---") + 1:]) if "---TRACK---" in args else ""
        check("preview seeks the absolute time, not the cut-relative one",
              ss is not None and abs(float(ss) - 320.0) < 1e-6, f"-ss {ss}")
        check("preview is handed the track on that same absolute clock",
              "00:05:20,000" in track, repr(track[:120]))
        check("preview is NOT handed the re-based track",
              "00:02:00,000" not in track, repr(track[:120]))

def test_style_shadow():
    """--shadow must reach the render in BOTH border modes.

    `shadow or 1` turned a deliberate 0 into a 1, and the box branch hard-coded
    0, so --shadow was a no-op at the CLI default. None still means "whatever
    suits this border" -- that is the part worth keeping."""
    print("\nbake_subs: shadow is honoured, not overridden")
    import bake_subs as B
    cases = [(dict(border="box"),                "Shadow=0"),
             (dict(border="box", shadow=3),      "Shadow=3"),
             (dict(border="outline"),            "Shadow=1"),
             (dict(border="outline", shadow=0),  "Shadow=0"),
             (dict(border="outline", shadow=2),  "Shadow=2")]
    for kw, want in cases:
        got = B.style("F", 18, 50, **kw)
        check(f"{kw} -> {want}", want in got, got)

def test_preview_honours_style_flags():
    """--preview exists so a human can judge the look before a long encode.

    It called style(font, size, margin) and dropped every other flag, so the
    contact sheet was always box/white/bottom-centre/unmasked however it was
    invoked -- the one failure mode that makes a preview worse than none."""
    print("\nbake_subs: preview renders the style the flags asked for")
    import os
    with tempfile.TemporaryDirectory() as d:
        w = pathlib.Path(d)
        srt = w / "full.srt"
        srt.write_text("1\n00:00:30,000 --> 00:00:35,000\nCUE\n", encoding="utf-8")
        (w / "v.mp4").write_bytes(b"\x00" * 16)
        bindir = w / "bin"; bindir.mkdir()
        log = w / "argv.log"
        fake = bindir / "ffmpeg"
        fake.write_text("#!/bin/sh\n"
                        'printf "%s\\n" "$@" >> ' + str(log) + "\n"
                        'for a in "$@"; do out="$a"; done\n'
                        'printf x > "$out"\n')
        fake.chmod(0o755)
        env = dict(os.environ, PATH=f"{bindir}:{os.environ['PATH']}")
        subprocess.run([sys.executable, str(pathlib.Path(__file__).parent / "bake_subs.py"),
                        "--video", str(w / "v.mp4"), "--srt", str(srt),
                        "--preview", "--preview-sizes", "22", "--preview-at", "30",
                        "--border", "outline", "--colour", "yellow", "--align", "6",
                        "--shadow", "0", "--mask-english", "--back", "&H78000000",
                        "--out", str(w / "p.html")], capture_output=True, text=True, env=env)
        vf = ""
        args = log.read_text(encoding="utf-8").splitlines() if log.exists() else []
        if "-vf" in args:
            vf = args[args.index("-vf") + 1]
        for want, why in (("BorderStyle=1", "--border outline"),
                          ("Alignment=6",   "--align 6"),
                          ("Shadow=0",      "--shadow 0"),
                          ("&H0000D7FF",    "--colour yellow"),
                          ("OutlineColour=&H78000000", "--back"),
                          ("drawbox",       "--mask-english")):
            check(f"preview honours {why}", want in vf, f"-vf was {vf!r}")

def test_back_reaches_the_encode():
    """--back must reach the real encode, not just style().

    The CLI passed a literal None into bake() where the backing colour goes, so
    the box was always the default 0x60 however it was invoked -- a style flag
    that works in a unit test and nowhere else."""
    print("\nbake_subs: --back reaches the full encode")
    import os
    with tempfile.TemporaryDirectory() as d:
        w = pathlib.Path(d)
        srt = w / "t.srt"
        srt.write_text("1\n00:00:01,000 --> 00:00:02,000\nCUE\n", encoding="utf-8")
        (w / "v.mp4").write_bytes(b"\x00" * 16)
        bindir = w / "bin"; bindir.mkdir()
        log = w / "argv.log"
        fake = bindir / "ffmpeg"
        fake.write_text("#!/bin/sh\n"
                        'printf "%s\\n" "$@" >> ' + str(log) + "\n"
                        'for a in "$@"; do out="$a"; done\n'
                        'printf x > "$out"\n')
        fake.chmod(0o755)
        env = dict(os.environ, PATH=f"{bindir}:{os.environ['PATH']}")
        def vf_for(*extra):
            if log.exists():
                log.unlink()
            subprocess.run([sys.executable, str(pathlib.Path(__file__).parent / "bake_subs.py"),
                            "--video", str(w / "v.mp4"), "--srt", str(srt), "--font", "F",
                            *extra, "--out", str(w / "o.mp4")],
                           capture_output=True, text=True, env=env)
            args = log.read_text(encoding="utf-8").splitlines() if log.exists() else []
            return args[args.index("-vf") + 1] if "-vf" in args else ""
        got = vf_for("--back", "&H78000000")
        check("encode uses the --back colour", "OutlineColour=&H78000000" in got, repr(got))
        got = vf_for()
        check("encode default box is unchanged", "OutlineColour=&H60000000" in got, repr(got))

# ---------------------------------------------------------------- latin
def test_latin():
    """The English shaper: breaks on spaces, and a long sentence is cut into
    readable pieces rather than slivers."""
    print("\nlatin: English line breaking and cue layout")
    import latin
    for t in ("Who are you following?",
              "Everybody is following somebody or something, whether they know it or not.",
              "Put another way, everyone is a disciple; the question is who or what of."):
        lines = latin.wrap(t).split("\n")
        check(f"wrap fits box: {t[:20]}...",
              len(lines) <= latin.MAX_LINES and all(len(l) <= latin.MAX_CHARS_PER_LINE for l in lines),
              f"{[len(l) for l in lines]}")
        check(f"wrap never cuts a word: {t[:20]}...",
              " ".join(" ".join(lines).split()) == " ".join(t.split()))

    # A line that cannot fit two lines must say so, not come back over-wide:
    # an over-wide line returned here goes straight into the file.
    too_long = "word " * 40
    check("fits() is honest about text too long for the box", not latin.fits(too_long))
    check("wrap never returns a line wider than the box",
          all(len(l) <= latin.MAX_CHARS_PER_LINE for l in latin.wrap(too_long).split("\n")))

    # The regression: split by target position degenerated at high n, and a
    # 348-character sentence came out as 35 cues of one or two letters.
    long_en = ("Dallas Willard once said this, the greatest issue facing the world today "
               "with all its heartbreaking needs is whether those who are identified as "
               "Christians will become disciples, students, apprentices, practitioners of "
               "Jesus Christ, steadily learning from him how to live the life of the kingdom "
               "of the heavens into every corner of human existence, and that is the question.")
    cues = latin.cues_for(long_en, 100.0, 126.0)
    check("long sentence: a handful of cues, not dozens", 3 <= len(cues) <= 8, f"{len(cues)} cues")
    check("long sentence: no sliver cues", all(len(t.replace("\n", " ")) >= 15 for _, _, t in cues),
          str([t for _, _, t in cues if len(t) < 15]))
    check("long sentence: every cue fits the box", all(latin.fits(t) for _, _, t in cues))
    check("long sentence: no word lost or reordered",
          " ".join(t.replace("\n", " ") for _, _, t in cues).split() == long_en.split())
    check("long sentence: stays in span, in order",
          all(100.0 <= a < b <= 126.0 + 1e-6 for a, b, _ in cues)
          and all(cues[i][1] <= cues[i+1][0] + 1e-9 for i in range(len(cues) - 1)))
    parts = latin.split_text(long_en, 5)
    check("split_text returns at most n pieces", len(parts) <= 5, f"{len(parts)}")

def test_merge_join():
    """The sliver merge concatenated with no separator. Right for Chinese,
    and it glued English words together -- "onyour", "doeslook"."""
    print("\nbuild_srt: sliver merge joins text the way the script needs")
    import latin
    check("cjk join abuts, as before", cjk.join("我们", "来了") == "我们来了")
    check("latin join keeps a space", latin.join("on", "your mark") == "on your mark")
    check("latin join tolerates an empty side", latin.join("", "mark") == "mark")
    saved = build_srt.cjk
    try:
        build_srt.cjk = latin
        merged = build_srt._merge_slivers([[0.0, 0.3, "on"], [0.35, 2.0, "your mark"]])
        check("merged English keeps its space", merged[0][2] == "on your mark", repr(merged))
    finally:
        build_srt.cjk = saved
    merged = build_srt._merge_slivers([[0.0, 0.3, "我们"], [0.35, 2.0, "来了"]])
    check("merged Chinese is unchanged by the hook", merged[0][2] == "我们来了", repr(merged))

def test_english_track():
    """build_srt_en.py end to end: speech only, spaces intact, timing guarded."""
    print("\nbuild_srt_en: English track from the marked sentences")
    with tempfile.TemporaryDirectory() as d:
        w = pathlib.Path(d)
        sents = [{"start": 1.0, "end": 3.0, "text": "Who are you following?", "kind": "speech"},
                 {"start": 4.0, "end": 5.0, "text": "Thank you.", "kind": "halluc"},
                 {"start": 6.0, "end": 9.0, "text": "Everybody is following somebody.", "kind": "speech"}]
        (w / "sentences_marked.json").write_text(
            json.dumps({"offset": 0.0, "sentences": sents}), encoding="utf-8")
        (w / "meta.json").write_text(json.dumps({"offset": 0.0}), encoding="utf-8")
        r = subprocess.run([sys.executable, str(pathlib.Path(__file__).parent / "build_srt_en.py"),
                            str(w / "sentences_marked.json"), str(w / "o.srt")],
                           capture_output=True, text=True)
        got = (w / "o.srt").read_text(encoding="utf-8") if (w / "o.srt").exists() else ""
        check("builds", r.returncode == 0, r.stderr[-200:])
        check("speech is subtitled with its spaces", "Who are you following?" in got, repr(got[:80]))
        check("hallucination is not subtitled", "Thank you." not in got, repr(got))
        check("two cues", got.count("-->") == 2, repr(got))

        (w / "meta.json").write_text(json.dumps({"offset": 2481.0}), encoding="utf-8")
        r = subprocess.run([sys.executable, str(pathlib.Path(__file__).parent / "build_srt_en.py"),
                            str(w / "sentences_marked.json"), str(w / "o2.srt")],
                           capture_output=True, text=True)
        check("refuses on an offset mismatch", r.returncode != 0 and not (w / "o2.srt").exists(),
              f"rc={r.returncode}")

def test_no_song():
    """Slow-and-long is sung worship, and also a quotation read over a music
    bed. On material with no singing, --no-song keeps those lines subtitled."""
    print("\nfilter_song: --no-song keeps slow narration, still catches loops")
    import filter_song
    def sents():
        slow = "This is often a slow painful process but it is the crucible of our formation"
        out = [{"start": i*12.0, "end": i*12.0 + 11.0, "text": slow, "n_words": len(slow.split())}
               for i in range(3)]
        loop = " ".join(["Jesus'"] * 60)
        out.append({"start": 40.0, "end": 44.0, "text": loop, "n_words": 60})
        return out
    k = [s["kind"] for s in filter_song.mark(sents())]
    check("default: slow long run is marked song", k[:3] == ["song"] * 3, str(k))
    k = [s["kind"] for s in filter_song.mark(sents(), detect_song=False)]
    check("no-song: slow narration stays speech", k[:3] == ["speech"] * 3, str(k))
    check("no-song: loops are still caught", k[3] == "halluc", k[3])
    with tempfile.TemporaryDirectory() as d:
        w = pathlib.Path(d)
        (w / "in.json").write_text(json.dumps({"offset": 0.0, "sentences": sents()}), encoding="utf-8")
        r = subprocess.run([sys.executable, str(pathlib.Path(__file__).parent / "filter_song.py"),
                            str(w / "in.json"), str(w / "out.json"), "--no-song"],
                           capture_output=True, text=True)
        kinds = [s["kind"] for s in json.loads((w / "out.json").read_text())["sentences"]] \
            if (w / "out.json").exists() else []
        check("--no-song on the command line", r.returncode == 0 and kinds[:3] == ["speech"] * 3,
              f"rc={r.returncode} {kinds} {r.stderr[-160:]}")

def test_to_traditional():
    """Converting to zh-Hant must change the script and nothing else.

    The viewer praised the Simplified wording and asked only for Traditional
    characters, so a converter that rewrites vocabulary would undo the thing
    that worked. It must also leave the SRT skeleton alone -- a
    mangled timestamp is invisible until it is on screen."""
    print("\nto_traditional: script converts, wording and timing do not")
    import to_traditional as T

    check("s2tw converts Simplified to Traditional",
          T.convert("我们这个礼拜在教会", "tw") == "我們這個禮拜在教會")

    # Taiwan uses 裡, Hong Kong 裏. 76 occurrences in one sermon, so this is
    # not a detail -- it is the most visible difference between the variants.
    check("tw variant uses 裡", T.convert("心里面", "tw") == "心裡面",
          T.convert("心里面", "tw"))
    check("hk variant uses 裏", T.convert("心里面", "hk") == "心裏面",
          T.convert("心里面", "hk"))

    # the guard that matters: the default must not touch vocabulary
    vocab = "软件和网络的信息"
    check("default variant leaves wording alone",
          T.convert(vocab, "tw") == "軟件和網絡的信息", T.convert(vocab, "tw"))
    check("twp DOES rewrite wording, which is why it is not the default",
          T.convert(vocab, "twp") == "軟體和網路的資訊", T.convert(vocab, "twp"))

    # merges OpenCC resolves correctly -- these are why conversion is not a lookup
    for simp, trad in (("头发", "頭髮"), ("发生", "發生"), ("干净", "乾淨"),
                       ("干活", "幹活"), ("树干", "樹幹"), ("后面", "後面"),
                       ("皇后", "皇后"), ("一只", "一隻"), ("只有", "只有")):
        check(f"merge resolved: {simp} -> {trad}", T.convert(simp, "tw") == trad,
              T.convert(simp, "tw"))

    # 公里 is a 里 that is right to survive, so it is what the report should
    # surface. (This fixture used to be 教会里面 -- the very miss that
    # fix_locative_li now repairs.)
    check("residuals finds a surviving 里",
          any(c == "里" for c, _ in T.residuals(T.convert("走了五公里", "tw"))))
    check("residuals stays quiet on a resolved one",
          not T.residuals(T.convert("心里面", "tw")))

    # the locative OpenCC leaves behind, after nouns a subtitle says constantly.
    # Seven of nine survivors on one eight-session course were this shape.
    for simp, trad in (("在教会里", "在教會裡"), ("课程指南里有", "課程指南裡有")):
        check(f"locative 里 repaired: {simp}", T.convert(simp, "tw") == trad,
              T.convert(simp, "tw"))
    check("locative follows the hk variant", T.convert("在教会里", "hk") == "在教會裏",
          T.convert("在教会里", "hk"))
    # ...and deliberately narrow: a transliterated name keeps its 里
    for name in ("拉里·克拉布", "诺里奇的朱利安"):
        check(f"name keeps 里: {name}", "里" in T.convert(name, "tw"), T.convert(name, "tw"))
    check("distance unit keeps 里", T.convert("五公里", "tw") == "五公里", T.convert("五公里", "tw"))

    # an SRT must come back with its skeleton intact
    with tempfile.TemporaryDirectory() as d:
        w = pathlib.Path(d)
        src = w / "a.zh-Hans.srt"
        src.write_text("1\n00:23:16,000 --> 00:23:17,500\n我们来了。\n\n"
                       "2\n01:27:54,020 --> 01:27:59,000\n这个教会里\n第二行。\n",
                       encoding="utf-8")
        out = w / "a.zh-Hant.srt"
        r = subprocess.run([sys.executable, str(pathlib.Path(__file__).parent / "to_traditional.py"),
                            str(src), str(out)], capture_output=True, text=True)
        got = out.read_text(encoding="utf-8") if out.exists() else ""
        check("srt: timestamps survive untouched",
              "00:23:16,000 --> 00:23:17,500" in got and "01:27:54,020 --> 01:27:59,000" in got,
              repr(got[:90]))
        check("srt: cue indices survive", got.startswith("1\n") and "\n2\n" in got, repr(got[:40]))
        check("srt: line breaks inside a cue survive", "\n第二行。" in got, repr(got))
        check("srt: text is Traditional", "我們來了。" in got, repr(got[:60]))
        check("srt: cue count unchanged",
              len(re.split(r"\n\s*\n", got.strip())) == 2, repr(got))

        # overwriting the source in place would destroy the reviewed Simplified track
        r2 = subprocess.run([sys.executable, str(pathlib.Path(__file__).parent / "to_traditional.py"),
                             str(src), str(src)], capture_output=True, text=True)
        check("refuses to overwrite the source in place", r2.returncode != 0,
              f"rc={r2.returncode}")

def test_check_batches():
    """A truncated subagent reply is valid JSON covering half a batch. It has to
    be caught before build_srt.py turns the gap into unsubtitled sermon."""
    print("\ncheck_batches: a short batch is caught, not built")
    import check_batches
    def setup(d, zh_ids, blank=()):
        b = pathlib.Path(d) / "batches"; b.mkdir()
        (b / "batch_0.json").write_text(json.dumps(
            {"batch": 0, "sentences": [{"id": i, "start": i, "end": i+1, "en": "x"} for i in range(3)]}))
        (b / "batch_1.json").write_text(json.dumps(
            {"batch": 1, "sentences": [{"id": i, "start": i, "end": i+1, "en": "x"} for i in range(3, 6)]}))
        (b / "zh_0.json").write_text(json.dumps({"translations": [
            {"id": i, "zh": ("" if i in blank else "中文")} for i in zh_ids if i < 3]}), encoding="utf-8")
        (b / "zh_1.json").write_text(json.dumps({"translations": [
            {"id": i, "zh": ("" if i in blank else "中文")} for i in zh_ids if i >= 3]}), encoding="utf-8")
        return b

    with tempfile.TemporaryDirectory() as d:
        b = setup(d, range(6))
        check("a complete set passes", check_batches.main(str(b)) == 0)
    with tempfile.TemporaryDirectory() as d:
        b = setup(d, [0, 1, 2, 3])            # batch_1 truncated after one line
        check("a truncated batch fails", check_batches.main(str(b)) == 1)
        asked, per, got, blank = check_batches.load(str(b))
        check("the short batch is identified",
              sorted(set(asked) - got) == [4, 5] and asked[4] == "batch_1", str(sorted(set(asked)-got)))
    with tempfile.TemporaryDirectory() as d:
        b = setup(d, range(6), blank=[2])     # present but empty
        check("an empty translation counts as missing", check_batches.main(str(b)) == 1)
    with tempfile.TemporaryDirectory() as d:
        (pathlib.Path(d) / "batches").mkdir()
        check("an empty directory is an error, not a pass",
              check_batches.main(str(pathlib.Path(d) / "batches")) == 2)

def test_halluc_loops():
    """Whisper pointed at the wrong language loops instead of failing. Those
    loops classified as speech and were translated and subtitled."""
    print("\nfilter_song: repeated-token loops are caught")
    import filter_song
    def kinds(texts):
        sents = [{"start": i*5.0, "end": i*5.0+4.0, "text": t, "n_words": len(t.split())}
                 for i, t in enumerate(texts)]
        return [x["kind"] for x in filter_song.mark(sents)]

    loop_en = " ".join(["Jesus'"] * 60)
    loop_de = " ".join(["Stunden"] * 60)
    phrase  = "it must be it " * 15
    real1   = "So let's welcome Pastor Hong with a huge round of applause."
    real2   = "I pray all these things in Jesus' name."
    real3   = "이 말씀은 탕자의 비유라는 말씀으로 굉장히 많이 알려져 있는 그런 성경 말씀 중에 하나입니다"
    k = kinds([loop_en, loop_de, phrase, real1, real2, real3])
    check("a single repeated token is caught", k[0] == "halluc", k[0])
    check("a foreign repeated token is caught", k[1] == "halluc", k[1])
    check("a repeated phrase is caught", k[2] == "halluc", k[2])
    check("real English is left alone", k[3] == "speech", k[3])
    check("repetition of a normal word is not a loop", k[4] == "speech", k[4])
    check("real Korean is left alone", k[5] == "speech", k[5])

    # short emphatic repetition is speech, not a loop
    k2 = kinds(["Amen amen amen.", "Yes yes yes!"])
    check("short emphatic repetition survives", all(x == "speech" for x in k2), str(k2))

def test_offset_staleness_guard():
    """Re-running prepare.py with a corrected start leaves the sentence files on
    the old clock. The resulting track passes every QA check and is silently out
    by the difference."""
    print("\nbuild_srt: refuses to build from a stale clock")
    import subprocess
    def run(marked_offset, meta_offset):
        with tempfile.TemporaryDirectory() as d:
            w = pathlib.Path(d); (w / "batches").mkdir()
            m = _marked([(0.0, 3.0, "speech")], offset=marked_offset)
            (w / "sentences_marked.json").write_text(json.dumps(m), encoding="utf-8")
            (w / "meta.json").write_text(json.dumps({"offset": meta_offset}), encoding="utf-8")
            (w / "batches" / "zh_0.json").write_text(
                json.dumps({"translations": [{"id": 0, "zh": "中文。"}]}), encoding="utf-8")
            r = subprocess.run([sys.executable, str(pathlib.Path(__file__).parent / "build_srt.py"),
                                str(w / "sentences_marked.json"), str(w / "batches"),
                                str(w / "o.srt")], capture_output=True, text=True)
            return r.returncode, (r.stderr or "") + (r.stdout or ""), (w / "o.srt").exists()

    rc, out, made = run(2481.0, 2481.0)
    check("matching offsets build normally", rc == 0 and made, f"rc={rc}")
    rc, out, made = run(0.0, 2481.0)
    check("mismatched offsets refuse to build", rc != 0, f"rc={rc}")
    check("nothing is written on refusal", not made)
    check("the error names both numbers and the drift",
          "0.0" in out and "2481.0" in out and "2481s" in out, out[:220])

# ---------------------------------------------------------------- bilingual
def test_bilingual():
    print("\nbilingual: one Farsi line over one Chinese line")
    import fa, build_bilingual, bilingual_ass
    check("Arabic letter forms become Persian", fa.normalise("كتاب مقدس عيسي") == "کتاب مقدس عیسی")
    check("Islamic register is flagged", fa.problems("الله را نماز بخوانیم") and not fa.problems("خدا را دعا کنیم"))
    long_fa = "اما وقتی به متن عبری این فرمان عمیق‌تر نگاه کنیم، معنایش خیلی بیشتر از این است و باید با دقت بخوانیم."
    parts = fa.split_text(long_fa, 2)
    check("Farsi splits into whole words only", " ".join(parts) == long_fa and len(parts) == 2, parts)
    check("Farsi prefers to split after punctuation", parts[0].endswith("،"), parts)

    zh = "但其實當我們深入看這條誡命的希伯來文，它的意思遠不止於此，遠遠不止於此。"
    pieces = build_bilingual.split_pair(zh, long_fa, 8.0)
    check("long sentence is cut into the same number of pieces in both languages",
          len(pieces) >= 2 and all(z and f for z, f, _ in pieces), pieces)
    check("every Chinese piece fits one line",
          all(cjk.visual_len(z) <= build_bilingual.ZH_MAX for z, _, _ in pieces), pieces)
    check("pieces carry all the text", "".join(z for z, _, _ in pieces) == zh
          and " ".join(f for _, f, _ in pieces) == long_fa)
    check("piece weights sum to one", abs(sum(w for _, _, w in pieces) - 1) < 1e-6)
    check("a short sentence is sliced only as far as width demands",
          all(cjk.visual_len(z) <= build_bilingual.ZH_MAX and len(f) <= fa.MAX_CHARS
              for z, f, _ in build_bilingual.split_pair(zh, long_fa, 1.5)))
    check("a short line that fits is never sliced",
          len(build_bilingual.split_pair("阿們。", "آمین.", 0.4)) == 1)
    parts = build_bilingual.zh_split("今天我想和大家分享我們讀過的約翰福音14章中的一小段：你們若愛我。", 2)
    check("Chinese single-line split is balanced, not a long piece plus slivers",
          len(parts) == 2 and min(map(len, parts)) >= 10, parts)

    marked = {"offset": 100.0, "sentences": [
        {"start": 0.0, "end": 8.0, "text": " ".join(["word"] * 30), "kind": "speech"},
        {"start": 8.1, "end": 9.0, "text": "Amen.", "kind": "speech"},
        {"start": 9.5, "end": 30.0, "text": "la la la", "kind": "song"},
        {"start": 30.0, "end": 31.0, "text": "Okay.", "kind": "speech"}]}
    cues = build_bilingual.build(marked, {0: zh, 1: "阿们。", 2: "啦", 3: "好。"},
                                 {0: long_fa, 1: "آمین.", 2: "لا", 3: "خب."}, marked["offset"])
    check("cues are in full-video time", cues[0]["start"] == 100.0, cues[0])
    check("song gets no cue", all(c["id"] != 2 for c in cues))
    check("no two cues on screen at once",
          all(a["end"] <= b["start"] for a, b in zip(cues, cues[1:])), [(c["start"], c["end"]) for c in cues])
    check("Chinese is converted to Traditional", any(c["zh"] == "阿們。" for c in cues))
    q = build_bilingual.build({"offset": 0, "sentences": [{"start": 0, "end": 3, "text": "Amen.", "kind": "speech"}]},
                              {0: "“阿们”。"}, {0: "«آمین»."}, 0)
    check("curly quotes become corner brackets", q[0]["zh"] == "「阿們」。", q)
    check("English slices cover the sentence once",
          " ".join(c["en"] for c in cues if c["id"] == 0) == marked["sentences"][0]["text"])

    out = bilingual_ass.ass(cues, 100.0, "stacked")   # the default is split, so ask for stacked
    check("ASS is rebased onto the cut", "Dialogue: 0,0:00:00.00," in out, out[-300:])
    check("Farsi lines carry a right-to-left mark", "FA,,0,0,0,,\u200f" in out)
    check("stacked: Farsi bottom-aligned above Chinese",
          re.search(r"Style: FA,.*,2,60,60,(\d+),-1", out) and int(re.search(r"Style: FA,.*,2,60,60,(\d+),-1", out)[1]) > 90)
    check("split: Farsi at top centre", re.search(r"Style: FA,.*,8,60,60,36,-1", bilingual_ass.ass(cues, 100.0, "split")))

def test_asr_fixes():
    """The resolver's fixes land before translation, keep what Whisper heard,
    and a re-run starts from the raw ASR rather than stacking on itself."""
    print("\nasr_apply_fixes: confident fixes, doubts, idempotence")
    import asr_apply_fixes, make_editor
    with tempfile.TemporaryDirectory() as d:
        w = pathlib.Path(d); (w / "batches").mkdir()
        sents = [{"start": 0, "end": 2, "text": "Welcome to Harpete Church.", "kind": "speech"},
                 {"start": 3, "end": 5, "text": "And our team, you and I, me.", "kind": "speech"},
                 {"start": 6, "end": 9, "text": "la la la", "kind": "song"},
                 {"start": 10, "end": 12, "text": "Mumble garble.", "kind": "speech"}]
        (w / "sentences_marked.json").write_text(json.dumps({"offset": 100.0, "sentences": sents}))
        fx = w / "fix.json"
        fx.write_text(json.dumps({"fixes": [
            {"id": 0, "en": "Welcome to Heartbeat Church.", "confidence": "high", "why": "church name"},
            {"id": 1, "en": "And our team, Yoonah, me.", "confidence": "low", "why": "list of names",
             "options": ["And our team, Yoonah, me."]},
            {"id": 2, "en": "sung", "confidence": "high"},
            {"id": 3, "en": "Something else.", "confidence": "unclear", "why": "can't tell"}]}))
        asr_apply_fixes.main(w, fx)
        asr_apply_fixes.main(w, fx)                      # twice: must not stack
        out = json.load(open(w / "sentences_marked.json"))["sentences"]
        check("high fix replaces en and text", out[0]["en"] == out[0]["text"] == "Welcome to Heartbeat Church.")
        check("high fix keeps the ASR as en_asr", out[0].get("en_asr") == "Welcome to Harpete Church.")
        check("re-run starts from raw ASR", out[0]["en_asr"] == "Welcome to Harpete Church.", out[0])
        check("low fix is applied and offers the ASR back",
              out[1]["en"] == "And our team, Yoonah, me." and out[1]["asr_doubt"]["options"] == ["And our team, you and I, me."],
              out[1])
        check("song lines are never touched", out[2]["text"] == "la la la" and "en_asr" not in out[2])
        check("unclear keeps the ASR text but flags it",
              out[3]["text"] == "Mumble garble." and out[3]["asr_doubt"]["level"] == "unclear")
        rows_page = make_editor.build(w, "vid", "T", "D")
        html = rows_page.read_text()
        check("editor carries what was heard", '"asr": "Welcome to Harpete Church."' in html)
        check("editor flags the doubts", html.count('"doubt"') == 2)

def test_editor_save_endpoint():
    """The page may sit on a public funnel: the save endpoint must want the token."""
    print("\nmake_editor: POST /save needs the token and writes only the edits file")
    import make_editor, functools, socketserver
    with tempfile.TemporaryDirectory() as d:
        class S(socketserver.ThreadingTCPServer):
            allow_reuse_address = True; daemon_threads = True
        make_editor.EditorHandler.token, make_editor.EditorHandler.video = "tok123", "vid"
        srv = S(("127.0.0.1", 0), functools.partial(make_editor.EditorHandler, directory=d))
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        def post(q, body):
            r = urllib.request.Request(f"http://127.0.0.1:{port}/save{q}", data=body, method="POST",
                                       headers={"Content-Type": "application/json"})
            try:
                return urllib.request.urlopen(r, timeout=10).status
            except urllib.error.HTTPError as e:
                return e.code
        good = json.dumps({"edits": {"3": {"en": "x"}}}).encode()
        check("no token -> 403", post("", good) == 403)
        check("wrong token -> 403", post("?k=nope", good) == 403)
        check("not JSON -> 400", post("?k=tok123", b"<html>") == 400)
        check("draft save -> 200", post("?k=tok123&draft=1", good) == 200)
        check("draft lands in edits.vid.draft.json", (pathlib.Path(d) / "edits.vid.draft.json").exists())
        check("final save -> 200", post("?k=tok123", good) == 200)
        files = sorted(x.name for x in pathlib.Path(d).iterdir())
        check("final save writes edits.vid.json plus a timestamped copy",
              "edits.vid.json" in files and len(files) == 3, files)
        srv.shutdown()

# ------------------------------------------------ service library (Subtitle Studio)
# Everything below uses invented sentences: the repo is public.

# sha256 of what the CLIs wrote for _GOLD_* BEFORE the library work, so "the skill
# is unchanged" is checked against the old output, not against the new code.
_GOLD_CUES  = "8b9a1d8d7cd8be92c740237c7951da469a8b52f7a7205bd0030ef7bfa98c7557"
_GOLD_SPLIT = "7e4173fe0f187d5f89e2d1b60e32a189217c54fe22f60876fc4b2eeebd0696e8"
_GOLD_STACK = "82d8937ed8c3d76084aa2dba81da09981853ad7ee6140043a2b5b0b28ed67f35"
_LONG_FA = "اما وقتی به متن عبری این فرمان عمیق‌تر نگاه کنیم، معنایش خیلی بیشتر از این است و باید با دقت بخوانیم."
_ZH = "但其实当我们深入看这条诫命的希伯来文，它的意思远不止于此，远远不止于此。"
_GOLD_SENTS = [
    {"start": 0.0, "end": 8.0, "text": " ".join(["word"] * 30), "kind": "speech"},
    {"start": 8.1, "end": 9.0, "text": "Amen.", "kind": "speech"},
    {"start": 9.5, "end": 30.0, "text": "la la la", "kind": "song"},
    {"start": 30.0, "end": 31.0, "text": "Okay.", "kind": "speech"},
    {"start": 32.0, "end": 36.0, "text": "A plain line.", "kind": "speech"}]
_GOLD_ZH = {0: _ZH, 1: "阿们。", 3: "好。", 4: "一行普通的话。"}
_GOLD_FA = {0: _LONG_FA, 1: "آمین.", 3: "خب.", 4: "یک خط ساده."}

def _sha(path):
    import hashlib
    return hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()

def test_byte_identical_defaults():
    print("\nbuild_bilingual / bilingual_ass: the CLI output has not moved")
    with tempfile.TemporaryDirectory() as d:
        d = pathlib.Path(d); (d / "b").mkdir()
        (d / "m.json").write_text(json.dumps({"offset": 100.0, "sentences": _GOLD_SENTS}))
        for lang, tr in (("zh", _GOLD_ZH), ("fa", _GOLD_FA)):
            (d / "b" / f"{lang}_0.json").write_text(json.dumps(
                {"translations": [{"id": i, "lang": 0, lang: t} for i, t in tr.items()]}, ensure_ascii=False))
        py = sys.executable; here = pathlib.Path(__file__).parent
        subprocess.run([py, str(here / "build_bilingual.py"), str(d / "m.json"), str(d / "b"), str(d / "c.json")],
                       check=True, capture_output=True)
        check("both languages: cues JSON byte-identical", _sha(d / "c.json") == _GOLD_CUES)
        for lay, gold in (("split", _GOLD_SPLIT), ("stacked", _GOLD_STACK)):
            subprocess.run([py, str(here / "bilingual_ass.py"), str(d / "c.json"), str(d / "o.ass"),
                            "--start", "100", "--layout", lay], check=True, capture_output=True)
            check(f"ASS ({lay}) byte-identical with no --style", _sha(d / "o.ass") == gold)

def _sents_with_sid(sents):
    return [{**s, "sid": f"s{n + 1:04d}"} for n, s in enumerate(sents)]

def test_cues_language_agnostic():
    print("\nbuild_cues: one language or two, keyed by sid")
    import build_bilingual
    sents = _sents_with_sid(_GOLD_SENTS)
    tr = {"zh": {f"s{i + 1:04d}": t for i, t in _GOLD_ZH.items()},
          "fa": {f"s{i + 1:04d}": t for i, t in _GOLD_FA.items()}}
    both = build_bilingual.build_cues(sents, tr, ["fa", "zh"])
    legacy = build_bilingual.build({"sentences": _GOLD_SENTS}, _GOLD_ZH, _GOLD_FA, 0.0)
    strip = lambda cs: [{k: v for k, v in c.items() if k != "id"} for c in cs]
    check("both languages: same cues as the index-keyed builder", strip(both) == strip(legacy))
    check("cue ids are the stable sids", {c["id"] for c in both} == {"s0001", "s0002", "s0004", "s0005"}, both)
    check("the song line has no cue", all(c["id"] != "s0003" for c in both))
    fa_only = build_bilingual.build_cues(sents, tr, ["fa"])
    zh_only = build_bilingual.build_cues(sents, tr, ["zh"])
    check("fa only: no zh key anywhere", fa_only and all("fa" in c and "zh" not in c for c in fa_only), fa_only[:1])
    check("zh only: no fa key anywhere", zh_only and all("zh" in c and "fa" not in c for c in zh_only), zh_only[:1])
    check("zh only is converted to Traditional", any(c["zh"] == "阿們。" for c in zh_only))
    check("one-language cues still never overlap",
          all(a["end"] <= b["start"] for cs in (fa_only, zh_only) for a, b in zip(cs, cs[1:])))
    check("a one-language long line is still cut to fit",
          all(len(c["fa"]) <= build_bilingual.fa.MAX_CHARS for c in fa_only))
    sp = build_bilingual.build_cues(sents, tr, ["fa", "zh"], span=(30.0, 40.0))
    check("span keeps only sentences starting inside it", {c["id"] for c in sp} == {"s0004", "s0005"}, sp)
    cut = [{"sid": "s0001", "start": 98.0, "end": 105.0, "kind": "speech", "text": "A line the cut lands inside."},
           {"sid": "s0002", "start": 90.0, "end": 99.0, "kind": "speech", "text": "Ends before the span."},
           {"sid": "s0003", "start": 108.0, "end": 115.0, "kind": "speech", "text": "A line running past the end."}]
    ctr = {l: {s["sid"]: "x" if l == "fa" else "好" for s in cut} for l in ("fa", "zh")}
    ov = build_bilingual.build_cues(cut, {"fa": {k: "سلام" for k in ctr["fa"]}, "zh": ctr["zh"]}, ["fa", "zh"], span=(100.0, 110.0))
    check("a sentence the cut lands inside keeps its tail, clipped to the span start",
          [c["id"] for c in ov] == ["s0001", "s0003"] and ov[0]["start"] == 100.0, ov)
    check("a sentence running past the span end is clipped to it", ov[-1]["end"] <= 110.0, ov)
    gap = build_bilingual.build_cues(sents, {"zh": tr["zh"], "fa": {"s0001": tr["fa"]["s0001"]}}, ["fa", "zh"])
    check("a sentence missing a chosen language is skipped", {c["id"] for c in gap} == {"s0001"}, gap)
    for bad in ([], ["en"], ["fa", "xx"]):
        try:
            build_bilingual.build_cues(sents, tr, bad); ok = False
        except ValueError:
            ok = True
        check(f"langs {bad} rejected", ok)

def _style(layout="split", **over):
    sub = lambda lang: {"lang": lang, "size": "L", "pos": "bottom", "look": "outline", "color": "white", **over.get(lang, {})}
    return {"layout": layout, "subs": [sub("fa"), sub("zh")]}

def test_style_json():
    print("\nbilingual_ass --style: validated, mapped, escaped")
    import bilingual_ass as B
    cues = [{"start": 100.0, "end": 103.0, "zh": "阿們。", "fa": "آمین.", "en": "Amen.", "id": "s0001"}]
    def style_row(out, name):
        return re.search(rf"Style: {name},[^\n]*", out)[0].split(",")
    # fields: 0 name, 1 font, 2 size, 3 primary, ..., 15 BorderStyle, 16 Outline, 17 Shadow, 18 Align, 21 MarginV
    check("house style as style JSON equals today's split output",
          B.ass(cues, 100.0, style=_style("split")) == B.ass(cues, 100.0, "split"))
    check("stacked style JSON equals today's stacked output",
          B.ass(cues, 100.0, style=_style("stacked")) == B.ass(cues, 100.0, "stacked"))
    out = B.ass(cues, 100.0, style=_style("custom", zh={"size": "M"}, fa={"size": "XL", "color": "yellow"}))
    z, f = style_row(out, "ZH"), style_row(out, "FA")
    check("sizes: M -> 70, XL -> 112 (+4 for Farsi)", z[2] == "70" and f[2] == "116", (z[2], f[2]))
    check("yellow maps to BGR yellow, white stays white", f[3] == "&H0000FFFF" and z[3] == "&H00FFFFFF", (f[3], z[3]))
    check("custom, both bottom: Farsi stacked above Chinese",
          f[18] == "2" and z[18] == "2" and int(f[21]) == 22 + int(70 * 1.15) - 12, (f[21], z[21]))
    out = B.ass(cues, 100.0, style=_style("custom", fa={"pos": "top"}, zh={"look": "box"}))
    z, f = style_row(out, "ZH"), style_row(out, "FA")
    check("custom: per-sub position", f[18] == "8" and z[18] == "2")
    check("box look is BorderStyle 3 with no shadow; outline is 1", z[15] == "3" and z[17] == "0" and f[15] == "1")
    out = B.ass(cues, 100.0, style=_style("custom", fa={"pos": "top"}, zh={"pos": "top"}))
    z, f = style_row(out, "ZH"), style_row(out, "FA")
    check("custom, both top: Chinese hangs below Farsi", f[18] == z[18] == "8" and int(z[21]) > int(f[21]))
    out = B.ass(cues, 100.0, style=_style("split", fa={"pos": "bottom"}, zh={"pos": "top"}))
    check("split overrides per-sub pos (Farsi top, Chinese bottom)",
          style_row(out, "FA")[18] == "8" and style_row(out, "ZH")[18] == "2")
    one = {"layout": "split", "subs": [{"lang": "zh", "size": "L", "pos": "top", "look": "outline", "color": "white"}]}
    out = B.ass(cues, 100.0, style=one)
    check("one sub: only that language's style and dialogue",
          "Style: FA" not in out and "Dialogue: 0,0:00:00.00,0:00:03.00,ZH" in out and ",FA,," not in out
          and style_row(out, "ZH")[18] == "8")

    bad = [None, [], {}, {"layout": "split"}, {**_style(), "extra": 1}, _style("grid"),
           {"layout": "split", "subs": []}, {"layout": "split", "subs": _style()["subs"] * 2},
           {"layout": "split", "subs": [_style()["subs"][0]] * 2},
           _style("split", fa={"size": "XXL"}), _style("split", zh={"pos": "middle"}),
           _style("split", zh={"look": "glow"}), _style("split", fa={"color": "#ff0000"}),
           _style("split", fa={"size": ["L"]}), _style("split", fa={"color": {"a": 1}}),
           {"layout": "split", "subs": [{"lang": "en", "size": "L", "pos": "top", "look": "box", "color": "white"}]},
           {"layout": "split", "subs": [{"lang": "fa", "size": "L"}]},
           {"layout": "split", "subs": [{**_style()["subs"][0], "font": "Comic Sans"}]}, {"layout": "split", "subs": "fa"}]
    rejected = 0
    for b in bad:
        try:
            B.validate_style(b)
        except ValueError:
            rejected += 1
    check("every malformed or off-enum style is rejected", rejected == len(bad), f"{rejected}/{len(bad)}")
    with tempfile.TemporaryDirectory() as d:
        d = pathlib.Path(d)
        (d / "c.json").write_text(json.dumps(cues)); (d / "s.json").write_text(json.dumps(_style("grid")))
        r = subprocess.run([sys.executable, str(pathlib.Path(__file__).parent / "bilingual_ass.py"),
                            str(d / "c.json"), str(d / "o.ass"), "--style", str(d / "s.json")],
                           capture_output=True, text=True)
        check("CLI refuses a bad --style and writes nothing", r.returncode != 0 and not (d / "o.ass").exists(), r.stderr)
        (d / "s.json").write_text(json.dumps(_style("split")))
        r = subprocess.run([sys.executable, str(pathlib.Path(__file__).parent / "bilingual_ass.py"),
                            str(d / "c.json"), str(d / "o.ass"), "--start", "100", "--style", str(d / "s.json")],
                           capture_output=True, text=True)
        check("CLI accepts a good --style", r.returncode == 0 and "Style: FA" in (d / "o.ass").read_text(), r.stderr)

    nasty = [{"start": 0.0, "end": 2.0, "zh": "好{\\an8}的\\N行}", "fa": "خط {\\pos(1,1)} \\n", "en": "", "id": "x"}]
    out = B.ass(nasty)
    body = [l for l in out.splitlines() if l.startswith("Dialogue")]
    check("braces and backslashes in cue text cannot open an override block",
          all(not re.search(r"(?<!\\)\{", l.split(",,", 1)[1]) for l in body)
          and "\\N" not in body[0] and "\\n" not in body[1], body)
    check("escaped brace is libass's own \\{", "好\\{" in body[0])
    check("a newline in a cue cannot split the Dialogue line", len(B.esc("a\nb").splitlines()) == 1)
    only_fa = B.ass([{"start": 0.0, "end": 2.0, "fa": "سلام", "en": "", "id": "x"}])
    check("one-language cues render without the other key (no style)",
          "Dialogue: 0,0:00:00.00,0:00:02.00,FA" in only_fa and ",ZH,," not in only_fa)

def _ref_pick(cues, n_even):
    """qa_bilingual.pick exactly as it was before one-language cues."""
    dur = lambda c: max(c["end"] - c["start"], .01)
    chosen = [max(range(len(cues)), key=lambda k: cjk.visual_len(cues[k]["zh"])),
              max(range(len(cues)), key=lambda k: len(cues[k]["fa"])),
              max(range(len(cues)), key=lambda k: cjk.visual_len(cues[k]["zh"]) / dur(cues[k])),
              max(range(len(cues)), key=lambda k: len(cues[k]["fa"]) / dur(cues[k]))]
    step = max(len(cues) / max(n_even, 1), 1)
    chosen += [int(i * step) for i in range(n_even)]
    seen, out = set(), []
    for k in chosen:
        if k not in seen and k < len(cues):
            seen.add(k); out.append(k)
    return out

def test_qa_one_language():
    print("\nqa_bilingual: cues with one language, style-aware frames")
    import qa_bilingual as Q, bilingual_ass as B
    both = [{"start": 0.0, "end": 3.0, "zh": "阿們。", "fa": "آمین.", "en": "Amen.", "id": "a"},
            {"start": 3.5, "end": 4.0, "zh": "這是一行相當長的中文字幕內容。", "fa": "این یک خط خیلی طولانی است که باید خوانده شود.", "en": "x", "id": "b"},
            {"start": 5.0, "end": 9.0, "zh": "好。", "fa": "خب.", "en": "y", "id": "c"}]
    only = lambda l: [{k: v for k, v in c.items() if k in ("start", "end", "en", "id", l)} for c in both]
    check("both languages: pick is what it always was", Q.pick(both, 2) == _ref_pick(both, 2), Q.pick(both, 2))
    check("both languages: the short cue is still warned about",
          any("only 0.50s" in w for w in Q.text_checks(both)[1]))
    for l in ("zh", "fa"):
        iss, warn = Q.text_checks(only(l))
        check(f"{l} only: text checks run without the other key", not iss, iss)
        check(f"{l} only: pick works", Q.pick(only(l), 2) and all(k < 3 for k in Q.pick(only(l), 2)))
    bad = only("fa"); bad[0]["fa"] = "الله"
    check("fa only: Farsi problems still reported", any("fa" in i for i in Q.text_checks(bad)[0]))
    blank = only("zh"); blank[0]["zh"] = " "
    check("zh only: an empty line is still an issue", any("empty" in i for i in Q.text_checks(blank)[0]))
    check("pick on no cues is empty", Q.pick([], 3) == [])
    # frames: stub fonts and ffmpeg, look at the ASS it wrote
    real_run, real_fonts = Q.subprocess.run, B.check_fonts
    Q.subprocess.run = lambda cmd, **k: None
    B.check_fonts = lambda: None
    try:
        with tempfile.TemporaryDirectory() as d:
            st = _style("custom", fa={"color": "yellow", "pos": "top"})
            Q.frames(only("fa"), "v.mp4", pathlib.Path(d), "split", 1, style={**st, "subs": [st["subs"][0]]})
            txt = (pathlib.Path(d) / "qa.ass").read_text(encoding="utf-8")
            check("frames: the style reaches the QA ASS (yellow, top, fa only)",
                  "&H0000FFFF" in txt and "Style: ZH" not in txt and re.search(r"Style: FA,.*,8,60,60", txt))
            Q.frames(both, "v.mp4", pathlib.Path(d), "split", 1)
            check("frames: no style is the old layout output",
                  (pathlib.Path(d) / "qa.ass").read_text(encoding="utf-8") == B.ass(both, 0.0, "split"))
    finally:
        Q.subprocess.run, B.check_fonts = real_run, real_fonts

# a synthetic recording: announcements, a song block, the "sermon", a trailing song
def _asr_fixture(blocks):
    segs, t = [], 0.0
    for kind, n, dur, gap in blocks:
        for k in range(n):
            words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
                     "india", "juliet", "kilo", "lima"][: (12 if kind == "song" else 6)]
            words[-1] += "."
            step = dur / len(words)
            ws = [{"w": (" " if j else "") + w, "s": round(t + j * step, 3),
                   "e": round(t + (j + 1) * step - 0.02, 3), "p": 0.9} for j, w in enumerate(words)]
            segs.append({"start": t, "end": t + dur, "text": " ".join(words), "words": ws})
            t += dur + gap
    return {"offset": 0.0, "segments": segs}

_RECORDING = [("speech", 6, 4.0, 1.0), ("song", 4, 20.0, 0.5), ("speech", 120, 4.0, 1.0), ("song", 4, 20.0, 0.5)]

def _write_asr(d, blocks=_RECORDING):
    (pathlib.Path(d) / "asr_en.json").write_text(json.dumps(_asr_fixture(blocks)), encoding="utf-8")

def test_service_sentences_and_span():
    print("\nservice: stable sentence ids, song kinds kept, span guess")
    import service
    with tempfile.TemporaryDirectory() as d:
        w = pathlib.Path(d); _write_asr(w)
        s1 = service.make_sentences(w)
        sids = [s["sid"] for s in s1]
        check("sids are s0001.. in order and unique", sids == [f"s{n:04d}" for n in range(1, len(s1) + 1)])
        kinds = {s["kind"] for s in s1}
        check("song lines are kept with their kind", "song" in kinds and "speech" in kinds, kinds)
        check("hash is sha1(text)[:12]", all(len(s["hash"]) == 12 and s["hash"] == service.text_hash(s["text"]) for s in s1))
        check("same text, same hash; different text, different hash",
              service.text_hash("Hello.") == service.text_hash("Hello.") != service.text_hash("Hello!"))
        # a re-run must not renumber: even if the ASR file changed underneath
        _write_asr(w, [("speech", 3, 4.0, 1.0)])
        s2 = service.make_sentences(w)
        check("a re-run returns the same ids and sentences (never renumbered)", s2 == s1)
        check("sentences_marked.json is written for the CLI tools",
              json.loads((w / "sentences_marked.json").read_text())["sentences"][0]["sid"] == "s0001")
        a, b = service.guess_span(s1)
        sermon = [s for s in s1 if s["kind"] == "speech"][6:]
        check("span starts at the first sermon line, after the song block",
              abs(a - sermon[0]["start"]) < 1e-6, (a, sermon[0]["start"]))
        check("span ends at the last speech line before the trailing song",
              abs(b - sermon[-1]["end"]) < 1e-6, (b, sermon[-1]["end"]))
    mk = lambda ss: [{"sid": f"s{n}", "start": a, "end": b, "text": "x", "kind": k} for n, (k, a, b) in enumerate(ss)]
    sents = mk([("speech", 0, 5), ("song", 10, 200), ("speech", 210, 300), ("halluc", 300, 301),
                ("speech", 305, 900), ("song", 905, 1000)])
    check("hallucinated filler between speech does not break the stretch",
          service.guess_span(sents) == (210, 900), service.guess_span(sents))
    bridged = mk([("speech", 0, 5), ("song", 10, 200), ("speech", 210, 600), ("song", 600, 620), ("speech", 620, 900)])
    check("a short 'song' inside the sermon (a slow quotation) is bridged",
          service.guess_span(bridged) == (210, 900), service.guess_span(bridged))
    check("no song at all: the longest stretch of speech",
          service.guess_span(mk([("speech", 0, 50), ("speech", 400, 900)])) == (400, 900))
    check("silence over two minutes ends a stretch",
          service.guess_span(mk([("speech", 0, 50), ("song", 60, 200), ("speech", 210, 300), ("speech", 500, 580)]))
          == (210, 300))
    check("nothing but song: no span guessed, whole range returned",
          service.guess_span(mk([("song", 0, 100)])) == (0.0, 100))

def test_service_audio_checks():
    print("\nservice: probe, verify_source, extract_audio, frames")
    import service
    def ff(*args):
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-y", *args], check=True)
    with tempfile.TemporaryDirectory() as d:
        w = pathlib.Path(d)
        tone, quiet, vid = w / "tone.wav", w / "quiet.wav", w / "v.mp4"
        ff("-f", "lavfi", "-i", "sine=frequency=300:duration=4", "-c:a", "pcm_s16le", str(tone))
        ff("-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "4", "-c:a", "pcm_s16le", str(quiet))
        ff("-f", "lavfi", "-i", "testsrc=size=640x360:rate=10:duration=4", "-f", "lavfi",
           "-i", "sine=frequency=300:duration=4", "-c:v", "mpeg4", "-c:a", "aac", "-shortest", str(vid))
        p = service.probe(tone)
        check("probe reads duration and loudness", abs(p["duration"] - 4) < 0.1 and p["loudness_lufs"] > -50, p)
        check("probe sees digital silence as very quiet", service.probe(quiet)["loudness_lufs"] <= -60)
        def raises(*a, **k):
            try:
                service.verify_source(*a, **k); return False
            except service.SourceError as e:
                return str(e)
        check("a good source passes", service.verify_source(tone, expected_duration=4)["duration"] > 3.5)
        m = raises(quiet)
        check("silent audio is refused with a clear message", m and "silent" in m, m)
        m = raises(tone, expected_duration=10)
        check("a truncated source is refused", m and "truncated" in m, m)
        check("1% short is tolerated, 3% short is not",
              not raises(tone, expected_duration=4.03) and raises(tone, expected_duration=4.5))
        os.environ["SUBS_MAX_SOURCE_HOURS"] = str(2 / 3600)       # a 2-second cap
        try:
            m = raises(tone)
            check("a source over the length cap is refused before anything else", m and "hours long" in m, m)
            os.environ["SUBS_MAX_SOURCE_HOURS"] = "1"
            check("raised, the same file passes", not raises(tone))
        finally:
            os.environ.pop("SUBS_MAX_SOURCE_HOURS", None)
        check("default cap is four hours", service.max_source_seconds() == 4 * 3600)
        r = service.extract_audio(vid, w / "work")
        info = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=sample_rate,channels,codec_name",
                               "-of", "csv=p=0", str(r["wav"])], capture_output=True, text=True).stdout.strip()
        check("wav is 16 kHz mono pcm", info == "pcm_s16le,16000,1", info)
        check("m4a for the web editor exists and is small", r["m4a"].stat().st_size > 0
              and r["m4a"].stat().st_size < 100_000)
        check("meta.json says offset 0 for asr.py", json.loads((w / "work/meta.json").read_text())["offset"] == 0.0)
        m1 = r["wav"].stat().st_mtime_ns
        service.extract_audio(vid, w / "work")
        check("extract_audio is idempotent", r["wav"].stat().st_mtime_ns == m1)
        fr = service.frames(vid, w / "work", n=5)
        wd = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=width", "-of", "csv=p=0", str(fr[0])],
                            capture_output=True, text=True).stdout.strip()
        check("frames: n JPEGs, 1280 wide", len(fr) == 5 and all(p.exists() for p in fr) and wd == "1280", wd)
        check("no half-written temp files left behind", not list((w / "work").rglob("tmp-*")))

def test_service_transcribe_and_suspects():
    print("\nservice: transcribe prompt and suspects mapping")
    import service, asr, asr_suspects
    calls = []
    real = asr.transcribe
    def fake(wav, model, language="en", initial_prompt=None):
        calls.append(initial_prompt)
        ws = [{"word": " hello", "start": 0.0, "end": 0.5, "probability": 0.2},
              {"word": " world.", "start": 0.5, "end": 1.0, "probability": 0.95}]
        return {"segments": [{"start": 0.0, "end": 1.0, "text": " hello world.", "words": ws}]}
    asr.transcribe = fake
    try:
        with tempfile.TemporaryDirectory() as d:
            w = pathlib.Path(d)
            segs = service.transcribe(w, ["Zorblax", "Quillon"])
            check("vocab reaches Whisper as the initial prompt", "Zorblax" in calls[0] and "Quillon" in calls[0], calls)
            check("segments keep word confidence", segs[0]["words"][0]["p"] == 0.2)
            service.transcribe(w, ["Zorblax"])
            check("transcribe is idempotent (no second decode)", len(calls) == 1)
            sents = service.make_sentences(w)
            wrote = {}
            real_main = asr_suspects.main
            def fake_main(a):
                wrote["vocab"] = a.vocab
                (pathlib.Path(a.workdir) / "asr_suspects.json").write_text(json.dumps({"prompt": "", "suspects": {
                    "0": {"en": "hello world.", "low": [[0, "hello", 0.2]], "mean_p": 0.6, "alts": {"turbo+vocab": "Hallo world."}}}}))
            asr_suspects.main = fake_main
            try:
                got = service.suspects(w, ["Zorblax"])
            finally:
                asr_suspects.main = real_main
            check("suspects come back per sid with the shaky words and alternatives",
                  got == {sents[0]["sid"]: {"words": ["hello"], "mean_p": 0.6,
                                            "alts": {"turbo+vocab": "Hallo world."}, "en": "hello world."}}, got)
            check("vocab is passed to the re-hearing", wrote["vocab"] == "Zorblax")
    finally:
        asr.transcribe = real
    check("asr.transcribe still works with no prompt (CLI signature)", asr.transcribe is real)

# ------------------------------------------------ provider
class _Http:
    """A stub transport: replies come from a script, every request is recorded."""
    def __init__(self, replies):
        self.replies, self.calls = list(replies), []
    def __call__(self, url, headers, body, timeout=0):
        self.calls.append((url, headers, json.loads(body)))
        status, text = self.replies.pop(0) if self.replies else (200, "")
        return status, text if isinstance(text, bytes) else text.encode("utf-8")

def _chat(text):
    return (200, json.dumps({"choices": [{"message": {"content": text}}], "usage": {"prompt_tokens": 5, "completion_tokens": 7}}))

def _batch(n):
    return {"context_before": ["Earlier line."],
            "sentences": [{"sid": f"s{i:04d}", "start": i, "end": i + 1, "en": f"Line {i}."} for i in range(1, n + 1)]}

def test_provider():
    print("\nprovider: backends, translate_batch retry-on-missing, resolve")
    import os, provider as P
    env = {"AZURE_OPENAI_ENDPOINT": "https://example.invalid/", "AZURE_OPENAI_DEPLOYMENT": "dep",
           "AZURE_OPENAI_KEY": "sk-azure-secret", "ANTHROPIC_API_KEY": "sk-ant-secret"}
    old = {k: os.environ.get(k) for k in env}; os.environ.update(env)
    try:
        # --- azure
        h = _Http([_chat('{"translations": []}')])
        az = P.make_provider("azure", http=h)
        az.complete("SYS", "USER")
        url, hd, body = h.calls[0]
        check("azure: deployment URL with api-version", url.startswith("https://example.invalid/openai/deployments/dep/chat/completions?api-version="), url)
        check("azure: key in the api-key header, system + user messages",
              hd["api-key"] == "sk-azure-secret" and [m["role"] for m in body["messages"]] == ["system", "user"])
        check("azure: token usage is tallied", az.usage == {"input": 5, "output": 7}, az.usage)
        # --- spend guard hooks: checked before every paid request, charged after
        seen = []
        h = _Http([(500, "boom"), _chat("a"), _chat("b")])
        gp = P.make_provider("azure", http=h, sleep=lambda s: None)
        gp.before_call = lambda: seen.append("check")
        gp.after_call = lambda n: seen.append(n)
        gp.complete("s", "u"); gp.complete("s", "u")
        check("guard: a check before each attempt (a retry is a paid call), a charge for each reply",
              seen == ["check", "check", 12, "check", 12], seen)
        class Stop(RuntimeError): pass
        def deny(): raise Stop("budget")
        h = _Http([_chat("a")])
        gp = P.make_provider("azure", http=h); gp.before_call = deny
        try:
            gp.complete("s", "u"); stopped = False
        except Stop:
            stopped = True
        check("guard: a refusal stops the request before it is sent", stopped and not h.calls)
        # --- claude
        h = _Http([(200, json.dumps({"content": [{"type": "text", "text": "ok"}], "usage": {"input_tokens": 3, "output_tokens": 4}}))])
        cl = P.make_provider("claude", http=h)
        check("claude: returns the text", cl.complete("SYS", "USER") == "ok")
        url, hd, body = h.calls[0]
        check("claude: default model, key header, cached system block",
              body["model"] == "claude-opus-5-5" and hd["x-api-key"] == "sk-ant-secret"
              and body["system"][0]["cache_control"] == {"type": "ephemeral"} and url.endswith("/v1/messages"))
        check("claude: model is configurable", P.make_provider("claude", model="claude-x", http=_Http([])).model == "claude-x")
        # --- errors never leak the key
        h = _Http([(401, "bad key")])
        try:
            P.make_provider("claude", http=h).complete("s", "u"); msg = ""
        except P.ProviderError as e:
            msg = str(e)
        check("HTTP errors are clear and never contain the key", "401" in msg and "sk-ant-secret" not in msg, msg)
        slept = []
        h = _Http([(429, "slow"), (529, "busy"), (200, json.dumps({"content": [{"type": "text", "text": "fine"}]}))])
        check("429/5xx are retried with backoff",
              P.make_provider("claude", http=h, sleep=slept.append).complete("s", "u") == "fine" and len(slept) == 2)
        del os.environ["ANTHROPIC_API_KEY"]
        try:
            P.make_provider("claude", http=_Http([])).complete("s", "u"); msg = ""
        except P.ProviderError as e:
            msg = str(e)
        check("a missing key is a clear error that names the variable only", msg == "ANTHROPIC_API_KEY is not set", msg)
        os.environ["ANTHROPIC_API_KEY"] = env["ANTHROPIC_API_KEY"]
        try:
            P.make_provider("gemini"); ok = False
        except P.ProviderError:
            ok = True
        check("unknown provider name is rejected", ok)
        # --- worker: through the website, no key on this machine
        class _Api(Exception):
            def __init__(self, status, body):
                super().__init__(f"{status}: {body}"); self.status, self.body = status, body
        sent, replies = [], []
        def post(body):
            sent.append(body)
            r = replies.pop(0)
            if isinstance(r, Exception): raise r
            return r
        def reply(text, used=30):
            return {"choices": [{"message": {"content": text}}], "usage": {"prompt_tokens": 5, "completion_tokens": 7},
                    "budget": {"used": used, "budget": 100, "remaining": 100 - used}}
        saved = {k: os.environ.pop(k) for k in ("AZURE_OPENAI_KEY", "ANTHROPIC_API_KEY") if k in os.environ}
        try:
            wp = P.make_provider("worker", post=post, sleep=lambda s: None)
            budgets = []
            wp.on_budget = budgets.append
            replies.append(reply("hello"))
            check("worker: returns the text with no API key in the environment", wp.complete("SYS", "USER") == "hello")
            check("worker: sends only messages and max_completion_tokens (the Worker fixes the model)",
                  sent[0] == {"messages": [{"role": "system", "content": "SYS"}, {"role": "user", "content": "USER"}], "max_completion_tokens": 16000}, sent[0])
            check("worker: usage is tallied and the Worker's budget is passed on",
                  wp.usage == {"input": 5, "output": 7} and budgets == [{"used": 30, "budget": 100, "remaining": 70}])
            check("worker: max_completion_tokens never exceeds the Worker's cap", (replies.append(reply("x")) or wp.complete("s", "u", max_tokens=99999)) == "x" and sent[-1]["max_completion_tokens"] == 16000)
            charged = []
            wp.after_call = charged.append
            replies.extend([_Api(502, '{"error":"upstream"}'), reply("again")])
            check("worker: a 502 is retried like any 5xx", wp.complete("s", "u") == "again" and len(sent) == 4 and charged == [12])
            replies.append(_Api(402, '{"error":"This video has used up its AI budget","code":"budget_exceeded"}'))
            try:
                wp.complete("s", "u"); msg = ""
            except P.ProviderError as e:
                msg = str(e)
            check("worker: a spent budget (402) is final, not retried, and says why", "used up its AI budget" in msg and not replies, msg)
            class StaleEpoch(Exception): pass
            replies.append(StaleEpoch("lease lost"))
            try:
                wp.complete("s", "u"); raised = False
            except StaleEpoch:
                raised = True
            check("worker: a lost lease stops the stage (not swallowed as a provider error)", raised)
            replies.extend([OSError("offline"), OSError("offline"), OSError("offline")])
            try:
                wp.complete("s", "u"); msg = ""
            except P.ProviderError as e:
                msg = str(e)
            check("worker: an unreachable website is a provider error after retries", "HTTP 503" in msg and "could not be reached" in msg, msg)
            try:
                P.make_provider("worker"); ok = False
            except P.ProviderError:
                ok = True
            check("worker: needs a job to talk through", ok)
        finally:
            os.environ.update(saved)

        # --- translate_batch
        class Stub(P.Provider):
            """Replies from a script of {sid: text} dicts; records what it was asked."""
            def __init__(self, script):
                super().__init__(); self.script, self.asked, self.systems = list(script), [], []
            def complete(self, system, user, max_tokens=0):
                self.systems.append(system); self.asked.append(json.loads(user))
                r = self.script.pop(0)
                en = {x["id"]: x["en"] for x in self.asked[-1]["sentences"]}
                return r if isinstance(r, str) else json.dumps(
                    {"translations": [{"id": k, "zh": v, "en_head": " ".join(en.get(k, "").split()[:3])}
                                      for k, v in r.items()]})
        brief, gloss = "BRIEF TEXT", '{"Grace": "恩典"}'
        full = {"s0001": "一", "s0002": "二", "s0003": "三"}
        st = Stub([full])
        got = P.translate_batch(st, "zh", _batch(3), brief, gloss)
        check("translate_batch returns {sid: text}", got == full, got)
        check("system prompt carries the brief and glossary verbatim",
              "BRIEF TEXT" in st.systems[0] and '{"Grace": "恩典"}' in st.systems[0])
        check("the batch goes in with its seam context", st.asked[0]["context_before"] == ["Earlier line."]
              and [s["id"] for s in st.asked[0]["sentences"]] == ["s0001", "s0002", "s0003"])
        st = Stub([{"s0001": "一", "s0003": "三"}, {"s0002": "二"}])
        got = P.translate_batch(st, "zh", _batch(3), brief, gloss)
        check("missing ids are asked for again, and only those",
              got == full and [s["id"] for s in st.asked[1]["sentences"]] == ["s0002"], st.asked[1])
        check("the retry keeps the context and the same system prompt",
              st.asked[1]["context_before"] == ["Earlier line."] and st.systems[0] == st.systems[1])
        st = Stub([{"s0001": "一"}, {}, {}, {}, {}, {"s0002": "never asked a 3rd round"}])
        got = P.translate_batch(st, "zh", _batch(3), brief, gloss)
        check("a few missing lines are asked for one by one, plainly told, at most 2 rounds; then the hole is left",
              got == {"s0001": "一"} and len(st.asked) == 5
              and all(len(a["sentences"]) == 1 and "Right?" in a["instruction"] for a in st.asked[1:]), (got, len(st.asked)))
        many = _batch(14)
        st = Stub([{}, {x["sid"]: "好" for x in many["sentences"]}])
        got = P.translate_batch(st, "zh", many, brief, gloss)
        check("a whole lost part is asked for again as a part, not line by line",
              len(got) == 14 and len(st.asked) == 2 and len(st.asked[1]["sentences"]) == 14, len(st.asked))
        fenced = json.dumps({"translations": [{"id": "s0001", "zh": "一",
                                               "en_head": " ".join(_batch(1)["sentences"][0]["en"].split()[:3])}]},
                            ensure_ascii=False)
        st = Stub(["not json at all", "```json\n" + fenced + "\n```"])
        got = P.translate_batch(st, "zh", _batch(1), brief, gloss)
        check("bad JSON counts as an attempt; a code fence is tolerated", got == {"s0001": "一"}, got)
        st = Stub([{"s0001": "一", "s9999": "stray", "s0002": "  "}, {"s0002": "二"}])
        got = P.translate_batch(st, "zh", _batch(2), brief, gloss)
        check("ids nobody asked for are ignored; blank text counts as missing", got == {"s0001": "一", "s0002": "二"}, got)
        en3 = [x["en"] for x in _batch(3)["sentences"]]
        head = lambda i: " ".join(en3[i].split()[:3])
        shifted = json.dumps({"translations": [
            {"id": "s0001", "zh": "一", "en_head": head(0)},
            {"id": "s0002", "zh": "三", "en_head": head(2)},
            {"id": "s0003", "zh": "?", "en_head": "Something else entirely"}]})
        st = Stub([shifted, {"s0002": "二"}, {"s0003": "三"}])
        got = P.translate_batch(st, "zh", _batch(3), brief, gloss)
        check("a reply shifted by a line is caught by en_head and those ids are asked again",
              got == full and [[x["id"] for x in a["sentences"]] for a in st.asked[1:]] == [["s0002"], ["s0003"]], (got, st.asked[1:]))
        check("en_head is lenient on case and punctuation, strict on words",
              P.head_matches("Grace, it's free!", "GRACE it's") and not P.head_matches("Grace, it's free!", "grace is")
              and not P.head_matches("Grace is free", "") and P.head_matches("", "anything"))
        st = Stub([json.dumps({"translations": [{"id": "s0001", "fa": "یک", "en_head": head(0)}]})])
        check("lang picks the output key (fa)", P.translate_batch(st, "fa", _batch(1), brief, gloss) == {"s0001": "یک"})
        b, g = P.load_brief("fa")
        check("load_brief reads the Farsi brief and glossary as files", "Persian" in b and "bible_books" in g)

        # --- resolve
        lines = [{"sid": "s0001", "start": 5, "text": "Welcome to Harpete Church.", "low": [[2, "Harpete", 0.2]],
                  "alts": {"turbo+vocab": "Welcome to Heartbeat Church."}},
                 {"sid": "s0002", "start": 9, "text": "We open the book."}]
        reply = json.dumps({"fixes": [
            {"id": "s0001", "en": "Welcome to Heartbeat Church.", "confidence": "high", "why": "church name"},
            {"id": "s0002", "en": "We open the book.", "confidence": "low", "why": "unchanged"},
            {"id": "s7777", "en": "nope", "confidence": "high", "why": "unknown id"}]})
        class One(P.Provider):
            def complete(self, system, user, max_tokens=0, retries=None):
                self.seen = (system, user); return reply
        o = One()
        res = P.resolve(o, lines, vocab=["Heartbeat Church"])
        check("resolve -> {sid: {suggest, why}}; unchanged lines and unknown ids dropped",
              list(res) == ["s0001"] and res["s0001"]["suggest"] == "Welcome to Heartbeat Church."
              and res["s0001"]["why"] == "church name", res)
        check("resolver prompt is the brief; suspects are marked like asr_review.md",
              "ASR resolver brief" in o.seen[0] and "s0001 [0:05] ** Welcome to {?Harpete?} Church." in o.seen[1]
              and "alt turbo+vocab:" in o.seen[1] and "s0002 [0:09] We open" in o.seen[1])
        class Junk(P.Provider):
            def complete(self, *a, **k): return "sorry, I cannot"
        check("an unparseable resolver reply yields no suggestions, not a crash", P.resolve(Junk(), lines) == {})

        # --- names pass (invented names: the repo is public)
        NM = [{"right": "Zorbo", "heard": ["Zorbow", "Zor Bo", "Zorboo"], "always": True, "why": ""},
              {"right": "Quillan", "heard": ["Killian"], "always": False, "why": ""}]
        nl = [{"sid": "s0001", "text": "Zorbow is here."}, {"sid": "s0002", "text": "We pray."}]
        class NamesP(P.Provider):
            def __init__(self, reply): super().__init__(); self.reply, self.seen = reply, []
            def complete(self, system, user, max_tokens=0, retries=None):
                self.seen.append((system, user))
                if isinstance(self.reply, Exception): raise self.reply
                return self.reply
        np_ = NamesP(json.dumps({"names": [{"right": "Zorbo", "heard": ["Zorbow", " Zor Bo ", "Zorbo", 7, "Zorbow's"], "always": True, "why": "speaker"},
                                           {"right": "Quillan", "heard": []}, {"right": "", "heard": ["x"]}, "junk"]}))
        got = P.names(np_, nl, ["Heartbeat Church"], P.service_block("Sunday Zorbo", "Speakers: Zorbo"))
        check("names: one call, parsed and cleaned", len(np_.seen) == 1 and got == [{"right": "Zorbo", "heard": ["Zorbow", "Zor Bo"], "always": True, "why": "speaker"}], got)
        check("names: prompt has vocab, service and one `sid text` row per line",
              np_.seen[0][0].startswith(P.NAMES_SYSTEM) and "Heartbeat Church" in np_.seen[0][0] and "## This service" in np_.seen[0][0]
              and "Speakers: Zorbo" in np_.seen[0][0] and np_.seen[0][1] == "s0001 Zorbow is here.\ns0002 We pray.")
        try:
            P.names(NamesP(P.ProviderError("503")), nl); raised = False
        except P.ProviderError:
            raised = True
        check("names: a ProviderError propagates (the stage skips the pass)", raised and P.names(NamesP("sorry"), nl) == [])
        check("apply_names: whole words, possessive, multi-word, case",
              P.apply_names("Zorbow's here and Zor Bo and Zor-Bo.", NM) == "Zorbo's here and Zorbo and Zorbo."
              and P.apply_names("ZORBOW SAID", NM) == "ZORBO SAID"
              and P.apply_names("Zorbowing and azorbow", NM) == "Zorbowing and azorbow")
        check("apply_names: always:false is not applied", P.apply_names("Killian came", NM) == "Killian came")
        mres = P.merge_name_fixes({"s0002": {"suggest": "We pray, Zor Bo.", "decision": "fix"}},
                                  nl + [{"sid": "s0003", "text": "Killian too."}], NM)
        check("merge_name_fixes: plain fix on any line, resolver fix cleaned, always:false untouched",
              mres["s0001"]["decision"] == "fix" and mres["s0001"]["suggest"] == "Zorbo is here."
              and mres["s0002"]["suggest"] == "We pray, Zorbo." and "s0003" not in mres, mres)
        asked = P.merge_name_fixes({"s0001": {"suggest": "x", "decision": "ask", "options": ["a", "b"]}}, nl, NM)
        check("merge_name_fixes: an ask stays an ask, with the name fixed in its first option",
              asked["s0001"]["decision"] == "ask" and asked["s0001"]["options"] == ["Zorbo is here.", "a", "b"] and asked["s0001"]["suggest"] == "x", asked)
        check("merge_name_fixes: a note gives way to the certain fix",
              P.merge_name_fixes({"s0001": {"suggest": "x", "decision": "note", "options": ["x"]}}, nl, NM)["s0001"]["decision"] == "fix")
        check("merge_name_fixes: a resolver fix the names turn back into the heard line is dropped",
              "s0001" not in P.merge_name_fixes({"s0001": {"suggest": "Zorbo is here.", "decision": "fix"}}, [{"sid": "s0001", "text": "Zorbo is here."}], NM))
        JOY = [{"right": "Joi", "heard": ["Joy", "Joyy"], "always": True}]
        check("apply_names: an ordinary word is refused, an invented form is not; case-sensitive", P.apply_names("Joy and Joyy", JOY) == "Joy and Joi"
              and P.apply_names("zorbow", NM) == "zorbow")
        check("apply_names: longest form first across names",
              P.apply_names("Zork Bix and Zork", [{"right": "Aaa", "heard": ["Zork"], "always": True}, {"right": "Bbb", "heard": ["Zork Bix"], "always": True}]) == "Bbb and Aaa")
        PL = [{"right": "Zorbo", "heard": ["Zorbow", "Zorbows"], "always": True}]
        check("apply_names: a plural keeps its s", P.apply_names("Zorbows and Zorbow", PL) == "Zorbos and Zorbo" and P.apply_names("ZORBOWS", PL) == "ZORBOS")
        check("names: a heard form already spelled right (vocab / notes) is dropped",
              P._clean_names({"names": [{"right": "Zorbo", "heard": ["Zorbow", "Quillan", "Vexa Lune"], "always": True}]}, ["Quillan"], "Guest: Vexa Lune")[0]["heard"] == ["Zorbow"])
        check("cap: a long deletion next to a name word is not name-only",
              not P.name_only_change("a one two three four five six Zorbow b", "a Zorbo b", NM)
              and not P.name_only_change("a totally different words here b", "a Zorbo b", NM)
              and not P.name_only_change("a Zorbow b", "a Quillan b", NM)
              and not P.name_only_change("a Zorbowe b", "a Zorbo b", NM)
              and P.name_only_change("a very Zorbow b", "a Zorbo b", NM))
        before = "a " + " and ".join(["Zorbow"] * (P.FIX_MAX_CHANGED_WORDS + 2)) + " b"
        after = before.replace("Zorbow", "Zorbo")
        ff = {"decision": "fix", "confidence": "high", "en": after}
        check("cap: a name-only rewrite may exceed FIX_MAX_CHANGED_WORDS, others may not",
              P.decide(ff, before) == "note" and P.decide(ff, before, NM) == "fix"
              and P.name_only_change("a Zor Bo b", "a Zorbo b", NM) and not P.name_only_change(before, before.replace(" b", " c"), NM))
        class Seen(P.Provider):
            def __init__(self): super().__init__(); self.systems = []
            def complete(self, system, user, max_tokens=0, retries=None):
                self.systems.append(system); return '{"fixes":[]}'
        sp = Seen()
        P.resolve(sp, [{"sid": f"s{i:04d}", "start": i, "text": f"line {i}"} for i in range(1, 300)], chunk=250, names=NM,
                  service=P.service_block("T", "Speakers: Zorbo"))
        check("resolve: every part's prompt carries the names and the service",
              len(sp.systems) == 2 and all("## Names in this sermon (from the whole transcript)" in x
              and '- Zorbo: heard as "Zorbow", "Zor Bo", "Zorboo"' in x and '- Quillan: heard as "Killian" (only where the sentence fits)' in x
              and "## This service" in x for x in sp.systems))

        # --- resolve in parts: one call for a whole sermon outran the Worker's 110 s (2026-12-13)
        many = [{"sid": f"s{i:04d}", "start": i, "text": f"line {i} word"} for i in range(1, 251)]
        class Parts(P.Provider):
            def __init__(self, fail=()):
                super().__init__(); self.users, self.fail, self.tries = [], set(fail), []
            def complete(self, system, user, max_tokens=0, retries=None):
                self.users.append(user); self.tries.append(retries)
                if len(self.users) in self.fail:
                    raise P.ProviderError("worker returned HTTP 503: the AI service did not answer in time: try again")
                asked = [ln.split()[0] for ln in user.split("Lines to check:")[-1].split("Context only (after)")[0].splitlines()
                         if ln.startswith("s")]
                # the model also "fixes" a context-only line: that must be ignored
                ctx = "s0121" if len(self.users) == 1 else asked[0]
                return json.dumps({"fixes": [{"id": sid, "en": "fixed " + sid} for sid in asked + [ctx]]})
        pp, seen = Parts(), []
        res = P.resolve(pp, many, chunk=120, context=6, on_part=lambda i, n, e: seen.append((i, n, e)))
        check("resolve: 250 lines go as 3 parts of at most 120, one call each, retrying once",
              len(pp.users) == 3 and pp.tries == [2, 2, 2] and [s[:2] for s in seen] == [(1, 3), (2, 3), (3, 3)], seen)
        check("resolve: each part carries 6 context lines either side, marked context only",
              "Context only (after):\ns0121" in pp.users[0] and "Context only (before):\ns0115" in pp.users[1]
              and "s0127" not in pp.users[0], pp.users[0][-300:])
        check("resolve: fixes from every part are merged; fixes for context-only lines are not taken from that part",
              len(res) == 250 and res["s0121"]["suggest"] == "fixed s0121", len(res))
        pp, seen = Parts(fail={2}), []
        res = P.resolve(pp, many, chunk=120, on_part=lambda i, n, e: seen.append((i, n, e)))
        check("resolve: a part whose call fails is skipped and reported; the rest still count",
              len(pp.users) == 3 and isinstance(seen[1][2], P.ProviderError) and seen[0][2] is None
              and "s0001" in res and "s0130" not in res and "s0241" in res, (seen, len(res)))
        calls = []
        class Flaky(P.Provider):
            name = "worker"
            def _request(self, system, user, max_tokens): return ("u", {}, {})
            def _parse(self, obj): return json.dumps({"fixes": []})
        fl = Flaky(http=lambda u, h, b: (calls.append(1), (503, b"timeout"))[1], sleep=lambda s: None)
        seen = []
        P.resolve(fl, many[:10], on_part=lambda i, n, e: seen.append(e))
        check("resolve: a 503 is retried once (2 calls) and then skipped, not raised",
              len(calls) == 2 and isinstance(seen[0], P.ProviderError), (len(calls), seen))

        # --- the AI check decides (2026-12-13): the runner enforces the rules over an over-eager model
        t = "We read Romans twelve verse two."
        D = P.decide
        check("decide: a sure, small fix is applied", D({"decision": "fix", "en": "We read Romans 12:2.", "confidence": "high"}, t) == "fix")
        check("decide: a fix the model is not sure of is never applied; without a change of meaning it is only a note",
              D({"decision": "fix", "en": "We read Romans 12:3.", "confidence": "low"}, t) == "note")
        check("decide: an unsure fix that changes the meaning needs a look",
              D({"decision": "fix", "en": "We read Romans 11:2.", "confidence": "low", "meaning_changes": True}, t) == "ask")
        check("decide: 'ask' without a change of meaning is demoted (the model over-flags)",
              D({"decision": "ask", "en": "We read Romans twelve, verse two.", "confidence": "low", "meaning_changes": False}, t) == "note")
        check("decide: a sure fix that rewrites too much is not applied silently",
              D({"decision": "fix", "en": "Today we are going to read together from the book of Romans.", "confidence": "high", "meaning_changes": True}, t) == "ask"
              and D({"decision": "fix", "en": "Today we are going to read together from the book of Romans.", "confidence": "high"}, t) == "note")
        check("decide: keep is keep; an older reply (no decision) reads as fix-if-high",
              D({"decision": "keep", "confidence": "high"}, t) == "keep"
              and D({"en": "We read Romans 12:2.", "confidence": "high"}, t) == "fix"
              and D({"en": "We read Romans 12:3.", "confidence": "low"}, t) == "note")
        over = [{"sid": f"s{i:04d}", "start": i, "text": f"line {i} word", "low": [[1, str(i), 0.2]]} for i in range(1, 201)]
        class Eager(P.Provider):
            call_kind = None
            def complete(self, system, user, max_tokens=0, retries=None):
                fx = []
                for ln in user.splitlines():
                    if ln.startswith("s") and "**" in ln:
                        sid = ln.split()[0]; i = int(sid[1:])
                        if i % 10 == 0:
                            fx.append({"id": sid, "decision": "ask", "en": f"line {i} ward", "confidence": "low", "meaning_changes": True, "options": [f"line {i} word"]})
                        elif i % 3 == 0:
                            fx.append({"id": sid, "decision": "fix", "en": f"line {i} world", "confidence": "high"})
                        else:   # the model flags everything else too, unsure and meaning nothing
                            fx.append({"id": sid, "decision": "ask", "en": f"line {i} words", "confidence": "low", "meaning_changes": False})
                return json.dumps({"fixes": fx})
        e, done = Eager(), set()
        res = P.resolve(e, over, checked=done)
        asks = [k for k, v in res.items() if v["decision"] == "ask"]
        fixes = [k for k, v in res.items() if v["decision"] == "fix"]
        check("resolve: 200 suspect lines, the model asks about all of them; only 20 need a look, 60 are fixed",
              len(asks) == 20 and len(fixes) == 60 and len(done) == 200 and e.call_kind == "resolve", (len(asks), len(fixes)))
    finally:
        for k, v in old.items():
            if v is None: os.environ.pop(k, None)
            else: os.environ[k] = v

if __name__ == "__main__":
    for t in (test_cjk, test_build, test_provenance, test_shift, test_range_server, test_apply_edits,
              test_no_overlap_ever, test_416_keepalive, test_apply_edits_exit_code, test_preview_cleans_up,
              test_preview_uses_absolute_timeline, test_check_batches,
              test_halluc_loops, test_offset_staleness_guard,
              test_style_shadow, test_preview_honours_style_flags,
              test_back_reaches_the_encode, test_to_traditional,
              test_latin, test_merge_join, test_english_track, test_no_song, test_bilingual,
              test_asr_fixes, test_editor_save_endpoint,
              test_byte_identical_defaults, test_cues_language_agnostic, test_style_json,
              test_service_sentences_and_span, test_service_audio_checks,
              test_service_transcribe_and_suspects, test_provider, test_qa_one_language, test_eval_provider):
        try:
            t()
        except Exception as e:
            import traceback; traceback.print_exc()
            FAIL.append(f"{t.__name__} raised {type(e).__name__}")
    print(f"\n{len(PASS)} passed, {len(FAIL)} failed")
    if FAIL:
        print("failures:"); [print("  -", f) for f in FAIL]
    sys.exit(1 if FAIL else 0)
