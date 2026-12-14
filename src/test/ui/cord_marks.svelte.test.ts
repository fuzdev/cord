import { assert, describe, test } from 'vitest';

import { CORD_MARK_DURATION, CordMarks } from '#lib/ui/cord_marks.svelte.ts';

import { FakeTimers } from './fake_timers.ts';

const create = () => {
	const timers = new FakeTimers();
	const marks = new CordMarks({ timers });
	marks.set_visible(true);
	return { timers, marks };
};

describe('CordMarks', () => {
	test('a mark stands until its item has been seen, then fades', () => {
		const { timers, marks } = create();
		assert.isUndefined(marks.status('a'));
		marks.mark(['a', 'b']);
		timers.advance(CORD_MARK_DURATION * 3);
		assert.strictEqual(marks.status('a'), 'standing');
		marks.set_in_view('a', true);
		timers.advance(CORD_MARK_DURATION - 1);
		assert.strictEqual(marks.status('a'), 'standing');
		timers.advance(1);
		assert.strictEqual(marks.status('a'), 'faded');
		assert.strictEqual(marks.status('b'), 'standing');
	});

	test('leaving the view starts the clock over', () => {
		const { timers, marks } = create();
		marks.mark(['a']);
		marks.set_in_view('a', true);
		timers.advance(CORD_MARK_DURATION - 1);
		marks.set_in_view('a', false);
		timers.advance(CORD_MARK_DURATION);
		assert.strictEqual(marks.status('a'), 'standing');
		marks.set_in_view('a', true);
		timers.advance(CORD_MARK_DURATION);
		assert.strictEqual(marks.status('a'), 'faded');
	});

	test('a hidden page sees nothing', () => {
		const { timers, marks } = create();
		marks.set_visible(false);
		marks.mark(['a']);
		marks.set_in_view('a', true);
		timers.advance(CORD_MARK_DURATION * 2);
		assert.strictEqual(marks.status('a'), 'standing');
		marks.set_visible(true);
		timers.advance(CORD_MARK_DURATION / 2);
		marks.set_visible(false);
		timers.advance(CORD_MARK_DURATION);
		assert.strictEqual(marks.status('a'), 'standing');
		marks.set_visible(true);
		timers.advance(CORD_MARK_DURATION);
		assert.strictEqual(marks.status('a'), 'faded');
	});

	test('marking again starts over, in view or faded', () => {
		const { timers, marks } = create();
		marks.mark(['a']);
		marks.set_in_view('a', true);
		timers.advance(CORD_MARK_DURATION - 1);
		marks.mark(['a']);
		timers.advance(CORD_MARK_DURATION - 1);
		assert.strictEqual(marks.status('a'), 'standing');
		timers.advance(1);
		assert.strictEqual(marks.status('a'), 'faded');
		// marked again, it has to be seen again
		marks.mark(['a']);
		timers.advance(CORD_MARK_DURATION * 2);
		assert.strictEqual(marks.status('a'), 'standing');
	});

	test('fading takes a standing mark at once, its clock with it, and no other', () => {
		const { timers, marks } = create();
		marks.mark(['a', 'b']);
		marks.set_in_view('a', true);
		marks.fade(['a', 'c']);
		assert.strictEqual(timers.pending_count, 0);
		assert.strictEqual(marks.status('a'), 'faded');
		assert.strictEqual(marks.status('b'), 'standing');
		assert.isUndefined(marks.status('c'));
	});

	test('reset forgets the marks and their clocks', () => {
		const { timers, marks } = create();
		marks.mark(['a']);
		marks.set_in_view('a', true);
		marks.reset();
		assert.strictEqual(timers.pending_count, 0);
		assert.isUndefined(marks.status('a'));
	});
});
