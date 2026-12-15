/**
 * Reactive state for one open forum space's thread list, and starting a
 * thread.
 *
 * A forum space's page (`CordForumSpace.svelte`) builds one for its space and
 * calls `dispose` as it closes. `fetch` loads the first page in an order,
 * `activity` (pinned threads first, then the most recently active) or `new`
 * (the newest first), and `load_more` the page after the last one, by the
 * order's keyset cursor: the place of the last thread a page answered, as it
 * answered it, whatever has been pushed about that thread since. So a thread
 * bumped between two pages isn't listed twice, and the one a later page then
 * lacks, having moved above the cursor, is known by its push or a catch-up and
 * waits (below).
 *
 * **Rows change in place and never move.** The state keeps the newest copy
 * of every thread it hears of (`cord_forum_thread_list.ts`'s rule), from a
 * page, a push (`receive`, a `cord_forum_event`), or a catch-up, so a row
 * shown (`threads`) has the latest title, reply count, and time as they come,
 * and one whose last post is deleted leaves from where it stood. A
 * thread new to the list, and the order new activity gives, wait:
 * `changed` names the threads `apply_order` would add or move, none when
 * it would change nothing, and `apply_order` puts the list in order. Of
 * those, `changed_active` names the ones with something new: started, or
 * replied to, since they were put where they stand (for one not shown, since
 * the list's first page was read); a thread only a pin or an unpin moved, or
 * one that moves as another passes it, has nothing new. Of those,
 * `changed_new` names the brand new ones: not shown yet, and started since
 * the list's first page was read, by the space's `seq`, which numbers
 * threads and replies alike. The first page's newest activity is at or past
 * every thread there was, so an old one bumped up from below the pages
 * loaded isn't new, and a new one is however many replies it has. When a
 * first page of the activity order holds only pinned threads, with more past
 * it, that isn't so of an unpinned one further down, so the first page is
 * read with the most active unpinned thread beside it. A thread further
 * down than the list has loaded isn't among them; a later page brings it.
 * Until the first page has loaded nothing is shown, so what was pushed
 * meanwhile takes its place with it.
 *
 * **Catching up** (`CordCatchUp`): on a new subscription to the cord
 * (`set_subscribed`) and as the page comes back into view (`set_visible`),
 * the state reads the threads that changed since the first page was read
 * (`cord_forum_thread_change_list`, from that page's `last_change`, never a
 * later page's, which is past changes to the pages before it), whichever
 * order is shown, taking each as a push: a reply, an edit, a delete, a lock,
 * a pin. Only a whole read moves where the next one starts.
 *
 * Changing the order forgets the threads loaded, and an answer for the order
 * before is dropped, as is any that comes once the page has closed
 * (`dispose`). A read refused because the space isn't there for the reader
 * (`is_cord_space_gone`) ends the catching up and is told once
 * (`on_space_gone`), so the page can load the cord's spaces again and show the
 * space as gone, or, when it's still shown, `resume`.
 *
 * `start_thread` answers at once whether it took a title and an opening
 * post (`CordTextSent`), refusing with words what the server would refuse
 * (`CordForumThreadTitle`, `CordForumPostBody`): a blank title or post, a
 * post over `CORD_FORUM_POST_MAX`, and anything else either rule refuses.
 * A taken one waits for the server, answering `keep`, so the form keeps
 * what was written until it lands (`CordTextSent`'s `keep`). Each is sent
 * under a nonce kept while the form holds the same title and post
 * (`CordForumNonces`): a send that failed or whose outcome is unknown,
 * sent again unchanged, repeats its nonce, so the server answers the
 * thread it first started rather than starting a second; once one lands,
 * the next starts fresh.
 * The thread started lists at once, by its answer or its push, whichever
 * comes first, ahead of the first row it sorts before: the head, below the
 * pinned ones and any row with newer activity. A push is this tab's own when
 * the signed-in actor wrote it under a nonce this state sent. Every reader
 * sees the nonces, so no one else's counts.
 * Where approval is asked (`posts_wait`), the server answers a start as
 * `waiting`: it settles as sent with no thread, its hold handed to
 * `on_held`, so the page shows it among the threads waiting
 * (`CordHoldsState`), and lists nowhere until it's approved and pushed;
 * then, the signed-in actor's (`is_held_create`), it lists at once, as a
 * start of theirs does.
 * A thread list carries no nonces, so a thread whose outcome was unknown and
 * that only a catch-up finds waits as anyone's does; sent again, it lists.
 *
 * What a page says is unread isn't kept here: it goes to `on_page`, which the
 * list's page gives the root's `CordForumReadState`.
 *
 * `fetch`, `receive`, and the `set_*` methods read nothing trackably, so a
 * component may call them from an `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	CORD_FORUM_THREAD_LIST_LIMIT_MAX,
	type CordForumEventParams,
	type CordForumPostJson,
	type CordForumThreadChangeListOutput,
	type CordForumThreadJson,
	type CordForumThreadListInput,
	type CordForumThreadListOutput,
	type CordForumThreadOrder,
	type CordHoldJson
} from '../cord_action_specs.ts';
import { is_cord_space_gone, to_cord_forum_send_failure } from './cord_errors.ts';
import { CordCatchUp, type CordCatchUpTimers } from './cord_catch_up.svelte.ts';
import {
	CordForumNonces,
	to_cord_forum_post_body,
	to_cord_forum_thread_title
} from './cord_forum_sends.ts';
import {
	compare_cord_forum_threads,
	is_cord_forum_thread_live,
	to_cord_forum_threads_changed,
	to_cord_forum_threads_in_order,
	to_newer_cord_forum_thread,
	type CordForumThreadPlace
} from './cord_forum_thread_list.ts';
import type { CordTextFailure, CordTextRefusal } from './cord_text_draft.svelte.ts';

/**
 * How a thread's start settled: the thread, `null` when it waits for
 * approval, or a failure with words.
 */
