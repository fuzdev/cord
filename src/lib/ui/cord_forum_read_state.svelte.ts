/**
 * What the signed-in account has left to read in each forum of the cords in
 * the rail: per thread, the `seq`s of the posts unread, as sets
 * (`CordForumThreadUnread`, `cord_forum_unread.svelte.ts`, which has the
 * rules they merge by). The rail counts a forum's threads with something
 * unread, a thread's row and page its posts, and each says how many of those
 * mention the reader.
 *
 * One `CordForumReadState` lives in the root layout's context in a build that
 * mounts the forum, beside `CordSubscriptionsState`, and the rail reads it as
 * one of the mounted kinds' (`CordSpaceReadState`). What's unread comes from:
 *
 * - **The unread list** (`cord_forum_unread_list`), a cord's forums at once,
 *   loaded when `CordUnreadLoader` says. It names at most
 *   `CORD_FORUM_UNREAD_THREADS_MAX` of a forum's threads, the most recently
 *   active, and at most `CORD_FORUM_UNREAD_SEQS_MAX` of each one's posts, and
 *   covers everything up to the `last_seq` beside them. A thread a capped
 *   answer leaves out stays as it was known. Once this tab has read what's
 *   held of a capped one down to `CORD_FORUM_UNREAD_LOW`, it loads again for
 *   the rest.
 * - **Pushes** (`receive_forum_event`, every `cord_forum_event`, whether or
 *   not its forum is open, before its page hears it). Another's new post is
 *   unread; the reader's own and a deleted one never are. An edit makes
 *   nothing unread: only a post numbered past every one known here is new. A
 *   lock or a pin, which has no post, says nothing to read. A push for a
 *   forum the cord's answer doesn't hold loads the cord again.
 * - **The pages an open forum reads** (`learn_threads`, `learn_posts`), and
 *   the changes it catches up on (`learn_threads` again, and
 *   `learn_changed_posts`, which says of each post it holds alone), which
 *   say what's unread beside what they show. They reach past the list's caps,
 *   and can come before it: what's learned of a forum not yet loaded is held
 *   for its threads, and not shown in the rail.
 *
 * **Marking read.** `mark_seen` takes posts as read at once, so every count
 * drops as they're seen, and has them sent in their own time
 * (`CordForumMarkSender`), flushed as the page hides. `mark_thread_read` and
 * `mark_space_read` mark everything up to a `seq` with one call, each with a
 * slot for its failure, and drop what's held up to the `read_seq` answered,
 * which can be past what they named when more was read already. A forum is
 * named through the newest `seq` up to which every one is known here: an
 * answer's `last_seq`, raised by pushes only while none is missing between,
 * since a late one can be under a newer one. So what's posted meanwhile,
 * heard or not, stays unread.
 *
 * **Mentions.** Whether an unread post mentions the reader comes with each
 * source, merged by change number (`cord_forum_unread.svelte.ts`): a page's
 * and a push's posts by their `mentions` naming the reader's actor, each
 * post's `changed_seq` its number; a list of threads by what its `unread`
 * names, its `last_change` its number; and the unread list likewise, its
 * number the newest any source had shown of its forum before it was asked
 * (`CordForumReadSpace.change_heard`), since it answers none. A post of the
 * reader's own is never unread, so its mentions are never asked. The rail
 * counts a forum's threads that have an unread post mentioning the reader;
 * a mention past what a capped answer names isn't counted until more is read.
 *
 * Nothing is pushed between a reader's own tabs: another tab's reading shows
 * here on the next load, as the page comes back into view.
 *
 * A forum closed to the reader, or deleted, leaves with its cord's next
 * answer, which `cord_spaces_changed` asks for (`reload`). A purged author's
 * post stays as it was: it's still another's.
 *
 * Every method reads nothing trackably but `sync`, which the state's own
 * effect calls, so a component may call them from an `$effect`; what's
 * documented as reactive is read in one.
 *
 * @module
 */

