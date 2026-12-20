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
        self.reports, self.intents, self.receipts, self.local_receipts = [], [], [], []

    def export(self):
        return self.ex

    def deliveries(self):
        return list(self.receipts)

    def report(self, stage, **kw):
        self.reports.append((stage, kw))

    def delivery(self, kind, key, state, lang="", ref=None, size=None, md5=None):
        if state == "intent" and key in self.taken:
            raise client.ApiError(409, '{"error":"x","code":"name_taken"}')
        if kind == "local":
            self.local_receipts.append((key, state, ref, size, md5))
            return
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
        os.environ["SUBS_DELIVER_TO"] = "r2" if deliver_to is None else deliver_to
        try:
            stages.stage_delivering(jc, job, work)
        finally:
            os.environ.pop("SUBS_DELIVER_TO", None)
            if old is not None:
                os.environ["SUBS_DELIVER_TO"] = old

    def test_targets_default_to_a_local_folder_and_r2_and_drive_are_opt_in(self):
        home = os.path.expanduser("~/Movies/Subtitled Sermons")
        self.assertEqual(client.delivery_targets(""), (home, False, None))
        self.assertEqual(client.delivery_targets("local"), (home, False, None))
        self.assertEqual(client.delivery_targets("local:/tmp/out/"), ("/tmp/out", False, None))
        self.assertEqual(client.delivery_targets("local:~/Out Here"), (os.path.expanduser("~/Out Here"), False, None))
        self.assertEqual(client.delivery_targets("r2"), (None, True, None))
        self.assertEqual(client.delivery_targets("gdrive:HBC Media/Translated Sermons/"), (None, False, "gdrive:HBC Media/Translated Sermons"))
        self.assertEqual(client.delivery_targets("local:/tmp/o, r2, gdrive:X"), ("/tmp/o", True, "gdrive:X"))
        with self.assertRaises(SystemExit):
            client.delivery_targets("gdrive:A,gdrive:B")
        with self.assertRaises(SystemExit):
            client.delivery_targets("local:/a,local:/b")
        old = os.environ.pop("SUBS_DELIVER_TO", None)
        try:
            self.assertEqual(daemon.delivers(), ["local"])
            os.environ["SUBS_DELIVER_TO"] = "r2,gdrive:X"
            self.assertEqual(daemon.delivers(), ["r2", "drive"])
            os.environ["SUBS_DELIVER_TO"] = "local:/tmp/o,r2,gdrive:X"
            self.assertEqual(daemon.delivers(), ["local", "r2", "drive"])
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

    def test_llm_reads_the_streamed_answer_and_its_progress(self):
        def res(body, ctype):
            class Res(io.BytesIO):
                status = 200
                headers = {"content-type": ctype}

                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    return False
            return Res(body)
        reply = {"choices": [{"message": {"content": "ok"}}], "usage": {"prompt_tokens": 3, "completion_tokens": 1}}
        lines = [{"progress": {"tokens": 0}}, {"progress": {"tokens": 120}}, {"progress": {"tokens": 1240}}, {"done": reply}]
        seen, ticks = [], []

        def opener(req, timeout=None):
            seen.append((req, timeout))
            return res(b"".join(_json.dumps(x).encode() + b"\n" for x in lines), "application/x-ndjson; charset=utf-8")
        jc = client.Client("https://x.test", "tok", opener=opener).job("j1", 4)
        self.assertEqual(jc.llm({"messages": [], "kind": "resolve"}, on_progress=ticks.append), reply)
        self.assertEqual(ticks, [0, 120, 1240])
        self.assertIn("x-ndjson", seen[0][0].get_header("Accept"))
        self.assertEqual(seen[0][1], client.LLM_IDLE_S, "the timeout is per read: an idle timeout")
        # An error line becomes the same ApiError a plain HTTP error would.
        lines[:] = [{"progress": {"tokens": 5}}, {"error": {"status": 503, "code": "llm_upstream", "message": "the AI service stopped answering: try again"}}]
        with self.assertRaises(client.ApiError) as e:
            jc.llm({"messages": []})
        self.assertEqual(e.exception.status, 503)
        lines[:] = [{"error": {"status": 409, "code": "stale_epoch", "message": "lease lost"}}]
        with self.assertRaises(client.StaleEpoch):
            jc.llm({"messages": []})
        lines[:] = [{"progress": {"tokens": 5}}]   # the stream stopped without an answer
        with self.assertRaises(client.ApiError) as e:
            jc.llm({"messages": []})
        self.assertEqual(e.exception.status, 503)
        # An older Worker answers with one JSON object.
        jc2 = client.Client("https://x.test", "tok", opener=lambda req, timeout=None: res(_json.dumps(reply).encode(), "application/json")).job("j1", 4)
        self.assertEqual(jc2.llm({"messages": []}), reply)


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


# ---------------------------------------------------------------- security-review fixes

import contextlib, json as _json, threading  # noqa: E402
from unittest import mock  # noqa: E402

REPO = pathlib.Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "youtube" / "captions"))
sys.path.insert(0, str(REPO / "youtube" / "zh_subs"))
import redact  # noqa: E402


class NoWait:
    """Stands in for threading.Event: wait() returns at once, set after `runs` loop checks."""
    def __init__(self, runs=1):
        self.runs = runs

    def is_set(self):
        self.runs -= 1
        return self.runs < 0

    def wait(self, s=None):
        return False


def bare_runner(workdir, claim=None):
    r = daemon.Runner.__new__(daemon.Runner)
    r.workdir = pathlib.Path(workdir)
    r.stop = NoWait()
    r.lock = threading.Lock()
    r.active, r.children, r.busy_heavy = set(), set(), False

    class C:
        claims = []
        def claim(self, heavy_ok, version):
            C.claims.append(heavy_ok)
            return (None, None)
        def heartbeat(self, **kw):
            C.beat = kw
            return {}
        def expired(self):
            return self.expired_ids
        expired_ids = []
    C.claims = []
    r.client = C()
    return r


class DiskReserve(unittest.TestCase):
    def test_heavy_stages_are_not_claimed_below_the_reserve(self):
        with tempfile.TemporaryDirectory() as d:
            r = bare_runner(d)
            with mock.patch.object(daemon, "disk_free_gb", lambda _p: 12.0):
                r.slot_once(True, "heavy")
                self.assertEqual(r.client.claims, [], "no claim at all: the heavy slot sits out")
                r.slot_once(False, "light")
                self.assertEqual(r.client.claims, [False], "network-bound stages still go ahead")
            with mock.patch.object(daemon, "disk_free_gb", lambda _p: 80.0):
                r.slot_once(True, "heavy")
                self.assertEqual(r.client.claims, [False, True])

    def test_reserve_is_a_setting_and_defaults_to_30(self):
        with tempfile.TemporaryDirectory() as d:
            r = bare_runner(d)
            os.environ.pop("SUBS_MIN_FREE_GB", None)
            self.assertEqual(daemon.min_free_gb(), 30)
            with mock.patch.object(daemon, "disk_free_gb", lambda _p: 40.0):
                self.assertFalse(r.low_disk())
                os.environ["SUBS_MIN_FREE_GB"] = "50"
                try:
                    self.assertTrue(r.low_disk())
                    r.slot_once(True, "heavy")
                    self.assertEqual(r.client.claims, [])
                finally:
                    os.environ.pop("SUBS_MIN_FREE_GB")

    def test_low_disk_is_in_the_heartbeat(self):
        with tempfile.TemporaryDirectory() as d:
            r = bare_runner(d)
            for free, want in ((10.0, True), (60.0, False)):
                r.stop = NoWait()
                with mock.patch.object(daemon, "disk_free_gb", lambda _p, f=free: f), \
                        mock.patch.object(daemon, "git_commit", lambda: "x"), mock.patch.object(daemon, "delivers", lambda: ["r2"]):
                    r.heartbeat_loop()
                self.assertIs(r.client.beat["low_disk"], want)
                self.assertEqual(r.client.beat["disk_free_gb"], free)

    def test_sweep_runs_before_giving_up(self):
        with tempfile.TemporaryDirectory() as d:
            r = bare_runner(d)
            p = pathlib.Path(d)
            (p / "old").mkdir()
            (p / "old" / ".done").write_text("1")
            (p / "old" / "source.mp4").write_bytes(b"\0" * 60_000_001)
            free = iter([5.0, 5.0, 99.0, 99.0, 99.0, 99.0])   # low, low (sweep), enough after the deletion
            with mock.patch.object(daemon, "disk_free_gb", lambda _p: next(free)):
                r.slot_once(True, "heavy")
            self.assertFalse((p / "old" / "source.mp4").exists())
            self.assertEqual(r.client.claims, [True])


