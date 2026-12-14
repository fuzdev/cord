/**
 * The signed-in account's place in each chat space of the cords in the rail,
 * and what's left to read there: per space, the newest message's `seq`
 * (`last_seq`), the reader's marker (`read_seq`), and how many messages past
 * it someone else wrote (`unread`, at most `CORD_CHAT_UNREAD_COUNT_MAX`, so
 * a count at the cap means at least that many), and how many of those
 * mention the reader (`mentions`, under the same cap, never more than
 * `unread`). The rail shows the counts, marking a space that mentions you,
 * and an open chat space reads the marker as it opens, for its divider.
 *
 * One `CordChatReadState` lives in the root layout's context in a build that
 * mounts chat, beside `CordSubscriptionsState`, and follows three things on
 * its own: the cords the rail holds (`get_cord_ids`; a cord that leaves it is
 * forgotten), each cord's subscription on the socket's current connection
 * (`get_subscribed`, the subscriptions' tokens), and whether the page is
 * visible (`visibility`).
 *
 * **Loading.** A cord's counts (`cord_chat_unread_list`) load each time its
 * subscription is answered, on every connection, so a reconnect catches up
 * on what it missed while pushes couldn't reach it; and again for every cord
 * when the page comes back into view, since another tab or device may have
 * read meanwhile and no push says so. One load per cord runs at a time:
 * asked again while one runs, it loads once more after it. One that fails is
 * tried again on a backoff (`CordBackoff`), since nothing else would bring a
 * count missed at a reconnect; whatever a push or a mark asks for meanwhile
 * waits for that try, while a new subscription, the page coming back into
 * view, and a space opening load at once. A refusal saying the reader is out
 * of the cord ends it.
 *
 * **Pushes.** Every `cord_chat_event` comes here (`receive_chat_event`,
 * which `CordSubscriptionsState` calls before routing it to an open space),
 * whether or not anyone has its space open. A message the last load didn't
 * cover, past the marker, and not pushed before moves `last_seq` up to it,
 * and one someone else wrote and nobody deleted counts one more unread, up
 * to the cap, and one more mention when its `mentions` name the reader's
 * actor; the reader's own counts nothing, as the server counts. Pushes
 * race by a commit's few milliseconds, so they can arrive out of order:
 * what's counted is each `seq` once, not only those past `last_seq`. A
 * load's answer can be older than a push that came while it was on its way,
 * so the pushes that come meanwhile are kept and applied again over the
 * answer. A push for a chat space the cord's counts don't hold (one made
 * since they loaded) loads them again, once more after a load on its way.
 * An edit or a delete is pushed as its message again, the same `seq`, so it
 * counts nothing new; a delete of a message counted unread (someone else's,
 * past the marker, and counted by the last load or a push) loads the cord's
 * counts again rather than guessing whether it was counted, since a delete
 * is rare and loads coalesce. An edit can add or drop a mention of the
 * reader, so an edit of someone else's message past the marker, already
 * counted, loads them again too, when either its old copy might have
 * mentioned the reader (the space counts a mention) or the new one does.
 *
 * **Marking read.** An open chat space says how far its reader has seen
 * (`mark_read`); the state sends `cord_chat_read_set` only past the marker
 * it holds, one at a time per space, the furthest asked winning once the
 * one on its way answers. The answer moves the marker; once it reaches
 * `last_seq` nothing is left unread or mentioning the reader, and short of
 * it the cord's counts load
 * again rather than guessing which messages in between were someone else's,
 * unless a mark already asked reaches `last_seq` and will answer for it. A
 * failed mark is logged at debug, and dropped unless a further one was asked
 * meanwhile, which is sent; the open space asks again on its next message,
 * scroll into view, or return to the page.
 *
 * **Spaces changing.** A `cord_spaces_changed` push loads the cord's counts
 * again (`reload`), so a chat space closed to the reader leaves them and one
 * opened to them, or made, joins.
 *
 * Every method reads nothing trackably but `sync`, which the state's own
 * effect calls, so a component may call them from an `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	CORD_CHAT_UNREAD_COUNT_MAX,
	type CordChatEventParams,
	type CordChatUnreadListOutput
} from '../cord_action_specs.ts';
import { CordBackoff, type CordCatchUpTimers } from './cord_catch_up.svelte.ts';
import { is_cord_space_gone } from './cord_errors.ts';
import type { CordVisibility } from './cord_page_visibility.svelte.ts';

/** The reader's place in one chat space, and what's left to read there. */
export interface CordChatReadSpace {
	cord_id: Uuid;
	space_id: Uuid;
	/** The newest message's `seq` known here, `0` before the first. */
	last_seq: number;
	/** The reader's marker: the `seq` read through, `0` with none. */
	read_seq: number;
	/** Messages past the marker someone else wrote, at most `CORD_CHAT_UNREAD_COUNT_MAX`. */
	unread: number;
	/** Those of them that mention the reader, at most `unread`. */
	mentions: number;
}

