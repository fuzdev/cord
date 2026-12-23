/**
 * The signed-in account's place in each chat space of the cords in the rail,
 * and what's left to read there (`CordChatReadSpace`). The rail shows the
 * counts, and an open chat space reads the marker as it opens, for its divider.
 * When a cord's counts load, and how a load that fails is tried again, is
 * `CordUnreadLoader`'s (`ui/cord_unread_loader.svelte.ts`).
 *
 * **Pushes.** Every `cord_chat_event` comes here (`receive_chat_event`),
 * whether or not anyone has its space open. A message past the marker that
 * someone else wrote and nobody deleted counts one more unread, and one more
 * mention when it mentions the reader. The reader's own counts nothing, as the
 * server counts. Pushes can arrive out of order, so what's counted is each `seq`
 * once, not only those past `last_seq`. A load's answer can be older than a push
 * that came while it was on its way, so those pushes are kept and applied again
 * over the answer. A push for a chat space the counts don't hold (one made since
 * they loaded) loads them again.
 *
 * An edit or a delete is pushed as its message again, the same `seq`, so it
 * counts nothing new. One that may change what's already counted loads the
 * cord's counts again rather than guessing (`#deletes_unread`,
 * `#edits_mentions`), since those are rare and loads coalesce.
 *
 * **Marking read.** The answer to a mark (`mark_read`) moves the marker. Once it
 * reaches `last_seq` nothing is left unread. Short of it, which messages in
 * between were someone else's isn't guessed: the cord's counts load again, or a
 * mark already asked that reaches `last_seq` settles it.
 *
 * The methods that answer from the counts (`get`, `unread`, and the like) are
 * reactive, and `sync` tracks what it follows. The rest read nothing trackably,
 * so a component may call them from an `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	CORD_CHAT_UNREAD_COUNT_MAX,
	type CordChatEventParams,
	type CordChatUnreadListOutput
} from '../cord_action_specs.ts';
import type { CordSpaceReadState, CordSpaceUnread } from './cord_space_read_states.ts';
import { CordUnreadLoader, type CordUnreadSources } from './cord_unread_loader.svelte.ts';

/** The reader's place in one chat space, and what's left to read there. */
export interface CordChatReadSpace {
	cord_id: Uuid;
	space_id: Uuid;
	/** The newest message's `seq` known here, `0` before the first. */
	last_seq: number;
	/** The reader's marker: the `seq` read through, `0` with none. */
	read_seq: number;
	/**
	 * Messages past the marker someone else wrote, at most
	 * `CORD_CHAT_UNREAD_COUNT_MAX`, so a count at the cap means at least that many.
	 */
	unread: number;
	/** Those of them that mention the reader, at most `unread`. */
	mentions: number;
}

export interface CordChatReadStateOptions extends CordUnreadSources {
	api: ThrowingApi<FrontendActionsApi>;
	/** The signed-in actor, whose own messages count nothing; `null` while unknown. */
	get_self_actor_id: () => Uuid | null;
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
export class CordChatReadState implements CordSpaceReadState {
	/** Every chat space counted, by its id. */
	spaces: ReadonlyMap<Uuid, CordChatReadSpace> = $state.raw(new Map());

	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #get_self_actor_id: () => Uuid | null;
	readonly #log: CordUnreadSources['log'];
	readonly #loader: CordUnreadLoader<CordChatUnreadListOutput, CordChatEventParams>;

	readonly #marks: Map<Uuid, CordChatReadMarks> = new Map();
	readonly #counted: Map<Uuid, CordChatReadCounted> = new Map();
	/** Bumped on each reset, so an answer for an earlier account is dropped. */
	#epoch = 0;

