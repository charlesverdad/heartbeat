export { CHURCH_RULES, LANG_RULES, LANG_NAMES, PREV_COUNT, glossaryText } from '../../src/correct.mjs';
export const countWordsSafe = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;