import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { KeyedAsyncSlot } from '@fuzdev/fuz_app/ui/keyed_async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import type {
	CordForumEventParams,
	CordForumPostJson,
	CordForumPostChangeListOutput,
	CordForumPostListOutput,
	CordForumThreadChangeListOutput,
	CordForumThreadListOutput,
	CordForumThreadUnreadJson,
	CordForumUnreadJson,
	CordForumUnreadListOutput
} from '../cord_action_specs.ts';
import { CordForumMarkSender, type CordForumThreadPath } from './cord_forum_mark_sender.ts';
import { CordForumThreadUnread, format_cord_forum_unread } from './cord_forum_unread.svelte.ts';
import type { CordSpaceReadState, CordSpaceUnread } from './cord_space_read_states.ts';
import { CordUnreadLoader, type CordUnreadSources } from './cord_unread_loader.svelte.ts';

/** An unread list's answer, and the newest change heard in each forum before it was asked. */
interface CordForumUnreadLoad {
	output: CordForumUnreadListOutput;
	heard: ReadonlyMap<Uuid, number>;
}

/**
 * How few of a capped answer's threads or posts are left, as this tab reads
 * them, for the rest to be loaded: half a full one.
 */
export const CORD_FORUM_UNREAD_LOW = 50;

/** What `CordForumReadState` needs. */
export interface CordForumReadStateOptions extends CordUnreadSources {
	api: ThrowingApi<FrontendActionsApi>;
	/** The signed-in actor, whose own posts are never unread; `null` while unknown. */
	get_self_actor_id: () => Uuid | null;
}

/** One forum's threads, as far as what's unread in them is known. */
class CordForumReadSpace {
	readonly cord_id: Uuid;
	readonly space_id: Uuid;
	/** By thread: those with something unread, and those whose read posts are still kept by number. */
	readonly threads: SvelteMap<Uuid, CordForumThreadUnread> = new SvelteMap();
	/** Whether an unread list has answered for it; until then only its open pages have. */
	loaded = $state.raw(false);
	/** Whether more threads may have something unread than are held. */
	has_more = $state.raw(false);
	/** Every thread not held has nothing unread up to this `seq`. */
	complete_through = 0;
	/** Every `seq` up to this one is known here: what marking the forum read names. */
	known_through = 0;
	/** The `seq`s pushed past `known_through`, one before them not heard. */
	readonly #heard: Set<number> = new Set();
	/**
	 * The newest change number any source has shown committed here, which an
	 * unread list asked after it is at least as new as.
	 */
	change_heard = 0;

	constructor(cord_id: Uuid, space_id: Uuid) {
		this.cord_id = cord_id;
		this.space_id = space_id;
	}

	/** How many threads have something unread. Reactive. */
	get unread_threads(): number {
		let count = 0;
		for (const thread of this.threads.values()) if (thread.has_unread) count++;
		return count;
	}

	/** How many threads have an unread post that mentions the reader. Reactive. */
	get mention_threads(): number {
		let count = 0;
		for (const thread of this.threads.values()) if (thread.mention_count > 0) count++;
		return count;
	}

	/** A source showed the change numbered `changed_seq` committed. */
	hear_change(changed_seq: number): void {
		if (changed_seq > this.change_heard) this.change_heard = changed_seq;
	}

	/** The thread `thread_id`, held from now on if it wasn't. */
	thread(thread_id: Uuid): CordForumThreadUnread {
		let thread = this.threads.get(thread_id);
		if (!thread) {
			this.threads.set(thread_id, (thread = new CordForumThreadUnread(this.complete_through)));
		}
		return thread;
	}

	/** A push was heard under `seq`. */
	hear(seq: number): void {
		if (seq > this.known_through) this.#heard.add(seq);
		this.#close_gap();
	}

	/** An answer covered every `seq` up to this one. */
	know_through(seq: number): void {
		if (seq <= this.known_through) return;
		this.known_through = seq;
		for (const heard of this.#heard) if (heard <= seq) this.#heard.delete(heard);
		this.#close_gap();
	}

	#close_gap(): void {
		while (this.#heard.delete(this.known_through + 1)) this.known_through++;
	}

	/** Let go of the threads that say nothing more than `complete_through` does. */
	settle(): void {
		for (const [thread_id, thread] of this.threads) {
			if (thread.is_settled(this.complete_through)) this.threads.delete(thread_id);
		}
	}
}

/** What each forum of the rail's cords has left to read. See the module doc. */
export class CordForumReadState implements CordSpaceReadState {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #get_self_actor_id: () => Uuid | null;
	readonly #visibility: CordUnreadSources['visibility'];
	readonly #loader: CordUnreadLoader<CordForumUnreadLoad, CordForumEventParams>;
	readonly #sender: CordForumMarkSender;

