/**
 * Reactive state for one open forum thread: its posts as a tree, what's
 * waiting to join it, and replying.
 *
 * A thread's page (`s/[space_id]/t/[thread_id]`) builds one for its thread and
 * calls `dispose` as it closes, after which no answer changes anything.
 * `fetch` reads every page of the thread's posts before showing any
 * (`loaded`), so the tree is never shown partial. A thread the space doesn't
 * hold (missing, another space's, or one whose every post is deleted) is
 * `not_found`, and so is an open one once a push, a write's answer, or a
 * catch-up says its last post is gone. A space that isn't there for the reader
 * (`is_cord_space_gone`) is told (`on_space_gone`), so the page can load the
 * cord's spaces again and show the space as gone, or, when it's still shown,
 * `resume`.
 *
 * **What others write waits.** Once the thread is shown, a post it doesn't
 * show yet goes to the tree's `waiting`, whether it comes by a push (`receive`,
 * a `cord_forum_event`) or a catch-up. `show_waiting` puts the waiting ones in
 * place (`waiting_count`), but for one whose parents aren't all held yet, which
 * makes the thread short (below), so they're read for. A post already shown
 * takes its newer copy where it is: an edit, a delete. A push that comes while
 * the thread loads joins it as it's first shown.
 *
 * **What this tab writes shows at once**, by its answer, its push, or a
 * catch-up, whichever comes first: a post is this tab's own when the
 * signed-in actor wrote it (`get_self_actor_id`) under a nonce this state
 * sent. Every reader sees the nonces, so no one else's counts, and the same
 * actor's posts from another tab wait like anyone's. Whichever comes first
 * settles the reply as sent; one that had already settled as failed or
 * unknown is told (`on_own_landed`), so the form still holding it can let it
 * go.
 *
 * **Catching up** (`CordCatchUp`) reads the thread again, with every post that
 * changed since it was last read through (`cord_forum_post_change_find`): on a
 * new subscription to the cord (`set_subscribed`), as the page comes back into
 * view (`set_visible`), and when the thread is short, holding fewer posts than
 * its newest copy counts, or one without its parent. A short thread first waits
 * `CORD_FORUM_THREAD_SHORT_GRACE` for late pushes, and is read through once for
 * each new `activity_seq`, so a count that can't be met never reads in a loop.
 * A read that failed waits out its backoff, whatever is pushed meanwhile.
 *
 * **Approval.** Where it's asked (`posts_wait`), the server answers a reply or
 * an edit as `waiting`: a reply settles as sent with no post, and joins the
 * tree once it's approved and pushed; an edit closes with the post as it
 * stands. Either's hold goes to `on_held`, so the page shows it waiting in
 * place (`CordHoldsState`); once approved, a reply of theirs that waited
 * (`is_held_create`) shows at once, in its hold's place, as this tab's own
 * does, rather than waiting as someone else's.
 *
 * What a page says is unread isn't kept here: it goes to `on_page`, and a
 * catch-up's to `on_changes`, which the thread's page gives the root's
 * `CordForumReadState`.
 *
 * `fetch`, `receive`, and the `set_*` methods read nothing trackably, so a
 * component may call them from an `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import { KeyedAsyncSlot } from '@fuzdev/fuz_app/ui/keyed_async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	CORD_FORUM_POST_FIND_LIMIT_MAX,
	CORD_FORUM_POST_MAX,
	ERROR_CORD_FORUM_THREAD_NOT_FOUND,
	type CordForumEventParams,
	type CordForumPostChangeFindOutput,
	type CordForumPostDeleteOutput,
	type CordForumPostJson,
	type CordForumPostFindOutput,
	type CordForumThreadJson,
	type CordForumThreadUpdateOutput,
	type CordHoldJson
} from '../cord_action_specs.ts';
import { cord_text_is_blank, cord_text_length, cord_text_trim } from '../cord_text.ts';
import {
	CORD_FORUM_EDIT_EMPTY_MESSAGE,
	CORD_FORUM_EDIT_GONE_MESSAGE,
	CORD_FORUM_EDIT_TOO_LONG_MESSAGE,
	is_cord_space_gone,
	rpc_error_reason,
	to_cord_edit_failure,
	to_cord_forum_send_failure
} from './cord_errors.ts';
import {
	CordCatchUp,
	default_cord_catch_up_timers,
	type CordCatchUpTimers
} from './cord_catch_up.svelte.ts';
import { is_cord_forum_thread_live, to_newer_cord_forum_thread } from './cord_forum_thread_list.ts';
import {
	CORD_FORUM_TREE_EMPTY,
	cord_forum_tree_add_page,
	cord_forum_tree_add_post,
	cord_forum_tree_insertable,
	cord_forum_tree_release,
	cord_forum_tree_take,
	type CordForumTree
} from './cord_forum_tree.ts';
import {
	CordForumNonces,
	to_cord_forum_post_body,
	to_cord_forum_thread_title
} from './cord_forum_sends.ts';
import type {
	CordTextFailure,
	CordTextRefusal,
	CordTextSent,
	CordTextSettled
} from './cord_text_draft.svelte.ts';

/** How a reply settled: the post, `null` when it waits for approval, or a failure with words. */
export type CordForumReplySettled = Result<{ post: CordForumPostJson | null }, CordTextFailure>;

