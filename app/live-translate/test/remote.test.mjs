// Remote control (/operator/remote): what a phone may send, what the operator page reports, and the page's helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanOpState, parsePublisherMessage, parseRemoteMessage, REMOTE_CMDS } from '../src/protocol.mjs';
import { describeRoom, levelBar, lineText, pill, roomName } from '../public/remote-core.mjs';

test('a remote sends only known button presses, each with an id', () => {
	for (const cmd of ['start', 'stop', 'hide', 'show', 'force']) assert.deepEqual(parseRemoteMessage(JSON.stringify({ t: 'cmd', cmd, id: 'a1' })), { t: 'cmd', cmd, id: 'a1' });
	assert.deepEqual(REMOTE_CMDS, ['start', 'stop', 'hide', 'show', 'force', 'volume', 'clear']);
	assert.deepEqual(parseRemoteMessage('{"t":"cmd","cmd":"clear","id":"c"}'), { t: 'cmd', cmd: 'clear', id: 'c' });
	// Start says whether to clear the lines from earlier; anything but a boolean is left out.
	assert.deepEqual(parseRemoteMessage('{"t":"cmd","cmd":"start","clear":true,"id":"s"}'), { t: 'cmd', cmd: 'start', clear: true, id: 's' });
	assert.deepEqual(parseRemoteMessage('{"t":"cmd","cmd":"start","clear":false,"id":"s"}'), { t: 'cmd', cmd: 'start', clear: false, id: 's' });
	assert.deepEqual(parseRemoteMessage('{"t":"cmd","cmd":"start","clear":"yes","id":"s"}'), { t: 'cmd', cmd: 'start', id: 's' });
	assert.deepEqual(parseRemoteMessage('{"t":"cmd","cmd":"stop","clear":true,"id":"s"}'), { t: 'cmd', cmd: 'stop', id: 's' });
	for (const bad of [
		'',
		'nope',
		'{"t":"cmd","cmd":"start"}', // no id
		'{"t":"cmd","cmd":"start","id":"x y"}',
		'{"t":"cmd","cmd":"reload","id":"a"}',
		'{"t":"final","seg":"1","en":"x","id":"a"}', // a remote cannot publish captions
		'{"t":"status","live":true,"id":"a"}',
		JSON.stringify({ t: 'cmd', cmd: 'start', id: 'a', pad: 'x'.repeat(600) }),
	])
		assert.equal(parseRemoteMessage(bad), null, bad.slice(0, 60));
	assert.equal(parseRemoteMessage(null), null);
});

test('volume from a remote is a number, kept within 5% and 200%', () => {
	assert.deepEqual(parseRemoteMessage('{"t":"cmd","cmd":"volume","value":0.4,"id":"v"}'), { t: 'cmd', cmd: 'volume', value: 0.4, id: 'v' });
	assert.equal(parseRemoteMessage('{"t":"cmd","cmd":"volume","value":9,"id":"v"}').value, 2);
	assert.equal(parseRemoteMessage('{"t":"cmd","cmd":"volume","value":0,"id":"v"}').value, 0.05);
	assert.equal(parseRemoteMessage('{"t":"cmd","cmd":"volume","value":"0.4","id":"v"}'), null);
	assert.equal(parseRemoteMessage('{"t":"cmd","cmd":"volume","id":"v"}'), null);
});

test("the operator page's state reaches a remote bounded, with only its own fields", () => {
	const s = cleanOpState({ running: true, paused: 'yes', hidden: false, headline: 'Captions are live', state: 'x'.repeat(900), viewers: 3, volume: 9, level: -200, audio: 'weird', secret: 'no', input: 'Mic' });
	assert.equal(s.running, true);
	assert.equal(s.paused, false);
	assert.equal(s.state.length, 500);
	assert.equal(s.viewers, 3);
	assert.equal(s.volume, 3);
	assert.equal(s.level, -120);
	assert.equal(s.audio, 'none');
	assert.equal(s.secret, undefined);
	assert.equal(cleanOpState({ viewers: 1.5 }).viewers, null);
	assert.equal(cleanOpState({}).volume, 1);
	assert.equal(cleanOpState({ history: 12 }).history, 12);
	assert.equal(cleanOpState({ history: 'x' }).history, 0);
	assert.equal(parsePublisherMessage(JSON.stringify({ t: 'opstate', running: true })).t, 'opstate');
	assert.deepEqual(parsePublisherMessage('{"t":"ack","id":"a1","ok":false,"error":"Could not start"}'), { t: 'ack', id: 'a1', ok: false, error: 'Could not start' });
	assert.equal(parsePublisherMessage('{"t":"ack","id":"bad id","ok":true}').id, '');
});

test('the room list says which rooms have an operator page to control', () => {
	assert.equal(describeRoom({ pub: false, live: true }).usable, false);
	assert.deepEqual(describeRoom({ pub: true, live: false }), { what: 'Operator page open, not live', dot: 'on', usable: true });
	assert.equal(describeRoom({ pub: true, live: true, hidden: true }).what, 'Live, hidden from screens');
	assert.equal(roomName('gold-coast'), 'Gold Coast');
});

test('level bar and pill match the operator page', () => {
	assert.deepEqual(levelBar(-60), { pct: 0, cls: 'quiet' });
	assert.deepEqual(levelBar(-30), { pct: 50, cls: '' });
	assert.equal(levelBar(-1).cls, 'clip');
	assert.deepEqual(levelBar(null), { pct: 0, cls: 'quiet' });
	assert.equal(pill(null).text, 'Not live');
	assert.equal(pill({ starting: true }).text, 'Starting…');
	assert.equal(pill({ running: true, paused: true }).text, 'Paused: nobody reading');
	assert.equal(pill({ running: true, hidden: true }).text, 'Hidden from screens');
	assert.deepEqual(pill({ running: true }), { text: 'Live', cls: 'live' });
});

test('a line shows what was said first, then its translation', () => {
	assert.deepEqual(lineText({ en: 'Hello', tr: { vi: 'Xin chào' } }), { said: 'Hello', other: 'Xin chào' });
	assert.deepEqual(lineText({ en: 'Thank you', tr: { vi: 'Cảm ơn' }, src: 'vi' }), { said: 'Cảm ơn', other: 'Thank you' });
	assert.deepEqual(lineText({ en: 'Hi' }), { said: 'Hi', other: '' });
});
