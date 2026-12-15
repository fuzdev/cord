/**
 * A forum's thread list as a page shows it, pure, so the list state
 * (`cord_forum_threads_state.svelte.ts`) and its tests share one set of rules:
 * which of two copies of a thread is the newer, the two orders, which
 * threads belong in the part of the list loaded, and what putting them in
 * order would change.
 *
 * Of two copies of a thread the one with the higher `changed_seq` wins, an
 * equal one replacing what's held, except that a null author wins whichever
 * copy is newer: a purge nulls the author without moving the number, so a
 * copy made before it can arrive after.
 *
 * A thread with no post left (`live_count` 0) is in no order. Its copy is
 * worth holding all the same, so that a late one from before isn't taken for
 * a thread still there.
 *
 * The list is loaded a page at a time, so it has an end: the place of the
 * last thread a page answered, while more lie past it. A thread not shown
 * belongs in the list only when it sorts ahead of that end; one past it is a
 * later page's to bring.
 *
 * @module
 */

import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordForumThreadJson, CordForumThreadOrder } from '../cord_action_specs.ts';

/**
 * The copy of a thread to keep, of the one held and one that came in: the
 * higher `changed_seq`, the incoming at an equal one, with no author when
 * either has none.
 */
export const to_newer_cord_forum_thread = (
	held: CordForumThreadJson | null | undefined,
	incoming: CordForumThreadJson
): CordForumThreadJson => {
	if (!held) return incoming;
	const newer = incoming.changed_seq >= held.changed_seq ? incoming : held;
	const purged = held.author_id === null || incoming.author_id === null;
	return purged && newer.author_id !== null ? { ...newer, author_id: null } : newer;
};

/** What stands in for the title of a thread whose opening post was deleted, its title with it. */
export const CORD_FORUM_THREAD_DELETED = 'deleted thread';

/**
 * What a thread's lock and pin say, as quiet words beside it ("locked ·
 * pinned"), empty for neither: words, so neither is told by colour alone.
 */
export const to_cord_forum_thread_flags = (
	thread: Pick<CordForumThreadJson, 'locked' | 'pinned'>
): string => [thread.locked && 'locked', thread.pinned && 'pinned'].filter(Boolean).join(' · ');

/** Whether a thread has a post left; one with none is gone. */
export const is_cord_forum_thread_live = (thread: CordForumThreadJson): boolean =>
	thread.live_count > 0;

/** A thread's place in either order: what the list's cursors are made of. */
export type CordForumThreadPlace = Pick<CordForumThreadJson, 'pinned' | 'activity_seq' | 'seq'>;

/**
 * Compare two threads' places in `order`, negative when `a` comes first: in
 * `activity`, the pinned ones and then the most recently active; in `new`,
 * the newest.
 */
export const compare_cord_forum_threads = (
	order: CordForumThreadOrder,
	a: CordForumThreadPlace,
	b: CordForumThreadPlace
): number => {
	if (order === 'new') return b.seq - a.seq;
	if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
	return b.activity_seq - a.activity_seq;
};

/**
 * The list as it would stand in order: the threads shown and every other
 * known one that belongs in the part loaded, sorted, less the ones gone.
 *
 * @param known - the newest copy of every thread known, by id
 * @param shown - the ids shown
 * @param end - the place of the last thread a page answered, `null` when
 * nothing lies past the list
 * @returns the ids in `order`
 */
export const to_cord_forum_threads_in_order = (
	known: ReadonlyMap<Uuid, CordForumThreadJson>,
	shown: ReadonlyArray<Uuid>,
	end: CordForumThreadPlace | null,
	order: CordForumThreadOrder
): Array<Uuid> => {
	const held = new Set(shown);
	return [...known.values()]
		.filter(
			(t) =>
				is_cord_forum_thread_live(t) &&
				(held.has(t.id) || !end || compare_cord_forum_threads(order, t, end) < 0)
		)
		.sort((a, b) => compare_cord_forum_threads(order, a, b))
		.map((t) => t.id);
};

/**
 * The threads that going from `shown` to `ordered` changes: each one new to
 * the list, and each that passes one shown above it. One with new activity
 * that stays where it is, as the first already is, isn't among them.
 *
 * @returns their ids, as `ordered` orders them; empty when nothing would change
 */
export const to_cord_forum_threads_changed = (
	shown: ReadonlyArray<Uuid>,
	ordered: ReadonlyArray<Uuid>
): Array<Uuid> => {
	const places = new Map(shown.map((id, i) => [id, i]));
	const changed: Array<Uuid> = [];
	// the highest place shown among the threads `ordered` puts below
	let highest_below = Infinity;
	for (let i = ordered.length - 1; i >= 0; i--) {
		const id = ordered[i]!;
		const place = places.get(id);
		if (place === undefined || place > highest_below) changed.push(id);
		if (place !== undefined && place < highest_below) highest_below = place;
	}
	return changed.reverse();
};
