import { assert, describe, test } from 'vitest';

import {
	to_cord_new_replies_words,
	to_cord_new_threads_words,
	to_cord_thread_mark_word,
	to_cord_toast_lift
} from '#lib/ui/cord_waiting_toast.ts';

test('the words count what a press puts in place', () => {
	assert.deepEqual([0, 1, 2].map(to_cord_new_replies_words), ['', '1 new reply', '2 new replies']);
	assert.deepEqual(
		[0, 1, 2].map((count) => to_cord_new_threads_words(count, count, count)),
		['', '1 new thread', '2 new threads']
	);
	assert.deepEqual(
		[1, 2].map((count) => to_cord_new_threads_words(count, 0, count)),
		['new activity in 1 thread', 'new activity in 2 threads']
	);
	assert.strictEqual(to_cord_new_threads_words(3, 2, 3), 'new activity in 3 threads');
	// the ones a thread passing them moves count nothing new
	assert.strictEqual(to_cord_new_threads_words(3, 1, 1), '1 new thread');
	assert.strictEqual(to_cord_new_threads_words(3, 0, 1), 'new activity in 1 thread');
});

test('a move with nothing new says only that the order changed', () => {
	assert.deepEqual(
		[1, 2].map((count) => to_cord_new_threads_words(count, 0, 0)),
		['the order changed', 'the order changed']
	);
});

test('a mark says whether the thread or only its replies are new', () => {
	assert.deepEqual([true, false].map(to_cord_thread_mark_word), ['new', 'new replies']);
});

describe('to_cord_toast_lift', () => {
	const toast = { top: 540, bottom: 590, left: 100, right: 300 };
	const box = (top: number, bottom: number, left = 0, right = 400) => ({
		top,
		bottom,
		left,
		right
	});
	const cases: Array<[label: string, avoid: ReturnType<typeof box>, lift: number | null]> = [
		['clear above it', box(0, 532), 0],
		['nearer above than the gap, filling the view', box(0, 533), null],
		['clear below it', box(598, 700), 0],
		['nearer below than the gap', box(597, 700), 1],
		['under it', box(500, 560), 98],
		['beside it', box(500, 560, 300, 400), 0],
		['with no room above', box(40, 560), null]
	];
	test.each(cases)('%s', (_label, avoid, lift) => {
		assert.strictEqual(to_cord_toast_lift(toast, avoid, 8), lift);
	});
});