export type CordForumStartSettled = Result<{ thread: CordForumThreadJson | null }, CordTextFailure>;

/**
 * What `start_thread` answers at once: refused with words, or taken, with
 * how it will settle. Assignable to `CordTextSent`, for a `CordTextDraft`.
 */
export type CordForumStartSent = Result<
	{ settled: Promise<CordForumStartSettled>; keep: true },
	CordTextRefusal
>;

/** What `CordForumThreadsState` needs. */
export interface CordForumThreadsStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
	/** The cord of the space. */
	cord_id: Uuid;
	/** The forum space whose threads these are. */
	space_id: Uuid;
	/** Mints a nonce; `crypto.randomUUID` by default. */
	create_nonce?: () => string;
	/**
	 * The signed-in actor, whose threads alone are this tab's by their nonce.
	 * `null` while unknown; then no push is.
	 */
	get_self_actor_id?: () => Uuid | null;
	/**
	 * Called once when a read finds the space isn't there for the reader
	 * anymore, so the page can load the cord's spaces again; omitted, nothing
	 * is told.
	 */
	on_space_gone?: () => void;
	/** Called with each page read, a catch-up's among them, for what's unread in its threads. */
	on_page?: (page: CordForumThreadListOutput | CordForumThreadChangeListOutput) => void;
	/** Called with the hold a start was answered with as it waits for approval; omitted, nothing is told. */
	on_held?: (hold: CordHoldJson) => void;
	/**
	 * Whether an opening post of the signed-in actor's is one of theirs
	 * approved after waiting (`CordHoldsState.held_create`), whose thread
	 * lists at once as this tab's own does; omitted, none is.
	 */
	is_held_create?: (post: CordForumPostJson) => boolean;
	/** What a failed catch-up's retry waits on; the global timers by default. */
	timers?: CordCatchUpTimers;
}

/** The key `start_thread` holds its nonce under. */
const THREAD_NONCE_KEY = 'thread';

