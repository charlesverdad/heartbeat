// Port of youtube/zh_subs/qa_bilingual.py `text_checks` (the always-on text pass; the frame
// and sync passes need ffmpeg and Whisper and stay on the runner).
import * as cjk from "./cjk.mjs";
import * as fa from "./fa.mjs";
import { ZH_MAX } from "./cues.mjs";
import { convert } from "./traditional.mjs";
import { cpLen, pyFixed } from "./util.mjs";

// -> {issues: [...], warn: [...]} (Python returns the pair (issues, warn)).
// A cue may hold one language only; absent ones are not checked.
export function text_checks(cues, zh_max = ZH_MAX, fa_max = fa.MAX_CHARS) {
	const issues = [], warn = [];
	cues.forEach((c, k) => {
		const dur = c.end - c.start;
		const tag = `#${k} ${pyFixed(c.start, 1)}s`;
		const zh = c.zh ?? null, fat = c.fa ?? null;
		if ([zh, fat].some((t) => t !== null && !t.trim())) issues.push(`${tag} empty line`);
		if (k && cues[k - 1].end > c.start + 1e-3) issues.push(`${tag} overlaps the previous cue`);
		if (dur < 0.7) warn.push(`${tag} only ${pyFixed(dur, 2)}s on screen`);
		if (zh !== null) {
			const zl = cjk.visual_len(zh);
			if (zl > zh_max + 2) issues.push(`${tag} zh ${pyFixed(zl, 0)} chars wide: ${zh}`);
			if (zl / Math.max(dur, 0.01) > cjk.CHARS_PER_SEC * 1.25) warn.push(`${tag} zh ${pyFixed(zl / dur, 1)} chars/s: ${zh}`);
			// s2tw leaves Traditional text alone, so any change means Simplified slipped through
			if (convert(zh) !== zh) warn.push(`${tag} zh may still contain Simplified: ${zh}`);
		}
		if (fat !== null) {
			const fl = cpLen(fat);
			if (fl > fa_max + 8) issues.push(`${tag} fa ${fl} chars wide: ${fat}`);
			if (fl / Math.max(dur, 0.01) > fa.CHARS_PER_SEC * 1.25) warn.push(`${tag} fa ${pyFixed(fl / dur, 1)} chars/s: ${fat}`);
			for (const p of fa.problems(fat)) issues.push(`${tag} fa ${p}`);
		}
	});
	return { issues, warn };
}