/**
 * What `reply` answers at once: refused with words, or taken, with how it
 * will settle. Assignable to `CordTextSent`, for a `CordTextDraft`.
 */
export type CordForumReplySent = Result<
	{ settled: Promise<CordForumReplySettled>; keep: true },
	CordTextRefusal
>;

/**
 * How long a thread holding fewer posts than it counts waits for the ones
 * missing to be pushed, before they're read instead, in milliseconds. Pushes
 * race only by a commit's few milliseconds, so this is short.
 */
export const CORD_FORUM_THREAD_SHORT_GRACE = 300;

export interface CordForumThreadStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
	cord_id: Uuid;
	space_id: Uuid;
	thread_id: Uuid;
	/** Mints a nonce; `crypto.randomUUID` by default. */
	create_nonce?: () => string;
	/**
	 * The signed-in actor, whose posts alone are this tab's by their nonce.
	 * `null` while unknown; then only an answer shows a reply at once.
	 */
	get_self_actor_id?: () => Uuid | null;
	/**
	 * Called when a read or a write finds the space isn't there for the reader,
	 * so the page can load the cord's spaces again. Called again only after
	 * `resume` or a `fetch` that succeeds. Omitted, nothing is told.
	 */
	on_space_gone?: () => void;
	/**
	 * Called with each page read, and the `seq` it was read after, before any of
	 * it shows, for which of its posts are unread.
	 */
	on_page?: (page: CordForumPostFindOutput, after_seq: number) => void;
	/** Called with each page of changes a catch-up reads, before any of it shows. */
	on_changes?: (page: CordForumPostChangeFindOutput) => void;
	/**
	 * Called when a reply that had settled as failed or unknown turns out to
	 * have landed, with the text it carried, so a form still holding it lets it
	 * go; not once something else has been sent from that form.
	 */
	on_own_landed?: (post: CordForumPostJson, text: string) => void;
	/** Called with the hold a reply or an edit was answered with as it waits for approval; omitted, nothing is told. */
	on_held?: (hold: CordHoldJson) => void;
	/**
	 * Whether a post of the signed-in actor's is one of theirs approved after
	 * waiting (`CordHoldsState.held_create`), which shows at once as this
	 * tab's own does; omitted, none is.
	 */
	is_held_create?: (post: CordForumPostJson) => boolean;
	/** The most posts a page asks for; `CORD_FORUM_POST_FIND_LIMIT_MAX` by default. */
	page_size?: number;
	/** What the grace and a failed catch-up's retry wait on; the global timers by default. */
	timers?: CordCatchUpTimers;
}

/** An open forum thread's posts, and replying. See the module doc. */
export class CordForumThreadState {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #get_self_actor_id: () => Uuid | null;
	readonly #on_space_gone: (() => void) | null;
	readonly #on_page: ((page: CordForumPostFindOutput, after_seq: number) => void) | null;
	readonly #on_changes: ((page: CordForumPostChangeFindOutput) => void) | null;
	readonly #on_own_landed: ((post: CordForumPostJson, text: string) => void) | null;
	readonly #on_held: ((hold: CordHoldJson) => void) | null;
	readonly #is_held_create: (post: CordForumPostJson) => boolean;
	readonly #nonces: CordForumNonces;
	readonly #page_size: number;
	readonly #timers: CordCatchUpTimers;
	readonly #catch_up: CordCatchUp;