export interface CordChatReadStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
	/** The cords to count: the rail's. Read in the state's effect, so reactive. */
	get_cord_ids: () => ReadonlyArray<Uuid>;
	/** Each cord's subscription token (`CordSubscriptionsState.subscribed`). Reactive. */
	get_subscribed: () => ReadonlyMap<Uuid, number>;
	/** Whether the page is visible; coming back into view reloads every cord's counts. */
	visibility: CordVisibility;
	/** The signed-in actor, whose own messages count nothing; `null` while unknown. */
	get_self_actor_id: () => Uuid | null;
	/** Where a failed load or mark goes; `null` or omitted, nowhere. */
	log?: Logger | null;
	/** What a failed load's retry waits on; the global timers by default. */
	timers?: CordCatchUpTimers;
}

/** A cord the state counts: its loads, and the pushes heard while one is on its way. */
interface CordChatReadCord {
	/** The subscription token the last load was for, `null` before one. */
	token: number | null;
	loading: boolean;
	/** Asked to load while one was on its way: load once more after it. */
	again: boolean;
	/** The pushes heard since the load on its way was sent, applied again over its answer. */
	heard: Array<CordChatEventParams>;
	/** What a failed load waits out before it's tried again. */
	backoff: CordBackoff;
}

/** What a space has counted: through the last load's `last_seq`, then each push's `seq`. */
interface CordChatReadCounted {
	loaded_seq: number;
	seqs: Set<number>;
}

/** A space's marks: the one on its way, and the furthest asked. */
interface CordChatReadMarks {
	in_flight: boolean;
	wanted: number;
	/** An answer short of the newest skipped its reload for the mark queued after it. */
	reload_skipped: boolean;
}

/** What each chat space of the rail's cords has left to read. See the module doc. */
export class CordChatReadState {
	/** Every chat space counted, by its id. */
	spaces: ReadonlyMap<Uuid, CordChatReadSpace> = $state.raw(new Map());

	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #get_cord_ids: () => ReadonlyArray<Uuid>;
	readonly #get_subscribed: () => ReadonlyMap<Uuid, number>;
	readonly #visibility: CordVisibility;
	readonly #get_self_actor_id: () => Uuid | null;
	readonly #log: Logger | null;
	readonly #timers: CordCatchUpTimers | undefined;

	readonly #cords: Map<Uuid, CordChatReadCord> = new Map();
	readonly #marks: Map<Uuid, CordChatReadMarks> = new Map();
	readonly #counted: Map<Uuid, CordChatReadCounted> = new Map();
	#visible = false;
	/** Bumped on each reset, so an answer for an earlier account is dropped. */
	#epoch = 0;

	constructor(options: CordChatReadStateOptions) {
		this.#api = options.api;
		this.#get_cord_ids = options.get_cord_ids;
		this.#get_subscribed = options.get_subscribed;
		this.#visibility = options.visibility;
		this.#get_self_actor_id = options.get_self_actor_id;
		this.#log = options.log ?? null;
		this.#timers = options.timers;
		// on the server the compiler makes this a no-op, and the root
		// layout's state lives as long as the page
		$effect.root(() => {
			$effect(() => this.sync());
		});
	}

	/** The reader's place in `space_id`, or `undefined` while its cord's counts haven't loaded. */
	get(space_id: Uuid): CordChatReadSpace | undefined {
		return this.spaces.get(space_id);
	}

	/** The reader's marker in `space_id`, or `null` while it isn't known. */
	read_seq(space_id: Uuid): number | null {
		return this.spaces.get(space_id)?.read_seq ?? null;
	}

	/** How many messages in `space_id` are left to read, `0` while unknown. */
	unread(space_id: Uuid): number {
		return this.spaces.get(space_id)?.unread ?? 0;
	}

	/** How many left to read in `space_id` mention the reader; `0` unknown. */
	mentions(space_id: Uuid): number {
		return this.spaces.get(space_id)?.mentions ?? 0;
	}

	/** Whether anything left to read in `cord_id` mentions the reader. */
	cord_has_mention(cord_id: Uuid): boolean {
		for (const space of this.spaces.values()) {
			if (space.cord_id === cord_id && space.mentions > 0) return true;
		}
		return false;
	}