class ExpiredCleanup(unittest.TestCase):
    def test_expired_jobs_workdirs_go_active_and_odd_ids_stay(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            r = bare_runner(d)
            gone, busy, keep = "a" * 32, "b" * 32, "c" * 32
            for j in (gone, busy, keep):
                (p / j).mkdir()
                (p / j / "source.mp4").write_bytes(b"x")
            (p / "outside.txt").write_text("keep")
            r.client.expired_ids = [gone, busy, "../outside.txt", "..", "short", 5, None]
            r.active.add(busy)
            self.assertEqual(r.cleanup_expired(), 1)
            self.assertFalse((p / gone).exists())
            self.assertTrue((p / busy).exists() and (p / keep).exists() and (p / "outside.txt").exists())


class PurgedCleanup(unittest.TestCase):
    """The Worker lists jobs whose text it deleted (30 days after done) in the same list as expired ones:
    the runner removes their working folders, never anything outside the workdir, never the delivered video."""

    def test_purged_workdirs_go_with_path_safety_and_the_delivered_video_stays(self):
        with tempfile.TemporaryDirectory() as d, tempfile.TemporaryDirectory() as out:
            p = pathlib.Path(d)
            r = bare_runner(d)
            purged, busy, linked, upper = "d" * 32, "e" * 32, "f" * 32, "A" * 32
            for j in (purged, busy, upper):
                (p / j).mkdir()
                (p / j / "source.mp4").write_bytes(b"x")
                (p / j / "work.json").write_text("{}")
            video = pathlib.Path(out) / "Sermon.mp4"          # the deliverable lives outside the workdir
            video.write_bytes(b"video")
            target = pathlib.Path(out) / "target"
            target.mkdir()
            (target / "keep.txt").write_text("keep")
            (p / linked).symlink_to(target, target_is_directory=True)
            r.client.expired_ids = [purged, busy, linked, upper, "../" + target.name, str(target), purged[:31], purged + "0"]
            r.active.add(busy)
            self.assertEqual(r.cleanup_expired(), 1)
            self.assertFalse((p / purged).exists())
            self.assertTrue((p / busy).exists(), "a running stage's folder stays")
            self.assertTrue((p / upper).exists(), "only lower-case 32-hex ids are job folders")
            self.assertTrue(linked and (p / linked).is_symlink() and (target / "keep.txt").exists(), "a symlink is never followed or removed")
            self.assertEqual(video.read_bytes(), b"video")
            # Idempotent: the next listing finds nothing left to delete.
            self.assertEqual(r.cleanup_expired(), 0)


class FakeUsageJob(FakeJob):
    def __init__(self, used=0, budget=600000, **kw):
        super().__init__(**kw)
        self.used, self.budget, self.charged = used, budget, []

    def usage(self, tokens=0):
        self.used += tokens
        if tokens:
            self.charged.append(tokens)
        return {"used": self.used, "budget": self.budget, "remaining": max(0, self.budget - self.used)}


class TokenBudget(unittest.TestCase):
    ENV = {"AZURE_OPENAI_ENDPOINT": "https://example.invalid/", "AZURE_OPENAI_DEPLOYMENT": "dep", "AZURE_OPENAI_KEY": "k" * 20}

    def provider(self, tokens):
        import provider as P
        calls = []

        def http(url, headers, body, timeout=0):
            calls.append(1)
            return 200, _json.dumps({"choices": [{"message": {"content": '{"translations": []}'}}],
                                     "usage": {"prompt_tokens": tokens, "completion_tokens": 0}}).encode()
        with mock.patch.dict(os.environ, self.ENV):
            return P.make_provider("azure", http=http), calls

    def test_every_paid_call_is_charged_and_the_stop_is_before_the_call(self):
        prov, calls = self.provider(400_000)
        jc = FakeUsageJob()
        stages.guard(prov, jc)
        with mock.patch.dict(os.environ, self.ENV):
            prov.complete("s", "u")
            prov.complete("s", "u")          # 800k used: over, but the call that crossed it finished
            self.assertEqual(jc.charged, [400_000, 400_000])
            with self.assertRaises(stages.BudgetExceeded) as cm:
                prov.complete("s", "u")
        self.assertEqual(len(calls), 2, "no third paid request was sent")
        self.assertIn("used up its AI budget", str(cm.exception))

    def test_budget_is_read_from_the_worker_so_a_restart_does_not_reset_it(self):
        prov, calls = self.provider(10)
        jc = FakeUsageJob(used=600_000)       # a previous run already spent it all
        stages.guard(prov, jc)
        with mock.patch.dict(os.environ, self.ENV):
            with self.assertRaises(stages.BudgetExceeded):
                prov.complete("s", "u")
        self.assertEqual(calls, [])

    def test_translating_fails_when_the_budget_is_gone_without_calling_the_model(self):
        prov, calls = self.provider(10)
        job = {"langs": ["fa"]}
        ex = {"job": job, "todo": {"fa": ["s1"]},
              "sentences": [{"sid": "s1", "start": 0, "end": 2, "kind": "speech", "text": "Hello.", "hash": "h"}]}
        jc = FakeUsageJob(used=700_000, ex=ex)
        with mock.patch.object(stages, "provider", lambda *_a: prov), mock.patch.dict(os.environ, self.ENV):
            with self.assertRaises(stages.BudgetExceeded):
                stages.stage_translating(jc, job, pathlib.Path(tempfile.gettempdir()))
        self.assertEqual(calls, [])
        self.assertEqual(jc.reports, [])

    def test_a_failed_budget_stage_reports_a_plain_failure(self):
        jc = FakeUsageJob(used=700_000, ex={"job": {"langs": ["fa"]}, "todo": {"fa": ["s1"]}, "sentences": [
            {"sid": "s1", "start": 0, "end": 2, "kind": "speech", "text": "Hello.", "hash": "h"}]})
        prov, _ = self.provider(1)
        with mock.patch.object(stages, "provider", lambda *_a: prov), mock.patch.dict(os.environ, self.ENV), \
                mock.patch.object(stages, "secrets_into_env"), \
                mock.patch.object(stages, "Client", lambda *a: mock.Mock(job=lambda *b: jc)), \
                mock.patch.object(stages, "keychain_token", lambda n: "t"), \
                mock.patch.object(sys, "argv", ["stages.py", "translating", "a"*32, "1", "--base", "http://x", "--name", "n", "--workdir", tempfile.gettempdir()]), \
                contextlib.redirect_stdout(io.StringIO()):
            stages.main()
        stage, kw = jc.reports[-1]
        self.assertEqual((stage, kw["ok"]), ("translating", False))
        self.assertIn("AI budget", kw["error"])

    def test_client_usage_posts_the_epoch_and_tokens(self):
        seen = []

        class Res(io.BytesIO):
            status, headers = 200, {"content-type": "application/json"}
            def __enter__(self): return self
            def __exit__(self, *a): return False

        def opener(req, timeout=None):
            seen.append(req)
            return Res(b'{"used": 5, "budget": 9, "remaining": 4}')
        jc = client.Client("https://x.test", "tok", opener=opener).job("j1", 4)
        self.assertEqual(jc.usage(5)["remaining"], 4)
        self.assertTrue(seen[0].full_url.endswith("/video/api/runner/jobs/j1/usage"))
        self.assertEqual(_json.loads(seen[0].data), {"epoch": 4, "tokens": 5})


class Redaction(unittest.TestCase):
    TOKEN = "ya29.a0AfH6SMBabcdefghijklmnopqrstuvwxyz0123456789"
    REFRESH = "1//0gABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh"
    CREDS = '{"token": "%s", "refresh_token": "%s", "client_secret": "GOCSPX-abcdefghijklmnopqrstuvwxyz"}' % (TOKEN, REFRESH)

    def failing(self):
        try:
            subprocess.run([sys.executable, "-c", "import sys; sys.exit(3)", self.CREDS], check=True)
        except subprocess.CalledProcessError as e:
            return e

    def test_a_failed_subprocess_loses_its_argv(self):
        e = self.failing()
        self.assertIn("ya29", str(e))                         # the problem being solved
        msg = redact.safe_message(e)
        for secret in (self.TOKEN, self.REFRESH, "GOCSPX", "client_secret"):
            self.assertNotIn(secret, msg)
        self.assertEqual(msg, f"{os.path.basename(sys.executable)} failed (exit 3)")
        self.assertNotIn("ya29", redact.redact(str(e)))
        self.assertNotIn(self.REFRESH, redact.redact(str(e)))

    def test_token_shapes_and_env_secrets(self):
        with mock.patch.dict(os.environ, {"AZURE_OPENAI_KEY": "azure-key-value-123456"}):
            out = redact.redact("auth failed: Authorization: Bearer abcdefghijklmnop1234 key=azure-key-value-123456 "
                                "api_key: s3cr3tvalue x-api-key=zzzzzzzzzz sk-abcdefghijklmnop0123 "
                                "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl")
        for secret in ("abcdefghijklmnop1234", "azure-key-value", "s3cr3tvalue", "zzzzzzzzzz", "sk-abcdef", "eyJhbGci"):
            self.assertNotIn(secret, out)
        self.assertIn("auth failed", out)

    def test_ordinary_messages_survive(self):
        for m in ("the Drive file is not a video", "no runner token in the keychain for 'mini': run scripts/add-runner.sh mini",
                  "the video is 5.0 hours long; the most allowed is 4 hours", "/Users/x/Library/hb/" + "a" * 32 + "/fetching.log"):
            self.assertEqual(redact.redact(m), m)

    def test_long_messages_are_cut_short(self):
        self.assertLessEqual(len(redact.safe_message(RuntimeError("word " * 500))), 300)

    def test_a_stage_crash_reports_only_a_safe_message_and_logs_a_redacted_traceback(self):
        e = self.failing()
        jc = FakeJob({"job": {"id": "j"}})

        def boom(*_):
            raise e
        out = io.StringIO()
        with mock.patch.dict(stages.STAGES, {"fetching": boom}), mock.patch.object(stages, "secrets_into_env"), \
                mock.patch.object(stages, "Client", lambda *a: mock.Mock(job=lambda *b: jc)), \
                mock.patch.object(stages, "keychain_token", lambda n: "t"), \
                mock.patch.object(sys, "argv", ["stages.py", "fetching", "a"*32, "1", "--base", "http://x", "--name", "n", "--workdir", tempfile.gettempdir()]), \
                contextlib.redirect_stdout(out):
            stages.main()
        stage, kw = jc.reports[-1]
        self.assertFalse(kw["ok"])
        self.assertNotIn(self.REFRESH, kw["error"])
        self.assertNotIn("ya29", kw["error"])
        self.assertLess(len(kw["error"]), 300)
        for secret in (self.REFRESH, self.TOKEN, "GOCSPX"):
            self.assertNotIn(secret, out.getvalue())
        self.assertIn("Traceback", out.getvalue())

    def test_the_daemons_crash_report_is_redacted_and_short(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            r = bare_runner(d)
            r.args = mock.Mock(base="http://x", name="n")
            job_dir = p / ("d" * 32)
            job_dir.mkdir()
            (job_dir / "fetching.log").write_text("x" * 2000 + f"\nCommand '['security', '-w', '{self.CREDS}']' returned non-zero exit status 1.\n")
            jc = FakeJob()
            jc.renew = lambda: None
            r.client = mock.Mock(job=lambda *a: jc)
            real_popen = subprocess.Popen
            with mock.patch.object(subprocess, "Popen", lambda *a, **k: real_popen([sys.executable, "-c", "import sys; sys.exit(5)"])):
                r.run_stage({"id": "d" * 32, "state": "fetching"}, 1)
            stage, kw = jc.reports[-1]
            self.assertFalse(kw["ok"])
            self.assertIn("crashed (exit 5)", kw["error"])
            self.assertNotIn("ya29", kw["error"])
            self.assertNotIn("GOCSPX", kw["error"])
            self.assertLess(len(kw["error"]), 450)


class KeychainStdin(unittest.TestCase):
    def setUp(self):
        import yt_captions
        self.yc = yt_captions

    def test_secrets_reach_security_on_stdin_never_in_argv(self):
        value = '{"refresh_token": "1//0gSECRETSECRETSECRETSECRET", "client_secret": "GOCSPX-xyz"}'
        with mock.patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")) as run:
            self.yc.kc_set("oauth-token", value)
        argv, kw = run.call_args.args[0], run.call_args.kwargs
        self.assertEqual(argv, ["security", "-i"])
        self.assertNotIn("SECRETSECRET", " ".join(argv))
        self.assertIn(value.encode().hex(), kw["input"])
        self.assertTrue(kw["input"].startswith("add-generic-password -U -s heartbeat-youtube -a oauth-token -X "))
        self.assertNotIn("SECRETSECRET", kw["input"], "hex, not text: nothing for a quoting bug to split")

    def test_a_failed_write_raises_without_the_secret(self):
        value = "1//0gSECRETSECRETSECRETSECRET"
        for rc, err in ((1, ""), (0, "security: SecKeychainItemCreateFromContent failed")):
            with mock.patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], rc, "", err)):
                with self.assertRaises(RuntimeError) as cm:
                    self.yc.kc_set("oauth-token", value)
            self.assertNotIn("SECRETSECRET", str(cm.exception))
            self.assertNotIn(value.encode().hex(), str(cm.exception))

    def test_no_secret_is_passed_with_dash_w_anywhere_in_the_service_code(self):
        for f in (REPO / "youtube" / "captions" / "yt_captions.py", HERE_FILE.parent / "stages.py", HERE_FILE.parent / "daemon.py",
                  HERE_FILE.parent / "client.py"):
            for n, line in enumerate(f.read_text().splitlines(), 1):
                if "add-generic-password" in line and not line.lstrip().startswith(("#", '"""')) and "-w" in line:
                    self.fail(f"{f.name}:{n} writes a secret with -w: {line.strip()}")


HERE_FILE = pathlib.Path(__file__).resolve()


class YouTubeBounds(unittest.TestCase):
    JOB = {"source_kind": "youtube", "source_id": "aaaaaaaaaaa"}

    def run_fetch(self, duration, work):
        seen = {}

        def fake_run(cmd, **kw):
            seen["probe"] = cmd
            return subprocess.CompletedProcess(cmd, 0, duration, "")

        def fake_bounded(cmd, timeout, **kw):
            seen["cmd"], seen["timeout"], seen["kw"] = cmd, timeout, kw
            (pathlib.Path(work) / "tmp-yt.mp4").write_bytes(b"v")
            return subprocess.CompletedProcess(cmd, 0, "", "")
        with mock.patch.object(subprocess, "run", fake_run), mock.patch.object(stages, "run_bounded", fake_bounded):
            try:
                seen["result"] = stages.fetch_source(self.JOB, pathlib.Path(work), None)
            except RuntimeError as e:
                seen["error"] = str(e)
        return seen

    def test_download_has_size_length_and_time_limits(self):
        with tempfile.TemporaryDirectory() as d:
            s = self.run_fetch("5400.0\n", d)
        cmd = s["cmd"]
        self.assertEqual(cmd[cmd.index("--max-filesize") + 1], "12G")
        self.assertEqual(cmd[cmd.index("--match-filter") + 1], "duration<=14400")
        self.assertEqual(s["timeout"], 7200)
        self.assertIsNotNone(s["kw"]["watch"])

    def test_limits_are_settings(self):
        env = {"SUBS_YT_MAX_FILESIZE": "2G", "SUBS_YT_TIMEOUT_S": "60", "SUBS_MAX_SOURCE_HOURS": "1"}
        with mock.patch.dict(os.environ, env), tempfile.TemporaryDirectory() as d:
            s = self.run_fetch("1800", d)
        self.assertIn("2G", s["cmd"])
        self.assertIn("duration<=3600", s["cmd"])
        self.assertEqual(s["timeout"], 60)

    def test_a_video_over_four_hours_is_never_downloaded(self):
        with tempfile.TemporaryDirectory() as d:
            s = self.run_fetch("14401", d)
        self.assertNotIn("cmd", s)
        self.assertIn("hours long", s["error"])

    def test_unknown_length_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            s = self.run_fetch("NA\n", d)
        self.assertNotIn("cmd", s)
        self.assertIn("did not say how long", s["error"])

    def test_run_bounded_kills_on_timeout_and_on_growth(self):
        with tempfile.TemporaryDirectory() as d:
            t0 = time.monotonic()
            with self.assertRaises(subprocess.TimeoutExpired):
                stages.run_bounded([sys.executable, "-c", "import time; time.sleep(60)"], timeout=0.5, poll=0.1)
            self.assertLess(time.monotonic() - t0, 10)
            f = pathlib.Path(d) / "tmp-yt.part"
            code = f"import time; open({str(f)!r}, 'wb').write(b'x' * 5000); time.sleep(60)"
            with self.assertRaises(RuntimeError) as cm:
                stages.run_bounded([sys.executable, "-c", code], timeout=30, watch=lambda: [f], max_bytes=1000, poll=0.1)
            self.assertIn("grew past", str(cm.exception))
            r = stages.run_bounded([sys.executable, "-c", "print('hi')"], timeout=10)
            self.assertEqual(r.stdout.strip(), "hi")
            with self.assertRaises(subprocess.CalledProcessError):
                stages.run_bounded([sys.executable, "-c", "import sys; sys.exit(2)"], timeout=10)

    def test_size_parser(self):
        self.assertEqual(stages.size_bytes("12G"), 12 * 1024 ** 3)
        self.assertEqual(stages.size_bytes("500M"), 500 * 1024 ** 2)
        with self.assertRaises(ValueError):
            stages.size_bytes("lots")

    def test_version_moved_for_the_protocol_change(self):
        self.assertGreater(daemon.version_tuple(daemon.VERSION), daemon.version_tuple("0.2.0"))


import json, shutil  # noqa: E402
import localfiles  # noqa: E402