	/** The thread's load, every page of it. */
	readonly load: AsyncSlot = new AsyncSlot();
	/** A read of what changed since the thread loaded; a failure stays until one succeeds. */
	readonly catching_up: AsyncSlot;
	/** Each post's delete, by its id. */
	readonly post_delete: KeyedAsyncSlot<Uuid, CordForumPostDeleteOutput> = new KeyedAsyncSlot();
	/** A pin, an unpin, a lock, or an unlock of the thread. */
	readonly thread_update: AsyncSlot<CordForumThreadUpdateOutput> = new AsyncSlot();

	readonly cord_id: Uuid;
	readonly space_id: Uuid;
	readonly thread_id: Uuid;
	/** The thread in its newest copy, once loaded. */
	thread: CordForumThreadJson | null = $state.raw(null);
	/** The posts held: the tree shown, and the ones waiting. */
	tree: CordForumTree = $state.raw(CORD_FORUM_TREE_EMPTY);
	/** Whether every page of the thread has loaded. */
	loaded = $state.raw(false);
	/** Whether the space holds no thread with the id, or the one it held is gone. */
	not_found = $state.raw(false);
	/** How many posts `show_waiting` would put in place, less any deleted before they're shown. */
	readonly waiting_count: number = $derived(
		this.loaded
			? cord_forum_tree_insertable(this.tree).filter((post) => post.deleted_at === null).length
			: 0
	);
	/** The id of the post open for editing, one at a time, `null` with none. */
	editing: Uuid | null = $state.raw(null);

	/**
	 * Who wrote the posts held, the waiting ones included, `null` for a purged
	 * account, and whom they mention: everyone the page names.
	 */
	readonly named_actor_ids: ReadonlySet<Uuid | null> = $derived(
		new Set(
			[...this.tree.posts.values(), ...this.tree.waiting.values()].flatMap((p) => [
				p.author_id,
				...p.mentions
			])
		)
	);

	/** The newest copy pushed while the thread loads, which its pages may predate. */
	#early_thread: CordForumThreadJson | null = null;
	/** This tab's replies not yet landed, by nonce, each with what to do once found written. */
	readonly #sends: Map<string, (post: CordForumPostJson) => void> = new Map();
	/** The change number read through: the first page's, then each whole catch-up's. */
	#last_change = 0;
	/** The `activity_seq` of the thread as last read to its end: a count short at it stays short. */
	#read_at_activity = 0;
	#grace_timer: unknown = null;
	/** Whether a catch-up is reading, which checks the count itself as it ends. */
	#reading = false;
	/** A read or a write found the space isn't there for the reader, and `on_space_gone` was told. */
	#space_gone = false;
	/** The page closed: nothing that comes after changes anything. */
	#disposed = false;