	readonly #spaces: SvelteMap<Uuid, CordForumReadSpace> = new SvelteMap();

	/** Marking a forum read, by its space; a failure stays until it's tried again. */
	readonly marking_space: KeyedAsyncSlot<Uuid> = new KeyedAsyncSlot();
	/** Marking a thread read, by the thread; a failure stays until it's tried again. */
	readonly marking_thread: KeyedAsyncSlot<Uuid> = new KeyedAsyncSlot();

	constructor(options: CordForumReadStateOptions) {
		this.#api = options.api;
		this.#get_self_actor_id = options.get_self_actor_id;
		this.#visibility = options.visibility;
		this.#loader = new CordUnreadLoader({
			...options,
			name: 'cord_forum_read',
			load: (cord_id) => this.#load(cord_id),
			apply: (cord_id, loaded, heard) => this.#apply(cord_id, loaded, heard),
			on_dropped: (cord_ids) => this.#drop((space) => cord_ids.has(space.cord_id))
		});
		this.#sender = new CordForumMarkSender({
			api: options.api,
			on_sent: (path) => this.#refill(path),
			log: options.log,
			timers: options.timers
		});
		// on the server the compiler makes this a no-op, and the root
		// layout's state lives as long as the page
		$effect.root(() => {
			$effect(() => this.sync());
		});
	}

	/** Whether the forum `space_id` has anything left to read. Reactive. */
	space_has_unread(space_id: Uuid): boolean {
		const space = this.#spaces.get(space_id);
		return !!space?.loaded && (space.has_more || space.unread_threads > 0);
	}

	/** What the rail shows for `space_id`: its threads with something unread. */
	space_unread(space_id: Uuid): CordSpaceUnread | null {
		const space = this.#spaces.get(space_id);
		if (!space || !this.space_has_unread(space_id)) return null;
		const threads = space.unread_threads;
		const count = format_cord_forum_unread(threads, space.has_more);
		const mentioned = space.mention_threads;
		return {
			count,
			mentions: mentioned > 0,
			words:
				`${count} unread ${count === '1' ? 'thread' : 'threads'}` +
				(mentioned ? `, ${format_cord_forum_unread(mentioned, false)} mentioning you` : '')
		};
	}

	/** Whether any forum of `cord_id` has something left to read. */
	cord_has_unread(cord_id: Uuid): boolean {
		for (const space of this.#spaces.values()) {
			if (space.cord_id === cord_id && this.space_has_unread(space.space_id)) return true;
		}
		return false;
	}

	/** Whether anything left to read in a forum of `cord_id` mentions the reader. */
	cord_has_mention(cord_id: Uuid): boolean {
		for (const space of this.#spaces.values()) {
			if (space.cord_id === cord_id && space.loaded && space.mention_threads > 0) return true;
		}
		return false;
	}

	/** What's unread in the thread `thread_id`, `undefined` for nothing, or while unknown. Reactive. */
	thread(space_id: Uuid, thread_id: Uuid): CordForumThreadUnread | undefined {
		return this.#spaces.get(space_id)?.threads.get(thread_id);
	}

	/** How many posts of the thread are unread, as its row shows it; `null` for none. Reactive. */
	thread_unread(space_id: Uuid, thread_id: Uuid): string | null {
		const thread = this.thread(space_id, thread_id);
		if (!thread?.has_unread) return null;
		return format_cord_forum_unread(thread.count, thread.has_more);
	}

	/** How many of the thread's unread posts mention the reader, as its row shows it. Reactive. */
	thread_mentions(space_id: Uuid, thread_id: Uuid): number {
		return this.thread(space_id, thread_id)?.mention_count ?? 0;
	}

	/**
	 * Read the rail's cords, their subscriptions, and the page's visibility,
	 * the only reads tracked: load whatever they call for, and as the page
	 * hides, send the marks that wait. The state's own effect calls it on every
	 * change; tests call it themselves.
	 */
	sync(): void {
		this.#loader.sync();
		if (!this.#visibility.visible) untrack(() => this.#sender.flush());
	}

	/** Forget everything, the marks not yet sent among it, as on an account change. Untracked. */
	reset(): void {
		untrack(() => {
			this.#sender.reset();
			this.#spaces.clear();
			this.marking_space.reset();
			this.marking_thread.reset();
			this.#loader.reset();
		});
	}

	/** Load `cord_id`'s again, as when its spaces or who sees them changed. Untracked. */
	reload(cord_id: Uuid): void {
		untrack(() => this.#loader.load(cord_id));
	}

	/** Take a pushed change. Untracked. */
	receive_forum_event(params: CordForumEventParams): void {
		untrack(() => {
			const { cord_id } = params;
			if (!this.#loader.hear(cord_id, params)) return;
			// a load on its way may predate the space, so this queues another
			if (!this.#take(params)) this.#loader.load(cord_id);
		});
	}

	/**
	 * Learn what's unread in the threads of a page of `cord_forum_thread_list`
	 * or `cord_forum_thread_change_list`, which answer it alike. Untracked.
	 */
	learn_threads(
		cord_id: Uuid,
		space_id: Uuid,
		page: CordForumThreadListOutput | CordForumThreadChangeListOutput
	): void {
		untrack(() => {
			const space = this.#space(cord_id, space_id);
			space.hear_change(page.last_change);
			const unread = new Map(page.unread.map((t) => [t.thread_id, t]));
			for (const { id, activity_seq } of page.threads) {
				const named = unread.get(id);
				// what's unread is read after the page, so it covers the page's
				// activity, and its mentions are as new as the page
				if (named || space.threads.has(id)) {
					learn_thread(space, id, named, activity_seq, page.last_change);
				}
			}
		});
	}

	/**
	 * Learn which posts of a page of `cord_forum_post_list` are unread.
	 * Untracked.
	 *
	 * @param after_seq - what the page was read after
	 */
	learn_posts(
		cord_id: Uuid,
		space_id: Uuid,
		after_seq: number,
		{ thread, posts, has_more, unread, last_change }: CordForumPostListOutput
	): void {
		untrack(() => {
			// the page and the thread's activity are of one moment, so the last
			// page reaches the thread's newest post
			const through_seq = has_more ? (posts.at(-1)?.seq ?? after_seq) : thread.activity_seq;
			const space = this.#space(cord_id, space_id);
			space.hear_change(last_change);
			const held = space.thread(thread.id);
			held.learn({ after_seq, through_seq, seqs: unread, has_more: has_more ? null : false });
			this.#mention_posts(held, posts);
		});
	}

	/**
	 * Learn which posts of a page of `cord_forum_post_change_list` are unread:
	 * it names each of its own posts, read or not, and says nothing of the
	 * stretches between them. Untracked.
	 */
	learn_changed_posts(
		cord_id: Uuid,
		space_id: Uuid,
		{ thread, posts, unread, last_change }: CordForumPostChangeListOutput
	): void {
		untrack(() => {
			const named = new Set(unread);
			const space = this.#space(cord_id, space_id);
			space.hear_change(last_change);
			const held = space.thread(thread.id);
			for (const { seq } of posts) {
				if (named.has(seq)) held.add(seq);
				else held.remove(seq);
			}
			this.#mention_posts(held, posts);
		});
	}

	/** Mark the posts numbered `seqs` read, as they're seen: here at once, and on the server soon. Untracked. */
	mark_seen(space_id: Uuid, thread_id: Uuid, seqs: Iterable<number>): void {
		untrack(() => {
			const space = this.#spaces.get(space_id);
			const thread = space?.threads.get(thread_id);
			if (!space || !thread) return;
			const seen = [...seqs].filter((seq) => thread.remove(seq));
			if (seen.length) this.#sender.add({ cord_id: space.cord_id, space_id, thread_id }, seen);
		});
	}

	/**
	 * Mark a thread read through `seq`.
	 *
	 * @returns resolves once it's answered; never rejects, its failure on
	 * `marking_thread`
	 */
	mark_thread_read(cord_id: Uuid, space_id: Uuid, thread_id: Uuid, seq: number): Promise<void> {
		return this.marking_thread.run(thread_id, async (signal) => {
			const { read_seq } = await this.#api.cord_forum_thread_read_through({
				cord_id,
				space_id,
				thread_id,
				seq
			});
			const thread = this.#spaces.get(space_id)?.threads.get(thread_id);
			if (signal.aborted || !thread) return;
			this.#sender.drop((path, sent) => path.thread_id === thread_id && sent <= read_seq);
			const { has_more } = thread;
			thread.read_through(read_seq);
			if (has_more) this.#loader.load(cord_id);
			else this.#refill({ cord_id, space_id, thread_id });
		});
	}

	/**
	 * Mark a forum read through the newest post known here (the module doc).
	 * Does nothing before its cord has loaded.
	 *
	 * @returns resolves once it's answered; never rejects, its failure on
	 * `marking_space`
	 */
	async mark_space_read(space_id: Uuid): Promise<void> {
		const space = untrack(() => this.#spaces.get(space_id));
		if (!space?.loaded) return;
		const { cord_id, known_through } = space;
		await this.marking_space.run(space_id, async (signal) => {
			const { read_seq } = await this.#api.cord_forum_read_through({
				cord_id,
				space_id,
				seq: known_through
			});
			if (signal.aborted || this.#spaces.get(space_id) !== space) return;
			this.#sender.drop((path, sent) => path.space_id === space_id && sent <= read_seq);
			let { has_more } = space;
			space.has_more = false;
			space.complete_through = Math.max(space.complete_through, read_seq);
			for (const thread of space.threads.values()) {
				has_more ||= thread.has_more;
				thread.read_through(read_seq);
			}
			space.settle();
			// more than is held was unread, maybe past what was marked
			if (has_more) this.#loader.load(cord_id);
		});
	}

	/**
	 * Ask for a cord's unread list, noting for each of its forums held the
	 * newest change heard before it, which the answer is at least as new as.
	 */
	async #load(cord_id: Uuid): Promise<CordForumUnreadLoad> {
		const heard: Map<Uuid, number> = new Map();
		for (const space of this.#spaces.values()) {
			if (space.cord_id === cord_id) heard.set(space.space_id, space.change_heard);
		}
		const output = await this.#api.cord_forum_unread_list({ cord_id });
		return { output, heard };
	}

	/** Take what each of `posts`, copies as of their own `changed_seq`, says of mentioning the reader. */
	#mention_posts(held: CordForumThreadUnread, posts: ReadonlyArray<CordForumPostJson>): void {
		const self = this.#get_self_actor_id();
		if (self === null) return;
		for (const post of posts) {
			if (post.deleted_at !== null || post.author_id === self) continue;
			held.mention(post.seq, post.mentions.includes(self), post.changed_seq);
		}
	}

	/** The forum `space_id`, held from now on if it wasn't. */
	#space(cord_id: Uuid, space_id: Uuid): CordForumReadSpace {
		let space = this.#spaces.get(space_id);
		if (!space) this.#spaces.set(space_id, (space = new CordForumReadSpace(cord_id, space_id)));
		return space;
	}

	/** Forget the forums `is_gone` names, and the marks that wait for them. */
	#drop(is_gone: (space: CordForumReadSpace) => boolean): void {
		const gone = new Set([...this.#spaces.values()].filter(is_gone).map((s) => s.space_id));
		if (!gone.size) return;
		for (const space_id of gone) this.#spaces.delete(space_id);
		this.#sender.drop((path) => gone.has(path.space_id));
	}

	/**
	 * Take an unread list's answer for a cord, then the pushes heard while it
	 * was on its way, which it may predate.
	 */
	#apply(
		cord_id: Uuid,
		{ output, heard: change_heard }: CordForumUnreadLoad,
		heard: ReadonlyArray<CordForumEventParams>
	): boolean {
		const answered = new Set(output.spaces.map((s) => s.space_id));
		// one only a page has told of may be newer than the answer
		this.#drop((s) => s.cord_id === cord_id && s.loaded && !answered.has(s.space_id));
		for (const unread of output.spaces) {
			this.#learn_space(cord_id, unread, change_heard.get(unread.space_id) ?? 0);
		}
		for (const params of heard) this.#take(params);
		return false;
	}

	/** @param as_of - the newest change heard in the forum before the answer was asked */
	#learn_space(
		cord_id: Uuid,
		{ space_id, last_seq, threads, has_more }: CordForumUnreadJson,
		as_of: number
	): void {
		const space = this.#space(cord_id, space_id);
		const named = new Set(threads.map((t) => t.thread_id));
		for (const unread of threads) learn_thread(space, unread.thread_id, unread, last_seq, as_of);
		space.has_more = has_more;
		// a capped answer says nothing of the threads it leaves out
		if (!has_more) {
			for (const thread_id of space.threads.keys()) {
				if (!named.has(thread_id)) learn_thread(space, thread_id, undefined, last_seq, as_of);
			}
			space.complete_through = Math.max(space.complete_through, last_seq);
		}
		space.know_through(last_seq);
		space.loaded = true;
		space.settle();
	}

	/**
	 * Take one pushed change.
	 *
	 * @returns whether an answer has its forum
	 */
	#take({ cord_id, space_id, thread, post }: CordForumEventParams): boolean {
		const space = this.#spaces.get(space_id);
		if (!space || space.cord_id !== cord_id) return false;
		space.hear_change(thread.changed_seq);
		// nothing is left to read in a thread with no post left, whichever of its
		// deletes were missed
		if (thread.live_count === 0) space.threads.get(thread.id)?.read_through(thread.activity_seq);
		if (!post) return space.loaded;
		const { seq, thread_id } = post;
		// read before this one is heard; with no answer to say what's known, a
		// post never edited is taken as new
		const is_new = space.loaded ? seq > space.known_through : post.revision === 0;
		space.hear(seq);
		const self = this.#get_self_actor_id();
		if (post.deleted_at !== null) {
			space.thread(thread_id).remove(seq);
		} else if (self === null || post.author_id !== self) {
			if (is_new) space.thread(thread_id).add(seq);
			// an edit can add or drop a mention, of a post held or still to be;
			// one at or under what's complete is read, so has no thread to tell
			const held =
				space.threads.get(thread_id) ??
				(seq > space.complete_through ? space.thread(thread_id) : undefined);
			if (self !== null) held?.mention(seq, post.mentions.includes(self), post.changed_seq);
		}
		return space.loaded;
	}

	/** Load the rest of what a capped answer left out, once little of what's held is left. */
	#refill({ cord_id, space_id, thread_id }: CordForumThreadPath): void {
		const space = this.#spaces.get(space_id);
		if (!space) return;
		const thread = space.threads.get(thread_id);
		const is_low =
			(space.has_more && space.unread_threads <= CORD_FORUM_UNREAD_LOW) ||
			(!!thread?.has_more && thread.count <= CORD_FORUM_UNREAD_LOW);
		if (is_low) this.#loader.load(cord_id);
	}
}

/**
 * Take what a list says of a whole thread: `unread`, or nothing unread, up to
 * `through_seq`, or a capped answer's last post.
 *
 * @mutates space - the thread's entry, made if there's something to hold
 */
const learn_thread = (
	space: CordForumReadSpace,
	thread_id: Uuid,
	unread: CordForumThreadUnreadJson | undefined,
	through_seq: number,
	as_of: number
): void => {
	const { seqs = [], has_more = false, mentions = [] } = unread ?? {};
	space.thread(thread_id).learn({
		after_seq: 0,
		through_seq: has_more ? (seqs.at(-1) ?? 0) : through_seq,
		seqs,
		has_more,
		mentions: { seqs: mentions, as_of }
	});
};

/** Svelte context for the one `CordForumReadState`, which the root layout provides with the forum. */
export const cord_forum_read_state_context = create_context<CordForumReadState>();