class LocalDelivery(unittest.TestCase):
    """The default: the finished video is saved in a folder on this computer."""

    def run_it(self, work, jc, out, rev=2):
        job = {"langs": ["fa"], "date": "2026-12-13", "render_rev": rev, "source_kind": "local", "source_id": "x"}
        jc.ex = {"job": job}
        with mock.patch.dict(os.environ, {"SUBS_DELIVER_TO": f"local:{out}"}):
            stages.stage_delivering(jc, job, work)

    def test_saves_atomically_checks_md5_and_sends_a_local_receipt(self):
        with tempfile.TemporaryDirectory() as d:
            work, out = pathlib.Path(d) / "w", pathlib.Path(d) / "Subtitled Sermons"   # the folder does not exist yet
            work.mkdir()
            (work / "render-r2.mp4").write_bytes(b"video-bytes")
            jc = FakeJob()
            orig = subprocess.run
            subprocess.run = lambda *a, **k: self.fail("no rclone for a local delivery")
            try:
                self.run_it(work, jc, out)
            finally:
                subprocess.run = orig
            name = "Heartbeat-2026-12-13-sermon-fa-1080p.mp4"
            self.assertEqual((out / name).read_bytes(), b"video-bytes")
            self.assertEqual(sorted(p.name for p in out.iterdir()), [name], "no temporary file is left behind")
            md5 = hashlib.md5(b"video-bytes").hexdigest()
            self.assertEqual(jc.local_receipts[0][:2], (name, "intent"))
            self.assertEqual(jc.local_receipts[-1], (name, "done", str(out / name), 11, md5))
            self.assertEqual(jc.reports[-1][1]["data"]["delivered"], {"local": str(out / name)})
            self.assertTrue((work / ".done").exists())
            self.assertEqual(jc.started, 0, "nothing was uploaded to the website")

    def test_a_partial_file_never_has_the_final_name(self):
        with tempfile.TemporaryDirectory() as d:
            src, out = pathlib.Path(d) / "a.mp4", pathlib.Path(d) / "out"
            src.write_bytes(b"0123456789")
            seen = []
            real = localfiles._md5_fd

            def spy(fd):
                seen.append(sorted(p.name for p in out.iterdir()))
                return real(fd)
            with mock.patch.object(localfiles, "_md5_fd", spy):
                final = localfiles.deliver(src, out, "Final.mp4", localfiles.file_md5(src))
            self.assertEqual(final.name, "Final.mp4")
            # while the copy was being checked only a dot-named partial existed
            self.assertTrue(all(n.startswith(".") for n in seen[0]) and seen[0], seen)

    def test_a_wrong_md5_leaves_nothing_and_no_receipt(self):
        with tempfile.TemporaryDirectory() as d:
            src, out = pathlib.Path(d) / "a.mp4", pathlib.Path(d) / "out"
            src.write_bytes(b"0123456789")
            with self.assertRaises(RuntimeError):
                localfiles.deliver(src, out, "Final.mp4", "0" * 32)
            self.assertEqual(list(out.iterdir()), [])

    def test_a_name_collision_gets_a_suffix_and_the_other_file_is_untouched(self):
        with tempfile.TemporaryDirectory() as d:
            work, out = pathlib.Path(d) / "w", pathlib.Path(d) / "out"
            work.mkdir()
            out.mkdir()
            name = "Heartbeat-2026-12-13-sermon-fa-1080p.mp4"
            (out / name).write_bytes(b"someone else's file")
            (work / "render-r2.mp4").write_bytes(b"video-bytes")
            jc = FakeJob()
            self.run_it(work, jc, out)
            self.assertEqual((out / name).read_bytes(), b"someone else's file")
            self.assertEqual((out / "Heartbeat-2026-12-13-sermon-fa-1080p-2.mp4").read_bytes(), b"video-bytes")
            self.assertEqual(jc.local_receipts[-1][0], "Heartbeat-2026-12-13-sermon-fa-1080p-2.mp4")
            self.assertEqual(jc.local_receipts[0][:2], (name.replace("-1080p", "-1080p-2"), "intent"))

    def test_the_same_file_already_there_is_the_same_delivery(self):
        with tempfile.TemporaryDirectory() as d:
            work, out = pathlib.Path(d) / "w", pathlib.Path(d) / "out"
            work.mkdir()
            out.mkdir()
            (out / "Heartbeat-2026-12-13-sermon-fa-1080p.mp4").write_bytes(b"video-bytes")
            (work / "render-r2.mp4").write_bytes(b"video-bytes")
            jc = FakeJob()
            self.run_it(work, jc, out)
            self.assertEqual(len(list(out.iterdir())), 1)
            self.assertEqual(jc.local_receipts[-1][1], "done")

    def test_a_done_receipt_needs_neither_the_render_nor_a_new_copy(self):
        with tempfile.TemporaryDirectory() as d:
            work, out = pathlib.Path(d) / "w", pathlib.Path(d) / "out"
            work.mkdir()
            jc = FakeJob()
            jc.receipts = [{"kind": "local", "lang": "", "rev": 2, "state": "done", "key": "x.mp4", "ref": "/some/where/x.mp4"}]
            self.run_it(work, jc, out)
            self.assertEqual(jc.reports[-1][1]["data"]["delivered"], {"local": "/some/where/x.mp4"})
            self.assertFalse(out.exists())

    def test_a_symlinked_final_name_is_never_written_through(self):
        with tempfile.TemporaryDirectory() as d:
            src, out, victim = pathlib.Path(d) / "a.mp4", pathlib.Path(d) / "out", pathlib.Path(d) / "victim"
            out.mkdir()
            src.write_bytes(b"data")
            victim.write_bytes(b"keep me")
            (out / "Final.mp4").symlink_to(victim)
            final = localfiles.deliver(src, out, "Final.mp4", localfiles.file_md5(src))
            self.assertEqual(final.name, "Final-2.mp4")
            self.assertEqual(victim.read_bytes(), b"keep me")

    def test_bad_output_names_are_refused(self):
        with tempfile.TemporaryDirectory() as d:
            src = pathlib.Path(d) / "a.mp4"
            src.write_bytes(b"x")
            for bad in ("../evil.mp4", "a/b.mp4", ".hidden.mp4", ""):
                with self.assertRaises(RuntimeError):
                    localfiles.deliver(src, pathlib.Path(d) / "out", bad, localfiles.file_md5(src))

    def test_not_enough_space_is_a_clear_error(self):
        with tempfile.TemporaryDirectory() as d:
            src = pathlib.Path(d) / "a.mp4"
            src.write_bytes(b"x")
            with mock.patch.object(shutil, "disk_usage", return_value=mock.Mock(free=10)):
                with self.assertRaises(RuntimeError) as cm:
                    localfiles.deliver(src, pathlib.Path(d) / "out", "a.mp4", localfiles.file_md5(src))
            self.assertIn("not enough free space", str(cm.exception))


class LocalRecordings(unittest.TestCase):
    def folder(self, d):
        f = pathlib.Path(d) / "Movies"
        f.mkdir()
        old = time.time() - 3600
        for name, data in (("Sunday.mp4", b"a" * 10), ("Older.mov", b"b" * 5), ("Newer.MKV", b"c" * 7), ("notes.txt", b"x"), (".hidden.mp4", b"x")):
            (f / name).write_bytes(data)
            os.utime(f / name, (old, old))
        os.utime(f / "Older.mov", (old - 1000, old - 1000))
        os.utime(f / "Newer.MKV", (old + 500, old + 500))
        (f / "folder.mp4").mkdir()
        return f

    def test_lists_video_files_newest_first_without_paths(self):
        with tempfile.TemporaryDirectory() as d:
            f = self.folder(d)
            items = localfiles.list_recordings(f, probe=lambda p: 61.5)
            self.assertEqual([i["name"] for i in items], ["Newer.MKV", "Sunday.mp4", "Older.mov"])
            self.assertEqual(items[1]["size"], 10)
            self.assertEqual(items[1]["duration"], 61.5)
            self.assertTrue(all(localfiles.LOCAL_ID.fullmatch(i["id"]) and i["kind"] == "local" for i in items))
            self.assertNotIn(str(f), json.dumps(items), "ids and names only, never a path")
            self.assertRegex(items[0]["modified"], r"^\d{4}-\d\d-\d\dT")

    def test_a_file_still_being_written_is_not_offered(self):
        with tempfile.TemporaryDirectory() as d:
            f = self.folder(d)
            (f / "Recording-now.mp4").write_bytes(b"growing")   # just written
            names = [i["name"] for i in localfiles.list_recordings(f, probe=lambda p: None)]
            self.assertNotIn("Recording-now.mp4", names)

    def test_symlinks_out_of_the_folder_and_sub_folders_are_ignored(self):
        with tempfile.TemporaryDirectory() as d:
            f = self.folder(d)
            outside = pathlib.Path(d) / "secret.mp4"
            outside.write_bytes(b"private")
            os.utime(outside, (1, 1))
            (f / "link.mp4").symlink_to(outside)
            (f / "dirlink.mp4").symlink_to(pathlib.Path(d))
            sub = f / "sub"
            sub.mkdir()
            (sub / "inner.mp4").write_bytes(b"x")
            os.utime(sub / "inner.mp4", (1, 1))
            (f / "inside-link.mp4").symlink_to(f / "Sunday.mp4")   # any symlink is refused, even inside the folder
            names = {i["name"] for i in localfiles.list_recordings(f, probe=lambda p: None)}
            self.assertNotIn("link.mp4", names)
            self.assertNotIn("dirlink.mp4", names)
            self.assertNotIn("inner.mp4", names)
            self.assertNotIn("folder.mp4", names)
            self.assertNotIn("inside-link.mp4", names)
            rid = localfiles.local_id("link.mp4")
            with self.assertRaises(RuntimeError):
                localfiles.find_recording(f, rid)

    def test_only_a_listed_id_resolves_and_nothing_else_reaches_the_disk(self):
        with tempfile.TemporaryDirectory() as d:
            f = self.folder(d)
            ok = localfiles.find_recording(f, localfiles.local_id("Sunday.mp4"))
            self.assertEqual(ok, (f / "Sunday.mp4").resolve())
            for bad in ("../etc/passwd", "/etc/passwd", "Sunday.mp4", "local-" + "z" * 32, "local-" + "0" * 31, None, "local-" + "0" * 32):
                with self.assertRaises(RuntimeError, msg=str(bad)):
                    localfiles.find_recording(f, bad)

    def test_import_links_or_copies_into_the_job_folder(self):
        with tempfile.TemporaryDirectory() as d:
            f = self.folder(d)
            dest = pathlib.Path(d) / "job" / "tmp-local.mp4"
            dest.parent.mkdir()
            localfiles.import_recording(f, localfiles.local_id("Sunday.mp4"), dest)
            self.assertEqual(dest.read_bytes(), b"a" * 10)
            with mock.patch.object(os, "link", side_effect=OSError("cross-device")):
                dest2 = pathlib.Path(d) / "job" / "copy.mp4"
                localfiles.import_recording(f, localfiles.local_id("Sunday.mp4"), dest2)
            self.assertEqual(dest2.read_bytes(), b"a" * 10)
            self.assertFalse(dest2.with_name("copy.mp4.copying").exists())

    def test_fetch_source_takes_a_local_recording_from_the_folder(self):
        with tempfile.TemporaryDirectory() as d:
            f = self.folder(d)
            work = pathlib.Path(d) / "work"
            work.mkdir()
            job = {"source_kind": "local", "source_id": localfiles.local_id("Newer.MKV")}
            with mock.patch.dict(os.environ, {"SUBS_RECORDINGS": str(f)}):
                src, _ = stages.fetch_source(job, work, FakeJob())
            self.assertEqual((src.name, src.read_bytes()), ("source.mkv", b"c" * 7))
            job["source_id"] = "../../../etc/passwd"
            with mock.patch.dict(os.environ, {"SUBS_RECORDINGS": str(f)}), self.assertRaises(RuntimeError):
                stages.fetch_source(job, pathlib.Path(d) / "work2", FakeJob())
            with mock.patch.dict(os.environ, {"SUBS_RECORDINGS": "gdrive:Stream Recordings"}), self.assertRaises(RuntimeError):
                stages.fetch_source({"source_kind": "local", "source_id": localfiles.local_id("Newer.MKV")}, pathlib.Path(d) / "work3", FakeJob())

    def test_recordings_setting_is_a_folder_or_an_rclone_path(self):
        self.assertEqual(localfiles.local_recordings_dir("~/Movies"), pathlib.Path(os.path.expanduser("~/Movies")))
        self.assertEqual(localfiles.local_recordings_dir("/Volumes/Media/Rec"), pathlib.Path("/Volumes/Media/Rec"))
        self.assertIsNone(localfiles.local_recordings_dir("gdrive:HBC Media/Stream Recordings"))
        self.assertIsNone(localfiles.local_recordings_dir(""))
        self.assertIsNone(localfiles.local_recordings_dir(None))
        self.assertIsNone(localfiles.local_recordings_dir("relative/path"))

    def test_daemon_lists_the_folder_and_reports_its_folders(self):
        with tempfile.TemporaryDirectory() as d:
            f = self.folder(d)
            sent = []
            r = daemon.Runner.__new__(daemon.Runner)
            r.stop = daemon.threading.Event()
            r.client = mock.Mock(put_recordings=lambda items: (sent.append(items), r.stop.set()))
            with mock.patch.dict(os.environ, {"SUBS_RECORDINGS": str(f)}), mock.patch.object(localfiles, "probe_duration", lambda p: None):
                r.recordings_loop()
            self.assertEqual([i["name"] for i in sent[0]], ["Newer.MKV", "Sunday.mp4", "Older.mov"])

    def test_a_job_id_that_is_not_32_hex_never_becomes_a_folder(self):
        with tempfile.TemporaryDirectory() as d:
            r = daemon.Runner.__new__(daemon.Runner)
            r.workdir = pathlib.Path(d)
            r.client = mock.Mock()
            r.lock = daemon.threading.Lock()
            r.active = set()
            r.args = mock.Mock()
            for bad in ("../../evil", "a" * 31, "A" * 32, ""):
                r.run_stage({"id": bad, "state": "fetching"}, 1)
            self.assertEqual(os.listdir(d), [])
            r.client.job.assert_not_called()


class WorkerProviderWiring(unittest.TestCase):
    """SUBS_PROVIDER=worker (the default): the runner holds no AI key; the Worker meters the budget."""

    def test_the_default_provider_is_worker_and_needs_no_keychain_key(self):
        # Leave out keys a developer's shell may hold (direnv), and never print the environment on failure.
        env = {k: v for k, v in os.environ.items() if k not in ("SUBS_PROVIDER", "AZURE_OPENAI_KEY", "ANTHROPIC_API_KEY")}
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(subprocess, "run", side_effect=AssertionError("keychain read")):
            stages.secrets_into_env()
            prov = stages.provider(mock.Mock(llm=lambda body: {}))
            leaked = "AZURE_OPENAI_KEY" in os.environ
        self.assertEqual(prov.name, "worker")
        self.assertFalse(leaked, "secrets_into_env put AZURE_OPENAI_KEY in the environment")

    def test_local_providers_still_read_their_key(self):
        with mock.patch.dict(os.environ, {"SUBS_PROVIDER": "azure"}, clear=False), \
                mock.patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "k-from-keychain\n", "")) as run:
            os.environ.pop("AZURE_OPENAI_KEY", None)
            stages.secrets_into_env()
            self.assertEqual(os.environ.get("AZURE_OPENAI_KEY"), "k-from-keychain")
            self.assertTrue(run.called)
            os.environ.pop("AZURE_OPENAI_KEY", None)
            os.environ.pop("ANTHROPIC_API_KEY", None)

    def test_calls_go_through_the_job_client_and_the_budget_is_not_charged_twice(self):
        import provider as P
        usage_calls, posted = [], []
        jc = mock.Mock()
        jc.usage = lambda t=0: (usage_calls.append(t), {"used": 0, "budget": 1000, "remaining": 1000})[1]

        def llm(body):
            posted.append(body)
            return {"choices": [{"message": {"content": "hi"}}], "usage": {"prompt_tokens": 10, "completion_tokens": 5},
                    "budget": {"used": 15, "budget": 1000, "remaining": 985}}
        jc.llm = llm
        prov = stages.guard(P.make_provider("worker", post=jc.llm), jc)
        self.assertEqual(prov.complete("sys", "user"), "hi")
        self.assertEqual(usage_calls, [0], "only the read at the start: the Worker charged the 15 tokens itself")
        self.assertEqual(posted[0]["max_completion_tokens"], 16000)
        self.assertEqual(set(posted[0]), {"messages", "max_completion_tokens"})

    def test_the_pre_check_follows_the_workers_budget(self):
        import provider as P
        jc = mock.Mock()
        jc.usage = lambda t=0: {"used": 0, "budget": 100, "remaining": 100}
        spent = {"choices": [{"message": {"content": "x"}}], "usage": {"prompt_tokens": 1, "completion_tokens": 1},
                 "budget": {"used": 100, "budget": 100, "remaining": 0}}
        calls = []
        prov = stages.guard(P.make_provider("worker", post=lambda b: (calls.append(b), spent)[1]), jc)
        prov.complete("s", "u")
        with self.assertRaises(stages.BudgetExceeded):
            prov.complete("s", "u")
        self.assertEqual(len(calls), 1)

    def test_client_llm_posts_the_epoch_with_the_chat_request(self):
        seen = {}

        class Res:
            status = 200
            headers = {"content-type": "application/json"}
            def read(self): return b'{"choices": []}'
            def __enter__(self): return self
            def __exit__(self, *a): return False

        def opener(req, timeout=None):
            seen["url"], seen["body"], seen["auth"] = req.full_url, json.loads(req.data), req.get_header("Authorization")
            return Res()
        c = client.Client("https://x.example", "name.secret-token-0123456789", opener=opener)
        c.job("a" * 32, 5).llm({"messages": [{"role": "user", "content": "hi"}], "max_completion_tokens": 100})
        self.assertTrue(seen["url"].endswith(f"/video/api/runner/jobs/{'a' * 32}/llm"))
        self.assertEqual(seen["body"]["epoch"], 5)
        self.assertEqual(seen["body"]["max_completion_tokens"], 100)

    def test_version_moved_for_local_delivery_and_the_worker_provider(self):
        self.assertGreaterEqual(daemon.version_tuple(daemon.VERSION), (0, 4, 0))


