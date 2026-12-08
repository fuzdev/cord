/**
 * Reactive state for one open chat space: its messages as far back as
 * they've loaded, and sending.
 *
 * A chat space's page (`CordChatSpace.svelte`) builds one. `fetch` loads the
 * newest page, `load_earlier` the page before the earliest loaded, and
 * `send` writes a message. Messages are ordered by their `seq` always, the
 * order they committed in, never by time; a message seen twice (pages that
 * overlap, a send a later page also holds) is one entry, keeping the key it
 * was first shown under, so a log doesn't redraw it.
 *
 * `send` answers at once whether it took the text (`CordTextSent`, as
 * `CordCallState.send_text` does): it refuses a blank one or one over
 * `CORD_CHAT_MESSAGE_MAX` (`cord_text.ts`), and one before the space has
 * opened. A taken one shows at once in `unsent` as `pending`, after every
 * message with a `seq`, and settles as `sent`, joining the messages by the
 * `seq` the server gave it, or as `failed` or `unknown` (the connection
 * dropped on its way) with words, staying in `unsent`.
 *
 * The page doesn't subscribe to its cord yet, so it hears no pushes: a
 * message someone else writes shows only when the space loads again. A
 * `seq` leaves no gap a committed message doesn't fill, so where two
 * loaded messages' `seq`s aren't consecutive, `entries` puts a `gap`:
 * messages are missing there, written while the space was open.
 *
 * `fetch` reads no reactive state trackably, so a component may call it
 * from an `$effect`. Moving to another space forgets this one's messages,
 * and a response for a space the state has moved off is dropped, a send's
 * included.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import { CORD_CHAT_MESSAGE_MAX, type CordChatMessageJson } from '../cord_action_specs.ts';
import { cord_text_is_blank, cord_text_length, cord_text_trim } from '../cord_text.ts';
import {
	CORD_CHAT_MESSAGE_EMPTY_MESSAGE,
	CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE,
	CORD_CHAT_MESSAGE_TOO_LONG_MESSAGE,
	to_cord_chat_send_failure,
	to_cord_error_message
} from './cord_errors.ts';
import type { CordTextSent, CordTextSettled } from './cord_text_draft.svelte.ts';

/**
 * Where a message stands: this tab's own `pending` on its way, then `sent`,
 * `failed` (refused, so it never went through), or `unknown` (the
 * connection dropped before the server answered, so it may or may not
 * have). A loaded message is `sent`.
 */
export type CordChatMessageStatus = 'pending' | 'sent' | 'failed' | 'unknown';

/** What every chat message in the log has, sent or not. */
interface CordChatEntryBase {
	kind: 'message';
	/** Stable for the entry's life: the message's id, or a local key for this tab's own send. */
	key: string;
	/** What it says, trimmed. */
	body: string;
	status: CordChatMessageStatus;
	/** The words for a `failed` or `unknown` send, else `null`. */
	error: string | null;
	/** Whether this tab sent it. */
	own: boolean;
}

/** A message the server has, with its row: one loaded, or this tab's own come back as sent. */
export interface CordChatMessageEntry extends CordChatEntryBase {
	message: CordChatMessageJson;
}

/** One of this tab's sends that hasn't come back as sent: pending, failed, or unknown. */
export interface CordChatUnsentEntry extends CordChatEntryBase {
	message: null;
}

/** A chat message in the log: one the server has, or one of this tab's not yet sent. */
export type CordChatEntry = CordChatMessageEntry | CordChatUnsentEntry;

/** A place in the log where messages are missing: they were written while the space was open. */
export interface CordChatGap {
	kind: 'gap';
	key: string;
}

/** One entry in a chat space's log. */
export type CordChatLogEntry = CordChatEntry | CordChatGap;

/** What `CordChatState` needs. */
export interface CordChatStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
}

/** An open chat space's messages, and sending. See the module doc. */
export class CordChatState {
	readonly #api: ThrowingApi<FrontendActionsApi>;

	/** The newest page's load. */
	readonly list: AsyncSlot = new AsyncSlot({ map_error: to_cord_error_message });
	/** An earlier page's load. */
	readonly earlier: AsyncSlot = new AsyncSlot({ map_error: to_cord_error_message });

