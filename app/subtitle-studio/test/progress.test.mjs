// One bar for the whole job (src/progress.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { STAGE_WEIGHTS, ORDER, PERSON_WAITS, overall, startOf, waitingOn } from '../src/progress.mjs';
import { MACHINE, HUMAN, publicJob } from '../src/store.mjs';

test('the stage shares add up to the whole bar, and every machine stage but publishing has one', () => {
	assert.equal(Object.values(STAGE_WEIGHTS).reduce((a, b) => a + b, 0), 100);
	for (const s of MACHINE) if (s !== 'publishing') assert.ok(STAGE_WEIGHTS[s] > 0, s);
	for (const s of HUMAN) assert.ok(PERSON_WAITS[s], s);
	for (const s of [...MACHINE.filter((x) => x !== 'publishing'), ...HUMAN]) assert.ok(ORDER.includes(s), s);
});

test('after the video is fetched the bar is about a third; it fills within a stage from the stage progress', () => {
	assert.equal(overall({ state: 'queued' }), 0);
	assert.equal(overall({ state: 'fetching', progress: 0 }), 0);
	assert.equal(overall({ state: 'transcribing', progress: null }), 0.33);
	assert.equal(overall({ state: 'transcribing', progress: 0.5 }), 0.43);
	assert.equal(overall({ state: 'english' }), 0.6);
	assert.equal(overall({ state: 'style' }), 0.6);
	assert.equal(overall({ state: 'check' }), 0.78);
	assert.equal(overall({ state: 'rendering', progress: 1 }), 0.97);
	assert.equal(overall({ state: 'done' }), 1);
	assert.equal(overall({ state: 'publishing', progress: 0.2 }), 1);
	assert.equal(startOf('delivering'), 0.97);
});

test('a failed job stands where its stage started; out-of-range progress is clamped', () => {
	assert.equal(overall({ state: 'failed', failed_stage: 'rendering', progress: 0.9 }), 0.78);
	assert.equal(overall({ state: 'fetching', progress: 7 }), 0.33);
	assert.equal(overall({ state: 'fetching', progress: -1 }), 0);
});

test('who the job waits on: a person at the checks, the computer when no runner holds a machine stage', () => {
	assert.equal(waitingOn({ state: 'english' }), 'person');
	assert.equal(waitingOn({ state: 'fetching', runner: null }), 'computer');
	assert.equal(waitingOn({ state: 'fetching', runner: 'mini' }), null);
	assert.equal(waitingOn({ state: 'done' }), null);
	const pj = publicJob({ state: 'translating', progress: 0.5, runner: 'mini', epoch: 3, lease_until: 1, home: 'mini' });
	assert.equal(pj.overall, 0.66);
	assert.equal(pj.waiting_on, null);
	assert.equal(pj.epoch, undefined);
});
