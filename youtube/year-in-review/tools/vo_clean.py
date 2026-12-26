"""Clean a voice-over line recorded on a distant room mic so it sits with the close-mic lines.

python vo_clean.py <raw.m4a> <cut.wav> <out.wav> <ref.wav> [<ref.wav> ...] [--floor -18] [--eq 8]

1. finds where <cut.wav> (the line as used) sits inside <raw.m4a> (the longer source) by cross-correlation;
2. learns the room-noise spectrum from the quietest frames of the whole raw file and removes it with a
   decision-directed Wiener filter (gain floor --floor dB, so no "underwater" artefacts);
3. EQs the result so its long-term speech spectrum matches the reference lines (smoothed to 1/3 octave,
   at most +-<eq> dB), which restores body the room mic lost and tames the hiss/room top end;
4. cuts the same window, short fades, loudness-normalised like the other lines (loudnorm I=-16)."""
import subprocess, sys
import numpy as np
from scipy.signal import fftconvolve

SR, N, HOP = 48000, 2048, 512
opt = {sys.argv[i][2:]: float(sys.argv[i + 1]) for i in range(len(sys.argv)) if sys.argv[i].startswith("--")}
raw, cut, out, refs = sys.argv[1], sys.argv[2], sys.argv[3], [a for a in sys.argv[4:] if a.endswith(".wav")]
FLOOR, EQMAX = opt.get("floor", -18.0), opt.get("eq", 8.0)


def load(p):
    return np.frombuffer(subprocess.run(["ffmpeg", "-v", "error", "-i", p, "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
                                        capture_output=True, check=True).stdout, np.float32).astype(np.float64)


def stft(x):
    w = np.hanning(N)
    fr = np.lib.stride_tricks.sliding_window_view(np.pad(x, (N, N)), N)[::HOP] * w
    return np.fft.rfft(fr, axis=1)


def istft(X, n):
    w = np.hanning(N)
    fr = np.fft.irfft(X, n=N, axis=1) * w
    y = np.zeros((len(fr) - 1) * HOP + N); norm = np.zeros_like(y)
    for k, f in enumerate(fr):
        y[k * HOP:k * HOP + N] += f; norm[k * HOP:k * HOP + N] += w ** 2
    return (y / np.maximum(norm, 1e-8))[N:N + n]


def ltas(X):  # long-term spectrum of the speech frames only (top 40% by energy)
    P = np.abs(X) ** 2; e = P.sum(1)
    return P[e >= np.percentile(e, 60)].mean(0)


def third_oct_smooth(db, fq):
    out = np.empty_like(db)
    for i, f in enumerate(fq):
        lo, hi = f / 2 ** (1 / 6), f * 2 ** (1 / 6)
        m = (fq >= lo) & (fq <= hi)
        out[i] = db[m].mean() if m.any() else db[i]
    return out


x, c = load(raw), load(cut)
# locate the cut inside the raw (envelope xcorr, then refine on samples)
pk = int(np.argmax(fftconvolve(x, c[::-1], mode="valid")))
X = stft(x)
P = np.abs(X) ** 2
e = P.sum(1)
noise = np.median(P[e <= np.percentile(e, 15)], axis=0) + 1e-12
# decision-directed Wiener filter
g_floor = 10 ** (FLOOR / 20)
G = np.empty_like(P); prev = np.ones(P.shape[1])
for k in range(len(P)):
    post = P[k] / noise
    prio = 0.98 * (prev ** 2) * (P[k - 1] / noise if k else post) + 0.02 * np.maximum(post - 1, 0)
    g = prio / (1 + prio)
    G[k] = np.maximum(g, g_floor); prev = G[k]
Y = X * G
# EQ match to the reference lines
fq = np.fft.rfftfreq(N, 1 / SR)
ref = np.mean([ltas(stft(load(r))) for r in refs], axis=0)
cur = ltas(Y)
d = third_oct_smooth(10 * np.log10(ref + 1e-12) - 10 * np.log10(cur + 1e-12), fq)
d -= np.interp(1000, fq, d)  # 0 dB at 1 kHz: tone only, level comes from loudnorm
d = np.clip(d, -EQMAX, EQMAX)
d[fq < 70] = np.minimum(d[fq < 70], -12)  # rumble out
Y *= 10 ** (d / 20)
y = istft(Y, len(x))[pk:pk + len(c)]
subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f64le", "-ar", str(SR), "-ac", "1", "-i", "-",
                "-af", "loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=in:d=0.03,areverse,afade=t=in:d=0.06,areverse",
                "-ar", str(SR), "-ac", "2", "-c:a", "pcm_s16le", out], input=y.astype(np.float64).tobytes(), check=True)
print(f"{out}: offset {pk / SR:.2f}s in raw, noise removed to floor {FLOOR:g} dB, EQ "
      + " ".join(f"{f}Hz{np.interp(f, fq, d):+.0f}" for f in (100, 200, 400, 1000, 2500, 5000, 8000, 12000)))
