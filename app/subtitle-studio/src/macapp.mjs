// Where the Mac app's .dmg lives in R2. Its own module: the Worker's entry file (worker.mjs) may export only
// handlers and functions; workerd refuses to start on an exported string.

/** The .dmg is stored in parts (wrangler uploads at most ~300 MB an object): app/SubtitleStudio.dmg.part000, 001, … */
export const MAC_APP_PREFIX = 'app/SubtitleStudio.dmg.part';
/** The published app's version ("0.5.1"), written by scripts/publish-mac-app.sh after the parts. */
export const MAC_APP_VERSION_KEY = 'app/SubtitleStudio.version';

/** The version from R2, or null when missing or not x.y.z (it goes into a filename and a header). */
export async function macAppVersion(env) {
	const obj = await env.MEDIA.get(MAC_APP_VERSION_KEY);
	const v = obj ? (await new Response(obj.body).text()).trim() : '';
	return /^\d+\.\d+\.\d+$/.test(v) ? v : null;
}

export const macAppFilename = (version) => (version ? `Subtitle Studio ${version}.dmg` : 'Subtitle Studio.dmg');