class SymlinkAndRaceSafety(unittest.TestCase):
    """Security review (gpt-6-astra, GLM-5.2): a pre-planted or swapped symlink is never followed."""

    def test_delivery_temp_name_is_unpredictable_and_a_planted_link_is_not_written_through(self):
        with tempfile.TemporaryDirectory() as d:
            src, out, victim = pathlib.Path(d) / "a.mp4", pathlib.Path(d) / "out", pathlib.Path(d) / "victim"
            out.mkdir()
            src.write_bytes(b"data")
            victim.write_bytes(b"keep me")
            md5 = localfiles.file_md5(src)
            # The old, predictable temp name, pre-planted as a link to a victim file.
            (out / f".Final.mp4.{md5[:8]}.partial").symlink_to(victim)
            final = localfiles.deliver(src, out, "Final.mp4", md5)
            self.assertEqual(final.read_bytes(), b"data")
            self.assertEqual(victim.read_bytes(), b"keep me")
            # A link planted at whatever name the random suffix produces is refused by O_EXCL|O_NOFOLLOW.
            def fixed(n):
                return "fixed0123456789a"
            (out / ".Two.mp4.fixed0123456789a.partial").symlink_to(victim)
            with mock.patch.object(localfiles.secrets, "token_hex", fixed):
                with self.assertRaises(OSError):
                    localfiles.deliver(src, out, "Two.mp4", md5)
            self.assertEqual(victim.read_bytes(), b"keep me")

    def test_temp_names_differ_between_deliveries(self):
        seen = set()
        real = os.open
        def spy(path, flags, *a, **k):
            if isinstance(path, str) and path.endswith(".partial") and flags & os.O_CREAT:
                seen.add(path)
                self.assertTrue(flags & os.O_EXCL and flags & os.O_NOFOLLOW)
            return real(path, flags, *a, **k)
        with tempfile.TemporaryDirectory() as d:
            src, out = pathlib.Path(d) / "a.mp4", pathlib.Path(d) / "out"
            src.write_bytes(b"data")
            md5 = localfiles.file_md5(src)
            with mock.patch.object(os, "open", spy):
                for i in range(3):
                    localfiles.deliver(src, out, f"F{i}.mp4", md5)
        self.assertEqual(len(seen), 3)

    def test_delivery_folder_that_is_a_symlink_swapped_in_after_pinning_is_not_followed(self):
        with tempfile.TemporaryDirectory() as d:
            src, out, evil = pathlib.Path(d) / "a.mp4", pathlib.Path(d) / "out", pathlib.Path(d) / "evil"
            out.mkdir()
            evil.mkdir()
            src.write_bytes(b"data")
            md5 = localfiles.file_md5(src)
            real_pin = localfiles._pin
            def pin_then_swap(folder):
                fd = real_pin(folder)
                # After the folder is pinned, replace it with a link to another folder.
                out.rename(pathlib.Path(d) / "moved")
                out.symlink_to(evil)
                return fd
            with mock.patch.object(localfiles, "_pin", pin_then_swap):
                localfiles.deliver(src, out, "Final.mp4", md5)
            self.assertEqual(list(evil.iterdir()), [], "nothing was written through the swapped link")
            self.assertEqual((pathlib.Path(d) / "moved" / "Final.mp4").read_bytes(), b"data")

    def test_delivery_refuses_a_folder_that_is_itself_a_symlink_at_pin_time(self):
        with tempfile.TemporaryDirectory() as d:
            real_dir = pathlib.Path(d) / "real"
            real_dir.mkdir()
            link = pathlib.Path(d) / "link"
            link.symlink_to(real_dir)
            with self.assertRaises(OSError):
                os.close(localfiles._pin(link))   # O_NOFOLLOW: the pin itself fails on a link

    def recordings(self, d):
        f = pathlib.Path(d) / "Rec"
        f.mkdir()
        (f / "Sunday.mp4").write_bytes(b"real recording")
        os.utime(f / "Sunday.mp4", (1, 1))
        return f

    def test_import_swapped_for_a_symlink_after_validation_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            f = self.recordings(d)
            secret = pathlib.Path(d) / "secret.txt"
            secret.write_bytes(b"TOP SECRET")
            rid = localfiles.local_id("Sunday.mp4")
            real_find = localfiles._find_entry
            def find_then_swap(folder, r):
                got = real_find(folder, r)
                (f / "Sunday.mp4").unlink()
                (f / "Sunday.mp4").symlink_to(secret)   # the swap, between validate and open
                return got
            dest = pathlib.Path(d) / "job.mp4"
            with mock.patch.object(localfiles, "_find_entry", find_then_swap):
                with self.assertRaises(RuntimeError):
                    localfiles.import_recording(f, rid, dest)
            self.assertFalse(dest.exists() or dest.is_symlink())

    def test_import_swapped_for_another_regular_file_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            f = self.recordings(d)
            rid = localfiles.local_id("Sunday.mp4")
            real_find = localfiles._find_entry
            def find_then_swap(folder, r):
                got = real_find(folder, r)
                (f / "other").write_bytes(b"a different file")
                os.replace(f / "other", f / "Sunday.mp4")   # same name, different inode
                return got
            dest = pathlib.Path(d) / "job.mp4"
            with mock.patch.object(localfiles, "_find_entry", find_then_swap):
                with self.assertRaises(RuntimeError) as cm:
                    localfiles.import_recording(f, rid, dest)
            self.assertIn("changed", str(cm.exception))
            self.assertFalse(dest.exists())

    def test_import_copy_reads_from_the_open_file_not_the_path(self):
        with tempfile.TemporaryDirectory() as d:
            f = self.recordings(d)
            secret = pathlib.Path(d) / "secret.txt"
            secret.write_bytes(b"TOP SECRET")
            rid = localfiles.local_id("Sunday.mp4")
            real_copy = shutil.copyfileobj
            def swap_then_copy(src, dst, n=0):
                (f / "Sunday.mp4").unlink()
                (f / "Sunday.mp4").symlink_to(secret)   # swapped mid-copy
                return real_copy(src, dst, n)
            dest = pathlib.Path(d) / "job.mp4"
            with mock.patch.object(os, "link", side_effect=OSError("cross-device")), mock.patch.object(shutil, "copyfileobj", swap_then_copy):
                localfiles.import_recording(f, rid, dest)
            self.assertEqual(dest.read_bytes(), b"real recording")

    def test_import_refuses_a_symlinked_recording_outright(self):
        with tempfile.TemporaryDirectory() as d:
            f = self.recordings(d)
            secret = pathlib.Path(d) / "secret.mp4"
            secret.write_bytes(b"TOP SECRET")
            (f / "Link.mp4").symlink_to(secret)
            with self.assertRaises(RuntimeError):
                localfiles.import_recording(f, localfiles.local_id("Link.mp4"), pathlib.Path(d) / "job.mp4")

    def test_import_still_hard_links_a_plain_recording(self):
        with tempfile.TemporaryDirectory() as d:
            f = self.recordings(d)
            dest = pathlib.Path(d) / "job.mp4"
            localfiles.import_recording(f, localfiles.local_id("Sunday.mp4"), dest)
            self.assertEqual(os.stat(dest).st_ino, os.stat(f / "Sunday.mp4").st_ino)


class ActivityReports(unittest.TestCase):
    """What the church computer is doing, told to the job page (activity.py)."""

    def make(self):
        import activity
        jc = FakeJob()
        t = [100.0]
        act = activity.Activity(jc, "fetching", clock=lambda: t[0], out=lambda *a, **k: None)
        return act, jc, t

    def test_steps_go_at_once_and_statuses_at_most_every_few_seconds(self):
        act, jc, t = self.make()
        act.step("Asking YouTube about the video")
        self.assertEqual(jc.reports[-1], ("fetching", {"data": {"now": "Asking YouTube about the video"}, "activity": ["Asking YouTube about the video"]}))
        t[0] += 1.5
        act.status("Downloading the picture: 1%", 0.01)
        n = len(jc.reports)
        for k in range(2, 20):   # a burst within the same second sends nothing more
            act.status(f"Downloading the picture: {k}%", k / 100)
        self.assertEqual(len(jc.reports), n)
        t[0] += 5
        act.status("Downloading the picture: 30%", 0.3)
        stage, kw = jc.reports[-1]
        self.assertEqual(kw["progress"], 0.3)
        self.assertEqual(kw["data"]["now"], "Downloading the picture: 30%")

    def test_a_rolling_status_becomes_a_list_line_only_every_30_seconds(self):
        act, jc, t = self.make()
        for _ in range(40):        # 40 statuses, 5 s apart: 200 s
            t[0] += 5
            act.status("Downloading", 0.1)
        lines = [l for _, kw in jc.reports for l in kw.get("activity", [])]
        self.assertLessEqual(len(lines), 8)
        self.assertGreaterEqual(len(lines), 6)

    def test_progress_is_never_reported_as_finished_and_text_is_redacted(self):
        act, jc, t = self.make()
        act.status("Bearer abcdefghijklmnopqrstuvwxyz0123456789", 1.0)
        _, kw = jc.reports[-1]
        self.assertEqual(kw["progress"], 0.99)
        self.assertNotIn("abcdefghijklmnop", kw["data"]["now"])

    def test_a_lost_lease_stops_the_stage_but_a_network_blip_does_not(self):
        import activity

        class Flaky(FakeJob):
            mode = "blip"

            def report(self, stage, **kw):
                if self.mode == "blip":
                    raise OSError("network down")
                raise client.StaleEpoch("lease lost")
        jc = Flaky()
        t = [0.0]
        act = activity.Activity(jc, "fetching", clock=lambda: t[0], out=lambda *a, **k: None)
        act.step("one")                       # swallowed, kept for the next send
        self.assertEqual(act.lines, ["one"])
        jc.mode = "stale"
        t[0] += 5
        with self.assertRaises(client.StaleEpoch):
            act.step("two")

    def test_yt_dlp_progress_lines_become_plain_words_and_a_bar(self):
        act, jc, t = self.make()
        yp = stages.YtProgress(act)
        yp("[download] Destination: /w/tmp-yt.f137.mp4")
        t[0] += 10
        yp("YTPROG 600000000 NA 1200000000 8000000 75")
        _, kw = jc.reports[-1]
        self.assertEqual(kw["data"]["now"], "Downloading the video: 0.6 of 1.2 GB, at 8.0 MB/s, about 1 min 15 s left")
        self.assertAlmostEqual(kw["progress"], 0.4)
        yp("[download] Destination: /w/tmp-yt.f140.m4a")
        t[0] += 10
        yp("YTPROG 1000 2000 NA NA NA")
        _, kw = jc.reports[-1]
        self.assertTrue(kw["data"]["now"].startswith("Downloading the sound: 1.0 of 2.0 KB"))
        self.assertAlmostEqual(kw["progress"], 0.825)
        t[0] += 10
        yp("[Merger] Merging formats into \"/w/tmp-yt.mp4\"")
        self.assertIn("Putting the picture and the sound together", jc.reports[-1][1]["activity"])

    def test_yt_dlp_errors_become_a_short_reason(self):
        self.assertIn("not a robot", stages.yt_reason("ERROR: [youtube] x: Sign in to confirm you're not a bot."))
        self.assertIn("403", stages.yt_reason("ERROR: unable to download video data: HTTP Error 403: Forbidden"))
        self.assertEqual(stages.yt_reason("ERROR: something new"), "something new")
        self.assertIn("log", stages.yt_reason(""))

    def test_run_bounded_streams_lines_and_keeps_the_tail_for_errors(self):
        got = []
        r = stages.run_bounded([sys.executable, "-c", "import sys; print('a'); print('b', file=sys.stderr)"], timeout=10, on_line=got.append)
        self.assertEqual(sorted(got), ["a", "b"])
        self.assertIn("a", r.stdout)
        with self.assertRaises(subprocess.CalledProcessError) as cm:
            stages.run_bounded([sys.executable, "-c", "print('ERROR: nope'); raise SystemExit(1)"], timeout=10, on_line=lambda l: None)
        self.assertIn("ERROR: nope", cm.exception.output)

    def test_a_callback_that_raises_stops_the_command(self):
        def boom(line):
            raise client.StaleEpoch("lease lost")
        t0 = time.monotonic()
        with self.assertRaises(client.StaleEpoch):
            stages.run_bounded([sys.executable, "-c", "import time; print('x', flush=True); time.sleep(60)"], timeout=30, poll=0.1, on_line=boom)
        self.assertLess(time.monotonic() - t0, 10)

    def test_ticker_speaks_only_when_the_step_is_quiet(self):
        act, jc, t = self.make()
        old = stages.ACT
        stages.ACT = act
        try:
            t[0] += 100
            with stages.ticker(lambda s: ("still going", None), every=0.05):
                time.sleep(0.3)
            self.assertTrue(any(kw.get("data", {}).get("now") == "still going" for _, kw in jc.reports))
        finally:
            stages.ACT = old

    def test_sizes_and_times_read_plainly(self):
        import activity
        self.assertEqual(activity.fmt_bytes(1_234_000_000), "1.2 GB")
        self.assertEqual(activity.fmt_bytes(512), "512 bytes")
        self.assertEqual(activity.fmt_secs(75), "1 min 15 s")
        self.assertEqual(activity.fmt_secs(5400), "1 h 30 min")
        self.assertEqual(activity.fmt_of(1_200_000_000, 3_400_000_000), "1.2 of 3.4 GB")
        self.assertEqual(activity.fmt_of(5_000_000, 80_000_000), "5.0 of 80.0 MB")

    def test_the_whole_job_percent_from_the_website_lands_in_status_json_for_the_menu_bar(self):
        import activity, json as _json

        class Answers(FakeJob):
            def report(self, stage, **kw):
                super().report(stage, **kw)
                return {"job": {"title": "Sunday", "overall": 0.31}}
        with tempfile.TemporaryDirectory() as d:
            path = pathlib.Path(d) / "status.json"
            act = activity.Activity(Answers(), "fetching", out=lambda *a, **k: None, status_path=path)
            act.status("Downloading the video: 1.0 of 1.2 GB", 0.7)
            st = _json.loads(path.read_text())
        self.assertEqual((st["title"], st["stage"], st["overall"], st["now"]), ("Sunday", "fetching", 0.31, "Downloading the video: 1.0 of 1.2 GB"))

    def test_the_daemon_reports_its_jobs_and_pauses_on_request(self):
        import json as _json
        with tempfile.TemporaryDirectory() as d:
            r = daemon.Runner.__new__(daemon.Runner)
            r.args = type("A", (), {"name": "mini"})()
            r.workdir = pathlib.Path(d)
            r.lock = __import__("threading").Lock()
            r.active = {"a" * 32}
            r.paused = __import__("threading").Event()
            r.last_ok, r.problem = time.time(), None
            (r.workdir / ("a" * 32)).mkdir()
            (r.workdir / ("a" * 32) / "status.json").write_text(_json.dumps({"title": "Sunday", "overall": 0.5, "now": "Making the video"}))
            st = r.status()
            self.assertTrue(st["online"])
            self.assertFalse(st["paused"])
            self.assertEqual(st["jobs"][0]["overall"], 0.5)
            r.paused.set()
            r.stop = __import__("threading").Event()
            r.client = None   # a paused runner must not even try to claim
            r.wake()   # Resume / "Check for work now" ends the nap at once
            r.slot_once(True, "heavy")
            self.assertTrue(r.status()["paused"])

    def test_idle_polling_is_short_and_check_for_work_now_wakes_both_slots(self):
        import threading
        self.assertLessEqual(daemon.POLL_S, 15)
        r = daemon.Runner.__new__(daemon.Runner)
        r.stop = threading.Event()
        r.wake_gen = 0
        got = []
        ts = [threading.Thread(target=lambda: got.append(r.nap(30))) for _ in range(2)]
        t0 = time.monotonic()
        for t in ts:
            t.start()
        time.sleep(0.1)
        r.wake()
        for t in ts:
            t.join(5)
        self.assertEqual(got, [True, True])
        self.assertLess(time.monotonic() - t0, 2)
        self.assertFalse(r.nap(0.05), "no wake: the nap simply ends")

    def test_claim_with_no_work_naps_for_the_poll_interval_not_longer(self):
        r = daemon.Runner.__new__(daemon.Runner)
        r.stop = __import__("threading").Event()
        r.paused = __import__("threading").Event()
        r.client = type("C", (), {"claim": lambda self, **kw: (None, None)})()
        naps = []
        r.nap = naps.append
        r.slot_once(False, "light")
        self.assertEqual(naps, [daemon.POLL_S])


