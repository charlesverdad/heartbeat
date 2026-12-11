#!/usr/bin/env python3
"""Runner unit tests: python3 runner/test_runner.py (no network, no ffmpeg)."""
import hashlib, io, os, pathlib, signal, subprocess, sys, tempfile, time, unittest, urllib.error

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

    # The Worker's R2 video endpoints, in memory: parts are checked by MD5 like the real ones.
    part_size = 10
    stored = None
    started = 0
    damage_once = 0
    sent = None

    def video_start(self, name, size, md5):
        self.started += 1
        self.video = {"name": name, "size": size, "md5": md5}
        self.stored = self.stored if self.stored is not None else {}
        self.sent = self.sent or []
        parts = -(-size // self.part_size)
        return {"key": f"out/{name[:-4]}-r2.mp4", "size": size, "part_size": self.part_size, "parts": parts,
                "have": {str(n): hashlib.md5(d).hexdigest() for n, d in self.stored.items()}}

    def video_part(self, n, data, md5):
        if self.damage_once:
            self.damage_once -= 1
            raise client.ApiError(422, '{"error":"damaged","code":"part_md5"}')
        assert hashlib.md5(data).hexdigest() == md5
        self.stored[n] = data
        self.sent.append(n)
        return {"n": n}

    def video_complete(self):
        blob = b"".join(self.stored[n] for n in sorted(self.stored))
        self.blob = blob
        return {"ok": True, "key": "out/x", "size": len(blob), "md5": hashlib.md5(blob).hexdigest()}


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


class R2Delivery(unittest.TestCase):
    """The default: upload to the website's own storage; no rclone, no Google."""

    def run_it(self, work, jc, deliver_to=None):
        job = {"langs": ["fa"], "date": "2026-12-13", "render_rev": 2, "source_kind": "drive", "source_id": "x"}
        jc.ex = {"job": job}
        old = os.environ.pop("SUBS_DELIVER_TO", None)
        if deliver_to is not None:
            os.environ["SUBS_DELIVER_TO"] = deliver_to
        try:
            stages.stage_delivering(jc, job, work)
        finally:
            os.environ.pop("SUBS_DELIVER_TO", None)
            if old is not None:
                os.environ["SUBS_DELIVER_TO"] = old

    def test_targets_default_to_r2_and_drive_is_opt_in(self):
        self.assertEqual(client.delivery_targets(""), (True, None))
        self.assertEqual(client.delivery_targets("r2"), (True, None))
        self.assertEqual(client.delivery_targets("gdrive:HBC Media/Translated Sermons/"), (False, "gdrive:HBC Media/Translated Sermons"))
        self.assertEqual(client.delivery_targets("r2, gdrive:X"), (True, "gdrive:X"))
        with self.assertRaises(SystemExit):
            client.delivery_targets("gdrive:A,gdrive:B")
        old = os.environ.pop("SUBS_DELIVER_TO", None)
        try:
            self.assertEqual(daemon.delivers(), ["r2"])
            os.environ["SUBS_DELIVER_TO"] = "r2,gdrive:X"
            self.assertEqual(daemon.delivers(), ["r2", "drive"])
            os.environ["SUBS_DELIVER_TO"] = "gdrive:X"
            self.assertEqual(daemon.delivers(), ["drive"])
        finally:
            os.environ.pop("SUBS_DELIVER_TO", None)
            if old is not None:
                os.environ["SUBS_DELIVER_TO"] = old

    def test_uploads_in_parts_with_the_whole_file_md5_and_never_touches_rclone(self):
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            data = bytes(range(37))
            (work / "render-r2.mp4").write_bytes(data)
            jc = FakeJob()
            orig = subprocess.run
            subprocess.run = lambda *a, **k: self.fail("rclone must not run for an r2-only delivery")
            try:
                self.run_it(work, jc)
            finally:
                subprocess.run = orig
            self.assertEqual(jc.blob, data)
            self.assertEqual(jc.video["md5"], hashlib.md5(data).hexdigest())
            self.assertEqual(jc.video["name"], "Heartbeat-2026-12-13-sermon-fa-1080p.mp4")
            self.assertEqual(jc.sent, [1, 2, 3, 4])
            self.assertEqual(jc.intents, [], "no Drive receipt")
            self.assertTrue((work / ".done").exists())
            stage, kw = jc.reports[-1]
            self.assertEqual((stage, kw["ok"]), ("delivering", True))
            self.assertIn("r2", kw["data"]["delivered"])
            self.assertNotIn("drive", kw["data"]["delivered"])
            self.assertTrue(any(kw.get("progress") == 1.0 for _, kw in jc.reports), "progress is reported")

    def test_resumes_with_the_parts_the_worker_already_holds(self):
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            data = bytes(range(37))
            (work / "render-r2.mp4").write_bytes(data)
            jc = FakeJob()
            jc.stored = {1: data[:10], 2: data[10:20], 3: b"stale-data"}   # part 3 differs from the file's
            self.run_it(work, jc)
            self.assertEqual(jc.sent, [3, 4], "parts 1 and 2 matched by MD5 and were skipped; 3 was re-sent")
            self.assertEqual(jc.blob, data)

    def test_a_damaged_part_is_sent_again_but_other_errors_fail_the_stage(self):
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            (work / "render-r2.mp4").write_bytes(b"0123456789abc")
            jc = FakeJob()
            jc.damage_once = 1
            self.run_it(work, jc)
            self.assertEqual(jc.blob, b"0123456789abc")
            jc2 = FakeJob()
            jc2.damage_once = 5
            with self.assertRaises(client.ApiError):
                self.run_it(work, jc2)

    def test_upload_gone_restarts_from_the_start_once(self):
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            (work / "render-r2.mp4").write_bytes(b"0123456789abc")

            class Gone(FakeJob):
                gone = 1

                def video_part(self, n, data, md5):
                    if n == 2 and self.gone:
                        self.gone -= 1
                        self.stored = {}   # the Worker cleared its rows
                        raise client.ApiError(410, '{"error":"x","code":"upload_gone"}')
                    return super().video_part(n, data, md5)
            jc = Gone()
            self.run_it(work, jc)
            self.assertEqual(jc.started, 2)
            self.assertEqual(jc.blob, b"0123456789abc")

            class AlwaysGone(FakeJob):
                def video_part(self, n, data, md5):
                    raise client.ApiError(410, '{"error":"x","code":"upload_gone"}')
            jc2 = AlwaysGone()
            with self.assertRaises(client.ApiError):
                self.run_it(work, jc2)
            self.assertEqual(jc2.started, 2, "one restart, then give up")

    def test_stale_epoch_stops_the_upload(self):
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            (work / "render-r2.mp4").write_bytes(b"0123456789abc")

            class Lost(FakeJob):
                def video_part(self, n, data, md5):
                    raise client.StaleEpoch("lease lost")
            with self.assertRaises(client.StaleEpoch):
                self.run_it(work, Lost())

    def test_a_done_receipt_is_not_uploaded_again_and_needs_no_render(self):
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)   # no render file: nothing pending, so no re-render either
            jc = FakeJob()
            jc.receipts = [{"kind": "r2", "lang": "", "rev": 2, "state": "done", "key": "out/x-r2.mp4"}]
            self.run_it(work, jc)
            self.assertEqual(jc.started, 0)
            self.assertEqual(jc.reports[-1][1]["data"]["delivered"], {"r2": "out/x-r2.mp4"})

    def test_a_deleted_receipt_uploads_again(self):
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            (work / "render-r2.mp4").write_bytes(b"0123456789")
            jc = FakeJob()
            jc.receipts = [{"kind": "r2", "lang": "", "rev": 2, "state": "deleted", "key": "out/x-r2.mp4"}]
            self.run_it(work, jc)
            self.assertEqual(jc.started, 1)

    def test_both_targets_deliver_to_each(self):
        with tempfile.TemporaryDirectory() as d:
            work, dest = pathlib.Path(d) / "w", pathlib.Path(d) / "out"
            work.mkdir()
            dest.mkdir()
            (work / "render-r2.mp4").write_bytes(b"video-bytes")
            jc = FakeJob()
            self.run_it(work, jc, deliver_to=f"r2,{dest}")
            self.assertEqual(jc.blob, b"video-bytes")
            self.assertEqual((dest / "Heartbeat-2026-12-13-sermon-fa-1080p.mp4").read_bytes(), b"video-bytes")
            delivered = jc.reports[-1][1]["data"]["delivered"]
            self.assertIn("r2", delivered)
            self.assertIn("drive", delivered)

    def test_missing_render_asks_for_a_rerender_when_r2_is_pending(self):
        with tempfile.TemporaryDirectory() as d:
            jc = FakeJob()
            self.run_it(pathlib.Path(d), jc)
            self.assertEqual(jc.reports, [("delivering", {"ok": True, "goto": "rendering"})])

    def test_client_sends_epoch_and_part_md5(self):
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
        jc.video_part(3, b"abc", "m" * 32)
        self.assertEqual(seen[0].full_url, "https://x.test/video/api/runner/jobs/j1/video/parts/3")
        self.assertEqual(seen[0].get_method(), "PUT")
        self.assertEqual(seen[0].get_header("X-epoch"), "4")
        self.assertEqual(seen[0].get_header("X-part-md5"), "m" * 32)
        jc.video_start("a.mp4", 5, "m" * 32)
        self.assertIn(b'"epoch": 4', seen[1].data)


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
