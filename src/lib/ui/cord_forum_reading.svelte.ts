/**
 * Reading an open forum thread: which of the posts it shows are unread, and
 * marking each read once it's been on the screen.
 *
 * A thread's page (`CordForumThread.svelte`) builds one over the root's
 * `CordForumReadState`, its own tree, and its marks, and tells it which
 * posts are in view (`set_in_view`) and whether the page is visible
 * (`set_visible`). A post counts as read when any of it is in view on a
 * visible page: one in view on a hidden page is read as the page comes back,
 * and one passed over unseen, as by a jump, stays unread. Opening a thread
 * reads nothing by itself.
 *
 * **The unread and the mark are one thing.** An unread post shown is marked
 * (`CordMarks`, `sync_marks`). The count drops the moment it's seen, and its
 * mark fades as any does, once its word has been in view a while. One that
 * stops being unread some other way, read in another tab or by marking the
 * thread read, has its mark fade where it is.
 *
 * What waits behind the thread's toast isn't shown, so nothing here reads it,
 * and `count` leaves it out: the toast counts it, and `next_unread` couldn't
 * go there.
 *
 * **Mentions.** Of the unread posts shown, those the read state holds as
 * mentioning the reader (`mention_ids`, `mention_count`) are a second way
 * through the thread: `next_mention` goes to the next of them by the rule
 * `next_unread` goes by. They drop as they're read, however that happens.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordForumPostJson } from '../cord_action_specs.ts';
import type { CordForumThreadPath } from './cord_forum_mark_sender.ts';
import type { CordForumReadState } from './cord_forum_read_state.svelte.ts';
import { cord_forum_tree_reading_order, type CordForumTree } from './cord_forum_tree.ts';
import type { CordMarks } from './cord_marks.svelte.ts';

/** What `CordForumReading` needs. */
export interface CordForumReadingOptions extends CordForumThreadPath {
	read_state: CordForumReadState;
	/** The thread's posts, as its page holds them. Reactive. */
	get_tree: () => CordForumTree;
	/** The page's marks, by post id. */
	marks: CordMarks;
}

/** Which of an open thread's posts are unread, and reading them. See the module doc. */
export class CordForumReading {
	readonly #options: CordForumReadingOptions;

	/** The posts in view, by id. */
	readonly #in_view: Map<Uuid, number> = new Map();
	/** The posts this page has read by showing them. */
	readonly #seen: Set<Uuid> = new Set();
	/** The unread ones marked, as last synced. */
	#marked: ReadonlySet<Uuid> = new Set();
	#visible = false;

