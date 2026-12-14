import { assert, describe, test } from 'vitest';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordForumThreadJson } from '#lib/cord_action_specs.ts';
import {
	to_cord_forum_threads_changed,
	to_cord_forum_threads_in_order,
	to_newer_cord_forum_thread
} from '#lib/ui/cord_forum_thread_list.ts';

const thread = (
	id: string,
	seq: number,
	activity_seq: number,
	overrides: Partial<CordForumThreadJson> = {}
): CordForumThreadJson => ({
	id: id as Uuid,
	space_id: '22222222-2222-4222-8222-222222222222' as Uuid,
	seq,
	title: id,
	author_id: '44444444-4444-4444-8444-444444444444' as Uuid,
	created_at: '2026-01-01T00:00:00Z',
	activity_seq,
	activity_at: '2026-01-01T00:00:00Z',
	reply_count: 0,
	pinned: false,
	locked: false,
	...overrides
});

const ids = (...names: Array<string>): Array<Uuid> => names as Array<Uuid>;

/** One id a letter. */
const letters = (text: string): Array<Uuid> => ids(...Array.from(text));

describe('to_newer_cord_forum_thread', () => {
	test('the higher activity wins, an equal one replacing', () => {
		const held = thread('a', 1, 5, { reply_count: 2 });
		assert.strictEqual(to_newer_cord_forum_thread(held, thread('a', 1, 4)), held);
		const newer = thread('a', 1, 6, { reply_count: 3 });
		assert.strictEqual(to_newer_cord_forum_thread(held, newer), newer);
		const equal = thread('a', 1, 5, { reply_count: 2 });
		assert.strictEqual(to_newer_cord_forum_thread(held, equal), equal);
		assert.strictEqual(to_newer_cord_forum_thread(null, held), held);
	});

	test('a null author wins whichever copy is newer', () => {
		const purged = thread('a', 1, 5, { author_id: null });
		const late = to_newer_cord_forum_thread(purged, thread('a', 1, 6, { reply_count: 3 }));
		assert.isNull(late.author_id);
		assert.strictEqual(late.reply_count, 3);
		const kept = to_newer_cord_forum_thread(thread('a', 1, 6, { reply_count: 3 }), purged);
		assert.isNull(kept.author_id);
		assert.strictEqual(kept.reply_count, 3);
	});
});

describe('to_cord_forum_threads_in_order', () => {
	const known = new Map(
		[
			thread('pin', 1, 2, { pinned: true }),
			thread('a', 3, 9),
			thread('b', 4, 7),
			thread('c', 5, 6)
		].map((t) => [t.id, t])
	);

	test('each order, the pinned first only by activity', () => {
		assert.deepEqual(
			to_cord_forum_threads_in_order(known, [], null, 'activity'),
			ids('pin', 'a', 'b', 'c')
		);
		assert.deepEqual(
			to_cord_forum_threads_in_order(known, [], null, 'new'),
			ids('c', 'b', 'a', 'pin')
		);
	});

	test('one past the end belongs to a later page, unless it’s shown', () => {
		const end = { pinned: false, activity_seq: 8, seq: 4 };
		assert.deepEqual(to_cord_forum_threads_in_order(known, [], end, 'activity'), ids('pin', 'a'));
		assert.deepEqual(
			to_cord_forum_threads_in_order(known, ids('c'), end, 'activity'),
			ids('pin', 'a', 'c')
		);
		assert.deepEqual(to_cord_forum_threads_in_order(known, [], end, 'new'), ids('c'));
	});
});

describe('to_cord_forum_threads_changed', () => {
	const cases: Array<[label: string, shown: string, ordered: string, changed: string]> = [
		['nothing', 'abc', 'abc', ''],
		['one moved to the top', 'abc', 'cab', 'c'],
		['two moved', 'abc', 'cba', 'cb'],
		['two moved past one, in their old order', 'abc', 'bca', 'bc'],
		['one new at the top', 'abc', 'dabc', 'd'],
		['one new past the last', 'abc', 'abcd', 'd'],
		['one new and one moved', 'abc', 'dcab', 'dc'],
		['new into an empty list', '', 'ba', 'ba']
	];
	test.each(cases)('%s', (_label, shown, ordered, changed) => {
		assert.deepEqual(
			to_cord_forum_threads_changed(letters(shown), letters(ordered)),
			letters(changed)
		);
	});
});
