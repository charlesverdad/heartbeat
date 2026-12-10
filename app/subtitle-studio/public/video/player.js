// One audio element per job page. Plays a stretch of the recording's audio (audio-32k.m4a)
// and stops at the end of it. `tag` names what is playing so a second click on it pauses.
import { artifact } from './api.js';

export function createPlayer(jobId) {
	const audio = new Audio();
	audio.preload = 'metadata';
	audio.src = artifact(jobId, 'audio-32k.m4a');
	let tag = null;
	let end = Infinity;
	const listeners = new Set();
	const emit = () => listeners.forEach((fn) => fn(tag));
	audio.addEventListener('timeupdate', () => {
		if (tag != null && audio.currentTime >= end) stop();
	});
	audio.addEventListener('ended', () => stop());
	audio.addEventListener('error', () => {
		const was = tag;
		tag = null;
		emit();
		if (was != null) listeners.forEach((fn) => fn(null, "The audio isn't ready yet, or can't be played."));
	});

	function stop() {
		audio.pause();
		tag = null;
		emit();
	}
	return {
		get tag() {
			return tag;
		},
		play(start, stopAt, t) {
			if (tag === t) return stop();
			const go = () => {
				audio.currentTime = start;
				end = stopAt;
				tag = t;
				audio.play().catch(() => stop());
				emit();
			};
			if (audio.readyState === 0) {
				audio.addEventListener('loadedmetadata', go, { once: true });
				audio.load();
			} else go();
		},
		stop,
		on(fn) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		destroy() {
			audio.pause();
			audio.removeAttribute('src');
			audio.load();
			listeners.clear();
		},
	};
}
