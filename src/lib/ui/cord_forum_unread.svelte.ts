/**
 * What's known to be unread in one forum thread, as a set of `seq`s, and the
 * rules by which every source of it merges: a list's answer, a page of posts,
 * a push, what this tab marks, and a thread or a forum marked read.
 *
 * The sources come in any order and overlap, and one rule settles them all:
 * **a post that's read, deleted, or the reader's own never becomes unread
 * again**. So what's known only narrows as it's learned. `complete_through`
 * is the `seq` up to which every unread post of the thread is held: one at or
 * below it that isn't held is known not to be unread, and nothing that names
 * it later, a late push or an answer read before it was marked, brings it
 * back. Past it, the posts known not to be unread are kept by number until it
 * moves past them.
 *
 * An answer names what's unread over a range of the thread (`learn`), and
 * whatever was held there that it leaves out has been read elsewhere. The
 * lists name at most `CORD_FORUM_UNREAD_SEQS_MAX` posts of a thread, the
 * lowest first, so a capped answer's range ends at its last, and
 * `has_more` says more may be unread than is held.
 *
 * @module
 */

import { CORD_FORUM_UNREAD_SEQS_MAX } from '../cord_action_specs.ts';

/**
 * A count of unread posts or threads as it's shown: the number, or past the
 * lists' cap, where the server counts no further, the cap with a `+`.
 */
export const format_cord_forum_unread = (count: number, has_more: boolean): string =>
	has_more || count > CORD_FORUM_UNREAD_SEQS_MAX ? `${CORD_FORUM_UNREAD_SEQS_MAX}+` : String(count);

/** What an answer says is unread in a stretch of a thread. */
export interface CordForumUnreadAnswer {
	/** The stretch starts after this `seq`; `0` for the thread's start. */
	after_seq: number;
	/** It ends at this one: a post in it that `seqs` leaves out isn't unread. */
	through_seq: number;
	/** The unread posts' numbers. One past `through_seq` counts too. */
	seqs: ReadonlyArray<number>;
	/**
	 * Whether the answer stopped short of the thread's end for its cap (`true`)
	 * or reached it (`false`); `null` when it says nothing of what's past it.
	 */
	has_more: boolean | null;
}

/** An unread post, held for as long as it's unread: its readers hear that it's read, and no other's. */
class CordForumUnreadPost {
	unread = $state.raw(true);
}

/** What's known to be unread in one thread. See the module doc. */
export class CordForumThreadUnread {
	readonly #posts: Map<number, CordForumUnreadPost> = new Map();
	/** How many are held. */
	#count = $state.raw(0);
	/** Moves as one is added, for whoever asked after one not held. */
	#added = $state.raw(0);
	#has_more = $state.raw(false);
	#complete_through: number;
	/** The posts past `complete_through` known not to be unread. */
	readonly #not_unread: Set<number> = new Set();

	/** @param complete_through - how far nothing of the thread is unread, as its space knows */
	constructor(complete_through: number) {
		this.#complete_through = complete_through;
	}

	/** How many posts are known to be unread. Reactive. */
	get count(): number {
		return this.#count;
	}

	/** Whether more may be unread than is held. Reactive. */
	get has_more(): boolean {
		return this.#has_more;
	}

	/** Whether anything in it is unread, held or not. Reactive. */
	get has_unread(): boolean {
		return this.#count > 0 || this.#has_more;
	}

	/** The unread posts' numbers, the lowest first. Reactive. */
	get seqs(): Array<number> {
		// each read or added moves one of the two
		this.#added;
		this.#count;
		return [...this.#posts.keys()].sort((a, b) => a - b);
	}

	/**
	 * Whether the thread says nothing its space's `complete_through` doesn't.
	 * One known less far than its space isn't settled, though it holds nothing:
	 * past where a capped answer ended there may be more, which letting go of
	 * the thread would take as read.
	 */
	is_settled(complete_through: number): boolean {
		return (
			!this.#posts.size &&
			!this.#has_more &&
			!this.#not_unread.size &&
			this.#complete_through === complete_through
		);
	}

	/**
	 * Whether the post numbered `seq` is known to be unread. Reactive: a post
	 * that is hears only of its own change, so a long thread isn't all asked
	 * again as each of its posts is read.
	 */
	is_unread(seq: number): boolean {
		const post = this.#posts.get(seq);
		if (post) return post.unread;
		this.#added;
		return false;
	}

	/** Hold the post numbered `seq` as unread, unless it's known not to be. */
	add(seq: number): void {
		if (seq <= this.#complete_through || this.#not_unread.has(seq) || this.#posts.has(seq)) return;
		this.#hold(seq);
	}

	/**
	 * Take the post numbered `seq` as not unread, for good: read, or deleted.
	 *
	 * @returns whether it was held as unread
	 */
	remove(seq: number): boolean {
		if (seq > this.#complete_through) this.#not_unread.add(seq);
		const post = this.#posts.get(seq);
		if (!post) return false;
		this.#posts.delete(seq);
		this.#count = this.#posts.size;
		post.unread = false;
		return true;
	}

	/** Take an answer (the module doc). */
	learn({ after_seq, through_seq, seqs, has_more }: CordForumUnreadAnswer): void {
		const named = new Set(seqs);
		for (const seq of [...this.#posts.keys()]) {
			if (seq > after_seq && seq <= through_seq && !named.has(seq)) this.remove(seq);
		}
		for (const seq of named) this.add(seq);
		// an answer for a stretch past what's known leaves the gap unknown
		if (after_seq > this.#complete_through) return;
		this.#complete_to(through_seq);
		if (has_more !== null) this.#has_more = has_more;
	}

	/** Every post up to `seq` is read, whatever more there was with them. */
	read_through(seq: number): void {
		for (const held of [...this.#posts.keys()]) if (held <= seq) this.remove(held);
		this.#complete_to(seq);
		this.#has_more = false;
	}

	#hold(seq: number): void {
		this.#posts.set(seq, new CordForumUnreadPost());
		this.#count = this.#posts.size;
		this.#added++;
	}

	#complete_to(seq: number): void {
		if (seq <= this.#complete_through) return;
		this.#complete_through = seq;
		for (const known of this.#not_unread) if (known <= seq) this.#not_unread.delete(known);
	}
}