/** An open forum space's threads, and starting one. See the module doc. */
export class CordForumThreadsState {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #get_self_actor_id: () => Uuid | null;
	readonly #on_space_gone: (() => void) | null;
	readonly #on_page:
		((page: CordForumThreadListOutput | CordForumThreadChangeListOutput) => void) | null;
	readonly #on_held: ((hold: CordHoldJson) => void) | null;
	readonly #is_held_create: (post: CordForumPostJson) => boolean;
	readonly #nonces: CordForumNonces;
	readonly #catch_up: CordCatchUp;

	/** The first page's load. */
	readonly list: AsyncSlot = new AsyncSlot();
	/** A later page's load. */
	readonly more: AsyncSlot = new AsyncSlot();
	/** A read of the threads that changed since the list loaded; a failure stays until one succeeds. */
	readonly catching_up: AsyncSlot;

	readonly cord_id: Uuid;
	readonly space_id: Uuid;
	/** The order the threads are listed in. */
	order: CordForumThreadOrder = $state.raw('activity');
	/** Whether the first page, in the order, has loaded. */
	loaded = $state.raw(false);
	/** Whether more threads lie past the last page loaded. */
	has_more = $state.raw(false);

	/** The newest copy of every thread known, shown or not, the ones gone among them, by id. */
	#known: ReadonlyMap<Uuid, CordForumThreadJson> = $state.raw(new Map());
	/** The ids shown, in the order shown. */
	#shown: ReadonlyArray<Uuid> = $state.raw([]);
	/** The last thread's place as the last page answered it: where the next page reads from. */
	#cursor: CordForumThreadPlace | null = $state.raw(null);