class AzureTranscription(unittest.TestCase):
    """Speech to text through the Worker: the default; local Whisper only when asked for."""

    SEGS = [{"start": 0.96, "end": 1.6, "text": "Good morning.", "words": [
        {"w": " Good", "s": 0.96, "e": 1.2, "p": 0.93}, {"w": " morning.", "s": 1.2, "e": 1.6, "p": 0.93}]}]

    def test_whisper_is_the_default_when_installed_and_azure_can_be_chosen(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("SUBS_ASR", None)
            with mock.patch.object(stages, "have_local_whisper", lambda: True):
                self.assertEqual(stages.asr_engine(), "local")
            with mock.patch.object(stages, "have_local_whisper", lambda: False):
                self.assertEqual(stages.asr_engine(), "azure")
            os.environ["SUBS_ASR"] = "azure"
            with mock.patch.object(stages, "have_local_whisper", lambda: True):
                self.assertEqual(stages.asr_engine(), "azure")
            os.environ["SUBS_ASR"] = "local"
            self.assertEqual(stages.asr_engine(), "local")

    def test_a_missing_model_is_downloaded_once_with_its_progress_shown(self):
        import types, activity
        calls = []
        with tempfile.TemporaryDirectory() as d:
            cache = pathlib.Path(d)
            target = cache / "models--org--tiny"

            def snapshot_download(repo, local_files_only=False):
                calls.append(local_files_only)
                if local_files_only:
                    if (target / "done").exists():
                        return str(target)
                    raise OSError("not cached")
                target.mkdir(parents=True, exist_ok=True)
                (target / "blob").write_bytes(b"x" * 600)
                time.sleep(0.15)
                (target / "done").write_text("")
                return str(target)

            class Api:
                def model_info(self, repo, files_metadata=False):
                    return types.SimpleNamespace(siblings=[types.SimpleNamespace(size=1000)])
            hub = types.SimpleNamespace(snapshot_download=snapshot_download, HfApi=Api,
                                        constants=types.SimpleNamespace(HF_HUB_CACHE=str(cache)))
            jc = FakeJob()
            act = activity.Activity(jc, "transcribing", out=lambda *a, **k: None, clock=lambda: time.monotonic() * 1000)
            with mock.patch.dict(sys.modules, {"huggingface_hub": hub}), mock.patch.object(stages, "ACT", act):
                self.assertEqual(stages.ensure_model("org/tiny", every=0.05), str(target))
                act.flush()
                self.assertEqual(stages.ensure_model("org/tiny"), str(target))   # cached now: no download
            self.assertEqual(calls, [True, False, True])
            lines = [a for _, kw in jc.reports for a in (kw.get("activity") or [])]
            texts = [a if isinstance(a, str) else a.get("text") for a in lines]
            self.assertTrue(any("Downloading the speech model tiny (1 KB): first time only" in t for t in texts)
                            and any("0.6 of 1.0 KB (60%)" in t for t in texts), texts)
            self.assertTrue(any("The speech model tiny is ready" in t for t in texts), texts)

    def test_the_websites_answer_becomes_asr_en_json_that_sentences_read(self):
        import sentences

        class J(FakeJob):
            def transcribe(self, vocab=()):
                self.vocab = list(vocab)
                return {"segments": AzureTranscription.SEGS, "model": "azure-fast-transcription:x", "seconds": 42}
        jc = J()
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            (work / "meta.json").write_text(_json.dumps({"offset": 12.5, "audio_sec": 60}))
            stages.transcribe_azure(jc, work, 60, ["Hebrews"])
            got = _json.loads((work / "asr_en.json").read_text())
            self.assertEqual(jc.vocab, ["Hebrews"])
            self.assertEqual((got["offset"], got["engine"]), (12.5, "azure-fast-transcription:x"))
            self.assertEqual([w["w"] for w in sentences.flatten(got)], [" Good", " morning."])
            # Already there: not sent again (each call costs money).
            jc.transcribe = None
            stages.transcribe_azure(jc, work, 60, [])

    def test_no_words_back_is_a_plain_failure(self):
        class J(FakeJob):
            def transcribe(self, vocab=()):
                return {"segments": [], "model": "m"}
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaisesRegex(RuntimeError, "no words"):
                stages.transcribe_azure(J(), pathlib.Path(d), 60, [])
            self.assertFalse((pathlib.Path(d) / "asr_en.json").exists())

    def test_local_asr_without_whisper_is_refused_at_start(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.dict(os.environ, {"SUBS_ASR": "local"}), \
                mock.patch("importlib.util.find_spec", return_value=None):
            self.assertTrue(any("mlx-whisper" in p for p in daemon.preflight(pathlib.Path(d))))

    def test_suspects_without_whisper_mark_words_and_hear_nothing_again(self):
        import asr_suspects, argparse
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            (work / "sentences_marked.json").write_text(_json.dumps({"offset": 0, "sentences": [
                {"kind": "speech", "text": "Turn to Hebrews", "en": "Turn to Hebrews", "start": 1, "end": 2,
                 "min_p": 0.3, "mean_p": 0.6, "low": [[2, "Hebrews", 0.3]]}]}))
            with contextlib.redirect_stdout(io.StringIO()):
                asr_suspects.main(argparse.Namespace(workdir=d, vocab="", low_p=0.45, mean_p=0.75, model=None, model2=None))
            got = _json.loads((work / "asr_suspects.json").read_text())
            self.assertEqual(got["suspects"]["0"]["alts"], {})
            self.assertIn("{?Hebrews?}", (work / "asr_review.md").read_text())


class ResolverNeverFailsTheJob(unittest.TestCase):
    """2026-12-13: the whole sermon in one /llm call timed out (503) and failed the job at resolving."""

    def run_stage(self, http, sus=None, current=None, job=None, texts=None):
        import provider as P, service, activity

        class Prov(P.Provider):
            name = "worker"
            def _request(self, system, user, max_tokens): return ("u", {}, {})
            def _parse(self, obj): return obj["choices"][0]["message"]["content"]

        class J(FakeJob):
            def put_suggestions(self, items, fixes=()):
                self.suggestions, self.fixes = items, list(fixes)
                return {"count": len(items), "fixed": [f["sid"] for f in fixes], "conflicts": []}
            def export(self):
                return {"sentences": current or []}
        jc = J()
        lines = []
        out = []
        sents = [{"sid": f"s{i:04d}", "start": i, "end": i + 1, "kind": "speech", "text": (texts or {}).get(i, f"line {i}")} for i in range(1, 301)]
        act = activity.Activity(jc, "resolving", out=lambda *a, **k: out.append(a))
        with tempfile.TemporaryDirectory() as d, \
                mock.patch.object(stages, "ACT", act), \
                mock.patch.object(stages, "vocab", lambda jc: []), \
                mock.patch.object(stages, "ensure_asr", lambda *a: None), \
                mock.patch.object(stages, "have_local_whisper", lambda: False), \
                mock.patch.object(stages, "guard", lambda p, jc: p), \
                mock.patch.object(stages, "provider", lambda jc: Prov(http=http, sleep=lambda s: None)), \
                mock.patch.object(service, "suspects", lambda *a, **k: sus or {"s0002": {"words": ["line"]}}), \
                mock.patch.object(service, "make_sentences", lambda w: sents):
            stages.stage_resolving(jc, job or {}, pathlib.Path(d))
        return jc, act

    def test_a_timed_out_part_is_skipped_with_a_plain_line_and_the_stage_finishes(self):
        calls = []

        def http(url, headers, body):
            calls.append(1)
            if len(calls) in (3, 4):   # part 2, and its one retry (call 1 is the names pass)
                return 503, b"the AI service did not answer in time: try again"
            return 200, _json.dumps({"choices": [{"message": {"content": '{"fixes": []}'}}]}).encode()
        jc, act = self.run_stage(http)
        self.assertEqual(len(calls), 4, "the names pass, then 2 parts of at most 250 lines; part 2 tried twice")
        self.assertEqual(jc.reports[-1][0], "resolving")
        self.assertTrue(jc.reports[-1][1].get("ok"))
        lines = [a if isinstance(a, str) else a.get("text") for _, kw in jc.reports for a in (kw.get("activity") or [])]
        self.assertIn("AI suggestions skipped for part 2 of 2: the AI service timed out", lines)
        # s0002 is in part 1, which the AI answered (with nothing to fix): its unsure word was fine.
        self.assertEqual(jc.suggestions, [{"sid": "s0002", "suggest": {"words": ["line"], "decision": "keep"}}])

    def test_names_pass_sees_the_whole_sermon_and_its_certain_fixes_land_on_any_line(self):
        seen = []

        def http(url, headers, body):
            seen.append(1)
            if len(seen) == 1:   # the names pass comes first
                reply = {"names": [{"right": "Zorbo", "heard": ["Zorbow", "Zor Bo"], "always": True},
                                   {"right": "Quillan", "heard": ["Killian"], "always": False}]}
            else:
                reply = {"fixes": []}
            return 200, _json.dumps({"choices": [{"message": {"content": _json.dumps(reply)}}]}).encode()
        texts = {5: "Zorbow's hat", 280: "Zor Bo spoke and Killian", 7: "line seven"}
        current = [{"sid": "s0007", "text": "Zorbow typed by hand", "base": "line 7", "kind": "speech"}]
        jc, _ = self.run_stage(http, job={"title": "Sunday Zorbo", "data": {"notes": "Speakers: Zorbo"}}, texts=texts, current=current)
        self.assertEqual(len(seen), 3, "one names call over everything, then 2 parts")
        fixes = {f["sid"]: f for f in jc.fixes}
        self.assertEqual(fixes["s0005"], {"sid": "s0005", "from": "Zorbow's hat", "text": "Zorbo's hat"})
        self.assertEqual(fixes["s0280"]["text"], "Zorbo spoke and Killian", "always:false is left alone")
        self.assertNotIn("s0007", fixes, "a line a person changed is theirs")

    def test_a_failed_names_call_never_fails_the_job(self):
        calls = []

        def http(url, headers, body):
            calls.append(1)
            if len(calls) <= 2:    # the names call and its one retry
                return 503, b"the website could not be reached"
            return 200, _json.dumps({"choices": [{"message": {"content": '{"fixes": []}'}}]}).encode()
        jc, _ = self.run_stage(http)
        self.assertTrue(jc.reports[-1][1].get("ok"))
        lines = [a if isinstance(a, str) else a.get("text") for _, kw in jc.reports for a in (kw.get("activity") or [])]
        self.assertTrue(any(l.startswith("Names check skipped") for l in lines), lines)
        self.assertEqual(len(calls), 4, "names (2 tries) then both parts")

    def test_every_part_failing_still_keeps_the_suspects(self):
        jc, _ = self.run_stage(lambda u, h, b: (503, b"the website could not be reached"))
        self.assertTrue(jc.reports[-1][1].get("ok"))
        self.assertEqual(len(jc.suggestions), 1)
        self.assertEqual(jc.suggestions[0]["suggest"]["decision"], "unchecked", "nobody checked it: it still needs a look")

    def test_the_ai_decides_sure_fixes_are_applied_and_only_meaningful_doubts_need_a_look(self):
        sus = {f"s{i:04d}": {"words": ["line"]} for i in range(1, 301)}
        # A person already changed s0005: it is theirs, so not asked about and not fixed.
        current = [{"sid": "s0005", "text": "line five, fixed by hand", "base": "line 5", "kind": "speech"}]
        fx = []
        for i in range(1, 301):
            sid = f"s{i:04d}"
            if i % 50 == 0:
                fx.append({"id": sid, "decision": "ask", "en": f"line {i + 1}", "confidence": "low", "meaning_changes": True})
            elif i % 5 == 0:
                fx.append({"id": sid, "decision": "fix", "en": f"line {i}!", "confidence": "high"})
            else:
                fx.append({"id": sid, "decision": "ask", "en": f"lines {i}", "confidence": "low", "meaning_changes": False})

        class Http:
            def __call__(self, url, headers, body):
                return 200, _json.dumps({"choices": [{"message": {"content": _json.dumps({"fixes": fx})}}]}).encode()
        jc, _ = self.run_stage(Http(), sus=sus, current=current)
        by = {it["sid"]: it["suggest"] for it in jc.suggestions}
        asks = [k for k, v in by.items() if v.get("decision") == "ask"]
        self.assertEqual(len(asks), 6, "tens, not hundreds: only unsure AND meaning-changing doubts")
        self.assertEqual(len(jc.fixes), 300 // 5 - 6 - 1, "sure fixes applied (every 5th, less the asks and the person's line)")
        self.assertNotIn("s0005", by)
        self.assertNotIn("s0005", [f["sid"] for f in jc.fixes])
        f = jc.fixes[0]
        self.assertEqual(f, {"sid": "s0010", "from": "line 10", "text": "line 10!"})
        self.assertEqual(by["s0010"]["from"], "line 10")
        self.assertEqual(jc.reports[-1][1]["data"]["needs_look"], 6)
        self.assertEqual(jc.reports[-1][1]["data"]["ai_fixed"], len(jc.fixes))


# ---------------------------------------------------------------- 0.5.2: the stage cache

import stagecache  # noqa: E402

JOB = {"source_kind": "drive", "source_id": "fileA", "data": {}}


def touch(work, *names):
    for n in names:
        p = pathlib.Path(work) / n
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(n)


class StageCache(unittest.TestCase):
    def test_hit_miss_and_a_folder_from_before_the_cache_is_adopted(self):
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            c = stagecache.Cache(work)
            self.assertFalse(c.hit("asr", "k1", ["asr_en.json"]), "no file: a miss")
            touch(work, "asr_en.json")
            self.assertTrue(c.hit("asr", "k1", ["asr_en.json"]), "a file with no record is adopted")
            self.assertTrue(stagecache.Cache(work).m["asr"]["adopted"])
            self.assertTrue(stagecache.Cache(work).hit("asr", "k1", ["asr_en.json"]), "the record is kept on disk")
            self.assertFalse(stagecache.Cache(work).hit("asr", "k2", ["asr_en.json"]), "other inputs: a miss")

    def test_dropping_a_group_drops_what_was_made_from_it(self):
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            touch(work, "source.mp4", "sermon16k.wav", "audio-32k.m4a", "meta.json", "frames/01.jpg",
                  "asr_en.json", "sentences.json", "asr_suspects.json", "render-r3.mp4", "notes.log")
            c = stagecache.Cache(work)
            c.drop("asr")
            self.assertFalse((work / "asr_en.json").exists() or (work / "sentences.json").exists() or (work / "asr_suspects.json").exists())
            self.assertTrue((work / "sermon16k.wav").exists() and (work / "source.mp4").exists())
            c.drop("source")
            left = sorted(str(p.relative_to(work)) for p in work.rglob("*") if p.is_file())
            self.assertEqual(left, ["cache.json", "notes.log", "render-r3.mp4"])

    def test_fetching_reuses_this_computers_copy_unless_asked_or_the_source_changed(self):
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            got = []

            def download(job, w, jc):
                got.append(job["source_id"])
                touch(w, "source.mp4")
                return w / "source.mp4", None
            with mock.patch.object(stages, "download_source", download):
                stages.fetch_source(JOB, work, None)
                touch(work, "sermon16k.wav", "asr_en.json")
                stages.fetch_source(JOB, work, None)
                self.assertEqual(got, ["fileA"], "the second time is a cache hit")
                self.assertTrue((work / "asr_en.json").exists())
                stages.fetch_source(JOB, work, None, redo=True)
                self.assertEqual(got, ["fileA", "fileA"], "download again bypasses the cache")
                self.assertFalse((work / "sermon16k.wav").exists() or (work / "asr_en.json").exists(), "and what came from the old copy goes")
                stages.fetch_source({**JOB, "source_id": "fileB"}, work, None)
                self.assertEqual(got, ["fileA", "fileA", "fileB"], "another source: a miss")

    def test_a_legacy_folder_keeps_its_video_and_audio(self):
        import service
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            touch(work, "source.mp4", "sermon16k.wav", "audio-32k.m4a", "meta.json")
            with mock.patch.object(stages, "download_source", side_effect=AssertionError("downloaded")), \
                    mock.patch.object(service, "extract_audio", side_effect=AssertionError("extracted")):
                stages.ensure_audio(JOB, work, None)
                self.assertEqual(stages.ensure_source(JOB, work, None).name, "source.mp4")

    def test_audio_is_made_again_after_a_new_download(self):
        import service
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            made = []

            def extract(src, w):
                made.append(1)
                touch(w, "sermon16k.wav", "audio-32k.m4a", "meta.json")

            def download(job, w, jc):
                touch(w, "source.mp4")
                return w / "source.mp4", None
            with mock.patch.object(stages, "download_source", download), mock.patch.object(service, "extract_audio", extract):
                stages.ensure_audio(JOB, work, None)
                stages.ensure_audio(JOB, work, None)
                self.assertEqual(len(made), 1)
                stages.fetch_source(JOB, work, None, redo=True)
                stages.ensure_audio(JOB, work, None)
                self.assertEqual(len(made), 2)

    def test_the_english_here_is_used_only_while_it_is_the_websites(self):
        class Jc:
            fetched = 0

            def get_file(self, key, dest):
                Jc.fetched += 1
                pathlib.Path(dest).write_text('{"segments": "website"}')
        with tempfile.TemporaryDirectory() as d:
            work = pathlib.Path(d)
            touch(work, "asr_en.json", "sentences.json")
            mine = stagecache.file_sha(work / "asr_en.json")
            stages.ensure_asr({"data": {"asr_sha": mine}}, work, Jc())
            stages.ensure_asr({"data": {}}, work, Jc())   # a job from before 0.5.2
            self.assertEqual(Jc.fetched, 0)
            stages.ensure_asr({"data": {"asr_sha": "another computer's"}}, work, Jc())
            self.assertEqual(Jc.fetched, 1)
            self.assertIn("website", (work / "asr_en.json").read_text())
            self.assertFalse((work / "sentences.json").exists(), "the sentences made from the old English go too")

    def test_a_burn_with_the_same_text_and_look_is_reused_and_burn_again_bypasses_it(self):
        import types
        burns = []
        fake = types.ModuleType("bilingual_ass")
        fake.ass = lambda cues, start, style=None: "ass"

        def burn(src, ass, tmp, start, end, **kw):
            burns.append(tmp.name)
            pathlib.Path(tmp).write_bytes(b"video")
        fake.burn = burn
        with tempfile.TemporaryDirectory() as d, mock.patch.dict(sys.modules, {"bilingual_ass": fake}), \
                mock.patch.object(stages, "text_qa", lambda cues: ([], [])), \
                mock.patch.object(stages, "current_cues", lambda ex: [{"t": "hello"}]), \
                mock.patch.object(stages, "probe_duration", lambda f: 10.0), \
                mock.patch.object(stages, "ensure_source", lambda job, work, jc: work / "source.mp4"):
            work = pathlib.Path(d)

            def render(rev, redo=False, style=None):
                job = {**JOB, "langs": ["fa"], "span_start": 0, "span_end": 10, "render_rev": rev, "style": style or {"a": 1},
                       "data": {"redo": {"rendering": 1}} if redo else {}}
                jc = FakeJob({"job": job, "sentences": [], "translations": []})
                stages.stage_rendering(jc, job, work)
                return jc.reports[-1][1]
            render(1)
            self.assertEqual(len(burns), 1)
            self.assertEqual(render(2)["data"]["render"]["rev"], 2)
            self.assertEqual(len(burns), 1, "went back, changed nothing, sent again: the burn is reused")
            self.assertTrue((work / "render-r2.mp4").exists() and (work / "render-r2.done").exists())
            render(3, redo=True)
            self.assertEqual(len(burns), 2, "burn again bypasses the cache")
            render(4, style={"a": 2})
            self.assertEqual(len(burns), 3, "a new look is a new burn")


class CacheMenu(unittest.TestCase):
    def test_cache_size_and_clear_leave_running_jobs_and_other_files(self):
        with tempfile.TemporaryDirectory() as d:
            p = pathlib.Path(d)
            r = bare_runner(d)
            idle, busy = "a" * 32, "b" * 32
            for j in (idle, busy):
                (p / j).mkdir()
                (p / j / "source.mp4").write_bytes(b"x" * 1000)
            (p / "runner.log").write_text("keep")
            r.active.add(busy)
            self.assertEqual(r.cache_info(), {"bytes": 2000, "jobs": 2})
            (p / daemon.CLEAR_REQUEST).write_text("")
            r.clear_requested()
            self.assertFalse((p / idle).exists())
            self.assertTrue((p / busy).exists() and (p / "runner.log").exists())
            self.assertFalse((p / daemon.CLEAR_REQUEST).exists())
            self.assertEqual(r.cache_info(), {"bytes": 1000, "jobs": 1})


# ---------------------------------------------------------------- 0.5.2: translation that never fails on a gap, and fast

class TimedProvider:
    """A fake upstream: each call takes OVERHEAD + PER_LINE * lines (scaled by SCALE), and leaves out
    any line whose English is in `skip`. Calibrated on production 2026-12-13: 854 lines took ~6 min
    per language in 80-line parts one after another (~34 s a part)."""
    OVERHEAD, PER_LINE, SCALE = 10.0, 0.30, 0.002

    def __new__(cls, skip=()):
        import provider as P

        class Prov(P.Provider):
            server_metered = True

            def __init__(self):
                super().__init__()
                self.calls, self.lock, self.live, self.peak = [], threading.Lock(), 0, 0
                self.call_kind = None

            def complete(self, system, user, max_tokens=0):
                req = _json.loads(user)
                lang = "zh" if '"lang": "zh"' in system or "Chinese" in system[-400:] else "fa"
                with self.lock:
                    self.live += 1
                    self.peak = max(self.peak, self.live)
                    self.calls.append((len(req["sentences"]), req.get("instruction")))
                time.sleep((cls.OVERHEAD + cls.PER_LINE * len(req["sentences"])) * cls.SCALE)
                with self.lock:
                    self.live -= 1
                out = [{"id": s["id"], "zh": "譯", "fa": "ترجمه", "en_head": " ".join(s["en"].split()[:3])}
                       for s in req["sentences"] if s["en"] not in skip]
                return _json.dumps({"translations": out})
        return Prov()


class TrJob(FakeUsageJob):
    def __init__(self, n, langs=("fa", "zh"), texts=None):
        sents = [{"sid": f"s{i:04d}", "start": i * 3, "end": i * 3 + 2, "kind": "speech",
                  "text": (texts or {}).get(i, f"Line number {i} of the sermon."), "hash": f"h{i}"} for i in range(1, n + 1)]
        job = {"langs": list(langs)}
        super().__init__(ex={"job": job, "todo": {l: [s["sid"] for s in sents] for l in langs}, "sentences": sents})
        self.put = {l: {} for l in langs}

    def put_translations(self, lang, items):
        for it in items:
            self.put[lang][it["sid"]] = it["text"]


def run_translating(jc, prov, parallel=None, batch=None):
    patches = [mock.patch.object(stages, "provider", lambda *_a: prov), mock.patch.object(stages, "to_traditional", lambda t: t)]
    if parallel:
        patches.append(mock.patch.object(stages, "PARALLEL", parallel))
    if batch:
        patches.append(mock.patch.object(stages, "BATCH", batch))
    with contextlib.ExitStack() as st:
        for p in patches:
            st.enter_context(p)
        t = time.monotonic()
        stages.stage_translating(jc, jc.ex["job"], pathlib.Path(tempfile.gettempdir()))
        return (time.monotonic() - t) / TimedProvider.SCALE


class Translating(unittest.TestCase):
    def test_a_line_the_model_never_translates_does_not_fail_the_job(self):
        jc = TrJob(30, langs=("zh",), texts={7: "Right?", 19: "Right?"})
        prov = TimedProvider(skip={"Right?"})
        run_translating(jc, prov)
        stage, kw = jc.reports[-1]
        self.assertEqual((stage, kw["ok"]), ("translating", True))
        self.assertEqual(kw["data"]["untranslated"], {"zh": ["s0007", "s0019"]})
        self.assertEqual(len(jc.put["zh"]), 28)
        singles = [c for c in prov.calls if c[1]]
        self.assertEqual(len(singles), 4, "each missing line asked alone, twice")
        self.assertTrue(all(n == 1 and "Right?" in note for n, note in singles))
        self.assertEqual(prov.call_kind, "translate")

    def test_two_languages_of_a_long_sermon_translate_in_parallel_parts(self):
        old = run_translating(TrJob(854), TimedProvider(), parallel=1, batch=80)   # as production ran it
        prov = TimedProvider()
        jc = TrJob(854)
        new = run_translating(jc, prov)
        self.assertEqual({l: len(v) for l, v in jc.put.items()}, {"fa": 854, "zh": 854})
        self.assertLessEqual(prov.peak, stages.PARALLEL)
        self.assertEqual(sorted(n for n, _ in prov.calls), [212] * 2 + [214] * 6, "4 even parts per language: two full rounds")
        print(f"\n[timing] 854 lines x 2 languages, fake upstream {TimedProvider.OVERHEAD:g} s + {TimedProvider.PER_LINE:g} s/line:"
              f" before {old / 60:.1f} min (80-line parts, one at a time), now {new / 60:.1f} min"
              f" (~{stages.BATCH}-line parts, {stages.PARALLEL} in flight)", file=sys.stderr)
        self.assertLess(new, old / 3)


# ---------------------------------------------------------------- 0.6: the runner payload

import payload as PL  # noqa: E402


def make_archive(path, version, extra=(), selftest_ok=True):
    """A payload archive whose daemon.py answers --selftest like the real one."""
    import io, tarfile
    body = (f'import sys\nVERSION = "{version}"\nif sys.argv[1:] == ["--selftest"]:\n'
            + (f'    print("selftest ok {version}")\n' if selftest_ok else '    sys.exit(3)\n'))
    with tarfile.open(path, "w:gz") as tf:
        for name, data in [(str(PL.ENTRY), body.encode()), *extra]:
            ti = tarfile.TarInfo(name)
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
    return hashlib.sha256(pathlib.Path(path).read_bytes()).hexdigest()


class Payload(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.src = self.tmp / "src.tar.gz"

    def dl(self, version, dest):
        shutil.copy(self.src, dest)

    def test_install_checks_sha_and_selftest_then_points_current_at_it(self):
        sha = make_archive(self.src, "0.6.1")
        m = {"version": "0.6.1", "sha256": sha}
        self.assertTrue(PL.wanted(m, "0.6.0", PL.root(self.tmp)))
        self.assertFalse(PL.wanted(m, "0.6.1", PL.root(self.tmp)), "never the same or older")
        self.assertFalse(PL.wanted({"version": "../x", "sha256": sha}, "0.6.0", PL.root(self.tmp)))
        entry = PL.install(self.dl, m, self.tmp)
        self.assertTrue(entry.is_file())
        self.assertEqual((PL.root(self.tmp) / "current").read_text(), "0.6.1")

    def test_a_wrong_sha_is_retried_later_a_failing_selftest_is_bad_for_good(self):
        sha = make_archive(self.src, "0.6.1")
        with self.assertRaises(ValueError):
            PL.install(self.dl, {"version": "0.6.1", "sha256": "0" * 64}, self.tmp)
        self.assertTrue(PL.wanted({"version": "0.6.1", "sha256": sha}, "0.6.0", PL.root(self.tmp)), "a cut-off download is not the payload's fault")
        sha = make_archive(self.src, "0.6.2", selftest_ok=False)
        with self.assertRaises(ValueError):
            PL.install(self.dl, {"version": "0.6.2", "sha256": sha}, self.tmp)
        self.assertFalse(PL.wanted({"version": "0.6.2", "sha256": sha}, "0.6.0", PL.root(self.tmp)))
        self.assertFalse((PL.root(self.tmp) / "current").exists())

    def test_archives_with_links_or_paths_outside_are_refused(self):
        import io, tarfile
        for bad in ("../evil.py", "/etc/evil.py"):
            with tarfile.open(self.src, "w:gz") as tf:
                ti = tarfile.TarInfo(bad)
                ti.size = 1
                tf.addfile(ti, io.BytesIO(b"x"))
            with self.assertRaises(ValueError):
                PL.safe_extract(self.src, self.tmp / "x")
        with tarfile.open(self.src, "w:gz") as tf:
            ti = tarfile.TarInfo("link")
            ti.type, ti.linkname = tarfile.SYMTYPE, "/etc/passwd"
            tf.addfile(ti)
        with self.assertRaises(ValueError):
            PL.safe_extract(self.src, self.tmp / "y")
        self.assertFalse((self.tmp.parent / "evil.py").exists())

    def test_bootstrap_switches_only_to_a_newer_good_payload_and_gives_up_after_three_starts(self):
        sha = make_archive(self.src, "0.6.1")
        PL.install(self.dl, {"version": "0.6.1", "sha256": sha}, self.tmp)
        calls = []
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("SUBS_PAYLOAD", None)
            self.assertIsNone(PL.bootstrap(self.tmp, "0.6.1", ["daemon.py"], execv=lambda *a: calls.append(a)), "a .dmg as new wins")
            for _ in range(PL.MAX_STARTS):
                os.environ.pop("SUBS_PAYLOAD", None)
                self.assertIsNotNone(PL.bootstrap(self.tmp, "0.6.0", ["daemon.py", "--name", "mini"], execv=lambda *a: calls.append(a)))
            self.assertEqual(calls[0][1][-2:], ["--name", "mini"])
            os.environ.pop("SUBS_PAYLOAD", None)
            self.assertIsNone(PL.bootstrap(self.tmp, "0.6.0", ["daemon.py"], execv=lambda *a: calls.append(a)), "never reached the website: bad")
            self.assertEqual(len(calls), PL.MAX_STARTS)
            self.assertIn("0.6.1", PL._bad(PL.root(self.tmp)))

    def test_healthy_resets_the_start_count(self):
        sha = make_archive(self.src, "0.6.1")
        PL.install(self.dl, {"version": "0.6.1", "sha256": sha}, self.tmp)
        with mock.patch.dict(os.environ, {"SUBS_PAYLOAD": ""}, clear=False):
            os.environ.pop("SUBS_PAYLOAD")
            PL.bootstrap(self.tmp, "0.6.0", ["d"], execv=lambda *a: None)
            PL.healthy(self.tmp)
            self.assertFalse((PL.root(self.tmp) / "0.6.1" / ".starts").exists())

    def test_the_daemon_updates_only_between_tasks(self):
        sha = make_archive(self.src, "9.0.0")
        r = daemon.Runner.__new__(daemon.Runner)
        r.workdir, r.lock, r.stop = self.tmp, threading.Lock(), threading.Event()
        r.updating, r.slots_busy, r.active, r.children = threading.Event(), 0, {"job"}, set()
        r.client = mock.Mock()
        r.client.payload = self.dl
        r.pending_payload = {"version": "9.0.0", "sha256": sha}
        execs = []
        self.assertFalse(r.maybe_update(wait_s=0, execv=lambda *a: execs.append(a)), "a task is running")
        self.assertFalse(r.updating.is_set())
        r.active = set()
        with mock.patch.dict(os.environ, {}, clear=False):
            self.assertTrue(r.maybe_update(wait_s=0, execv=lambda *a: execs.append(a)))
            self.assertEqual(os.environ.get("SUBS_PAYLOAD"), "9.0.0")
        self.assertTrue(execs[0][1][2].endswith(str(PL.ENTRY)))
        self.assertTrue(r.stop.is_set(), "the old daemon stopped its threads first")


class ThinTaskJob(FakeJob):
    """A JobClient for the 0.6 tasks: artifacts in memory, every call recorded."""

    def __init__(self, ex=None, artifacts=None):
        super().__init__(ex)
        self.artifacts = dict(artifacts or {})
        self.gets, self.puts, self.sentences_puts = [], {}, []

    def get_file(self, key, dest, **kw):
        self.gets.append(key)
        if key not in self.artifacts:
            raise client.ApiError(404, '{"error":"no such file"}')
        pathlib.Path(dest).write_bytes(self.artifacts[key])

    def put_file(self, key, path, ctype="application/octet-stream"):
        self.puts[key] = (pathlib.Path(path).read_bytes(), ctype)

    def put_sentences(self, sentences):
        self.sentences_puts.append(sentences)


class ThinTasks(unittest.TestCase):
    """The 0.6 task protocol: the Worker names the labour, this computer does only that."""

    def setUp(self):
        import activity
        self.tmp = tempfile.TemporaryDirectory()
        self.work = pathlib.Path(self.tmp.name)
        self.addCleanup(self.tmp.cleanup)
        self.act = mock.patch.object(stages, "ACT", activity.Activity(FakeJob(), "x", out=lambda *a, **k: None))
        self.act.start()
        self.addCleanup(self.act.stop)

    # -- transcribe
    def test_transcribe_uploads_asr_en_and_reports_without_building_sentences(self):
        import service
        (self.work / "meta.json").write_text(_json.dumps({"audio_sec": 61.5, "offset": 0.0}))

        def transcribe(work, vs):
            (work / "asr_en.json").write_text('{"offset": 0, "segments": []}')
        jc = ThinTaskJob({"job": {"data": {}}})
        boom = mock.Mock(side_effect=AssertionError("the Worker builds the sentences"))
        with mock.patch.object(stages, "ensure_audio", lambda *a: None), \
                mock.patch.object(stages, "vocab", lambda jc: ["Hebrews"]), \
                mock.patch.object(stages, "asr_engine", lambda: "local"), \
                mock.patch.object(stages, "have_local_whisper", lambda: True), \
                mock.patch.object(stages, "ensure_model", lambda m: None), \
                mock.patch.object(service, "transcribe", transcribe), \
                mock.patch.object(service, "make_sentences", boom), \
                mock.patch.object(service, "guess_span", boom):
            stages.run_task(jc, {"data": {}}, self.work, {"kind": "transcribe", "inputs": {}, "params": {}, "outputs": ["asr_en.json"]})
        self.assertEqual(list(jc.puts), ["asr_en.json"])
        self.assertEqual(jc.sentences_puts, [], "no /sentences call: the Worker does it from asr_en.json")
        stage, kw = jc.reports[-1]
        self.assertEqual((stage, kw["ok"]), ("transcribing", True))
        self.assertEqual(kw["data"], {"duration": 61.5, "asr_sha": stagecache.file_sha(self.work / "asr_en.json")})

    # -- listen_again
    PARAMS = {"prompt": "Heartbeat Church sermon. Lazarus.", "windows": [{"a": 10.0, "b": 20.0}, {"a": 100.0, "b": 110.5}],
              "decoders": [{"name": "large-v3+vocab", "model": "m/large"}, {"name": "turbo+vocab", "model": "m/turbo"}]}

    def listen(self, jc, rehear, whisper=True, job=None):
        import asr_suspects
        (self.work / "asr_en.json").write_text('{"segments": []}')
        task = {"kind": "listen_again", "inputs": {"asr": "asr_en.json"}, "params": self.PARAMS, "outputs": ["asr_alts.json"]}
        with mock.patch.object(stages, "ensure_asr", lambda *a: self.work / "asr_en.json"), \
                mock.patch.object(stages, "ensure_audio", lambda *a: None), \
                mock.patch.object(stages, "ensure_model", lambda m: None), \
                mock.patch.object(stages, "audio16k", lambda work: "AUDIO"), \
                mock.patch.object(stages, "have_local_whisper", lambda: whisper), \
                mock.patch.object(asr_suspects, "rehear", rehear):
            stages.run_task(jc, job or {"data": {}}, self.work, task)

    @staticmethod
    def fake_rehear(calls, fail=()):
        def rehear(audio, wins, model, prompt):
            calls.append((model, wins[0]["a"], prompt))
            if (model, wins[0]["a"]) in fail:
                raise RuntimeError("decoder broke")
            w = wins[0]
            # as asr_suspects.rehear: absolute times, Whisper's leading space kept
            return {wins[0]["ids"][0]: (w, [(w["a"] + 0.5, w["a"] + 0.9, " Then"), (w["a"] + 1.0, w["a"] + 1.4, " Lazarus")])}
        return rehear

    def test_listen_again_uploads_asr_alts_in_the_contract_shape(self):
        jc, calls = ThinTaskJob(), []
        self.listen(jc, self.fake_rehear(calls, fail={("m/turbo", 100.0)}))
        got = _json.loads(jc.puts["asr_alts.json"][0])
        self.assertEqual([(w["a"], w["b"]) for w in got["windows"]], [(10.0, 20.0), (100.0, 110.5)], "in the order sent")
        self.assertEqual(got["windows"][0]["heard"]["large-v3+vocab"], [[10.5, 10.9, " Then"], [11.0, 11.4, " Lazarus"]])
        self.assertEqual(got["windows"][1]["heard"]["large-v3+vocab"][0], [100.5, 100.9, " Then"], "absolute times")
        self.assertEqual(set(got["windows"][0]["heard"]), {"large-v3+vocab", "turbo+vocab"})
        self.assertEqual(set(got["windows"][1]["heard"]), {"large-v3+vocab"}, "a failed decoder is simply missing")
        self.assertTrue(all(c[2] == self.PARAMS["prompt"] for c in calls), "the Worker's prompt is Whisper's initial prompt")
        self.assertEqual(jc.reports[-1][0], "resolving")
        self.assertTrue(jc.reports[-1][1]["ok"])

    def test_listen_again_is_cached_by_asr_windows_decoders_and_prompt(self):
        calls = []
        self.listen(ThinTaskJob(), self.fake_rehear(calls))
        n = len(calls)
        jc = ThinTaskJob()
        self.listen(jc, self.fake_rehear(calls))
        self.assertEqual(len(calls), n, "the same asr, windows, decoders and prompt: not heard again")
        self.assertIn("asr_alts.json", jc.puts, "but still uploaded for this job")
        self.PARAMS = {**self.PARAMS, "prompt": "another prompt"}
        self.listen(ThinTaskJob(), self.fake_rehear(calls))
        self.assertGreater(len(calls), n, "a new prompt is a new listen")
        self.listen(ThinTaskJob(), self.fake_rehear(calls), job={"data": {"redo": {"resolving": 1}}})

    def test_listen_again_without_local_whisper_sends_no_windows_and_still_reports_ok(self):
        jc, calls = ThinTaskJob(), []
        self.listen(jc, self.fake_rehear(calls), whisper=False)
        self.assertEqual(_json.loads(jc.puts["asr_alts.json"][0]), {"windows": []})
        self.assertEqual(calls, [])
        self.assertEqual((jc.reports[-1][0], jc.reports[-1][1]["ok"]), ("resolving", True))

    # -- preview
    def run_preview(self, job_data=None, sync_scores=(0.9, 0.5, 0.8), env=None):
        import bilingual_ass, qa_bilingual
        jc = ThinTaskJob({"job": {"id": "j", "data": job_data or {}}},
                         {"build/qa.ass": b"QA-ASS", "build/preview.ass": b"CLIP-ASS"})
        seen = {}

        def frames_at(assfile, video, times, outdir):
            seen["frames"] = (pathlib.Path(assfile).read_bytes(), str(video), list(times))
            outdir.mkdir(parents=True, exist_ok=True)
            out = []
            for i in range(-(-len(times) // 6)):
                (outdir / f"sheet_{i + 1}.jpg").write_bytes(b"jpg%d" % (i + 1))
                out.append(outdir / f"sheet_{i + 1}.jpg")
            return out

        def burn(src, ass, out, start, end=None, **kw):
            seen["burn"] = (pathlib.Path(ass).read_bytes(), start, end, kw)
            pathlib.Path(out).write_bytes(b"clip")

        def sync(cues, wav, n, **kw):
            seen["sync"] = (cues, n)
            return list(sync_scores)
        task = {"kind": "preview", "inputs": {"qa_ass": "build/qa.ass", "clip_ass": "build/preview.ass"}, "outputs": [],
                "params": {"frames": [5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 11.0], "clip": [30.0, 50.0],
                           "sync": [{"start": 1.0, "end": 3.0, "en": "Turn to Hebrews chapter four"}]}}
        with mock.patch.object(stages, "ensure_source", lambda job, work, jc: self.work / "source.mp4"), \
                mock.patch.object(stages, "ensure_audio", lambda *a: self.work / "sermon16k.wav"), \
                mock.patch.object(qa_bilingual, "frames_at", frames_at), \
                mock.patch.object(qa_bilingual, "sync", sync), \
                mock.patch.object(bilingual_ass, "burn", burn), \
                mock.patch.dict(os.environ, env or {}):
            stages.run_task(jc, {}, self.work, task)
        return jc, seen

    def test_preview_makes_sheets_clip_and_sync_from_the_params_and_the_downloaded_ass(self):
        jc, seen = self.run_preview({"qa": {"issues": ["#3 too wide"], "warnings": ["w"], "cues": 40, "preview_at": 30.0}})
        self.assertEqual(jc.gets, ["build/qa.ass", "build/preview.ass"])
        self.assertEqual(seen["frames"][0], b"QA-ASS")
        self.assertEqual(seen["frames"][2], [5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 11.0])
        self.assertEqual(seen["burn"][0], b"CLIP-ASS")
        self.assertEqual(seen["burn"][1:3], (30.0, 50.0))
        self.assertEqual((seen["burn"][3]["height"], seen["burn"][3]["bitrate"]), (720, "1500k"))
        self.assertEqual(sorted(jc.puts), ["previews/test-720p.mp4", "qa/sheet_1.jpg", "qa/sheet_2.jpg"])
        self.assertEqual(jc.puts["previews/test-720p.mp4"][1], "video/mp4")
        self.assertEqual(seen["sync"], ([{"start": 1.0, "end": 3.0, "en": "Turn to Hebrews chapter four"}], 1))
        stage, kw = jc.reports[-1]
        self.assertEqual((stage, kw["ok"]), ("building", True))
        qa = kw["data"]["qa"]
        self.assertEqual((qa["sheets"], qa["sync_median"], qa["preview_at"]), (2, 0.8, 30.0))
        self.assertEqual((qa["issues"], qa["cues"]), (["#3 too wide"], 40), "the Worker's own qa is carried, not wiped")
        self.assertEqual(jc.sentences_puts, [])

    def test_preview_sync_can_be_switched_off_and_a_low_median_adds_a_warning(self):
        jc, seen = self.run_preview(env={"SUBS_SYNC_CHECK": "0"})
        self.assertNotIn("sync", seen)
        self.assertIsNone(jc.reports[-1][1]["data"]["qa"]["sync_median"])
        jc, seen = self.run_preview({"qa": {"warnings": ["w"]}}, sync_scores=(0.1, 0.2, 0.3))
        qa = jc.reports[-1][1]["data"]["qa"]
        self.assertEqual(qa["sync_median"], 0.2)
        self.assertEqual(qa["warnings"][0], "w")
        self.assertIn("sync: only 20%", qa["warnings"][1])

    # -- burn
    def test_burn_uses_the_downloaded_ass_with_no_qa_and_no_ass_writing(self):
        import bilingual_ass
        burns = []

        def burn(src, ass, tmp, start, end, **kw):
            burns.append((pathlib.Path(ass).read_bytes(), start, end, pathlib.Path(ass).name))
            pathlib.Path(tmp).write_bytes(b"video")
        job = {**JOB, "langs": ["fa", "zh"], "date": "2026-12-13", "span_start": 5, "span_end": 15, "render_rev": 2, "style": {}, "data": {}}
        task = {"kind": "burn", "inputs": {"ass": "render/r2.ass"}, "params": {"start": 5, "end": 15, "rev": 2}, "outputs": []}

        def run(ass, rev=2):
            jc = ThinTaskJob({"job": {**job, "render_rev": rev}}, {"render/r2.ass": ass, "render/r3.ass": ass})
            t = {**task, "inputs": {"ass": f"render/r{rev}.ass"}, "params": {**task["params"], "rev": rev}}
            stages.run_task(jc, job, self.work, t)
            return jc
        no = mock.Mock(side_effect=AssertionError("the Worker made the text check and the .ass"))
        with mock.patch.object(bilingual_ass, "burn", burn), mock.patch.object(bilingual_ass, "ass", no), \
                mock.patch.object(stages, "text_qa", no), mock.patch.object(stages, "current_cues", no), \
                mock.patch.object(stages, "probe_duration", lambda f: 10.0), \
                mock.patch.object(stages, "ensure_source", lambda job, work, jc: work / "source.mp4"):
            jc = run(b"ASS-ONE")
            self.assertEqual(burns, [(b"ASS-ONE", 5, 15, "render-r2.ass")])
            stage, kw = jc.reports[-1]
            self.assertEqual((stage, kw["ok"]), ("rendering", True))
            self.assertEqual(kw["data"], {"render": {"rev": 2, "name": "Heartbeat-2026-12-13-sermon-fa-zhHant-1080p.mp4", "bytes": 5}})
            self.assertTrue((self.work / "render-r2.mp4").exists() and (self.work / "render-r2.done").exists())
            run(b"ASS-ONE", rev=3)
            self.assertEqual(len(burns), 1, "the same .ass sent again: the earlier burn is reused")
            self.assertTrue((self.work / "render-r3.mp4").exists())
            jc = ThinTaskJob({"job": {**job, "render_rev": 4}}, {"render/r4.ass": b"ASS-TWO"})
            stages.run_task(jc, job, self.work, {**task, "inputs": {"ass": "render/r4.ass"}, "params": {**task["params"], "rev": 4}})
            self.assertEqual(len(burns), 2, "a different .ass is a new burn")

    # -- dispatch
    def test_main_runs_the_task_when_there_is_one_and_the_stage_function_when_not(self):
        calls = []
        jc = ThinTaskJob({"job": {"id": "j", "title": "T", "state": "fetching", "data": {}}})
        cl = mock.Mock(job=lambda *a: jc)
        task_f = self.work / "task.json"
        task_f.write_text(_json.dumps({"kind": "burn", "inputs": {}, "params": {}, "outputs": []}))
        base = ["stages.py", "fetching", "a" * 32, "3", "--base", "http://x", "--name", "n", "--workdir", str(self.work)]
        with mock.patch.object(stages, "Client", lambda *a, **k: cl), mock.patch.object(stages, "keychain_token", lambda n: "t"), \
                mock.patch.object(stages, "secrets_into_env", lambda: None), \
                mock.patch.dict(stages.STAGES, {"fetching": lambda *a: calls.append("stage")}), \
                mock.patch.dict(stages.TASKS, {"burn": lambda *a: calls.append("task")}):
            with mock.patch.object(sys, "argv", base):
                stages.main()
            with mock.patch.object(sys, "argv", base + ["--task", str(task_f)]):
                stages.main()
            task_f.write_text(_json.dumps({"kind": "nonsense"}))
            with mock.patch.object(sys, "argv", base + ["--task", str(task_f)]), contextlib.redirect_stdout(io.StringIO()):
                stages.main()
        self.assertEqual(calls, ["stage", "task"], "no task: the old stage function; a task: its kind")
        stage, kw = jc.reports[-1]
        self.assertFalse(kw["ok"])
        self.assertIn("does not know the task", kw["error"])

    def test_claim_sends_protocol_2_and_the_task_reaches_the_stage_child(self):
        sent = {}
        c = client.Client("http://x", "t")
        c._req = lambda method, path, body=None, **kw: sent.update(body=body) or {"job": {"id": "d" * 32, "state": "resolving"}, "epoch": 4,
                                                                               "task": {"kind": "listen_again", "params": {}}}
        job, epoch = c.claim(True, "0.6.0")
        self.assertEqual(sent["body"]["protocol"], 2)
        self.assertEqual(epoch, 4)
        c._req = lambda *a, **k: {"job": {"id": "d" * 32, "state": "fetching"}, "epoch": 1}
        self.assertNotIn("_task", c.claim(True, "0.6.0")[0], "an older Worker sends no task")
        with tempfile.TemporaryDirectory() as d:
            r = bare_runner(d)
            r.args = mock.Mock(base="http://x", name="n")
            jc = FakeJob()
            jc.renew = lambda: None
            r.client = mock.Mock(job=lambda *a: jc)
            cmds = []
            real_popen = subprocess.Popen
            with mock.patch.object(subprocess, "Popen", lambda cmd, **k: cmds.append(cmd) or real_popen([sys.executable, "-c", "pass"])):
                r.run_stage(job, 4)
                self.assertIn("--task", cmds[0])
                jd = pathlib.Path(d) / ("d" * 32)
                self.assertEqual(_json.loads((jd / "task.json").read_text())["kind"], "listen_again")
                r.run_stage({"id": "d" * 32, "state": "fetching"}, 5)
                self.assertNotIn("--task", cmds[1])
                self.assertFalse((jd / "task.json").exists(), "a stale task is never run for a claim without one")


class MenuBarControls(unittest.TestCase):
    """The app's Pause this video / Resume: a control file -> the website's API -> the stage stopped."""
    JID = "c" * 32

    def make(self, d):
        r = daemon.Runner.__new__(daemon.Runner)
        r.args = type("A", (), {"name": "mini"})()
        r.workdir = pathlib.Path(d)
        r.lock = threading.Lock()
        r.active = set()
        r.children = set()
        r.paused = threading.Event()
        r.stop = threading.Event()
        r.wake_gen = 0
        r.last_ok, r.problem = time.time(), None
        r._init_control()
        r.calls = []
        r.client = mock.Mock()
        r.client.pause.side_effect = lambda jid: r.calls.append(("pause", jid))
        r.client.resume.side_effect = lambda jid: r.calls.append(("resume", jid))
        return r

    def test_client_pause_and_resume_post_to_the_job(self):
        sent = []
        c = client.Client("http://x", "t")
        c._req = lambda method, path, body=None, **kw: sent.append((method, path)) or {}
        c.pause(self.JID)
        c.resume(self.JID)
        self.assertEqual(sent, [("POST", f"/jobs/{self.JID}/pause"), ("POST", f"/jobs/{self.JID}/resume")])

    def test_a_pause_file_calls_the_api_and_stops_the_stage_at_once(self):
        import json as _json
        with tempfile.TemporaryDirectory() as d, tempfile.TemporaryDirectory() as ctl:
            r = self.make(d)
            jd = r.workdir / self.JID
            jd.mkdir()
            (jd / "status.json").write_text(_json.dumps({"title": "Sunday", "stage": "fetching", "overall": 0.2, "now": "Downloading", "lines": ["a"]}))
            child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], start_new_session=True)
            jc = FakeJob()
            r.active.add(self.JID)
            r.running[self.JID] = (child, jc, "fetching")
            (pathlib.Path(ctl)).mkdir(exist_ok=True)
            with mock.patch.dict(os.environ, {"SUBS_CONTROL": ctl}):
                (pathlib.Path(ctl) / f"pause-{self.JID}").write_text("")
                (pathlib.Path(ctl) / "pause-not-an-id").write_text("")
                t0 = time.monotonic()
                self.assertEqual(r.process_controls(), 1)
                self.assertFalse((pathlib.Path(ctl) / f"pause-{self.JID}").exists(), "the request is consumed")
                self.assertTrue((pathlib.Path(ctl) / "pause-not-an-id").exists(), "odd names are left alone")
            self.assertEqual(r.calls, [("pause", self.JID)])
            self.assertLess(time.monotonic() - t0, 10, "stopped now, not at the next renew")
            self.assertIsNotNone(child.poll(), "the stage process is gone")
            self.assertIn(self.JID, r.pausing)
            self.assertEqual(jc.reports[0][1]["activity"], ["Paused on the church computer"])
            st = r.status()
            self.assertEqual(st["paused_jobs"], [{"id": self.JID, "title": "Sunday"}])
            j = st["jobs"][0]
            self.assertEqual((j["id"], j["title"], j["stage"], j["overall"], j["now"]), (self.JID, "Sunday", "fetching", 0.2, "Downloading"))
            self.assertEqual(j["lines"], ["a", "Paused on the church computer"])
            # the stage's loop sees the paused job and neither reports a crash nor keeps the lease
            r.client = mock.Mock(job=lambda *a: jc)
            r.args = mock.Mock(base="http://x", name="n")
            jc.renew = lambda: None
            real = subprocess.Popen
            r.pausing.add(self.JID)
            with mock.patch.object(subprocess, "Popen", lambda cmd, **k: real([sys.executable, "-c", "import sys; sys.exit(3)"])):
                r.run_stage({"id": self.JID, "state": "fetching"}, 2)
            self.assertFalse([x for x in jc.reports if x[1].get("ok") is False], "a paused stage is not reported as a crash")
            self.assertNotIn(self.JID, r.pausing)

    def test_a_refused_pause_stops_nothing(self):
        with tempfile.TemporaryDirectory() as d, tempfile.TemporaryDirectory() as ctl:
            r = self.make(d)
            r.client.pause.side_effect = client.ApiError(409, "not in a machine stage")
            child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"], start_new_session=True)
            try:
                r.running[self.JID] = (child, FakeJob(), "fetching")
                with mock.patch.dict(os.environ, {"SUBS_CONTROL": ctl}):
                    (pathlib.Path(ctl) / f"pause-{self.JID}").write_text("")
                    r.process_controls()
                self.assertIsNone(child.poll())
                self.assertEqual(r.status()["paused_jobs"], [])
            finally:
                child.kill()
                child.wait()

    def test_a_resume_file_calls_the_api_and_clears_the_offer(self):
        with tempfile.TemporaryDirectory() as d, tempfile.TemporaryDirectory() as ctl:
            r = self.make(d)
            r.paused_jobs[self.JID] = {"id": self.JID, "title": "Sunday", "at": time.time()}
            with mock.patch.dict(os.environ, {"SUBS_CONTROL": ctl}):
                (pathlib.Path(ctl) / f"resume-{self.JID}").write_text("")
                r.process_controls()
            self.assertEqual(r.calls, [("resume", self.JID)])
            self.assertEqual(r.status()["paused_jobs"], [])
            self.assertEqual(r.wake_gen, 1, "the slots ask for work at once")

    def test_old_paused_videos_are_no_longer_offered(self):
        with tempfile.TemporaryDirectory() as d:
            r = self.make(d)
            r.paused_jobs[self.JID] = {"id": self.JID, "title": "Old", "at": time.time() - daemon.PAUSED_KEEP_S - 5}
            self.assertEqual(r.status()["paused_jobs"], [])

    def test_activity_keeps_the_last_five_lines_for_the_app(self):
        import activity, json as _json
        with tempfile.TemporaryDirectory() as d:
            path = pathlib.Path(d) / "status.json"
            act = activity.Activity(FakeJob(), "fetching", clock=lambda: 0, out=lambda *a, **k: None, status_path=path)
            for i in range(8):
                act.step(f"line {i}")
                act.flush()
            self.assertEqual(_json.loads(path.read_text())["lines"], [f"line {i}" for i in range(3, 8)])


if __name__ == "__main__":
    unittest.main()