	constructor(options: CordForumThreadStateOptions) {
		this.#api = options.api;
		this.cord_id = options.cord_id;
		this.space_id = options.space_id;
		this.thread_id = options.thread_id;
		this.#get_self_actor_id = options.get_self_actor_id ?? (() => null);
		this.#on_space_gone = options.on_space_gone ?? null;
		this.#on_page = options.on_page ?? null;
		this.#on_changes = options.on_changes ?? null;
		this.#on_own_landed = options.on_own_landed ?? null;
		this.#on_held = options.on_held ?? null;
		this.#is_held_create = options.is_held_create ?? (() => false);
		this.#nonces = new CordForumNonces(options.create_nonce);
		this.#page_size = options.page_size ?? CORD_FORUM_POST_FIND_LIMIT_MAX;
		this.#timers = options.timers ?? default_cord_catch_up_timers;
		this.#catch_up = new CordCatchUp({
			read: (signal) => this.#read_new(signal),
			is_ready: () => this.loaded && !this.load.loading && !this.#disposed,
			stops: (error) => is_cord_space_gone(error) || is_thread_not_found(error),
			on_stopped: (error) => this.#check_refusal(error),
			timers: this.#timers
		});
		this.catching_up = this.#catch_up.slot;
	}

	/** The opening post, once loaded. */
	get opening(): CordForumPostJson | null {
		const id = this.tree.opening_id;
		return id === null ? null : (this.tree.posts.get(id) ?? null);
	}

	/**
	 * Load every page of the thread's posts. Called again once loaded, it shows
	 * what its pages hold at once, posts that were waiting among them.
	 */
	async fetch(): Promise<void> {
		const { cord_id, space_id, thread_id } = this;
		// the subscription its pages are read under: ones read after it cover it
		const { since } = this.#catch_up;
		await this.load.run(async (signal) => {
			let tree = CORD_FORUM_TREE_EMPTY;
			let thread: CordForumThreadJson;
			let has_more: boolean;
			let last_change: number | null = null;
			do {
				const after_seq = tree.loaded_through_seq;
				const page = await this.#api.cord_forum_post_find(
					{
						cord_id,
						space_id,
						thread_id,
						after_seq,
						limit: this.#page_size
					},
					{ signal }
				);
				if (signal.aborted) return;
				this.#on_page?.(page, after_seq);
				// a later page's is past changes to the pages before it
				last_change ??= page.last_change;
				tree = cord_forum_tree_add_page(tree, page.posts);
				thread = page.thread;
				// a page that held nothing can't move the cursor, so it ends the read
				has_more = page.has_more && page.posts.length > 0;
			} while (has_more);
			this.#read_at_activity = thread.activity_seq;
			this.#last_change = last_change;
			// nothing moves by joining as the thread is first shown, so what was
			// pushed meanwhile does; what was already shown stays
			const held = this.tree;
			tree = cord_forum_tree_take(tree, [...held.posts.values()], { shows: () => true });
			tree = cord_forum_tree_take(tree, [...held.waiting.values()]);
			this.tree = this.loaded ? tree : cord_forum_tree_release(tree).tree;
			this.thread = to_newer_cord_forum_thread(this.thread ?? this.#early_thread, thread);
			this.#early_thread = null;
			this.#space_gone = false;
			this.not_found = false;
			this.loaded = true;
		});
		if (this.load.succeeded) {
			this.#catch_up.covered(since);
			this.#check_gone();
			this.#check_short();
		} else {
			this.#check_refusal(this.load.error_data);
		}
	}

	/**
	 * Take a pushed change (`cord_forum_event`): the thread as it then stood,
	 * with the post written, edited, or deleted, if it was to one. A change to
	 * another thread is dropped. Untracked.
	 */
	receive(params: CordForumEventParams): void {
		untrack(() => {
			const { thread, post } = params;
			if (this.#disposed) return;
			if (this.cord_id !== params.cord_id || this.space_id !== params.space_id) return;
			if (this.thread_id !== thread.id || (post && post.thread_id !== thread.id)) return;
			if (this.loaded) this.thread = to_newer_cord_forum_thread(this.thread, thread);
			else this.#early_thread = to_newer_cord_forum_thread(this.#early_thread, thread);
			this.#check_gone();
			this.#take(post ? [post] : [], false);
		});
	}

	/**
	 * Put every waiting post that has its place into the tree.
	 *
	 * @returns the ids put in place that stand, in reading order: each post
	 * followed by everything below it; one deleted before it was shown is put
	 * in place, so a reply to it has its parent, but not answered
	 */
	show_waiting(): ReadonlyArray<Uuid> {
		return untrack(() => {
			if (!this.loaded) return [];
			const { tree, ids } = cord_forum_tree_release(this.tree);
			this.tree = tree;
			return ids.filter((id) => tree.posts.get(id)?.deleted_at === null);
		});
	}

	/**
	 * Say whether the space's cord is subscribed on the socket's current
	 * connection, by `CordSubscriptionsState.subscribed_since`'s token: a new
	 * one catches up. Untracked.
	 */
	set_subscribed(since: number | null): void {
		this.#catch_up.set_subscribed(since);
	}

	/** Say whether the page is visible: coming back into view catches up. Untracked. */
	set_visible(visible: boolean): void {
		this.#catch_up.set_visible(visible);
	}

	/**
	 * Read every post that changed since the change number read through, with
	 * the thread (the module doc). Does nothing before the thread has loaded, and
	 * asked while a read is on its way, reads once more after it.
	 *
	 * @returns resolves once no read is running; never rejects
	 */
	catch_up(): Promise<void> {
		return this.#catch_up.run();
	}

	/** Catch up again, once the page has found a space said to be gone is still shown. Untracked. */
	resume(): void {
		untrack(() => {
			this.#space_gone = false;
			this.#catch_up.resume();
		});
	}

	/**
	 * Reply to the post `parent_id` with `text`, as written in the form. A text
	 * `CordForumPostBody` refuses is refused at once, with words. A taken one
	 * waits for the server, the form keeping its text until it lands
	 * (`CordTextSent`'s `keep`). Sent again unchanged after a failure or an
	 * unknown outcome, it isn't written twice (`CordForumNonces`).
	 */
	reply(parent_id: Uuid, text: string): CordForumReplySent {
		const { cord_id, space_id } = this;
		const checked = to_cord_forum_post_body(text);
		if (!checked.ok) return checked;
		const nonce = this.#nonces.take(parent_id, text);
		const settled = new Promise<CordForumReplySettled>((resolve) => {
			// found written before it's answered, that settles it
			this.#sends.set(nonce, (post) => {
				this.#nonces.landed(nonce);
				resolve({ ok: true, post });
			});
			this.#api
				.cord_forum_post_create({ cord_id, space_id, parent_id, body: checked.body, nonce })
				.then(
					(sent) => {
						// one waiting for approval isn't in the tree until it's approved
						const post = sent.outcome === 'written' ? sent.post : null;
						if (!this.#disposed) {
							if (post) this.tree = cord_forum_tree_add_post(this.tree, post);
							else if (sent.outcome === 'waiting') this.#on_held?.(sent.hold);
							this.#sends.delete(nonce);
							this.#nonces.landed(nonce);
							this.#check_short();
						}
						resolve({ ok: true, post });
					},
					(error: unknown) => {
						this.#check_refusal(error, false);
						// found written after this, it's told rather than settled
						if (this.#sends.has(nonce)) {
							this.#sends.set(nonce, (post) => {
								const held = this.#nonces.landed(nonce);
								if (held !== null) this.#on_own_landed?.(post, held);
							});
						}
						resolve({ ok: false, ...to_cord_forum_send_failure(error) });
					}
				);
		});
		return { ok: true, settled, keep: true };
	}

	/**
	 * Open the post `post_id` for editing, closing any other: one of the
	 * signed-in actor's own, shown and standing. Whether the thread's lock lets
	 * them edit is the page's to say, by their role. Untracked.
	 *
	 * @returns whether it opened
	 */
	start_edit(post_id: Uuid): boolean {
		return untrack(() => {
			const post = this.tree.posts.get(post_id);
			const self = this.#get_self_actor_id();
			if (!post || post.deleted_at !== null || self === null || post.author_id !== self) {
				return false;
			}
			this.editing = post_id;
			return true;
		});
	}

	/** Close the edit open, if any; one on its way still lands. Untracked. */
	cancel_edit(): void {
		untrack(() => {
			this.editing = null;
		});
	}

	/**
	 * Save `text` as the new words of the post open for editing, and `title`,
	 * for an opening post, as the thread's. It's refused at once, with words,
	 * when no edit is open, as once its post is deleted, and for a text or a
	 * title the server would refuse. Saving what the post already says closes
	 * the edit and sends nothing.
	 *
	 * The post shows no new words until the server has taken them. Its answer
	 * closes the edit, and the post takes the copy answered, or stays as it was
	 * when the edit waits for approval (`on_held`). A failure leaves the edit
	 * open.
	 *
	 * @param title - ignored for a reply
	 * @returns at once, whether it took them, and how it will settle
	 */
	save_edit(text: string, title?: string): CordTextSent {
		return untrack((): CordTextSent => {
			const post_id = this.editing;
			const post = post_id === null ? undefined : this.tree.posts.get(post_id);
			if (!post_id || !post || post.deleted_at !== null) {
				return { ok: false, message: CORD_FORUM_EDIT_GONE_MESSAGE };
			}
			const trimmed = cord_text_trim(text);
			if (cord_text_is_blank(trimmed)) return { ok: false, message: CORD_FORUM_EDIT_EMPTY_MESSAGE };
			if (cord_text_length(trimmed) > CORD_FORUM_POST_MAX) {
				return { ok: false, message: CORD_FORUM_EDIT_TOO_LONG_MESSAGE };
			}
			const checked = to_cord_forum_post_body(text);
			if (!checked.ok) return checked;
			// only an opening post carries the thread's title
			let checked_title: string | undefined;
			if (title !== undefined && post.parent_id === null) {
				const titled = to_cord_forum_thread_title(title);
				if (!titled.ok) return titled;
				checked_title = titled.title;
			}
			const { body } = checked;
			const title_changed = checked_title !== undefined && checked_title !== this.thread?.title;
			if (body === post.body && !title_changed) {
				this.editing = null;
				return { ok: true, settled: Promise.resolve({ ok: true }) };
			}
			const { cord_id, space_id } = this;
			const settled = this.#api
				.cord_forum_post_update({
					cord_id,
					space_id,
					post_id,
					body,
					...(title_changed && { title: checked_title })
				})
				.then(
					(output): CordTextSettled => {
						if (!this.#disposed) {
							// an edit waiting for approval leaves the post as it stands
							if (output.outcome === 'written') this.#merge(output.thread, output.post);
							else this.#on_held?.(output.hold);
							if (this.editing === post_id) this.editing = null;
						}
						return { ok: true };
					},
					(error: unknown): CordTextSettled => {
						this.#check_refusal(error, false);
						return { ok: false, ...to_cord_edit_failure(error) };
					}
				);
			return { ok: true, settled };
		});
	}

	/**
	 * Delete the post `post_id`, one shown, merging the tombstone the server
	 * answers. The server judges whether it's the caller's to delete. Reads
	 * nothing trackably.
	 *
	 * @returns whether the server confirmed it, a failure being on
	 * `post_delete`; `false` too, asking nothing, for a post not shown or
	 * already deleted
	 */
	async delete_post(post_id: Uuid): Promise<boolean> {
		const target = untrack(() => {
			const post = this.tree.posts.get(post_id);
			if (!post || post.deleted_at !== null) return null;
			return { cord_id: this.cord_id, space_id: this.space_id, post_id };
		});
		if (!target) return false;
		const output = await this.post_delete.run(post_id, (signal) =>
			this.#api.cord_forum_post_delete(target, { signal })
		);
		if (!output) {
			this.#check_refusal(this.post_delete.get(post_id)?.error_data, false);
			return false;
		}
		if (!this.#disposed) this.#merge(output.thread, output.post);
		return true;
	}

	/**
	 * Pin or unpin, lock or unlock the thread, merging what the server
	 * answers. Reads nothing trackably.
	 *
	 * @returns whether the server confirmed it; a failure is on `thread_update`
	 */
	async update_thread(flags: { pinned?: boolean; locked?: boolean }): Promise<boolean> {
		const { cord_id, space_id, thread_id } = this;
		const output = await this.thread_update.run((signal) =>
			this.#api.cord_forum_thread_update({ cord_id, space_id, thread_id, ...flags }, { signal })
		);
		if (!output) {
			this.#check_refusal(this.thread_update.error_data, false);
			return false;
		}
		if (!this.#disposed) this.#merge(output.thread, null);
		return true;
	}

	/** Abort what's loading, stop the timers, and take nothing more: the page closed. */
	dispose(): void {
		this.#disposed = true;
		this.load.reset();
		this.post_delete.reset();
		this.thread_update.reset();
		this.#catch_up.reset();
		this.#clear_grace();
	}

	/** Take a write's answer: the thread as it left it, and the post it changed, if any. */
	#merge(thread: CordForumThreadJson, post: CordForumPostJson | null): void {
		if (!this.loaded) return;
		this.thread = to_newer_cord_forum_thread(this.thread, thread);
		this.#check_gone();
		if (post) this.#take([post], false);
	}

	/** Take posts in: this tab's own shown at once, any other new one waiting (the module doc). */
	#take(posts: ReadonlyArray<CordForumPostJson>, from_page: boolean): void {
		const self = this.#get_self_actor_id();
		const is_own = (post: CordForumPostJson): boolean =>
			self !== null && post.author_id === self && this.#sends.has(post.nonce);
		// a reply of theirs approved after waiting shows at once too, in its hold's place
		const shows = (post: CordForumPostJson): boolean =>
			is_own(post) || (self !== null && post.author_id === self && this.#is_held_create(post));
		this.tree = cord_forum_tree_take(this.tree, posts, { from_page, shows });
		// an edit open on a post deleted closes
		if (this.editing !== null && this.tree.posts.get(this.editing)?.deleted_at !== null) {
			this.editing = null;
		}
		for (const post of posts) {
			if (!is_own(post)) continue;
			const land = this.#sends.get(post.nonce);
			this.#sends.delete(post.nonce);
			land?.(post);
		}
		this.#check_short();
	}

	/** Read every post that changed since the change number read through, with the thread. */
	async #read_new(signal: AbortSignal): Promise<void> {
		const { cord_id, space_id, thread_id } = this;
		let after_changed_seq = this.#last_change;
		let activity_seq: number;
		let last_change: number;
		// mid-read the thread counts posts its next pages hold
		this.#reading = true;
		try {
			for (;;) {
				const page = await this.#api.cord_forum_post_change_find(
					{ cord_id, space_id, thread_id, after_changed_seq, limit: this.#page_size },
					{ signal }
				);
				if (signal.aborted) return;
				this.#on_changes?.(page);
				this.thread = to_newer_cord_forum_thread(this.thread, page.thread);
				this.#take(page.posts, false);
				activity_seq = page.thread.activity_seq;
				last_change = page.last_change;
				const last = page.posts.at(-1);
				// a page that went no further would be read for good
				if (!page.has_more || !last || last.changed_seq <= after_changed_seq) break;
				after_changed_seq = last.changed_seq;
			}
		} finally {
			this.#reading = false;
		}
		this.#last_change = Math.max(this.#last_change, last_change);
		this.#read_at_activity = Math.max(this.#read_at_activity, activity_seq);
		this.#check_short();
	}

	/**
	 * Whether posts are missing: fewer held than the thread counts, or one held
	 * without its parent. A forum's `seq` counts the whole space's posts, so a
	 * gap in it says nothing here.
	 */
	#is_short(): boolean {
		const { thread, tree } = this;
		if (!thread) return false;
		return (
			tree.posts.size + tree.waiting.size < thread.reply_count + 1 ||
			cord_forum_tree_insertable(tree).length < tree.waiting.size
		);
	}

	/**
	 * Give a short thread its grace, then read, unless it's been read to its
	 * end since its newest activity.
	 */
	#check_short(): void {
		if (!this.loaded || !this.thread || this.not_found || this.#reading) return;
		if (!this.#is_short()) {
			this.#clear_grace();
			return;
		}
		if (this.#grace_timer !== null || this.thread.activity_seq <= this.#read_at_activity) return;
		this.#grace_timer = this.#timers.set_timeout(() => {
			this.#grace_timer = null;
			// a read running checks again as it ends, and one that failed is tried
			// again on its own backoff, which a push must not cut short
			if (this.#reading || this.#catch_up.retrying || !this.#is_short()) return;
			void this.catch_up();
		}, CORD_FORUM_THREAD_SHORT_GRACE);
	}

	/** Show the thread as not found, and read no more of it, once no post of it is left. */
	#check_gone(): void {
		if (!this.loaded || !this.thread || is_cord_forum_thread_live(this.thread)) return;
		this.not_found = true;
		this.#catch_up.stop();
		this.#clear_grace();
	}

	#clear_grace(): void {
		if (this.#grace_timer !== null) this.#timers.clear_timeout(this.#grace_timer);
		this.#grace_timer = null;
	}

	/**
	 * Take a refusal that says there's nothing to read: the thread is gone
	 * (`from_read`, since a write's own refusal is worded where it was made), or the
	 * space isn't there for the reader, told once.
	 */
	#check_refusal(error: unknown, from_read = true): void {
		if (this.#disposed) return;
		if (from_read && is_thread_not_found(error)) this.not_found = true;
		if (!is_cord_space_gone(error)) return;
		this.#catch_up.stop();
		this.#clear_grace();
		if (this.#space_gone) return;
		this.#space_gone = true;
		this.#on_space_gone?.();
	}
}

const is_thread_not_found = (error: unknown): boolean =>
	rpc_error_reason(error) === ERROR_CORD_FORUM_THREAD_NOT_FOUND;
