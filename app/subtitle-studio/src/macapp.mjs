// Where the Mac app's .dmg lives in R2. Its own module: the Worker's entry file (worker.mjs) may export only
// handlers and functions; workerd refuses to start on an exported string.

/** The .dmg is stored in parts (wrangler uploads at most ~300 MB an object): app/SubtitleStudio.dmg.part000, 001, … */
export const MAC_APP_PREFIX = 'app/SubtitleStudio.dmg.part';
