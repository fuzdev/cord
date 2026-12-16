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
 * **Mentions.** Each unread post held says whether it mentions the reader,
 * which, unlike being read, an edit turns either way, so the rule above
 * doesn't cover it. Every source tells it with a change number it's known to
 * be at least as new as (`as_of`): a post's own copy, a page's or a push's,
 * its `changed_seq`; a list of threads, its `last_change`; the unread list,
 * which answers none, the newest number heard in its forum before it was
 * asked. **The news with the higher number wins, and of two with the same,
 * the later.** It can't leave a stale flag standing: change numbers follow
 * commit order, so whatever was read after a post's last change says what
 * that change left, and the push of that change carries its own number,
 * which nothing older reaches. A copy older than what a list answered can
 * only win while a newer change's push is on its way, and that push wins
 * after it. A change written while no push could arrive is read by the load
 * that follows the next subscription, asked after everything heard before
 * it, and nothing read before that change arrives afterwards on a connection
 * that's gone. What's told of a post not held yet is kept for it
 * (past `complete_through`, where it could still be unread), so a page that
 * holds it later with an older copy doesn't undo a newer push. Where a list
 * is capped, a forum's or a thread's, or before a forum first loads, what's
 * kept of a post read already stays until an answer, a mark, or a delete
 * covers it: no more than one for each post an edit was heard of.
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

/**
 * A thread's unread posts in words, for an accessible name: "3 unread", and
 * while any mention the reader, ", 1 mentioning you".
 *
 * @param count - the count as it's shown (`format_cord_forum_unread`)
 * @param mentions - how many of them mention the reader
 */
export const to_cord_forum_unread_words = (count: string, mentions: number): string =>
	`${count} unread` +
	(mentions ? `, ${format_cord_forum_unread(mentions, false)} mentioning you` : '');

/** What the button to the next unread post mentioning the reader is named, `mentions` the count of them. */
export const to_cord_forum_mention_button_label = (mentions: number): string =>
	`${format_cord_forum_unread(mentions, false)} unread mentioning you, go to the next`;

/** What an answer says is unread in a stretch of a thread. */
export interface CordForumUnreadAnswer {
	/** The stretch starts after this `seq`; `0` for the thread's start. */
	after_seq: number;
	/** It ends at this one: a post in it that `seqs` leaves out isn't unread. */
	through_seq: number;
	/** The unread posts' numbers. One past `through_seq` counts too. */
	seqs: ReadonlyArray<number>;
	/**
	 * Which of `seqs` mention the reader, and the change number that's as of
	 * (the module doc); absent, the answer says nothing of mentions.
	 */
	mentions?: CordForumMentionNews;
	/**
	 * Whether the answer stopped short of the thread's end for its cap (`true`)
	 * or reached it (`false`); `null` when it says nothing of what's past it.
	 */
	has_more: boolean | null;
}

/** Which posts of an answer mention the reader, and as of what change. */
export interface CordForumMentionNews {
	/** The posts that mention the reader; every other one the answer names doesn't. */
	seqs: ReadonlyArray<number>;
	/** A change number the answer is at least as new as. */
	as_of: number;
}

/**
 * An unread post, held for as long as it's unread: its readers hear that it's
 * read, or whether it mentions the reader, and no other's.
 */
class CordForumUnreadPost {
	unread = $state.raw(true);
	mentions = $state.raw(false);
	/** The change number `mentions` is as of; `-1` before any news. */
	as_of = -1;
}

/** What's been told of whether a post not held mentions the reader. */
interface CordForumMentionHint {
	mentions: boolean;
	as_of: number;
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
	/** How many held mention the reader. */
	#mention_count = $state.raw(0);
	/** What's been told of posts not held whether they mention the reader, past `complete_through`. */
	readonly #hints: Map<number, CordForumMentionHint> = new Map();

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

	/** How many posts known to be unread mention the reader. Reactive. */
	get mention_count(): number {
		return this.#mention_count;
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
			!this.#hints.size &&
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

	/**
	 * Whether the post numbered `seq` is known to be unread and to mention the
	 * reader. Reactive, for that post alone, as `is_unread` is.
	 */
	mentions_you(seq: number): boolean {
		const post = this.#posts.get(seq);
		if (post) return post.unread && post.mentions;
		this.#added;
		return false;
	}

	/**
	 * Take news of whether the post numbered `seq` mentions the reader, as of
	 * the change number `as_of`: the newer news wins (the module doc). Of a post
	 * known not to be unread it's nothing.
	 */
	mention(seq: number, mentions: boolean, as_of: number): void {
		const post = this.#posts.get(seq);
		if (post) {
			if (as_of < post.as_of) return;
			post.as_of = as_of;
			if (post.mentions === mentions) return;
			post.mentions = mentions;
			this.#mention_count += mentions ? 1 : -1;
			return;
		}
		if (seq <= this.#complete_through || this.#not_unread.has(seq)) return;
		const hint = this.#hints.get(seq);
		if (!hint || as_of >= hint.as_of) this.#hints.set(seq, { mentions, as_of });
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
		this.#hints.delete(seq);
		const post = this.#posts.get(seq);
		if (!post) return false;
		this.#posts.delete(seq);
		this.#count = this.#posts.size;
		if (post.mentions) this.#mention_count--;
		post.unread = false;
		return true;
	}

	/** Take an answer (the module doc). */
	learn({ after_seq, through_seq, seqs, has_more, mentions }: CordForumUnreadAnswer): void {
		const named = new Set(seqs);
		for (const seq of [...this.#posts.keys()]) {
			if (seq > after_seq && seq <= through_seq && !named.has(seq)) this.remove(seq);
		}
		for (const seq of named) this.add(seq);
		if (mentions) {
			const mentioned = new Set(mentions.seqs);
			for (const seq of named) this.mention(seq, mentioned.has(seq), mentions.as_of);
		}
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
		const post = new CordForumUnreadPost();
		const hint = this.#hints.get(seq);
		if (hint) {
			this.#hints.delete(seq);
			post.mentions = hint.mentions;
			post.as_of = hint.as_of;
			if (hint.mentions) this.#mention_count++;
		}
		this.#posts.set(seq, post);
		this.#count = this.#posts.size;
		this.#added++;
	}

	#complete_to(seq: number): void {
		if (seq <= this.#complete_through) return;
		this.#complete_through = seq;
		for (const known of this.#not_unread) if (known <= seq) this.#not_unread.delete(known);
		for (const hinted of this.#hints.keys()) if (hinted <= seq) this.#hints.delete(hinted);
	}
}
