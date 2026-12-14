// Port of the SELECTION half of youtube/zh_subs/asr_suspects.py (suspect, windows, vocab,
// vocab_prompt, words_in) and of service.suspects' per-sid merge. No Whisper here: the
// re-hearing stays on the runner (task kind `listen_again`).
//
// THE RUNNER CONTRACT
//   Server -> runner, the task's `params` (build it with listenPlan):
//     { prompt: "<Whisper initial_prompt>",
//       decoders: [ {name: "large-v3+vocab", model: "mlx-community/whisper-large-v3-mlx"},
//                   {name: "turbo+vocab",    model: "mlx-community/whisper-large-v3-turbo"} ],
//       windows: [ {a: 12.3, b: 38.1}, ... ] }          // seconds in the WHOLE recording
//   Runner -> server, the output `asr_alts.json`: for every window and decoder, the words
//   Whisper heard when it listened to audio[a:b] again, with ABSOLUTE times (the runner adds
//   `a` to each word's start/end, as asr_suspects.rehear does):
//     { windows: [ { a: 12.3, b: 38.1,
//                    heard: { "large-v3+vocab": [[start, end, " word"], ...],
//                             "turbo+vocab":    [[start, end, " word"], ...] } }, ... ] }
//   `windows` comes back in the order sent; a decoder that failed may be missing from `heard`.
//   Words keep Whisper's leading space (" word"), which words_in's join relies on.
//   mergeAlts(sentences, plan, asr_alts) then yields {sid: {words, mean_p, alts, en}},
//   exactly what service.suspects returns.

export const LOW_P_SUSPECT = 0.45;   // a word below this makes a line suspect (CLI --low-p)
export const MEAN_P_SUSPECT = 0.75;  // a line averaging below this is suspect (CLI --mean-p)
export const PAD = 1.2;              // seconds of context either side of a suspect sentence
export const MAX_WIN = 28.0;         // keep each re-hearing inside one Whisper window

export const DECODERS = [
	{ name: "large-v3+vocab", model: "mlx-community/whisper-large-v3-mlx" },
	{ name: "turbo+vocab", model: "mlx-community/whisper-large-v3-turbo" },
];

export function suspect(s, low_p = LOW_P_SUSPECT, mean_p = MEAN_P_SUSPECT) {
	if (s.kind !== "speech" || !("min_p" in s)) return false;
	return s.min_p < low_p || s.mean_p < mean_p;
}

// Indices (into `sents`) of the suspect sentences.
export function suspectIds(sents, low_p = LOW_P_SUSPECT, mean_p = MEAN_P_SUSPECT) {
	const ids = [];
	sents.forEach((s, i) => { if (suspect(s, low_p, mean_p)) ids.push(i); });
	return ids;
}

// Merge padded suspect spans into windows no longer than MAX_WIN. Returns [{a, b, ids}].
export function windows(sents, ids, dur) {
	const out = [];
	for (const i of ids) {
		const a = Math.max(0.0, sents[i].start - PAD), b = Math.min(dur, sents[i].end + PAD);
		const last = out[out.length - 1];
		if (last && a <= last.b && b - last.a <= MAX_WIN) { last.b = Math.max(last.b, b); last.ids.push(i); }
		else out.push({ a, b, ids: [i] });
	}
	return out;
}

// asr_vocab.txt text -> terms; `extra` is the sermon's comma-separated --vocab.
export function vocab(vocabTxt, extra = "") {
	const terms = vocabTxt.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
	const mine = (extra || "").split(",").map((t) => t.trim()).filter(Boolean);
	return [...new Set([...mine, ...terms])];
}

export function vocab_prompt(vocabTxt, extra = "") {
	const p = "Heartbeat Church sermon by Pastor Josh. " + vocab(vocabTxt, extra).join(", ") + ".";
	return Array.from(p).slice(0, 800).join("");      // Python slices code points
}

// The Whisper words (start, end, word) whose midpoint falls in [s, e], as one string.
export function words_in(words, s, e) {
	return words
		.filter((x) => s - 0.15 <= (x[0] + x[1]) / 2 && (x[0] + x[1]) / 2 <= e + 0.15)
		.map((x) => x[2]).join("").replace(/\s+/g, " ").trim();
}

// What the server hands the runner. `dur` = the recording's length in seconds.
export function listenPlan(sents, dur, vocabTxt, extra = "", { low_p, mean_p } = {}) {
	const ids = suspectIds(sents, low_p ?? LOW_P_SUSPECT, mean_p ?? MEAN_P_SUSPECT);
	const wins = windows(sents, ids, dur);
	return {
		ids, windows: wins,                            // kept server-side; ids index `sents`
		params: { prompt: vocab_prompt(vocabTxt, extra), decoders: DECODERS,
			windows: wins.map((w) => ({ a: w.a, b: w.b })) },
	};
}

// Per-sid result of service.suspects: {sid: {words, mean_p, alts: {decoder: text}, en}}.
// `plan` is listenPlan's result; asrAlts is the runner's asr_alts.json, or null when no
// re-hearing happened (then the unsure words are marked and there are no alts).
export function mergeAlts(sents, plan, asrAlts) {
	const alts = {};                                   // index -> {decoder: text}
	if (asrAlts) {
		plan.windows.forEach((w, k) => {
			const got = (asrAlts.windows || [])[k];
			if (!got) return;
			for (const [name, words] of Object.entries(got.heard || {})) {
				for (const i of w.ids) (alts[i] ||= {})[name] = words_in(words, sents[i].start, sents[i].end);
			}
		});
	}
	const out = {};
	for (const i of plan.ids) {
		const s = sents[i];
		out[s.sid] = { words: (s.low || []).map((l) => l[1]), mean_p: s.mean_p,
			alts: alts[i] || {}, en: "en" in s ? s.en : s.text };
	}
	return out;
}