	/** The cord of the space the state is for, or `null` before the first fetch. */
	cord_id: Uuid | null = $state.raw(null);
	/** The space the state is for, or `null` before the first fetch. */
	space_id: Uuid | null = $state.raw(null);
	/** The space whose newest page has loaded, `null` until then. */
	loaded_space_id: Uuid | null = $state.raw(null);
	/** The messages with a `seq`, in `seq` order. */
	messages: ReadonlyArray<CordChatMessageEntry> = $state.raw([]);
	/** This tab's sends without a `seq` yet (pending, failed, or unknown), in the order sent. */
	unsent: ReadonlyArray<CordChatUnsentEntry> = $state.raw([]);
	/** Whether earlier messages lie before the earliest loaded. */
	has_earlier = $state.raw(false);
	/**
	 * The newest `seq` the first page held, `0` for an empty space: the
	 * messages up to it were already written when the space opened, and the
	 * ones after it joined since.
	 */
	opened_seq = $state.raw(0);

	/** The log: the messages in `seq` order with their gaps, then `unsent`. */
	readonly entries: ReadonlyArray<CordChatLogEntry> = $derived.by(() =>
		to_cord_chat_log(this.messages, this.unsent)
	);

	/** The first entry of `entries` that joined after the space opened, as a log's `live_from`. */
	readonly joined_from: number = $derived.by(() => {
		const { entries, opened_seq } = this;
		const index = entries.findIndex(
			(e) => e.kind === 'message' && (!e.message || e.message.seq > opened_seq)
		);
		return index === -1 ? entries.length : index;
	});

	#local_keys = 0;

	constructor(options: CordChatStateOptions) {
		this.#api = options.api;
	}

	/** Whether the newest page of `space_id` has loaded. */
	is_loaded(space_id: Uuid): boolean {
		return this.loaded_space_id === space_id;
	}

