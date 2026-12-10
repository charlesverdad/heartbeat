#!/usr/bin/env python3
"""Runner unit tests: python3 runner/test_runner.py (no network, no ffmpeg)."""
import io, os, pathlib, signal, subprocess, sys, tempfile, time, unittest, urllib.error

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import stages, daemon, client  # noqa: E402


class StageHelpers(unittest.TestCase):
    def test_srt_times_and_only_present_language(self):
        cues = [{"start": 61.5, "end": 63.25, "fa": "سلام"}, {"start": 64, "end": 65, "zh": "你好"}]
        out = stages.srt(cues, "fa", 0.0)
        self.assertEqual(out, "1\n00:01:01,500 --> 00:01:03,250\nسلام\n")

    def test_out_name(self):
        self.assertEqual(stages.out_name({"langs": ["fa", "zh"], "date": "2026-12-13"}),
                         "Heartbeat-2026-12-13-sermon-fa-zhHant-1080p.mp4")
        self.assertEqual(stages.out_name({"langs": ["zh"], "date": None}), "Heartbeat-undated-sermon-zhHant-1080p.mp4")

    def test_current_cues_drops_stale_translations(self):
        ex = {"job": {"langs": ["fa"], "span_start": 0, "span_end": 100},
              "sentences": [{"sid": "s0001", "start": 1, "end": 4, "kind": "speech", "text": "Hello there friends.", "hash": "aaa"},
                            {"sid": "s0002", "start": 5, "end": 8, "kind": "speech", "text": "Second line here.", "hash": "bbb"},
                            {"sid": "s0003", "start": 9, "end": 12, "kind": "song", "text": "la la", "hash": "ccc"}],
              "translations": [{"sid": "s0001", "lang": "fa", "text": "سلام دوستان", "en_hash": "aaa"},
                               {"sid": "s0002", "lang": "fa", "text": "کهنه", "en_hash": "OLD"}]}
        cues = stages.current_cues(ex)
        self.assertEqual([c["id"] for c in cues], ["s0001"])

    def test_find_source_ignores_partial_downloads(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            (p / "tmp-yt.mp4").write_bytes(b"x")
            self.assertIsNone(stages.find_source(p))
            (p / "source.mov").write_bytes(b"x")
            self.assertEqual(stages.find_source(p).name, "source.mov")


class Sweep(unittest.TestCase):
    def test_sweep_keeps_active_jobs_and_small_files(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            for job in ("old", "active"):
                (p / job).mkdir()
                (p / job / "source.mp4").write_bytes(b"\0" * 60_000_001)
                (p / job / "cues.json").write_text("[]")
                (p / job / ".done").write_text("1")   # finished: the sweep may take its media
            orig = daemon.disk_free_gb
            calls = iter([0, 0, 999])  # low, low, then enough after one deletion
            daemon.disk_free_gb = lambda _p: next(calls)
            try:
                daemon.sweep(p, keep_job_ids={"active"})
            finally:
                daemon.disk_free_gb = orig
            self.assertFalse((p / "old" / "source.mp4").exists())
            self.assertTrue((p / "old" / "cues.json").exists())
            self.assertTrue((p / "active" / "source.mp4").exists())


class SweepSafety(unittest.TestCase):
    def setUp(self):
        self.orig = daemon.disk_free_gb
        daemon.disk_free_gb = lambda _p: 0

    def tearDown(self):
        daemon.disk_free_gb = self.orig

    def test_unfinished_job_keeps_its_media(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            (p / "waiting").mkdir()
            (p / "waiting" / "source.mp4").write_bytes(b"\0" * 60_000_001)   # no .done marker
            daemon.sweep(p)
            self.assertTrue((p / "waiting" / "source.mp4").exists())

    def test_vanishing_file_does_not_crash_the_sweep(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            (p / "j").mkdir()
            (p / "j" / ".done").write_text("1")
            (p / "j" / "a.mp4").write_bytes(b"\0" * 60_000_001)
            real = pathlib.Path.stat

            def flaky(self, *a, **k):
                if self.name == "a.mp4":
                    raise FileNotFoundError(self)
                return real(self, *a, **k)
            pathlib.Path.stat = flaky
            try:
                daemon.sweep(p)
            finally:
                pathlib.Path.stat = real


class DaemonHelpers(unittest.TestCase):
    def test_version_compare_is_numeric(self):
        self.assertGreater(daemon.version_tuple("0.10.0"), daemon.version_tuple("0.9.0"))
        self.assertEqual(daemon.version_tuple("0.1.0"), (0, 1, 0))

    def test_kill_stale_stage_kills_the_group_and_ignores_strangers(self):
        with tempfile.TemporaryDirectory() as d:
            job = pathlib.Path(d)
            child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", "stages.py"],
                                     start_new_session=True)
            (job / "stage.pid").write_text(str(child.pid))
            self.assertTrue(daemon.kill_stale_stage(job))
            self.assertIsNotNone(child.wait(timeout=10))
            # a pid that is not a stage runner is left alone
            other = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], start_new_session=True)
            (job / "stage.pid").write_text(str(other.pid))
            self.assertFalse(daemon.kill_stale_stage(job))
            self.assertIsNone(other.poll())
            other.kill()
            other.wait()


class Overlaps(unittest.TestCase):
    def test_overlap_is_trimmed_not_blocking(self):
        cues = [{"start": 1.0, "end": 5.0, "fa": "a"}, {"start": 4.0, "end": 6.0, "fa": "b"}]
        stages.fix_overlaps(cues)
        self.assertEqual(cues[0]["end"], 4.0)
        self.assertEqual(cues[1]["start"], 4.0)

    def test_same_start_nudges_the_later_cue(self):
        cues = [{"start": 1.0, "end": 5.0}, {"start": 1.0, "end": 6.0}]
        stages.fix_overlaps(cues)
        self.assertLessEqual(cues[0]["end"], cues[1]["start"])


class FakeJob:
    """Stands in for JobClient: records reports and receipts, never touches the network."""
    id = "ab12cd34-0000"
    epoch = 7

    def __init__(self, ex=None, taken=()):
        self.ex, self.taken = ex or {}, set(taken)
        self.reports, self.intents, self.receipts = [], [], []

    def export(self):
        return self.ex

    def deliveries(self):
        return list(self.receipts)

    def report(self, stage, **kw):
        self.reports.append((stage, kw))

    def delivery(self, kind, key, state, lang="", ref=None):
        if state == "intent" and key in self.taken:
            raise client.ApiError(409, '{"error":"x","code":"name_taken"}')
        self.intents.append(key)


class RenderQa(unittest.TestCase):
    def test_blocking_issues_go_back_to_check(self):
        job = {"langs": ["fa"], "span_start": 0, "span_end": 10, "render_rev": 1, "style": {}}
        jc = FakeJob({"job": job, "sentences": [], "translations": []})
        orig = stages.text_qa
        stages.text_qa = lambda cues: (["#0 fa 99 chars wide: x"], ["w"])
        try:
            stages.stage_rendering(jc, job, pathlib.Path(tempfile.gettempdir()))
        finally:
            stages.text_qa = orig
        stage, kw = jc.reports[0]
        self.assertEqual((stage, kw["ok"], kw["goto"]), ("rendering", True, "check"))
        self.assertEqual(kw["data"]["qa"]["issues"], ["#0 fa 99 chars wide: x"])

    def test_render_is_good_needs_marker_and_length(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            out, done = p / "r.mp4", p / "r.done"
            out.write_bytes(b"x")
            orig = stages.probe_duration
            stages.probe_duration = lambda _f: 100.4
            try:
                self.assertFalse(stages.render_is_good(out, done, 100))      # no marker
                done.write_text("1")
                self.assertTrue(stages.render_is_good(out, done, 100))
                self.assertFalse(stages.render_is_good(out, done, 90))       # wrong length
            finally:
                stages.probe_duration = orig


class Delivery(unittest.TestCase):
    def run_delivery(self, work, dest, jc):
        job = {"langs": ["fa"], "date": "2026-12-13", "render_rev": 2, "source_kind": "drive", "source_id": "x"}
        jc.ex = {"job": job}
        old = os.environ.get("SUBS_DELIVER_TO")
        os.environ["SUBS_DELIVER_TO"] = str(dest)
        try:
            stages.stage_delivering(jc, job, work)
        finally:
            if old is None:
                os.environ.pop("SUBS_DELIVER_TO")
            else:
                os.environ["SUBS_DELIVER_TO"] = old

    def test_missing_render_asks_for_a_rerender(self):
        with tempfile.TemporaryDirectory() as d:
            jc = FakeJob()
            self.run_delivery(pathlib.Path(d), pathlib.Path(d) / "out", jc)
            self.assertEqual(jc.reports, [("delivering", {"ok": True, "goto": "rendering"})])

    def test_name_taken_retries_with_job_tag_and_delivers_by_md5(self):
        with tempfile.TemporaryDirectory() as d:
            work, dest = pathlib.Path(d) / "w", pathlib.Path(d) / "out"
            work.mkdir()
            dest.mkdir()
            (work / "render-r2.mp4").write_bytes(b"video-bytes")
            jc = FakeJob(taken={"Heartbeat-2026-12-13-sermon-fa-1080p.mp4"})
            self.run_delivery(work, dest, jc)
            name = "Heartbeat-2026-12-13-sermon-fa-ab12cd-1080p.mp4"
            self.assertEqual(jc.intents[0], name)
            self.assertEqual((dest / name).read_bytes(), b"video-bytes")
            self.assertTrue((work / ".done").exists())

    def test_same_size_different_content_is_not_the_same_file(self):
        with tempfile.TemporaryDirectory() as d:
            work, dest = pathlib.Path(d) / "w", pathlib.Path(d) / "out"
            work.mkdir()
            dest.mkdir()
            (work / "render-r2.mp4").write_bytes(b"AAAA")
            (dest / "Heartbeat-2026-12-13-sermon-fa-1080p.mp4").write_bytes(b"BBBB")   # same size
            jc = FakeJob()
            self.run_delivery(work, dest, jc)
            self.assertEqual(jc.intents[0], "Heartbeat-2026-12-13-sermon-fa-r2-1080p.mp4")
            self.assertEqual((dest / "Heartbeat-2026-12-13-sermon-fa-1080p.mp4").read_bytes(), b"BBBB")


class Inputs(unittest.TestCase):
    def test_missing_audio_is_re_extracted_from_the_source(self):
        import service
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            (work / "source.mp4").write_bytes(b"x")
            calls = []
            orig = service.extract_audio
            service.extract_audio = lambda src, w: calls.append(src.name)
            try:
                stages.ensure_audio({"source_kind": "drive", "source_id": "x"}, work, None)
            finally:
                service.extract_audio = orig
            self.assertEqual(calls, ["source.mp4"])

    def test_missing_asr_is_downloaded_from_the_artifact(self):
        class Jc:
            def get_file(self, key, dest):
                assert key == "asr_en.json"
                pathlib.Path(dest).write_text("{}")
        with tempfile.TemporaryDirectory() as d:
            f = stages.ensure_asr({}, pathlib.Path(d), Jc())
            self.assertTrue(f.exists())


class ClientContract(unittest.TestCase):
    def test_get_file_sends_the_epoch_and_report_carries_goto(self):
        seen = []

        class Res(io.BytesIO):
            status = 200
            headers = {"content-type": "application/json"}

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def opener(req, timeout=None):
            seen.append(req)
            return Res(b"{}")
        jc = client.Client("https://x.test", "tok", opener=opener).job("j1", 4)
        with tempfile.TemporaryDirectory() as d:
            jc.get_file("asr_en.json", pathlib.Path(d) / "f")
        self.assertEqual(seen[0].get_header("X-epoch"), "4")
        jc.report("delivering", ok=True, goto="rendering")
        self.assertIn(b'"goto": "rendering"', seen[1].data)


if __name__ == "__main__":
    unittest.main()
