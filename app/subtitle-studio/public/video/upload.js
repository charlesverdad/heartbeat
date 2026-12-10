// Multipart upload to R2 through the Worker: start, PUT parts one at a time (so progress is
// honest and a lost part can be retried), complete. Cancel aborts and deletes the half upload.
import { api, ApiError } from './api.js';

const putPart = (jobId, n, blob, onBytes, hold) =>
	new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		hold.xhr = xhr;
		xhr.open('PUT', `/video/api/uploads/${jobId}/${n}`);
		xhr.upload.onprogress = (e) => e.lengthComputable && onBytes(e.loaded);
		xhr.onload = () => {
			let body = null;
			try {
				body = JSON.parse(xhr.responseText);
			} catch {
				// not JSON
			}
			if (xhr.status >= 200 && xhr.status < 300 && body?.etag) resolve(body);
			else reject(new ApiError(xhr.status, body));
		};
		xhr.onerror = () => reject(new ApiError(0, { error: 'network' }));
		xhr.onabort = () => reject(new ApiError(-1, { error: 'cancelled' }));
		xhr.send(blob);
	});

/**
 * Returns {done, cancel}. `done` resolves with the job (state fetching) or rejects with an
 * ApiError (status -1 = cancelled). onProgress(fraction, partsDone, parts).
 */
export function startUpload(file, { title, date, onProgress }) {
	let cancelled = false;
	let jobId = null;
	const hold = { xhr: null };

	async function run() {
		const started = await api('POST', '/uploads', { name: file.name, size: file.size, title, date: date || undefined });
		jobId = started.job_id;
		const { part_size: size, parts } = started;
		const etags = [];
		let sent = 0;
		for (let n = 1; n <= parts; n++) {
			const blob = file.slice((n - 1) * size, Math.min(file.size, n * size));
			let tries = 0;
			for (;;) {
				if (cancelled) throw new ApiError(-1, { error: 'cancelled' });
				try {
					const r = await putPart(jobId, n, blob, (loaded) => onProgress((sent + loaded) / file.size, n - 1, parts), hold);
					etags.push({ n, etag: r.etag });
					break;
				} catch (e) {
					// A network blip or a 5xx is worth another go; anything else is final.
					if (cancelled || e.status === -1 || (e.status >= 400 && e.status < 500) || ++tries >= 3) throw e;
					await new Promise((r) => setTimeout(r, 1500 * tries));
				}
			}
			sent += blob.size;
			onProgress(sent / file.size, n, parts);
		}
		return (await api('POST', `/uploads/${jobId}/complete`, { parts: etags })).job;
	}

	const done = run().catch(async (e) => {
		if (jobId) await api('DELETE', `/uploads/${jobId}`).catch(() => {}); // give up cleanly; ignore "already gone"
		throw e;
	});
	return {
		done,
		cancel() {
			cancelled = true;
			hold.xhr?.abort();
		},
	};
}
