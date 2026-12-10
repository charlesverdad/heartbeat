import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clock, joinNames, lagText, liveSentence, netState, readiness, soundState } from '../public/status.mjs';

test('sound is described in plain words', () => {
	assert.equal(soundState(null).key, 'none');
	assert.deepEqual(soundState(-70), { key: 'quiet', text: 'No sound yet', ok: false });
	assert.deepEqual(soundState(-20), { key: 'good', text: 'Sounds good', ok: true });
	assert.equal(soundState(-1).key, 'loud');
});

test('delay reads as seconds behind the speaker', () => {
	assert.equal(lagText(null).chip, '');
	assert.deepEqual(lagText(2.2), { text: 'About 2 seconds behind the speaker', chip: 'Normal' });
	assert.equal(lagText(0.2).text, 'About 1 second behind the speaker');
	assert.equal(lagText(6).chip, 'A little slow');
	assert.equal(lagText(12).chip, 'Slow');
});

test('clock, connection and readiness', () => {
	assert.equal(clock(24 * 60e3 + 18e3), '24:18');
	assert.equal(clock(3600e3 + 65e3), '1:01:05');
	assert.equal(netState('connected').bad, false);
	assert.equal(netState('reconnecting…').bad, true);
	assert.equal(netState('another operator took over').bad, true);
	assert.equal(readiness({ sound: true, dests: 2, langs: 1 }).ok, true);
	assert.equal(readiness({ sound: false, dests: 0, langs: 1 }).text, 'Check the sound · Choose where captions show');
});

test('the live sentence names the places and languages', () => {
	assert.equal(joinNames(['a', 'b', 'c']), 'a, b and c');
	assert.equal(liveSentence(['on the projector', 'on phones'], ['Tiếng Việt', 'فارسی']), 'Showing on the projector and on phones, in Tiếng Việt and فارسی. You can leave this running.');
});