	/**
	 * Load the newest page of `space_id`'s messages, forgetting another
	 * space's.
	 */
	async fetch(cord_id: Uuid, space_id: Uuid): Promise<void> {
		// untracked: an effect calling this must not depend on what it writes
		untrack(() => {
			if (this.space_id !== space_id || this.cord_id !== cord_id) this.#forget();
			this.cord_id = cord_id;
			this.space_id = space_id;
		});
		await this.list.run(async (signal) => {
			const page = await this.#api.cord_chat_message_list({ cord_id, space_id }, { signal });
			if (signal.aborted || !this.#is_on(cord_id, space_id)) return;
			const first = this.loaded_space_id !== space_id;
			this.#merge(page.messages);
			if (first) {
				this.has_earlier = page.has_more;
				this.opened_seq = page.messages.reduce((max, m) => Math.max(max, m.seq), 0);
				this.loaded_space_id = space_id;
			}
		});
	}

	/**
	 * Load the page before the earliest message loaded, if there are earlier
	 * ones and nothing is loading. Reads nothing trackably.
	 */
	async load_earlier(): Promise<void> {
		const target = untrack(() => {
			const { cord_id, space_id } = this;
			if (!cord_id || !space_id || !this.is_loaded(space_id)) return null;
			if (!this.has_earlier || this.list.loading || this.earlier.loading) return null;
			const before_seq = this.messages[0]?.message.seq;
			return before_seq === undefined ? null : { cord_id, space_id, before_seq };
		});
		if (!target) return;
		const { cord_id, space_id } = target;
		await this.earlier.run(async (signal) => {
			const page = await this.#api.cord_chat_message_list(target, { signal });
			if (signal.aborted || !this.#is_on(cord_id, space_id)) return;
			this.#merge(page.messages);
			this.has_earlier = page.has_more;
		});
	}

	/**
	 * Write `text` to the space. Trimmed first (`cord_text.ts`); a blank one,
	 * one over `CORD_CHAT_MESSAGE_MAX`, and one before the space has opened
	 * are refused with words and nothing sent. A taken one shows in `unsent`
	 * at once as `pending`, then settles as `sent`, joining `messages`, or
	 * `failed` or `unknown` with words.
	 *
	 * @returns at once, whether it took the text, so a form clears its draft
	 * then, and how it will settle, so a form can give the draft back
	 */
	send(text: string): CordTextSent {
		return untrack((): CordTextSent => {
			const body = cord_text_trim(text);
			if (cord_text_is_blank(body)) return { ok: false, message: CORD_CHAT_MESSAGE_EMPTY_MESSAGE };
			if (cord_text_length(body) > CORD_CHAT_MESSAGE_MAX) {
				return { ok: false, message: CORD_CHAT_MESSAGE_TOO_LONG_MESSAGE };
			}
			const { cord_id, space_id } = this;
			if (!cord_id || !space_id) return { ok: false, message: CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE };
			const key = `local:${++this.#local_keys}`;
			this.unsent = [
				...this.unsent,
				{ kind: 'message', key, message: null, body, status: 'pending', error: null, own: true }
			];
			// fresh per message: a retry of this send would repeat it, finding the first
			const nonce = crypto.randomUUID();
			const settled = this.#api.cord_chat_message_create({ cord_id, space_id, body, nonce }).then(
				({ message }): CordTextSettled => {
					if (this.#is_on(cord_id, space_id)) {
						this.unsent = this.unsent.filter((e) => e.key !== key);
						this.#merge([message], key);
					}
					return { ok: true };
				},
				(error: unknown): CordTextSettled => {
					const failure = to_cord_chat_send_failure(error);
					if (this.#is_on(cord_id, space_id)) {
						this.unsent = this.unsent.map((e) =>
							e.key === key ? { ...e, status: failure.status, error: failure.message } : e
						);
					}
					return { ok: false, ...failure };
				}
			);
			return { ok: true, settled };
		});
	}

	/** Forget the space, as when the page closes or the account changes. Untracked. */
	reset(): void {
		untrack(() => {
			this.#forget();
			this.cord_id = null;
			this.space_id = null;
		});
	}

	#is_on(cord_id: Uuid, space_id: Uuid): boolean {
		return this.cord_id === cord_id && this.space_id === space_id;
	}

	#forget(): void {
		this.list.reset();
		this.earlier.reset();
		this.loaded_space_id = null;
		this.messages = [];
		this.unsent = [];
		this.has_earlier = false;
		this.opened_seq = 0;
	}

	/**
	 * Merge messages into `messages` by `seq`: one already there keeps its
	 * key and takes the new row; a new one is keyed by its id, or by
	 * `own_key` for this tab's own send.
	 */
	#merge(incoming: ReadonlyArray<CordChatMessageJson>, own_key?: string): void {
		if (!incoming.length) return;
		const by_seq = new Map(this.messages.map((e) => [e.message.seq, e]));
		for (const message of incoming) {
			const existing = by_seq.get(message.seq);
			by_seq.set(message.seq, {
				kind: 'message',
				key: existing?.key ?? own_key ?? message.id,
				message,
				body: message.body,
				status: 'sent',
				error: null,
				own: (existing?.own ?? false) || own_key !== undefined
			});
		}
		this.messages = Array.from(by_seq.values()).sort((a, b) => a.message.seq - b.message.seq);
	}
}

/**
 * The log of a chat space: `messages` in `seq` order with a `gap` wherever
 * two neighbours' `seq`s aren't consecutive, then `unsent`.
 *
 * @param messages - the messages with a `seq`, in `seq` order
 * @param unsent - this tab's sends without one
 */
export const to_cord_chat_log = (
	messages: ReadonlyArray<CordChatMessageEntry>,
	unsent: ReadonlyArray<CordChatUnsentEntry>
): Array<CordChatLogEntry> => {
	const log: Array<CordChatLogEntry> = [];
	let previous: number | null = null;
	for (const entry of messages) {
		const seq = entry.message.seq;
		if (previous !== null && seq > previous + 1) log.push({ kind: 'gap', key: `gap:${seq}` });
		log.push(entry);
		previous = seq;
	}
	log.push(...unsent);
	return log;
};
