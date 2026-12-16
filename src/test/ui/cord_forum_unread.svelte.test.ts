import { assert, describe, test } from 'vitest';

import { CORD_FORUM_UNREAD_SEQS_MAX } from '#lib/cord_action_specs.ts';
import {
	CordForumThreadUnread,
	format_cord_forum_unread,
	to_cord_forum_mention_button_label,
	to_cord_forum_unread_words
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

describe('the words for what is unread and mentions you', () => {
	test("a thread's count, and how many mention you while any do", () => {
		assert.strictEqual(to_cord_forum_unread_words('3', 0), '3 unread');
		assert.strictEqual(to_cord_forum_unread_words('3', 1), '3 unread, 1 mentioning you');
		assert.strictEqual(
			to_cord_forum_mention_button_label(2),
			'2 unread mentioning you, go to the next'
		);
	});
});

describe('CordForumThreadUnread, mentions', () => {
	test('the newer news wins, either way, and the later of two as new', () => {
		const thread = answered([2, 5], 5);
		thread.mention(5, true, 7);
		assert.isTrue(thread.mentions_you(5));
		assert.strictEqual(thread.mention_count, 1);
		// an older copy arriving late changes nothing
		thread.mention(5, false, 6);
		assert.isTrue(thread.mentions_you(5));
		// an edit that drops the name
		thread.mention(5, false, 9);
		assert.isFalse(thread.mentions_you(5));
		assert.strictEqual(thread.mention_count, 0);
		// as new as what's held: the later is taken
		thread.mention(5, true, 9);
		assert.isTrue(thread.mentions_you(5));
		assert.isFalse(thread.mentions_you(2));
	});

	test('an answer names which of its posts mention the reader, as of its number', () => {
		const thread = new CordForumThreadUnread(0);
		thread.learn({
			after_seq: 0,
			through_seq: 5,
			seqs: [2, 5],
			has_more: false,
			mentions: { seqs: [5], as_of: 8 }
		});
		assert.deepEqual([thread.mentions_you(2), thread.mentions_you(5)], [false, true]);
		// a page's copy from before it doesn't undo it
		thread.mention(5, false, 6);
		assert.isTrue(thread.mentions_you(5));
		// a later answer as new as what's held does
		thread.learn({
			after_seq: 0,
			through_seq: 5,
			seqs: [2, 5],
			has_more: false,
			mentions: { seqs: [2], as_of: 8 }
		});
		assert.deepEqual([thread.mentions_you(2), thread.mentions_you(5)], [true, false]);
	});

	test('what is told of a post not yet held waits for it, and an older copy then loses', () => {
		const thread = answered([2], 5);
		// pushed: an edit of an unread post past what's known, mentioning the reader
		thread.mention(7, true, 12);
		assert.isFalse(thread.mentions_you(7));
		assert.strictEqual(thread.mention_count, 0);
		thread.add(7);
		thread.mention(7, false, 9);
		assert.isTrue(thread.mentions_you(7));
		assert.strictEqual(thread.mention_count, 1);
		assert.isFalse(thread.is_settled(5));
	});

	test('a post read takes its mention with it, and nothing is kept of one known read', () => {
		const thread = answered([2, 5], 5);
		thread.mention(5, true, 7);
		assert.isTrue(thread.remove(5));
		assert.strictEqual(thread.mention_count, 0);
		assert.isFalse(thread.mentions_you(5));
		thread.mention(5, true, 9);
		thread.mention(3, true, 9);
		assert.strictEqual(thread.mention_count, 0);
		thread.mention(2, true, 7);
		thread.read_through(5);
		assert.strictEqual(thread.mention_count, 0);
	});

	test("what is told of a post not held goes once it's known read", () => {
		const thread = answered([], 5);
		thread.mention(7, true, 9);
		assert.isFalse(thread.is_settled(5));
		thread.learn({ after_seq: 0, through_seq: 8, seqs: [], has_more: false });
		assert.isTrue(thread.is_settled(8));
		thread.add(7);
		assert.isFalse(thread.is_unread(7));
	});
});

describe('CordForumThreadUnread, what is told of a post not held', () => {
	test('keeps the newer of two, and of two as new the later, for when it is held', () => {
		const thread = new CordForumThreadUnread(0);
		thread.mention(4, false, 10);
		thread.mention(4, true, 9);
		thread.mention(5, true, 9);
		thread.mention(5, false, 9);
		thread.add(4);
		thread.add(5);
		assert.isFalse(thread.mentions_you(4), 'an older copy told after a newer');
		assert.isFalse(thread.mentions_you(5), 'the later of two as new');
		assert.strictEqual(thread.mention_count, 0);
	});
});
