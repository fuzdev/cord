import { assert, describe, test } from 'vitest';

import { CORD_FORUM_UNREAD_SEQS_MAX } from '#lib/cord_action_specs.ts';
import {
	CordForumThreadUnread,
	format_cord_forum_unread
} from '#lib/ui/cord_forum_unread.svelte.ts';

/** A thread whose whole answer, through `through_seq`, named `seqs`. */
const answered = (seqs: Array<number>, through_seq: number, has_more = false) => {
	const thread = new CordForumThreadUnread(0);
	thread.learn({ after_seq: 0, through_seq, seqs, has_more });
	return thread;
};

describe('format_cord_forum_unread', () => {
	test('a count up to the cap, then the cap with a plus', () => {
		const max = CORD_FORUM_UNREAD_SEQS_MAX;
		assert.strictEqual(format_cord_forum_unread(3, false), '3');
		assert.strictEqual(format_cord_forum_unread(max, false), `${max}`);
		assert.strictEqual(format_cord_forum_unread(max + 1, false), `${max}+`);
		assert.strictEqual(format_cord_forum_unread(3, true), `${max}+`);
	});
});

describe('CordForumThreadUnread', () => {
	test('pushes add, in any order and once each', () => {
		const thread = answered([2, 5], 5);
		for (const seq of [9, 7, 9]) thread.add(seq);
		assert.deepEqual(thread.seqs, [2, 5, 7, 9]);
		assert.strictEqual(thread.count, 4);
		assert.isTrue(thread.is_unread(7));
		assert.isFalse(thread.is_unread(8));
	});

	test('one read never comes back, by a late push or an older answer', () => {
		const thread = answered([2, 5], 5);
		thread.add(9);
		assert.isTrue(thread.remove(5));
		assert.isTrue(thread.remove(9));
		assert.isFalse(thread.remove(9));
		thread.add(5);
		thread.add(9);
		thread.learn({ after_seq: 0, through_seq: 9, seqs: [2, 5, 9], has_more: false });
		assert.deepEqual(thread.seqs, [2]);
	});

	test('one deleted before it was heard of stays gone', () => {
		const thread = answered([], 5);
		thread.remove(7);
		thread.add(7);
		assert.deepEqual(thread.seqs, []);
	});

	test('an answer takes what it leaves out in its range, and nothing past it', () => {
		const thread = answered([2, 5], 5);
		thread.add(9);
		thread.learn({ after_seq: 0, through_seq: 6, seqs: [5], has_more: false });
		assert.deepEqual(thread.seqs, [5, 9]);
		assert.isFalse(thread.is_unread(2));
	});

	test('an answer can name one newer than it covers', () => {
		const thread = answered([8], 5);
		thread.add(6);
		assert.deepEqual(thread.seqs, [6, 8]);
	});

	test('an answer older than what is known brings nothing back', () => {
		const thread = answered([9], 9);
		thread.learn({ after_seq: 0, through_seq: 5, seqs: [2, 5], has_more: false });
		assert.deepEqual(thread.seqs, [9]);
	});

	test('a capped answer covers through its last, and says there is more', () => {
		const thread = answered([2, 3], 3, true);
		assert.isTrue(thread.has_more);
		thread.learn({ after_seq: 0, through_seq: 9, seqs: [3, 4, 8], has_more: false });
		assert.deepEqual(thread.seqs, [3, 4, 8]);
		assert.isFalse(thread.has_more);
	});

	test('pages build on each other; one past a gap knows its own range alone', () => {
		const thread = answered([2, 3], 3, true);
		thread.learn({ after_seq: 3, through_seq: 6, seqs: [5], has_more: null });
		assert.isTrue(thread.has_more, 'not at the end yet');
		thread.learn({ after_seq: 8, through_seq: 10, seqs: [10], has_more: false });
		assert.isTrue(thread.has_more, 'between the two is unknown');
		thread.add(7);
		assert.deepEqual(thread.seqs, [2, 3, 5, 7, 10]);
		thread.learn({ after_seq: 6, through_seq: 10, seqs: [7, 10], has_more: false });
		assert.isFalse(thread.has_more);
	});

	test('read through drops everything up to it, for good', () => {
		const thread = answered([2, 5], 5);
		thread.add(8);
		thread.add(9);
		thread.read_through(8);
		assert.deepEqual(thread.seqs, [9]);
		thread.add(7);
		assert.deepEqual(thread.seqs, [9]);
	});

	test('read through, whatever more there was went with it', () => {
		const thread = answered([2], 2, true);
		thread.remove(2);
		assert.isTrue(thread.has_unread, 'what more there is is unread too');
		thread.read_through(9);
		assert.isFalse(thread.has_unread);
	});

	test('settled once it says no more than its space does', () => {
		const thread = answered([2], 5);
		assert.isFalse(thread.is_settled(9));
		thread.remove(2);
		assert.isTrue(thread.is_settled(5));
		assert.isFalse(thread.is_settled(4));
		thread.remove(8);
		assert.isFalse(thread.is_settled(7), 'it still keeps 8 from coming back');
	});
});