	/** Whether any chat space of `cord_id` has something left to read. */
	cord_has_unread(cord_id: Uuid): boolean {
		for (const space of this.spaces.values()) {
			if (space.cord_id === cord_id && space.unread > 0) return true;
		}
		return false;
	}

	/**
	 * Read the rail's cords, their subscriptions, and the page's visibility,
	 * the only reads tracked, and load whatever counts they call for. The
	 * state's own effect calls it on every change; tests call it themselves.
	 */
	sync(): void {
		const cord_ids = this.#get_cord_ids();
		const subscribed = this.#get_subscribed();
		const visible = this.#visibility.visible;
		untrack(() => {
			const wanted = new Set(cord_ids);
			const dropped = [...this.#cords.keys()].filter((id) => !wanted.has(id));
			for (const cord_id of dropped) {
				this.#cords.get(cord_id)?.backoff.cancel();
				this.#cords.delete(cord_id);
			}
			if (dropped.length) {
				const gone = new Set(dropped);
				for (const [space_id, space] of this.spaces) {
					if (gone.has(space.cord_id)) {
						this.#counted.delete(space_id);
						this.#marks.delete(space_id);
					}
				}
				this.spaces = new Map([...this.spaces].filter(([, s]) => !gone.has(s.cord_id)));
			}
			const shown = visible && !this.#visible;
			this.#visible = visible;
			for (const cord_id of wanted) {
				const cord = this.#cord(cord_id);
				const token = subscribed.get(cord_id) ?? null;
				if (token !== null && token !== cord.token) {
					cord.token = token;
					this.#load(cord_id, true);
				} else if (shown && cord.token !== null) {
					// another tab or device may have read while this one was hidden
					this.#load(cord_id, true);
				}
			}
		});
	}

	/** Forget every count, as on an account change, and load afresh. Untracked. */
	reset(): void {
		untrack(() => {
			this.#epoch++;
			for (const cord of this.#cords.values()) cord.backoff.cancel();
			this.#cords.clear();
			this.#marks.clear();
			this.#counted.clear();
			this.spaces = new Map();
			this.sync();
		});
	}

	/**
	 * Load `cord_id`'s counts if they don't hold `space_id`, as for a chat
	 * space opened that was made since they loaded; once more after a load
	 * on its way, which may predate the space. Untracked.
	 */
	ensure_space(cord_id: Uuid, space_id: Uuid): void {
		untrack(() => {
			if (!this.#cords.has(cord_id) || this.spaces.has(space_id)) return;
			this.#load(cord_id, true);
		});
	}

	/**
	 * Load `cord_id`'s counts again, once more after a load on its way, as
	 * when its spaces or who sees them changed (`cord_spaces_changed`): a
	 * space closed to the reader leaves the counts, and one opened to them
	 * joins. A cord the state doesn't count is left alone. Untracked.
	 */
	reload(cord_id: Uuid): void {
		untrack(() => this.#load(cord_id));
	}

	/** Count a pushed chat message (the module doc). Untracked. */
	receive_chat_event(params: CordChatEventParams): void {
		untrack(() => {
			const cord = this.#cords.get(params.cord_id);
			if (!cord) return;
			if (cord.loading) cord.heard.push(params);
			const recount = this.#deletes_unread(params) || this.#edits_mentions(params);
			const spaces = new Map(this.spaces);
			const before = spaces.get(params.space_id);
			const known = this.#count(spaces, params);
			if (known) {
				// a message already counted changes nothing, so nothing rerenders
				if (spaces.get(params.space_id) !== before) this.spaces = spaces;
				if (recount) this.#load(params.cord_id);
			} else {
				// a load on its way may predate the space, so this queues another
				this.#load(params.cord_id);
			}
		});
	}

	/**
	 * Mark `space_id` read through `seq`, if that's past the marker held:
	 * sent one at a time per space, the furthest asked winning. Untracked.
	 */
	mark_read(cord_id: Uuid, space_id: Uuid, seq: number): void {
		untrack(() => {
			const space = this.spaces.get(space_id);
			// a space the counts don't hold has no marker to move
			if (!space || seq <= space.read_seq) return;
			let marks = this.#marks.get(space_id);
			if (!marks)
				this.#marks.set(space_id, (marks = { in_flight: false, wanted: 0, reload_skipped: false }));
			marks.wanted = Math.max(marks.wanted, seq);
			if (!marks.in_flight) void this.#send_marks(cord_id, space_id, marks);
		});
	}

	async #send_marks(cord_id: Uuid, space_id: Uuid, marks: CordChatReadMarks): Promise<void> {
		const epoch = this.#epoch;
		marks.in_flight = true;
		try {
			for (;;) {
				// a space the counts no longer hold (its cord left the rail, or a
				// reset) has no marker to move, so nothing more is sent for it
				const space = this.spaces.get(space_id);
				if (!space || marks.wanted <= space.read_seq) break;
				const seq = marks.wanted;
				let read_seq: number;
				try {
					({ read_seq } = await this.#api.cord_chat_read_set({ cord_id, space_id, seq }));
				} catch (error) {
					// quiet: the space asks again as its reader sees more
					this.#log?.debug('[cord_chat_read] marking read failed:', error);
					if (epoch !== this.#epoch) return;
					// an earlier answer skipped its reload for this mark, which won't come
					if (marks.reload_skipped) {
						marks.reload_skipped = false;
						this.#load(cord_id);
					}
					// a further mark asked meanwhile is still wanted
					if (marks.wanted <= seq) {
						marks.wanted = 0;
						return;
					}
					continue;
				}
				if (epoch !== this.#epoch) return;
				this.#acknowledge(cord_id, space_id, read_seq, marks);
				// the server stops at the newest it has; asking the same again would
				// only repeat, but a further mark asked meanwhile goes
				if (read_seq < seq && marks.wanted <= seq) {
					marks.wanted = 0;
					return;
				}
			}
		} finally {
			marks.in_flight = false;
		}
	}

	/** Take a mark's answer: the marker moves, and the count follows. */
	#acknowledge(cord_id: Uuid, space_id: Uuid, read_seq: number, marks: CordChatReadMarks): void {
		const space = this.spaces.get(space_id);
		const cord = this.#cords.get(cord_id);
		if (space && read_seq > space.read_seq) {
			const done = read_seq >= space.last_seq;
			const spaces = new Map(this.spaces);
			spaces.set(space_id, {
				...space,
				read_seq,
				unread: done ? 0 : space.unread,
				mentions: done ? 0 : space.mentions
			});
			this.spaces = spaces;
			// short of the newest, which of the messages in between were someone
			// else's is the server's to count, unless a mark already asked reaches
			// the newest and will answer for it; a load on its way may predate the mark
			const queued = marks.wanted > read_seq && marks.wanted >= space.last_seq;
			marks.reload_skipped = !done && queued;
			if ((!done && !queued) || cord?.loading) this.#load(cord_id);
		} else if (!space && cord) {
			this.#load(cord_id);
		}
	}

	#cord(cord_id: Uuid): CordChatReadCord {
		let cord = this.#cords.get(cord_id);
		if (!cord) {
			cord = {
				token: null,
				loading: false,
				again: false,
				heard: [],
				backoff: new CordBackoff(this.#timers)
			};
			this.#cords.set(cord_id, cord);
		}
		return cord;
	}

	/**
	 * Load `cord_id`'s counts, or once more after the load on its way. While a
	 * failed load waits out its backoff, only `at_once` loads sooner.
	 */
	#load(cord_id: Uuid, at_once = false): void {
		const cord = this.#cords.get(cord_id);
		if (!cord) return;
		if (cord.loading) {
			cord.again = true;
			return;
		}
		if (cord.backoff.waiting && !at_once) return;
		cord.backoff.cancel();
		cord.loading = true;
		void (async () => {
			do {
				cord.again = false;
				cord.heard = [];
				const { token } = cord;
				let output: CordChatUnreadListOutput;
				try {
					output = await this.#api.cord_chat_unread_list({ cord_id });
				} catch (error) {
					// a reset or the rail has let the cord go
					if (this.#cords.get(cord_id) !== cord) return;
					this.#log?.warn('[cord_chat_read] loading counts failed:', error);
					// a connection since the failed one loads now
					if (cord.token !== token) {
						cord.again = true;
						continue;
					}
					if (!is_cord_space_gone(error)) {
						cord.backoff.wait(() => this.#load(cord_id));
					}
					break;
				}
				if (this.#cords.get(cord_id) !== cord) return;
				cord.backoff.reset();
				this.#apply(cord_id, output, cord.heard);
				// an edit or a delete of a message only this answer counts
				if (cord.heard.some((p) => p.message.revision > 0)) cord.again = true;
			} while (cord.again);
			cord.loading = false;
			cord.heard = [];
		})();
	}

	/**
	 * Replace `cord_id`'s counts with a load's answer, keeping a marker this
	 * tab moved past it, then apply the pushes heard while it was on its way.
	 */
	#apply(
		cord_id: Uuid,
		output: CordChatUnreadListOutput,
		heard: ReadonlyArray<CordChatEventParams>
	): void {
		const spaces = new Map([...this.spaces].filter(([, s]) => s.cord_id !== cord_id));
		for (const [space_id, space] of this.spaces) {
			if (space.cord_id === cord_id) this.#counted.delete(space_id);
		}
		for (const { space_id, last_seq, read_seq, unread, mentions } of output.spaces) {
			this.#counted.set(space_id, { loaded_seq: last_seq, seqs: new Set() });
			const marker = Math.max(read_seq, this.spaces.get(space_id)?.read_seq ?? 0);
			spaces.set(space_id, {
				cord_id,
				space_id,
				last_seq,
				read_seq: marker,
				unread: marker >= last_seq ? 0 : unread,
				mentions: marker >= last_seq ? 0 : mentions
			});
		}
		for (const params of heard) this.#count(spaces, params);
		this.spaces = spaces;
	}

	/**
	 * Whether a pushed message is the delete of one counted unread: someone
	 * else's, past the marker, and counted by the last load or by a push.
	 */
	#deletes_unread(params: CordChatEventParams): boolean {
		const { message } = params;
		if (message.deleted_at === null) return false;
		const space = this.spaces.get(params.space_id);
		if (!space || space.cord_id !== params.cord_id || space.unread === 0) return false;
		if (message.seq <= space.read_seq) return false;
		const self = this.#get_self_actor_id();
		if (self !== null && message.author_id === self) return false;
		const counted = this.#counted.get(params.space_id);
		return !!counted && (message.seq <= counted.loaded_seq || counted.seqs.has(message.seq));
	}

	/**
	 * Whether a pushed message is an edit that may change what mentions the
	 * reader: someone else's, standing, past the marker, counted by the last
	 * load or by a push, and either mentioning the reader now or in a space
	 * that counts a mention, which its earlier copy may have been.
	 */
	#edits_mentions(params: CordChatEventParams): boolean {
		const { message } = params;
		if (message.revision === 0 || message.deleted_at !== null) return false;
		const space = this.spaces.get(params.space_id);
		if (!space || space.cord_id !== params.cord_id || message.seq <= space.read_seq) return false;
		const self = this.#get_self_actor_id();
		if (self === null || message.author_id === self) return false;
		if (space.mentions === 0 && !message.mentions.includes(self)) return false;
		const counted = this.#counted.get(params.space_id);
		return !!counted && (message.seq <= counted.loaded_seq || counted.seqs.has(message.seq));
	}

	/**
	 * Count one pushed message into `spaces`.
	 *
	 * @mutates spaces - the message's space, when it's new there
	 * @returns whether `spaces` holds its space
	 */
	#count(spaces: Map<Uuid, CordChatReadSpace>, params: CordChatEventParams): boolean {
		const space = spaces.get(params.space_id);
		if (!space || space.cord_id !== params.cord_id) return false;
		const { message } = params;
		const { seq } = message;
		let counted = this.#counted.get(params.space_id);
		if (!counted) {
			this.#counted.set(params.space_id, (counted = { loaded_seq: 0, seqs: new Set() }));
		}
		if (seq <= Math.max(counted.loaded_seq, space.read_seq) || counted.seqs.has(seq)) return true;
		counted.seqs.add(seq);
		const self = this.#get_self_actor_id();
		const theirs = (self === null || message.author_id !== self) && message.deleted_at === null;
		const mentions_me = theirs && self !== null && message.mentions.includes(self);
		spaces.set(params.space_id, {
			...space,
			last_seq: Math.max(space.last_seq, seq),
			unread: theirs ? Math.min(space.unread + 1, CORD_CHAT_UNREAD_COUNT_MAX) : space.unread,
			mentions: mentions_me
				? Math.min(space.mentions + 1, CORD_CHAT_UNREAD_COUNT_MAX)
				: space.mentions
		});
		return true;
	}
}

/**
 * A count as the rail shows it: the number, or past the server's cap, which
 * counts no further, the cap less one with a `+`.
 */
export const format_cord_chat_unread = (unread: number): string =>
	unread > CORD_CHAT_UNREAD_COUNT_MAX - 1 ? `${CORD_CHAT_UNREAD_COUNT_MAX - 1}+` : String(unread);

/** Svelte context for the one `CordChatReadState`, which the root layout provides with chat. */
export const cord_chat_read_state_context = create_context<CordChatReadState>();