	/** The threads shown, in the order shown, each in its newest copy. */
	readonly threads: ReadonlyArray<CordForumThreadJson> = $derived(
		this.#shown.flatMap((id) => {
			const thread = this.#known.get(id);
			return thread && is_cord_forum_thread_live(thread) ? thread : [];
		})
	);
	/** The ids the list would hold in order, what's waiting among them. */
	readonly #ordered: ReadonlyArray<Uuid> = $derived(
		to_cord_forum_threads_in_order(
			this.#known,
			this.#shown,
			this.has_more ? this.#cursor : null,
			this.order
		)
	);
	/** The threads `apply_order` would add or move, in the order it would give. */
	readonly changed: ReadonlyArray<Uuid> = $derived(
		this.loaded ? to_cord_forum_threads_changed(this.#shown, this.#ordered) : []
	);

	/**
	 * The newest activity there was as the first page was read: a thread
	 * whose `seq` is past it was started since (the module doc).
	 */
	#started_through = $state.raw(0);
	/** The `activity_seq` each thread shown had as it was put where it stands, by id. */
	#placed: ReadonlyMap<Uuid, number> = $state.raw(new Map());
	/** The ones of `changed` with something new to the reader; the rest only move (the module doc). */
	readonly changed_active: ReadonlySet<Uuid> = $derived(
		new Set(
			this.changed.filter((id) => {
				const thread = this.#known.get(id);
				if (!thread) return false;
				return thread.activity_seq > (this.#placed.get(id) ?? this.#started_through);
			})
		)
	);
	/** The ones of `changed` that are brand new to the reader (the module doc). */
	readonly changed_new: ReadonlySet<Uuid> = $derived(
		new Set(
			this.changed.filter(
				(id) => !this.#shown.includes(id) && (this.#known.get(id)?.seq ?? 0) > this.#started_through
			)
		)
	);

	/** Who started the threads known, the waiting ones included, `null` for a purged account. */
	readonly author_ids: ReadonlySet<Uuid | null> = $derived(
		new Set([...this.#known.values()].map((t) => t.author_id))
	);

	/**
	 * The change number the state has read through: the first page's, then
	 * each whole catch-up's. Only a read moves it, never a push, which can
	 * arrive with an earlier one missed.
	 */
	#last_change = 0;
	/** The copies pushed while the first page is on its way, which it may predate. */
	#pushed_since_fetch: Array<CordForumThreadJson> = [];
	/** This tab's starts, by nonce, each with what settles it. */
	readonly #starts: Map<string, (settled: CordForumStartSettled) => void> = new Map();
	/** A read found the space isn't there for the reader, and said so. */
	#space_gone = false;
	/** The page closed: nothing that comes after changes anything. */
	#disposed = false;

	constructor(options: CordForumThreadsStateOptions) {
		this.#api = options.api;
		this.cord_id = options.cord_id;
		this.space_id = options.space_id;
		this.#get_self_actor_id = options.get_self_actor_id ?? (() => null);
		this.#on_space_gone = options.on_space_gone ?? null;
		this.#on_page = options.on_page ?? null;
		this.#on_held = options.on_held ?? null;
		this.#is_held_create = options.is_held_create ?? (() => false);
		this.#nonces = new CordForumNonces(options.create_nonce);
		this.#catch_up = new CordCatchUp({
			read: (signal) => this.#read_changes(signal),
			is_ready: () => this.loaded && !this.#disposed,
			stops: is_cord_space_gone,
			on_stopped: (error) => this.#check_gone(error),
			timers: options.timers
		});
		this.catching_up = this.#catch_up.slot;
	}

	/** Load the first page of the threads in `order`, forgetting what another order loaded. */
	async fetch(order: CordForumThreadOrder): Promise<void> {
		const { cord_id, space_id } = this;
		// the subscription this page is read under: one read after it covers it
		const since = untrack(() => {
			if (this.order !== order) this.#forget();
			this.order = order;
			// a later page read against the page this replaces would follow the wrong cursor
			this.more.reset();
			this.#pushed_since_fetch = [];
			return this.#catch_up.since;
		});
		await this.list.run(async (signal) => {
			const page = await this.#api.cord_forum_thread_list({ cord_id, space_id, order }, { signal });
			if (signal.aborted) return;
			const started_through = await this.#read_started_through(order, page, signal);
			if (signal.aborted) return;
			this.#on_page?.(page);
			const before = this.#known;
			// what it holds, less anything it has dropped since it was last read
			this.#known = to_gone(before);
			this.#learn(page.threads);
			this.#learn(this.#pushed_since_fetch);
			this.#learn(page.threads.flatMap((t) => before.get(t.id) ?? []));
			this.#pushed_since_fetch = [];
			this.#end_at(page.threads, page.has_more);
			this.#shown = [];
			this.#placed = new Map();
			this.#show(
				to_cord_forum_threads_in_order(
					this.#known,
					page.threads.map((t) => t.id),
					page.has_more ? this.#cursor : null,
					order
				)
			);
			this.#started_through = started_through;
			this.#last_change = page.last_change;
			this.#space_gone = false;
			this.loaded = true;
			this.#catch_up.covered(since);
		});
		this.#check_gone(this.list.error_data);
	}

	/** Load the page after the last one, unless one is loading or there's none. */
	async load_more(): Promise<void> {
		const { cord_id, space_id, order } = this;
		if (!this.loaded || !this.has_more || this.more.loading) return;
		const cursor = this.#cursor;
		if (!cursor) return;
		const input: CordForumThreadListInput =
			order === 'activity'
				? { cord_id, space_id, order, ...to_activity_cursor(cursor) }
				: { cord_id, space_id, order, before_seq: cursor.seq };
		await this.more.run(async (signal) => {
			const page = await this.#api.cord_forum_thread_list(input, { signal });
			if (signal.aborted) return;
			this.#on_page?.(page);
			this.#learn(page.threads);
			this.#end_at(page.threads, page.has_more);
			this.#show([...new Set([...this.#shown, ...page.threads.map((t) => t.id)])]);
		});
		this.#check_gone(this.more.error_data);
	}

	/**
	 * Take a pushed change (`cord_forum_event`), for its thread as it then
	 * stood. One for another space is dropped. Untracked.
	 */
	receive(params: CordForumEventParams): void {
		untrack(() => {
			const { thread, post } = params;
			if (this.#disposed) return;
			if (this.cord_id !== params.cord_id || this.space_id !== params.space_id) return;
			if (thread.space_id !== params.space_id) return;
			this.#learn([thread]);
			if (this.list.loading) this.#pushed_since_fetch.push(thread);
			if (!post) return;
			const self = this.#get_self_actor_id();
			if (post.parent_id !== null || self === null || post.author_id !== self) return;
			const settle = this.#starts.get(post.nonce);
			if (!settle) {
				// one of theirs approved after waiting lists at once, as their own start does
				if (this.#is_held_create(post)) this.#list_started(thread);
				return;
			}
			this.#list_started(thread);
			settle({ ok: true, thread });
		});
	}

	/**
	 * Put the list in order, what's waiting taking its place.
	 *
	 * @returns the threads it added or moved, in the list's order
	 */
	apply_order(): ReadonlyArray<Uuid> {
		return untrack(() => {
			const { changed } = this;
			if (changed.length) this.#show(this.#ordered, changed);
			return changed;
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
	 * Read the threads that changed since the change number read through,
	 * taking each as `receive` takes a push (the module doc). Does nothing
	 * before the list has loaded.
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
	 * Start a thread with `title` and its opening post `body`, as written in
	 * the form (the module doc).
	 */
	start_thread(title: string, body: string): CordForumStartSent {
		const checked_title = to_cord_forum_thread_title(title);
		if (!checked_title.ok) return checked_title;
		const checked_body = to_cord_forum_post_body(body);
		if (!checked_body.ok) return checked_body;
		// a title holds no line break, so this joins the two unambiguously
		const nonce = this.#nonces.take(THREAD_NONCE_KEY, `${title}\n${body}`);
		const settled = new Promise<CordForumStartSettled>((resolve) => {
			// its push settles it too, when that comes first
			this.#starts.set(nonce, (outcome) => {
				this.#starts.delete(nonce);
				this.#nonces.landed(nonce);
				resolve(outcome);
			});
			this.#api
				.cord_forum_thread_create({
					cord_id: this.cord_id,
					space_id: this.space_id,
					title: checked_title.title,
					body: checked_body.body,
					nonce
				})
				.then(
					(sent) => {
						// one waiting for approval lists nowhere until it's approved
						const thread = sent.outcome === 'written' ? sent.thread : null;
						if (!this.#disposed) {
							if (thread) {
								this.#learn([thread]);
								if (this.list.loading) this.#pushed_since_fetch.push(thread);
								this.#list_started(thread);
							}
							if (sent.outcome === 'waiting') this.#on_held?.(sent.hold);
							this.#starts.delete(nonce);
							this.#nonces.landed(nonce);
						}
						resolve({ ok: true, thread });
					},
					(error: unknown) => {
						this.#check_gone(error);
						// sent again unchanged, it finds the thread if it was written, so
						// a push that comes later only lists it
						if (this.#starts.has(nonce)) this.#starts.set(nonce, () => this.#starts.delete(nonce));
						resolve({ ok: false, ...to_cord_forum_send_failure(error) });
					}
				);
		});
		return { ok: true, settled, keep: true };
	}

	/** Abort what's loading, stop the timers, and take nothing more: the page closed. */
	dispose(): void {
		this.#disposed = true;
		this.list.reset();
		this.more.reset();
		this.#catch_up.reset();
	}

	/**
	 * Forget what the order before loaded; what's being started, what was read
	 * through, and the threads gone stay.
	 */
	#forget(): void {
		this.list.reset();
		this.more.reset();
		this.#catch_up.reset();
		this.#known = to_gone(this.#known);
		this.#shown = [];
		this.#placed = new Map();
		this.#cursor = null;
		this.#started_through = 0;
		this.#pushed_since_fetch = [];
		this.has_more = false;
		this.loaded = false;
	}

	/** Keep the newer copy of each thread, moving nothing. */
	#learn(threads: ReadonlyArray<CordForumThreadJson>): void {
		if (!threads.length) return;
		const known = new Map(this.#known);
		for (const thread of threads) {
			known.set(thread.id, to_newer_cord_forum_thread(known.get(thread.id), thread));
		}
		this.#known = known;
	}

	/** The list now ends where `page` does. */
	#end_at(page: ReadonlyArray<CordForumThreadJson>, has_more: boolean): void {
		const last = page.at(-1);
		if (last) this.#cursor = last;
		this.has_more = has_more;
	}

	/**
	 * Show `ids`, in that order: each not shown before, and each of `moved`,
	 * taken as put where it stands at its activity now.
	 */
	#show(ids: ReadonlyArray<Uuid>, moved: ReadonlyArray<Uuid> = []): void {
		const placed = new Map(this.#placed);
		const before = new Set(this.#shown);
		for (const id of [...ids.filter((id) => !before.has(id)), ...moved]) {
			const thread = this.#known.get(id);
			if (thread) placed.set(id, thread.activity_seq);
		}
		this.#shown = ids;
		this.#placed = placed;
	}

	/**
	 * The newest activity there was as `page`, a first page, was read: its
	 * own newest, unless it's an activity order's first page of only pinned
	 * threads with more past it, when the most active unpinned thread, read
	 * now, may be newer (the module doc).
	 */
	async #read_started_through(
		order: CordForumThreadOrder,
		page: CordForumThreadListOutput,
		signal: AbortSignal
	): Promise<number> {
		const newest = Math.max(0, ...page.threads.map((t) => t.activity_seq));
		if (order !== 'activity' || !page.has_more || page.threads.some((t) => !t.pinned)) {
			return newest;
		}
		const { cord_id, space_id } = this;
		// past every pinned thread: the unpinned ones, the most active first
		const below = await this.#api.cord_forum_thread_list(
			{ cord_id, space_id, order, before_pinned: true, before_activity_seq: 0, limit: 1 },
			{ signal }
		);
		return Math.max(newest, ...below.threads.map((t) => t.activity_seq));
	}

	/** Read every thread that changed since the change number read through, as pushes are taken. */
	async #read_changes(signal: AbortSignal): Promise<void> {
		const { cord_id, space_id } = this;
		let after_changed_seq = this.#last_change;
		for (;;) {
			const page = await this.#api.cord_forum_thread_change_list(
				{ cord_id, space_id, after_changed_seq, limit: CORD_FORUM_THREAD_LIST_LIMIT_MAX },
				{ signal }
			);
			if (signal.aborted) return;
			this.#on_page?.(page);
			this.#learn(page.threads);
			const last = page.threads.at(-1);
			// a page that went no further would be read for good
			if (!page.has_more || !last || last.changed_seq <= after_changed_seq) {
				this.#last_change = Math.max(this.#last_change, page.last_change);
				return;
			}
			after_changed_seq = last.changed_seq;
		}
	}

	/** List a thread this tab started where it goes, when it isn't shown yet. */
	#list_started(thread: CordForumThreadJson): void {
		const shown = this.#shown;
		// before the first page, it takes its place with it
		if (!this.loaded || shown.includes(thread.id)) return;
		// ahead of the first row it sorts before: the head, after the pinned ones
		// and any row with newer activity still
		const before = shown.findIndex((id) => {
			const row = this.#known.get(id);
			return !!row && compare_cord_forum_threads(this.order, thread, row) < 0;
		});
		const index = before === -1 ? shown.length : before;
		this.#show([...shown.slice(0, index), thread.id, ...shown.slice(index)]);
	}

	/** End the catching up and say once that the space isn't there for the reader, when `error` says so. */
	#check_gone(error: unknown): void {
		if (this.#disposed || !is_cord_space_gone(error)) return;
		this.#catch_up.stop();
		if (this.#space_gone) return;
		this.#space_gone = true;
		this.#on_space_gone?.();
	}
}

/** The ones of `known` gone, kept so that a late copy from before doesn't bring one back. */
const to_gone = (known: ReadonlyMap<Uuid, CordForumThreadJson>): Map<Uuid, CordForumThreadJson> =>
	new Map([...known].filter(([, thread]) => !is_cord_forum_thread_live(thread)));

/** The activity order's cursor past the thread at `place`. */
const to_activity_cursor = (
	place: CordForumThreadPlace
): { before_pinned: boolean; before_activity_seq: number } => ({
	before_pinned: place.pinned,
	before_activity_seq: place.activity_seq
});