	constructor(options: CordChatReadStateOptions) {
		this.#api = options.api;
		this.#get_self_actor_id = options.get_self_actor_id;
		this.#log = options.log;
		this.#loader = new CordUnreadLoader({
			...options,
			name: 'cord_chat_read',
			load: (cord_id) => options.api.cord_chat_unread_list({ cord_id }),
			apply: (cord_id, output, heard) => this.#apply(cord_id, output, heard),
			on_dropped: (cord_ids) => this.#drop(cord_ids)
		});
		// on the server the compiler makes this a no-op, and the root
		// layout's state lives as long as the page
		$effect.root(() => {
			$effect(() => this.sync());
		});
	}

	/** The reader's place in `space_id`, or `undefined` while the counts don't hold it. */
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

	/** How many left to read in `space_id` mention the reader, `0` while unknown. */
	mentions(space_id: Uuid): number {
		return this.spaces.get(space_id)?.mentions ?? 0;
	}

	/** What the rail shows for `space_id`, or `null` for nothing left to read, or while unknown. */
	space_unread(space_id: Uuid): CordSpaceUnread | null {
		const space = this.spaces.get(space_id);
		if (!space?.unread) return null;
		const count = format_cord_chat_unread(space.unread);
		const mentions = space.mentions > 0;
		return {
			count,
			mentions,
			words:
				`${count} unread` +
				(mentions ? `, ${format_cord_chat_unread(space.mentions)} mentioning you` : '')
		};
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
	 * state's own effect calls it on every change.
	 */
	sync(): void {
		this.#loader.sync();
	}

	/** Forget the spaces of the cords that left the rail. */
	#drop(cord_ids: ReadonlySet<Uuid>): void {
		for (const [space_id, space] of this.spaces) {
			if (!cord_ids.has(space.cord_id)) continue;
			this.#counted.delete(space_id);
			this.#marks.delete(space_id);
		}
		this.spaces = new Map([...this.spaces].filter(([, s]) => !cord_ids.has(s.cord_id)));
	}

	/** Forget every count, as on an account change, and load afresh. Untracked. */
	reset(): void {
		untrack(() => {
			this.#epoch++;
			this.#marks.clear();
			this.#counted.clear();
			this.spaces = new Map();
			this.#loader.reset();
		});
	}

	/**
	 * Load `cord_id`'s counts if they don't hold `space_id`, as for a chat
	 * space opened that was made since they loaded; once more after a load
	 * on its way, which may predate the space. It doesn't wait out a failed
	 * load's backoff. Untracked.
	 */
	ensure_space(cord_id: Uuid, space_id: Uuid): void {
		untrack(() => {
			if (!this.spaces.has(space_id)) this.#loader.load(cord_id, true);
		});
	}

	/**
	 * Load `cord_id`'s counts again, once more after a load on its way, as
	 * when its spaces or who sees them changed (`cord_spaces_changed`): a
	 * space closed to the reader leaves the counts, and one opened to them
	 * joins. While a failed load waits to be tried again, that try serves. A
	 * cord the state doesn't count is left alone. Untracked.
	 */
	reload(cord_id: Uuid): void {
		untrack(() => this.#loader.load(cord_id));
	}

	/** Count a pushed chat message (the module doc). Untracked. */
	receive_chat_event(params: CordChatEventParams): void {
		untrack(() => {
			if (!this.#loader.hear(params.cord_id, params)) return;
			const recount = this.#deletes_unread(params) || this.#edits_mentions(params);
			const spaces = new Map(this.spaces);
			const before = spaces.get(params.space_id);
			const known = this.#count(spaces, params);
			if (known) {
				// a message already counted changes nothing, so nothing rerenders
				if (spaces.get(params.space_id) !== before) this.spaces = spaces;
				if (recount) this.#loader.load(params.cord_id);
			} else {
				// a load on its way may predate the space, so this queues another
				this.#loader.load(params.cord_id);
			}
		});
	}

	/**
	 * Mark `space_id` read through `seq`, if the counts hold the space and
	 * that's past its marker: sent one at a time per space, the furthest asked
	 * winning. A mark that fails is dropped, so ask again as the reader sees more.
	 * Untracked.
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
						this.#loader.load(cord_id);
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
			if ((!done && !queued) || this.#loader.loading(cord_id)) this.#loader.load(cord_id);
		} else if (!space) {
			this.#loader.load(cord_id);
		}
	}

	/**
	 * Replace `cord_id`'s counts with a load's answer, keeping a marker this
	 * tab moved past it, then apply the pushes heard while it was on its way.
	 *
	 * @returns whether to load again: an edit or a delete was heard, maybe of a
	 * message only this answer counts
	 */
	#apply(
		cord_id: Uuid,
		output: CordChatUnreadListOutput,
		heard: ReadonlyArray<CordChatEventParams>
	): boolean {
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
		return heard.some((p) => p.message.revision > 0);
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
 * A count as the rail shows it: the number, or `99+` at
 * `CORD_CHAT_UNREAD_COUNT_MAX` (100), where counting stops.
 */
export const format_cord_chat_unread = (unread: number): string =>
	unread > CORD_CHAT_UNREAD_COUNT_MAX - 1 ? `${CORD_CHAT_UNREAD_COUNT_MAX - 1}+` : String(unread);

/** Svelte context for the one `CordChatReadState`, which the root layout provides with chat. */
export const cord_chat_read_state_context = create_context<CordChatReadState>();