	readonly #shown: ReadonlyMap<number, Uuid> = $derived.by(
		() => new Map([...this.#options.get_tree().posts.values()].map((post) => [post.seq, post.id]))
	);
	/** The posts shown that are unread. */
	readonly unread_ids: ReadonlySet<Uuid> = $derived.by(
		() => new Set(this.#thread()?.seqs.flatMap((seq) => this.#shown.get(seq) ?? []))
	);
	/** The posts shown that are unread and mention the reader. */
	readonly mention_ids: ReadonlySet<Uuid> = $derived.by(() => {
		const thread = this.#thread();
		if (!thread?.mention_count) return new Set();
		return new Set(
			thread.seqs.flatMap((seq) => (thread.mentions_you(seq) ? (this.#shown.get(seq) ?? []) : []))
		);
	});

	constructor(options: CordForumReadingOptions) {
		this.#options = options;
	}

	/** How many of the posts shown are unread. Reactive. */
	get count(): number {
		return this.unread_ids.size;
	}

	/** How many of the posts shown are unread and mention the reader. Reactive. */
	get mention_count(): number {
		return this.mention_ids.size;
	}

	/** Whether marking the thread read is on its way. Reactive. */
	get marking(): boolean {
		return this.#options.read_state.marking_thread.loading(this.#options.thread_id);
	}

	/** Whether a post is unread. Reactive, for that post alone. */
	is_unread(post: CordForumPostJson): boolean {
		return this.#thread()?.is_unread(post.seq) ?? false;
	}

	/** Say whether any of a post is in view. Untracked. */
	set_in_view(post: CordForumPostJson, in_view: boolean): void {
		untrack(() => {
			if (!in_view) {
				this.#in_view.delete(post.id);
				return;
			}
			this.#in_view.set(post.id, post.seq);
			if (this.#visible) this.#see([[post.id, post.seq]]);
		});
	}

	/** Say whether the page is visible: what's in view as it becomes so is read. Untracked. */
	set_visible(visible: boolean): void {
		untrack(() => {
			this.#visible = visible;
			if (visible) this.#see([...this.#in_view]);
		});
	}

	/**
	 * Mark the unread posts shown, and fade the marks of those read without
	 * this page seeing them. It reads what's unread trackably, so the page
	 * calls it from an `$effect`.
	 */
	sync_marks(): void {
		const { unread_ids } = this;
		const { marks } = this.#options;
		untrack(() => {
			// one a press on the toast put in place is marked already
			marks.mark([...unread_ids].filter((id) => marks.status(id) === undefined));
			marks.fade([...this.#marked].filter((id) => !unread_ids.has(id) && !this.#seen.has(id)));
			this.#marked = unread_ids;
		});
	}

	/**
	 * The unread post to go to: in reading order, the first that `is_ahead`
	 * says the reader hasn't come to, or past the last of those, the first of
	 * all. `null` when none is unread. Untracked.
	 */
	next_unread(is_ahead: (post_id: Uuid) => boolean): Uuid | null {
		return untrack(() => this.#next(this.unread_ids, is_ahead));
	}

	/**
	 * The unread post mentioning the reader to go to, by `next_unread`'s rule
	 * over those alone. `null` when none is. Untracked.
	 */
	next_mention(is_ahead: (post_id: Uuid) => boolean): Uuid | null {
		return untrack(() => this.#next(this.mention_ids, is_ahead));
	}

	/**
	 * Mark every post shown read, and no other: one that waits behind the
	 * toast, or that was written but not heard of here, stays unread. The
	 * server takes one number for the whole thread, so it's named up to where
	 * every post is held and shown, and any shown past that by its own.
	 * Untracked.
	 *
	 * @returns resolves once it's answered; never rejects
	 */
	async mark_all_read(): Promise<void> {
		const { read_state, cord_id, space_id, thread_id, get_tree } = this.#options;
		const { through_seq, beyond } = untrack(() => {
			const { loaded_through_seq, waiting } = get_tree();
			const through_seq = Math.min(
				loaded_through_seq,
				...[...waiting.values()].map((post) => post.seq - 1)
			);
			const unread = [...this.unread_ids].flatMap((id) => get_tree().posts.get(id)?.seq ?? []);
			return { through_seq, beyond: unread.filter((seq) => seq > through_seq) };
		});
		await read_state.mark_thread_read(cord_id, space_id, thread_id, through_seq);
		if (read_state.marking_thread.failed(thread_id)) return;
		read_state.mark_seen(space_id, thread_id, beyond);
	}

	/** Let go of what a failure said, as the page closes. Untracked. */
	dispose(): void {
		const { read_state, thread_id } = this.#options;
		if (!untrack(() => read_state.marking_thread.loading(thread_id))) {
			read_state.marking_thread.delete(thread_id);
		}
	}

	#next(ids: ReadonlySet<Uuid>, is_ahead: (post_id: Uuid) => boolean): Uuid | null {
		const order = cord_forum_tree_reading_order(this.#options.get_tree()).filter((id) =>
			ids.has(id)
		);
		return order.find(is_ahead) ?? order[0] ?? null;
	}

	#thread() {
		const { read_state, space_id, thread_id } = this.#options;
		return read_state.thread(space_id, thread_id);
	}

	#see(posts: ReadonlyArray<[id: Uuid, seq: number]>): void {
		const { read_state, space_id, thread_id } = this.#options;
		for (const [id] of posts) this.#seen.add(id);
		read_state.mark_seen(
			space_id,
			thread_id,
			posts.map(([, seq]) => seq)
		);
	}
}
