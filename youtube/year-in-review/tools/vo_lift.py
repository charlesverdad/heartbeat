"""Lift one quiet word inside a voice-over wav: python vo_lift.py <in.wav> <out.wav> START END GAIN_DB
The gain ramps in/out over 80 ms around [START, END] so there is no click; a limiter keeps peaks under -1 dBFS."""
import subprocess, sys
import numpy as np
src, dst, t0, t1, db = sys.argv[1], sys.argv[2], *map(float, sys.argv[3:6])
SR = 48000
a = np.frombuffer(subprocess.run(["ffmpeg", "-v", "error", "-i", src, "-ac", "2", "-ar", str(SR), "-f", "f32le", "-"],
                                 capture_output=True, check=True).stdout, np.float32).reshape(-1, 2).copy()
ts = np.arange(len(a)) / SR; r = 0.08
env = np.clip(np.minimum((ts - (t0 - r)) / r, ((t1 + r) - ts) / r), 0, 1)
a *= (1 + (10 ** (db / 20) - 1) * env)[:, None]
pk = np.max(np.abs(a)); a /= max(1.0, pk / 0.89)
subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(SR), "-ac", "2", "-i", "-", "-c:a", "pcm_s16le", dst],
               input=a.tobytes(), check=True)
