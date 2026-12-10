#!/usr/bin/env python3
"""Runner unit tests: python3 runner/test_runner.py (no network, no ffmpeg)."""
import pathlib, sys, tempfile, unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import stages, daemon  # noqa: E402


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


if __name__ == "__main__":
    unittest.main()
