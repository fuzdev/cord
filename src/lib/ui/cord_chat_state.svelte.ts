/**
 * Reactive state for one open chat space: its messages as far back as
 * they've loaded, and sending.
 *
 * A chat space's page (`CordChatSpace.svelte`) builds one for its space and
 * calls `dispose` as it closes. Messages are ordered by their `seq` always,
 * the order they committed in, never by time. A message seen twice (pages that
 * overlap, a send a later page or a push also holds) is one entry, keeping the
 * key it was first shown under, so a log doesn't redraw it.
 *
 * **Sending.** Each send waits for the one on the wire to settle or stall
 * (`#post`). One that fails for the connection (`is_cord_connection_failure`)
 * while it holds the queue settles the ones behind it at once, without sending
 * them, and none stays queued past `CORD_CHAT_SEND_DEADLINE`.
 *
 * **Nonces.** Each send carries a nonce, which the written message keeps.
 * Sending again repeats it, and the server answers with the message it already
 * wrote, if it did. A message the signed-in actor wrote
 * (`get_self_actor_id`) that comes in by a push or a page with the nonce of
 * one still in `unsent` is that send. So the author's tab, which hears its
 * own message pushed before its send is answered, shows it once, and a send
 * the connection lost (`unknown`) settles once a catch-up finds it. Only
 * theirs counts: every reader sees the nonces, so another member could repeat
 * one, and with no actor known nothing settles by nonce.
 *
 * **Revisions.** An edit bumps a message's `revision`, and so does a delete,
 * which leaves a tombstone in its place (an empty body, `deleted_at` set).
 * Each is pushed like a new message, and pushes and pages race, so a copy of a
 * message replaces the one held only when its `revision` is at least as high:
 * a late page or an out-of-order push never brings back text an edit or a
 * delete took away. An equal one replaces it, since a purge nulls a message's
 * author without a new revision, except that a null author held stays (a page
 * read before the purge).
 *
 * A push for a message older than the earliest loaded, while earlier ones are
 * still to load, is dropped: the page that loads it brings its current copy.
 * A push that comes while a page is on its way that could decide that
 * (`#waits_for_page`) waits for the page, then goes through the same rule. So a
 * page read before an edit or a delete committed can't bring the old text
 * back, and an old message's push can't open a false gap ahead of the newest
 * page.
 *
 * **Reactions.** A message's reactions change apart from its body, under their
 * own `reaction_revision`, and arrive in every copy of the message and on
 * their own (`receive_reactions`, a reaction verb's answer). The message keeps
 * the ones with the higher `reaction_revision`, whichever copy its body came
 * from, so a late edit's push never brings back reactions since taken back. A
 * reaction push goes through the same holds as a message's. One for a message
 * not yet held (a push can still be on its way, or it sits in a gap) is kept
 * until the message arrives, since the message's copy may predate it. A
 * purge takes the actor's reactions without bumping `reaction_revision`, so a
 * purged reactor's chip stays until the message's reactions next change or the
 * space is opened again.
 *
 * **Catching up.** A push reaches the space only while its cord is
 * subscribed on the socket's current connection. So once the subscription is
 * answered (`set_subscribed`) and the newest page has loaded, the state reads
 * every message it holds again, and on through the newest, page by page from
 * the earliest loaded, each merged by its revisions. A first page read after
 * that subscription was answered already covers it, and an earlier page on its
 * way as one is answered is read again, since it may predate a change no push
 * brought. `CordCatchUp` says when each read runs and is tried again; a retry
 * goes on from the page that failed.
 *
 * A read the server refuses because the space isn't there for the reader
 * (`is_cord_space_gone`: deleted, or closed to them since it opened, or out of
 * the cord) isn't tried again. When that read is the newest page, a catch-up, or a
 * gap's fill, the state stops catching up and filling gaps and says so
 * (`on_space_gone`), so the page can load the cord's spaces again and show the
 * space as gone. The refusal can be a passing one, such as a moment's closing
 * and reopening, and `resume` is for that.
 *
 * **Gaps.** The server leaves no gap between committed `seq`s, so where two
 * loaded messages' `seq`s aren't consecutive, messages are missing there.
 * Pushes can arrive out of order (the server sends each once its write
 * commits, and two commits' pushes race), so a new gap is held back for
 * `CORD_CHAT_GAP_GRACE` (`gaps_held`), then read to fill it. `entries` puts a
 * `gap` marker where one is left once that read settles.
 *
 * **Opening.** The reader's marker as the space opened (`set_read_seq`, from
 * the root's `CordChatReadState`) is kept for as long as it stays open, so the
 * `divider` marks what was unread then and doesn't move as the reader reads.
 * Where the log opens (`opened_at`) is settled once the newest page has loaded
 * and the marker is known. When something is unread and the newest page
 * doesn't reach the marker, the state first reads back to it, in one page of
 * at most `CORD_CHAT_MESSAGE_FIND_LIMIT_MAX` messages, the one read just before
 * the first unread included. A marker further back than that page reaches
 * leaves the divider above the first unread message loaded. The log opens at
 * the `divider` when there is one, else at the `bottom`.
 *
 * A state built without `mark_read` doesn't wait for a marker, and one that
 * does wait opens at the bottom after `CORD_CHAT_OPEN_READ_WAIT`. A log open at
 * the bottom shows no divider: a marker that arrives after the wait adds none,
 * since the reader is already at the newest, and lets what's seen be marked.
 *
 * **Marking read.** The space is marked read only while the log's bottom is in
 * view on a visible page, through the newest message held without a break
 * (`#maybe_mark`).
 *
 * @module
 */

import { untrack } from 'svelte';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { AsyncSlot } from '@fuzdev/fuz_app/ui/async_slot.svelte.ts';
import { KeyedAsyncSlot } from '@fuzdev/fuz_app/ui/keyed_async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	CORD_CHAT_MESSAGE_FIND_LIMIT_MAX,
	CORD_CHAT_MESSAGE_MAX,
	CORD_REACTION_EMOJIS,
	type CordChatAttachmentInput,
	type CordChatEventParams,
	type CordChatMessageDeleteOutput,
	type CordChatMessageJson,
	type CordChatMessageFindInput,
	type CordChatMessageUpdateOutput,
	type CordHoldJson,
	type CordReactionEmoji,
	type CordChatReactionEventParams,
	type CordChatReactionOutput
} from '../cord_action_specs.ts';
import { cord_text_is_blank, cord_text_length, cord_text_trim } from '../cord_text.ts';
import {
	CordCatchUp,
	default_cord_catch_up_timers,
	type CordCatchUpTimers
} from './cord_catch_up.svelte.ts';
import {
	CORD_CHAT_EDIT_EMPTY_MESSAGE,
	CORD_CHAT_EDIT_GONE_MESSAGE,
	CORD_CHAT_EDIT_TOO_LONG_MESSAGE,
	CORD_CHAT_MESSAGE_DEADLINE_MESSAGE,
	CORD_CHAT_MESSAGE_EMPTY_MESSAGE,
	CORD_CHAT_MESSAGE_NOT_SENT_MESSAGE,
	CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE,
	CORD_CHAT_MESSAGE_TOO_LONG_MESSAGE,
	is_cord_connection_failure,
	is_cord_space_gone,
	to_cord_edit_failure,
	to_cord_chat_send_failure
} from './cord_errors.ts';
import { CORD_SOCKET_WAIT_TIMEOUT } from './cord_socket.svelte.ts';
import type { CordTextSent, CordTextSettled } from './cord_text_draft.svelte.ts';

/**
 * Where a message stands: this tab's own `pending` on its way, then `sent`,
 * `failed` (this try was refused, or never went out), or `unknown` (the
 * connection dropped before the server answered, so it may or may not
 * have gone through). A loaded message is `sent`.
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
	/** Whether the signed-in actor wrote it: this tab's sends, and their messages from anywhere else. */
	own: boolean;
}

/**
 * How long a gap past the messages held without a break waits for the
 * messages that fill it to be pushed, before they're read instead, in
 * milliseconds. Pushes race only by a commit's few milliseconds, so this is
 * short.
 */
export const CORD_CHAT_GAP_GRACE = 300;

/**
 * How long a send may stay queued behind others, in milliseconds. One still
 * queued then settles without going out: as `failed`, or as sent if an earlier
 * try was found written. It equals the socket's own wait for a connection, so a
 * send written offline fails about when the socket would give up on it.
 */
export const CORD_CHAT_SEND_DEADLINE = CORD_SOCKET_WAIT_TIMEOUT;

/**
 * How long past its `CORD_CHAT_SEND_DEADLINE` a send still on the wire holds
 * the ones behind it, in milliseconds. The socket gives up on a send written
 * offline at that same deadline, and this lets that failure land first and
 * settle them all together.
 */
export const CORD_CHAT_SEND_STALL_MARGIN = 1_000;

/**
 * How long a space whose newest page has loaded waits for the reader's
 * marker before opening at the bottom without it, in milliseconds.
 */
export const CORD_CHAT_OPEN_READ_WAIT = 3_000;

/** Where a chat space's log opens: at the first message unread, or at the bottom. */
export type CordChatOpenedAt = 'divider' | 'bottom';

/**
 * The most pushes that wait for a page on its way, and the most messages not
 * yet held whose reactions are kept (the module doc), the oldest dropped past
 * it: a burst that big while one page loads is far past what a space sees. A
 * dropped new message's comes back through a gap's read or a catch-up; a
 * dropped edit, delete, or reaction can leave a page's older copy showing until
 * the next catch-up, or until the space opens again.
 */
export const CORD_CHAT_HELD_PUSHES_MAX = 1_000;

/**
 * A message's reactions as they stood at a `reaction_revision`: a reaction
 * verb's answer, or a reaction push's.
 */
export type CordChatReactionSnapshot = CordChatReactionOutput;

/** A push waiting for a page on its way: a message's, or its reactions'. */
type CordChatHeldPush =
	| { kind: 'message'; message: CordChatMessageJson }
	| { kind: 'reactions'; snapshot: CordChatReactionSnapshot };

/** The key of a reaction's write on `CordChatState.reaction`: the message and the emoji. */
export const to_cord_chat_reaction_key = (message_id: Uuid, emoji: CordReactionEmoji): string =>
	`${message_id}:${emoji}`;

/** A send waiting its turn, or on the wire. */
interface CordChatQueuedSend {
	key: string;
	body: string;
	nonce: string;
	/** The files it carries, `null` with none, as when a form's were all taken off before it was queued. */
	attachments: Array<CordChatAttachmentInput> | null;
	/** When it was queued, by `CordChatTimers.now`: as it's written or retried, or once its files are up. */
	written_at: number;
	/** Whether its deadline came while it was on the wire, starting the stall margin. */
	stalled: boolean;
	deadline: unknown;
	settle: (settled: CordTextSettled) => void;
}

/** A message the server has, with its row: one loaded, or this tab's own come back as sent. */
export interface CordChatMessageEntry extends CordChatEntryBase {
	message: CordChatMessageJson;
}

/** One of this tab's sends that hasn't come back as sent: pending, failed, or unknown. */
export interface CordChatUnsentEntry extends CordChatEntryBase {
	message: null;
	/** The send's key for the server, which a retry repeats and the written message keeps. */
	nonce: string;
}

/** A chat message in the log: one the server has, or one of this tab's not yet sent. */
export type CordChatEntry = CordChatMessageEntry | CordChatUnsentEntry;

/** A place in the log where messages are missing: written while the space was open, and not loaded. */
export interface CordChatGap {
	kind: 'gap';
	key: string;
}

/** Where the messages unread when the space opened begin: above the first of them. */
export interface CordChatDivider {
	kind: 'divider';
	key: string;
}

/** One entry in a chat space's log. */
export type CordChatLogEntry = CordChatEntry | CordChatGap | CordChatDivider;

/** Which messages a log's divider stands above the first of. */
export interface CordChatDividerRange {
	/** The reader's marker as the space opened: the messages past it were unread then. */
	after: number;
	/** The newest `seq` written when the space opened: the ones past it came since. */
	through: number;
}

/** The clock and timers a gap, a catch-up's retry, a send's deadline, and the marker's wait run on. */
export interface CordChatTimers extends CordCatchUpTimers {
	now: () => number;
}

const default_timers: CordChatTimers = {
	...default_cord_catch_up_timers,
	now: () => Date.now()
};

/** The files a `send` carries, as the form's `CordAttachmentUploads` holds them. */
export interface CordChatSendFiles {
	/** The message's nonce, kept by the form across its retries (`CordAttachmentUploads.take_nonce`). */
	nonce: string;
	/** Waits for the files to upload, then answers what the create names, or words for why it can't go. */
	ready: () => Promise<
		Result<{ attachments: Array<CordChatAttachmentInput> }, { message: string }>
	>;
}

/** What `CordChatState` needs. */
export interface CordChatStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
	/** The cord of the space. */
	cord_id: Uuid;
	/** The chat space whose messages these are. */
	space_id: Uuid;
	timers?: CordChatTimers;
	/**
	 * The signed-in actor: a message of theirs is `own`, and only one of theirs
	 * settles a send by its nonce. `null` while unknown; then nothing settles by
	 * nonce.
	 */
	get_self_actor_id?: () => Uuid | null;
	/**
	 * Marks the space read through a `seq` its reader has seen (over the root's
	 * `CordChatReadState.mark_read`); omitted, nothing is marked.
	 */
	mark_read?: (seq: number) => void;
	/**
	 * Called when a read finds the space isn't there for the reader anymore (the
	 * module doc's catching up), so the page can load the cord's spaces again.
	 * Called again if a read is refused after `resume`. A refused
	 * `load_earlier` doesn't call it. Omitted, nothing is told.
	 */
	on_space_gone?: () => void;
	/**
	 * Called with the nonce of each message of the signed-in actor's as it's
	 * first held as theirs, however it came (an answer, a push, a page), so a
	 * form holding a send under that nonce can let it go. A send answered while
	 * the actor is unknown isn't told. Omitted, nothing is told.
	 */
	on_own_landed?: (nonce: string) => void;
	/**
	 * Called with the hold a send or an edit of this tab's was answered with
	 * as it waits for approval, in the update that takes a send out of `unsent`,
	 * so the page can show it waiting from then (`CordHoldsState`). Omitted,
	 * nothing is told.
	 */
	on_held?: (hold: CordHoldJson) => void;
	/** Where a failed catch-up, and a throw from `on_space_gone`, go; `null` or omitted, nowhere. */
	log?: Logger | null;
}

/** An open chat space's messages, and sending. See the module doc. */
export class CordChatState {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #timers: CordChatTimers;
	readonly #get_self_actor_id: () => Uuid | null;
	readonly #mark_read: ((seq: number) => void) | null;
	readonly #on_space_gone: (() => void) | null;
	readonly #on_own_landed: ((nonce: string) => void) | null;
	readonly #on_held: ((hold: CordHoldJson) => void) | null;
	readonly #log: Logger | null;
	readonly #catch_up: CordCatchUp;

	/** The newest page's load. */
	readonly load: AsyncSlot = new AsyncSlot();
	/** An earlier page's load. */
	readonly earlier: AsyncSlot = new AsyncSlot();
	/** A read of what pushes could have missed; a failure stays until one succeeds. */
	readonly catching_up: AsyncSlot;
	/** Edits, by the message's id. */
	readonly message_update: KeyedAsyncSlot<Uuid, CordChatMessageUpdateOutput> = new KeyedAsyncSlot();
	/** Deletes, by the message's id. */
	readonly message_delete: KeyedAsyncSlot<Uuid, CordChatMessageDeleteOutput> = new KeyedAsyncSlot();
	/** Reactions added or taken back, by `to_cord_chat_reaction_key`. */
	readonly reaction: KeyedAsyncSlot<string, CordChatReactionOutput> = new KeyedAsyncSlot();

	readonly cord_id: Uuid;
	readonly space_id: Uuid;
	/** Whether the newest page has loaded. */
	loaded = $state.raw(false);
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
	/**
	 * Whether a gap past the messages held without a break is being held
	 * back, waiting for its messages to be pushed or read (the module doc).
	 */
	gaps_held = $state.raw(false);
	/**
	 * While `gaps_held`, the newest `seq` the log showed when the hold began
	 * (`0` before the first page): a gap at or below it was showing then,
	 * and stays marked.
	 */
	#gaps_shown_to = $state.raw(0);
	/**
	 * The reader's marker as the space opened, kept while it stays open, or
	 * `null` until it's known (`set_read_seq`).
	 */
	opened_read_seq: number | null = $state.raw(null);
	/** Where the log opens, or `null` until that's settled (the module doc). */
	opened_at: CordChatOpenedAt | null = $state.raw(null);
	/** The key of the message open for editing, `null` with none. */
	editing: string | null = $state.raw(null);

	/**
	 * The log: the messages in `seq` order with their gaps, unless held, and
	 * the divider, then `unsent`.
	 */
	readonly entries: ReadonlyArray<CordChatLogEntry> = $derived.by(() =>
		to_cord_chat_log(
			this.messages,
			this.unsent,
			this.gaps_held ? this.#gaps_shown_to : Infinity,
			this.opened_read_seq === null || this.opened_at === 'bottom' || !this.loaded
				? null
				: { after: this.opened_read_seq, through: this.opened_seq }
		)
	);

	/**
	 * The index in `entries` of the first that joined after the space opened, or
	 * its length with none, as a log's `live_from`.
	 */
	readonly joined_from: number = $derived.by(() => {
		const { entries, opened_seq } = this;
		const index = entries.findIndex(
			(e) => e.kind === 'message' && (!e.message || e.message.seq > opened_seq)
		);
		return index === -1 ? entries.length : index;
	});

	#local_keys = 0;
	/** The page closed: nothing that comes after changes anything. */
	#disposed = false;
	/**
	 * How far the window has been read again for a subscription, so a retry
	 * goes on from there; `null` with none on its way.
	 */
	#reread: { since: number; after_seq: number } | null = null;
	#gap_timer: unknown = null;
	#filling = false;
	/** Whether the log's bottom is in view. */
	#bottom_in_view = false;
	/** Whether the page is visible. */
	#visible = false;
	/** Reading back to the marker as the space opens. */
	#opening = false;
	#open_wait_timer: unknown = null;
	#open_wait_expired = false;
	/** Pushes waiting for a page on its way, in the order they came (the module doc). */
	#held_pushes: Array<CordChatHeldPush> = [];
	/** Reaction pushes for messages not yet held, by `seq` (the module doc). */
	#early_reactions: Map<number, CordChatReactionSnapshot> = new Map();
	/** The sends waiting their turn, oldest first. */
	#queue: Array<CordChatQueuedSend> = [];
	/** The send on the wire the queue waits on, `null` with none. */
	#in_flight: CordChatQueuedSend | null = null;

	constructor(options: CordChatStateOptions) {
		this.#api = options.api;
		this.cord_id = options.cord_id;
		this.space_id = options.space_id;
		this.#timers = options.timers ?? default_timers;
		this.#get_self_actor_id = options.get_self_actor_id ?? (() => null);
		this.#mark_read = options.mark_read ?? null;
		this.#on_space_gone = options.on_space_gone ?? null;
		this.#on_own_landed = options.on_own_landed ?? null;
		this.#on_held = options.on_held ?? null;
		this.#log = options.log ?? null;
		this.#catch_up = new CordCatchUp({
			read: (signal, missed_since) => this.#read_missed(signal, missed_since),
			is_ready: () => this.loaded && !this.#disposed,
			stops: is_cord_space_gone,
			on_stopped: (error) => this.#check_space_gone(error),
			timers: this.#timers
		});
		this.catching_up = this.#catch_up.slot;
	}

	/**
	 * Load the newest page of the space's messages; a failure is on `load`.
	 * Untracked, so a component may call it from an `$effect`.
	 */
	async fetch(): Promise<void> {
		const { cord_id, space_id } = this;
		// the subscription this page is read under: a page read after it covers it
		const { since } = this.#catch_up;
		await this.load.run(async (signal) => {
			const page = await this.#api.cord_chat_message_find({ cord_id, space_id }, { signal });
			if (signal.aborted) return;
			const first = !this.loaded;
			if (first) {
				this.has_earlier = page.has_more;
				this.opened_seq = page.messages.reduce((max, m) => Math.max(max, m.seq), 0);
				this.loaded = true;
			}
			// before its first page the log showed nothing, so every gap is held
			this.#merge(page.messages, undefined, first ? 0 : undefined);
			this.#merge_held_pushes();
			this.#maybe_open();
			this.#maybe_mark();
			// loaded again, the newest page covers only itself, not the window
			this.#catch_up.covered(first ? since : null);
		});
		// the newest page refused for a space that isn't there is told as a
		// catch-up's is; its error stays on `load`
		if (!this.#catch_up.stopped) this.#check_space_gone(this.load.error_data);
		this.#replay_held_pushes();
	}

	/**
	 * Take a message pushed as it was written, edited, or deleted
	 * (`cord_chat_event`): merged by its `seq` when it's for the open space,
	 * else dropped, as is one older than the earliest loaded while earlier
	 * ones are still to load (the module doc). Untracked.
	 */
	receive(params: CordChatEventParams): void {
		untrack(() => {
			if (!this.#is_for_here(params)) return;
			if (params.message.space_id !== params.space_id) return;
			const { message } = params;
			if (this.#waits_for_page(message.seq)) {
				this.#hold_push({ kind: 'message', message });
				return;
			}
			if (this.#below_window(message.seq)) return;
			this.#merge([message]);
		});
	}

	/**
	 * Take a message's reactions pushed as they changed
	 * (`cord_chat_reaction_event`), merged by their `reaction_revision` under the
	 * same holds as `receive` (the module doc). Untracked.
	 */
	receive_reactions(params: CordChatReactionEventParams): void {
		untrack(() => {
			if (!this.#is_for_here(params)) return;
			const { message_id, seq, reaction_revision, reactions } = params;
			const snapshot: CordChatReactionSnapshot = { message_id, seq, reaction_revision, reactions };
			if (this.#waits_for_page(seq)) {
				this.#hold_push({ kind: 'reactions', snapshot });
				return;
			}
			if (this.#below_window(seq)) return;
			this.#merge_reactions([snapshot]);
		});
	}

	/** Whether a push is this space's, and the page is still open. */
	#is_for_here(params: { cord_id: Uuid; space_id: Uuid }): boolean {
		return !this.#disposed && params.cord_id === this.cord_id && params.space_id === this.space_id;
	}

	#hold_push(push: CordChatHeldPush): void {
		this.#held_pushes.push(push);
		if (this.#held_pushes.length > CORD_CHAT_HELD_PUSHES_MAX) this.#held_pushes.shift();
	}

	/**
	 * Whether a push for `seq` waits for a page on its way: the newest page,
	 * before it has loaded, or an earlier one, for a push below the earliest
	 * held.
	 */
	#waits_for_page(seq: number): boolean {
		if (!this.loaded) return true;
		const earliest = this.messages[0]?.message.seq;
		return this.earlier.loading && earliest !== undefined && seq < earliest;
	}

	/** Whether a push for `seq` is older than the earliest loaded, while earlier ones are still to load. */
	#below_window(seq: number): boolean {
		const earliest = this.messages[0]?.message.seq;
		return this.has_earlier && earliest !== undefined && seq < earliest;
	}

	/**
	 * Merge the pushes that waited for a page, less the ones below the window
	 * it left: the messages first, then the reactions, so a reaction push
	 * for a message pushed meanwhile finds it.
	 */
	#merge_held_pushes(): void {
		const held = this.#held_pushes;
		if (!held.length) return;
		this.#held_pushes = [];
		const messages: Array<CordChatMessageJson> = [];
		const snapshots: Array<CordChatReactionSnapshot> = [];
		for (const push of held) {
			if (push.kind === 'message') {
				if (!this.#below_window(push.message.seq)) messages.push(push.message);
			} else if (!this.#below_window(push.snapshot.seq)) {
				snapshots.push(push.snapshot);
			}
		}
		this.#merge(messages);
		this.#merge_reactions(snapshots);
	}

	/**
	 * Put the pushes that waited through the rule once no page they wait for
	 * is on its way, as after a page that failed.
	 */
	#replay_held_pushes(): void {
		if (!this.#held_pushes.length || !this.loaded || this.earlier.loading) return;
		this.#merge_held_pushes();
	}

	/**
	 * Say whether the space's cord is subscribed on the socket's current
	 * connection: `since` is `CordSubscriptionsState.subscribed_since`, a
	 * token that changes with each new subscription, or `null`. A new token
	 * catches the space up once its newest page has loaded (the module doc).
	 * Untracked, so a component may call it from an `$effect`.
	 */
	set_subscribed(since: number | null): void {
		this.#catch_up.set_subscribed(since);
	}

	/**
	 * Say the reader's marker in the space, or `null` while it isn't known
	 * (`CordChatReadState.read_seq`). The first known since the space opened
	 * is kept as `opened_read_seq`, where the divider goes; later ones,
	 * moved by this space's marks or another tab's, change nothing here.
	 * Untracked, so a component may call it from an `$effect`.
	 */
	set_read_seq(read_seq: number | null): void {
		untrack(() => {
			if (read_seq === null || this.opened_read_seq !== null) return;
			this.opened_read_seq = read_seq;
			this.#maybe_open();
			// one known only after the log opened at the bottom marks what's seen
			this.#maybe_mark();
		});
	}

	/** Say whether the log's bottom is in view, which marks what's seen read. Untracked. */
	set_bottom_in_view(in_view: boolean): void {
		untrack(() => {
			this.#bottom_in_view = in_view;
			this.#maybe_mark();
		});
	}

	/** Say whether the page is visible, which marks what's seen read. Untracked. */
	set_visible(visible: boolean): void {
		untrack(() => {
			this.#visible = visible;
			this.#maybe_mark();
		});
	}

	/**
	 * Ask to mark the space read through the newest message held without a
	 * break, when it has been seen: the log opened, its bottom in view on a
	 * visible page, and the marker the space opened with known. The root
	 * state drops what doesn't move its marker, so asking again is cheap, and a
	 * mark that failed is asked again on the next merge or change of view.
	 */
	#maybe_mark(): void {
		if (!this.#mark_read || !this.#bottom_in_view || !this.#visible) return;
		if (!this.loaded || this.opened_at === null || this.opened_read_seq === null) return;
		const edge = this.#edge();
		if (edge > 0) this.#mark_read(edge);
	}

	/** Settle where the log opens, once it can be (the module doc). */
	#maybe_open(): void {
		if (!this.loaded || this.opened_at !== null || this.#opening) return;
		const read_seq = this.opened_read_seq;
		if (read_seq === null) {
			if (!this.#mark_read || this.#open_wait_expired) {
				this.#settle_open();
			} else if (this.#open_wait_timer === null) {
				this.#open_wait_timer = this.#timers.set_timeout(() => {
					this.#open_wait_timer = null;
					this.#open_wait_expired = true;
					this.#maybe_open();
				}, CORD_CHAT_OPEN_READ_WAIT);
			}
			return;
		}
		if (this.#open_wait_timer !== null) this.#timers.clear_timeout(this.#open_wait_timer);
		this.#open_wait_timer = null;
		const first = this.messages[0]?.message.seq;
		if (
			read_seq < this.opened_seq &&
			this.has_earlier &&
			first !== undefined &&
			first > read_seq + 1
		) {
			// the newest page doesn't reach the marker: read back to it, the one
			// read just before the first unread included, in one bounded page
			this.#opening = true;
			const { cord_id, space_id } = this;
			void this.earlier
				.run((signal) =>
					this.#read_earlier(
						{
							cord_id,
							space_id,
							before_seq: first,
							limit: Math.min(first - read_seq, CORD_CHAT_MESSAGE_FIND_LIMIT_MAX)
						},
						signal
					)
				)
				.then(() => {
					if (this.#disposed) return;
					this.#replay_held_pushes();
					this.#opening = false;
					this.#settle_open();
				});
			return;
		}
		this.#settle_open();
	}

	#settle_open(): void {
		this.opened_at = this.entries.some((e) => e.kind === 'divider') ? 'divider' : 'bottom';
		this.#maybe_mark();
	}

	/**
	 * Load the page before the earliest message loaded. Does nothing when there
	 * are no earlier ones, before the newest page has loaded, or while it or an
	 * earlier one is loading. A failure is on `earlier`, a space that's gone
	 * included. Reads nothing trackably.
	 */
	async load_earlier(): Promise<void> {
		const before_seq = untrack(() => {
			if (!this.loaded || !this.has_earlier || this.load.loading || this.earlier.loading) {
				return undefined;
			}
			return this.messages[0]?.message.seq;
		});
		if (before_seq === undefined) return;
		const { cord_id, space_id } = this;
		await this.earlier.run((signal) =>
			this.#read_earlier({ cord_id, space_id, before_seq }, signal)
		);
		this.#replay_held_pushes();
	}

	/** Read the page `input` names, before the earliest message loaded, and merge it. */
	async #read_earlier(input: CordChatMessageFindInput, signal: AbortSignal): Promise<void> {
		for (;;) {
			const since = this.#catch_up.since;
			const page = await this.#api.cord_chat_message_find(input, { signal });
			if (signal.aborted) return;
			// subscribed since it was asked for, it may predate a change no push
			// brought, and the window is read again without it
			const { since: now } = this.#catch_up;
			if (now !== null && now !== since) continue;
			this.#merge(page.messages);
			this.has_earlier = page.has_more;
			this.#merge_held_pushes();
			return;
		}
	}

	/**
	 * Write `text` to the space. Trimmed first (`cord_text.ts`); a blank one
	 * without `files`, and one over `CORD_CHAT_MESSAGE_MAX`, are refused with
	 * words and nothing sent. A taken one shows in `unsent` at once as
	 * `pending`, then leaves as it's sent, or stays as `failed` or `unknown` with
	 * words. One that waits for approval settles as sent, its hold handed to
	 * `on_held`.
	 *
	 * With `files` nothing shows in `unsent`, and the answer asks the form to
	 * `keep` its text. The create is queued once the files are uploaded. It
	 * fails unsent when one of them didn't upload, or when every file was taken
	 * off meanwhile and the text is blank.
	 *
	 * With files or without, a queued send that would settle as `failed` or
	 * `unknown` while the page is open settles as sent if its message has been
	 * found written.
	 *
	 * @returns at once, whether it took the text, so a form clears its draft
	 * then, and how it will settle, so a form can give the draft back
	 */
	send(text: string, files?: CordChatSendFiles): CordTextSent {
		return untrack((): CordTextSent => {
			const trimmed = cord_text_trim(text);
			const blank = cord_text_is_blank(trimmed);
			if (blank && !files) return { ok: false, message: CORD_CHAT_MESSAGE_EMPTY_MESSAGE };
			const body = blank ? '' : trimmed;
			if (cord_text_length(body) > CORD_CHAT_MESSAGE_MAX) {
				return { ok: false, message: CORD_CHAT_MESSAGE_TOO_LONG_MESSAGE };
			}
			if (files) {
				const key = `local:${++this.#local_keys}`;
				const settled = files.ready().then((ready): Promise<CordTextSettled> | CordTextSettled => {
					if (!ready.ok) return { ok: false, status: 'failed', message: ready.message };
					if (this.#disposed) {
						return { ok: false, status: 'failed', message: CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE };
					}
					const { attachments } = ready;
					// every file taken off while it waited: words alone, or nothing
					if (!attachments.length && body === '') {
						return { ok: false, status: 'failed', message: CORD_CHAT_MESSAGE_EMPTY_MESSAGE };
					}
					return this.#post(key, body, files.nonce, attachments.length ? attachments : null);
				});
				return { ok: true, keep: true, settled };
			}
			const key = `local:${++this.#local_keys}`;
			// fresh per message, and kept: a retry repeats it, finding the first
			const nonce = crypto.randomUUID();
			this.unsent = [
				...this.unsent,
				{
					kind: 'message',
					key,
					message: null,
					body,
					status: 'pending',
					error: null,
					own: true,
					nonce
				}
			];
			return { ok: true, settled: this.#post(key, body, nonce, null) };
		});
	}

	/**
	 * Send a `failed` or `unknown` message again, under the same nonce, so
	 * one that did go through is answered rather than written twice. It shows
	 * as `pending` again meanwhile.
	 *
	 * @param key - the unsent entry's key
	 * @returns how it settles, or `null` when there's no such send to retry
	 */
	retry(key: string): Promise<CordTextSettled> | null {
		return untrack(() => {
			const entry = this.unsent.find((e) => e.key === key);
			if (!entry || entry.status === 'pending') return null;
			this.unsent = this.unsent.map((e) =>
				e.key === key ? { ...e, status: 'pending', error: null } : e
			);
			return this.#post(key, entry.body, entry.nonce, null);
		});
	}

	/**
	 * Queue a message to be written, and resolve to how it settled. Its entry in
	 * `unsent`, if it has one, is under `key`. Each send waits for the one on the
	 * wire to settle or stall (`#send_deadline`): the server runs a socket's
	 * requests concurrently, so two in flight could commit, and be numbered, in
	 * either order.
	 */
	#post(
		key: string,
		body: string,
		nonce: string,
		attachments: Array<CordChatAttachmentInput> | null
	): Promise<CordTextSettled> {
		return new Promise((settle) => {
			const send: CordChatQueuedSend = {
				key,
				body,
				nonce,
				attachments,
				written_at: this.#timers.now(),
				stalled: false,
				deadline: null,
				settle
			};
			send.deadline = this.#timers.set_timeout(
				() => this.#send_deadline(send),
				CORD_CHAT_SEND_DEADLINE
			);
			this.#queue.push(send);
			this.#pump();
		});
	}

	/** Put the oldest queued send on the wire, unless one is there. */
	#pump(): void {
		if (this.#in_flight) return;
		let send = this.#queue.shift();
		// one whose deadline has come is settled rather than going out late
		while (send && this.#timers.now() - send.written_at >= CORD_CHAT_SEND_DEADLINE) {
			this.#finish_unsent(send, CORD_CHAT_MESSAGE_DEADLINE_MESSAGE);
			send = this.#queue.shift();
		}
		if (!send) return;
		this.#in_flight = send;
		const { cord_id, space_id } = this;
		const { body, nonce, attachments } = send;
		this.#api
			.cord_chat_message_create(
				attachments
					? { cord_id, space_id, body, nonce, attachments }
					: { cord_id, space_id, body, nonce }
			)
			.then(
				(sent) => {
					if (!this.#disposed) {
						this.unsent = this.unsent.filter((e) => e.key !== send.key);
						// a push may have settled it first: then this merges nothing new;
						// one waiting for approval isn't in the log until it's approved
						if (sent.outcome === 'written') this.#merge([sent.message], send.key);
						else this.#on_held?.(sent.hold);
					}
					this.#finish(send, { ok: true });
				},
				(error: unknown) => {
					// a push or a catch-up found it written while this was failing (a
					// form's send with files has no entry, even once they're all taken off,
					// so it's found by its nonce)
					if (this.#is_written(send)) {
						this.#finish(send, { ok: true });
						return;
					}
					const failure = to_cord_chat_send_failure(error);
					this.#mark_unsent(send, failure.status, failure.message);
					if (is_cord_connection_failure(error) && this.#in_flight === send) {
						// what waits behind it would meet the same, so it's settled now,
						// without going out
						const words =
							failure.status === 'unknown' ? CORD_CHAT_MESSAGE_NOT_SENT_MESSAGE : failure.message;
						for (const queued of this.#queue.splice(0)) this.#finish_unsent(queued, words);
					}
					this.#finish(send, { ok: false, ...failure });
				}
			);
	}

	/**
	 * A send's deadline: one still queued is settled without going out
	 * (`#finish_unsent`); one on the wire stops holding the queue once
	 * `CORD_CHAT_SEND_STALL_MARGIN` more has passed.
	 */
	#send_deadline(send: CordChatQueuedSend): void {
		send.deadline = null;
		const index = this.#queue.indexOf(send);
		if (index !== -1) {
			this.#queue.splice(index, 1);
			this.#finish_unsent(send, CORD_CHAT_MESSAGE_DEADLINE_MESSAGE);
			return;
		}
		if (this.#in_flight !== send) return;
		if (!send.stalled) {
			// the socket gives up on a send it never sent at this same moment,
			// settling the queue; wait a moment for that first
			send.stalled = true;
			send.deadline = this.#timers.set_timeout(
				() => this.#send_deadline(send),
				CORD_CHAT_SEND_STALL_MARGIN
			);
			return;
		}
		// still unanswered: it stops holding the queue, and its answer still
		// settles it, whenever it comes
		this.#in_flight = null;
		this.#pump();
	}

	/** Settle `send`, and let the next one go if it held the queue. */
	#finish(send: CordChatQueuedSend, settled: CordTextSettled): void {
		if (send.deadline !== null) this.#timers.clear_timeout(send.deadline);
		send.deadline = null;
		send.settle(settled);
		if (this.#in_flight === send) {
			this.#in_flight = null;
			this.#pump();
		}
	}

	/**
	 * Settle `send`, taken off the queue before it went out, as `failed` with
	 * `error`, or as sent when an earlier try under its nonce was found written.
	 */
	#finish_unsent(send: CordChatQueuedSend, error: string): void {
		if (this.#is_written(send)) {
			this.#finish(send, { ok: true });
			return;
		}
		this.#mark_unsent(send, 'failed', error);
		this.#finish(send, { ok: false, status: 'failed', message: error });
	}

	/** Whether `send` is among the messages held: under its key, or as an own message with its nonce. */
	#is_written(send: CordChatQueuedSend): boolean {
		return this.messages.some(
			(e) => e.key === send.key || (e.own && e.message.nonce === send.nonce)
		);
	}

	/** Show the unsent entry of `send` as `status` with `error`, while the page is open. */
	#mark_unsent(send: CordChatQueuedSend, status: CordChatMessageStatus, error: string): void {
		if (this.#disposed) return;
		this.unsent = this.unsent.map((e) => (e.key === send.key ? { ...e, status, error } : e));
	}

	/**
	 * Open one of the signed-in actor's own messages for editing, closing any
	 * other. A message not yet sent, someone else's, or deleted isn't
	 * editable. Untracked.
	 *
	 * @param key - the message's entry key
	 * @returns whether it opened
	 */
	start_edit(key: string): boolean {
		return untrack(() => {
			const entry = this.messages.find((e) => e.key === key);
			if (!entry?.own || entry.message.deleted_at !== null) return false;
			this.editing = key;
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
	 * Save `text` as the new body of the message open for editing. Trimmed
	 * first (`cord_text.ts`); a blank one (unless the message carries files),
	 * one over `CORD_CHAT_MESSAGE_MAX`, and one for a message that's gone are
	 * refused with words and nothing sent, and one unchanged closes the edit,
	 * sending nothing. A taken one isn't shown until the server answers: then
	 * its row is merged and the edit closes, or it settles `failed` or `unknown`
	 * with words, the edit still open. One that waits for approval closes the
	 * edit with the message as it stands, its hold handed to `on_held`.
	 *
	 * @returns at once, whether it took the text, and how it will settle
	 */
	save_edit(text: string): CordTextSent {
		return untrack((): CordTextSent => {
			const key = this.editing;
			const entry = key === null ? undefined : this.messages.find((e) => e.key === key);
			const { cord_id, space_id } = this;
			if (!key || !entry || entry.message.deleted_at !== null) {
				return { ok: false, message: CORD_CHAT_EDIT_GONE_MESSAGE };
			}
			const trimmed = cord_text_trim(text);
			const blank = cord_text_is_blank(trimmed);
			// a message carrying files may keep them alone, as it may be written
			if (blank && !entry.message.attachments.length) {
				return { ok: false, message: CORD_CHAT_EDIT_EMPTY_MESSAGE };
			}
			const body = blank ? '' : trimmed;
			if (cord_text_length(body) > CORD_CHAT_MESSAGE_MAX) {
				return { ok: false, message: CORD_CHAT_EDIT_TOO_LONG_MESSAGE };
			}
			if (body === entry.message.body) {
				this.editing = null;
				return { ok: true, settled: Promise.resolve({ ok: true }) };
			}
			const message_id = entry.message.id;
			let thrown: unknown;
			const settled = this.message_update
				.run(message_id, async (signal) => {
					try {
						return await this.#api.cord_chat_message_update(
							{ cord_id, space_id, message_id, body },
							{ signal }
						);
					} catch (error) {
						thrown = error;
						throw error;
					}
				})
				.then((output): CordTextSettled => {
					if (!output) {
						return thrown === undefined
							? { ok: false, status: 'failed', message: CORD_CHAT_EDIT_GONE_MESSAGE }
							: { ok: false, ...to_cord_edit_failure(thrown) };
					}
					if (!this.#disposed) {
						// an edit waiting for approval leaves the message as it stands
						if (output.outcome === 'written') this.#merge([output.message]);
						else this.#on_held?.(output.hold);
						if (this.editing === key) this.editing = null;
					}
					return { ok: true };
				});
			return { ok: true, settled };
		});
	}

	/**
	 * Delete the message `key`, merging the tombstone the server answers.
	 * One not yet sent or already deleted asks nothing. The server judges whether
	 * it's the caller's to delete; a refusal is on `message_delete`. Reads nothing
	 * trackably.
	 *
	 * @returns whether the server confirmed it
	 */
	async delete_message(key: string): Promise<boolean> {
		const target = untrack(() => {
			const entry = this.messages.find((e) => e.key === key);
			if (!entry || entry.message.deleted_at !== null) return null;
			return { cord_id: this.cord_id, space_id: this.space_id, message_id: entry.message.id };
		});
		if (!target) return false;
		const output = await this.message_delete.run(target.message_id, (signal) =>
			this.#api.cord_chat_message_delete(target, { signal })
		);
		if (!output) return false;
		if (!this.#disposed) this.#merge([output.message]);
		return true;
	}

	/**
	 * Add the signed-in actor's reaction `emoji` to the message `key`, or take
	 * it back when they have it, merging the reactions the server answers. A
	 * message not yet sent, a deleted one, and one with no signed-in actor
	 * known ask nothing, as does one whose write for that emoji is on its way.
	 * A refusal is on `reaction`. Reads nothing trackably.
	 *
	 * @returns whether the server confirmed it
	 */
	async react(key: string, emoji: CordReactionEmoji): Promise<boolean> {
		const target = untrack(() => {
			const entry = this.messages.find((e) => e.key === key);
			const { cord_id, space_id } = this;
			const self = this.#get_self_actor_id();
			if (!entry || entry.message.deleted_at !== null || !self) return null;
			const { id: message_id } = entry.message;
			const slot_key = to_cord_chat_reaction_key(message_id, emoji);
			if (this.reaction.loading(slot_key)) return null;
			const add = !entry.message.reactions.some(
				(r) => r.emoji === emoji && r.actor_ids.includes(self)
			);
			return { input: { cord_id, space_id, message_id, emoji }, add, slot_key };
		});
		if (!target) return false;
		const { input, add, slot_key } = target;
		const output = await this.reaction.run(slot_key, (signal) =>
			add
				? this.#api.cord_chat_reaction_add(input, { signal })
				: this.#api.cord_chat_reaction_remove(input, { signal })
		);
		if (!output) return false;
		if (!this.#disposed) this.#merge_reactions([output]);
		return true;
	}

	/**
	 * Take nothing more, as the page closes: abort what's being read or
	 * changed, stop the timers, and settle the sends waiting their turn as
	 * `failed`, unsent. One on the wire settles by its answer, which changes
	 * nothing here.
	 */
	dispose(): void {
		this.#disposed = true;
		this.load.reset();
		this.earlier.reset();
		this.message_update.reset();
		this.message_delete.reset();
		this.reaction.reset();
		this.#catch_up.reset();
		if (this.#open_wait_timer !== null) this.#timers.clear_timeout(this.#open_wait_timer);
		this.#open_wait_timer = null;
		if (this.#gap_timer !== null) this.#timers.clear_timeout(this.#gap_timer);
		this.#gap_timer = null;
		// the sends not yet on the wire stop; one on it settles by its answer
		for (const queued of this.#queue.splice(0)) {
			if (queued.deadline !== null) this.#timers.clear_timeout(queued.deadline);
			queued.deadline = null;
			queued.settle({ ok: false, status: 'failed', message: CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE });
		}
		if (this.#in_flight) {
			if (this.#in_flight.deadline !== null) this.#timers.clear_timeout(this.#in_flight.deadline);
			this.#in_flight.deadline = null;
			this.#in_flight = null;
		}
	}

	/**
	 * Merge messages into `messages` by `seq`, by the module doc's rules. One
	 * already there keeps its key; a new one takes `own_key` (this tab's own
	 * send), else the key of the send it settles, else its id. A higher `revision`
	 * forgets a refused delete's failure, and a delete closes an edit open on it.
	 * Then hold or fill a gap it opened, hiding only gaps above `shown_to`, by
	 * default the newest `seq` before the merge.
	 */
	#merge(
		incoming: ReadonlyArray<CordChatMessageJson>,
		own_key?: string,
		shown_to = this.messages.at(-1)?.message.seq ?? 0
	): void {
		if (!incoming.length) return;
		const by_seq = new Map(this.messages.map((e) => [e.message.seq, e]));
		const self = this.#get_self_actor_id();
		let unsent = this.unsent;
		const landed: Array<string> = [];
		for (const incoming_message of incoming) {
			let message = incoming_message;
			const existing = by_seq.get(message.seq);
			if (existing) {
				const held = existing.message;
				// a late page or an out-of-order push never undoes an edit or a
				// delete, nor, at the same revision, a purge's null author (a page
				// read before it)
				const body_newer =
					message.revision > held.revision ||
					(message.revision === held.revision &&
						!(held.author_id === null && message.author_id !== null));
				// the reactions go by their own revision, apart from the body's
				const reactions_newer = message.reaction_revision > held.reaction_revision;
				if (!body_newer && !reactions_newer) continue;
				const body_from = body_newer ? message : held;
				const reactions_from = reactions_newer ? message : held;
				message =
					body_from === reactions_from
						? body_from
						: {
								...body_from,
								reaction_revision: reactions_from.reaction_revision,
								reactions: reactions_from.reactions
							};
				// a change to it since a delete was refused leaves those words behind
				if (message.revision > held.revision && this.message_delete.failed(message.id)) {
					this.message_delete.delete(message.id);
				}
				if (reactions_newer) this.#forget_reaction_failures(message.id);
			} else {
				// a reaction push that came before the message did
				const early = this.#early_reactions.get(message.seq);
				if (early) {
					this.#early_reactions.delete(message.seq);
					if (
						early.message_id === message.id &&
						early.reaction_revision > message.reaction_revision
					) {
						message = {
							...message,
							reaction_revision: early.reaction_revision,
							reactions: early.reactions
						};
					}
				}
			}
			// a deleted message holds no reactions, whatever a copy says
			if (message.deleted_at !== null && message.reactions.length) {
				message = { ...message, reactions: [] };
			}
			// only the signed-in actor's own message settles a send by its nonce:
			// every reader sees the nonces, so anyone could repeat one
			const by_self = self !== null && message.author_id === self;
			// one held already counts too: it may have come before the actor was known
			const newly_own = by_self && !existing?.own;
			const sent = newly_own ? unsent.find((e) => e.nonce === message.nonce) : undefined;
			if (sent) unsent = unsent.filter((e) => e !== sent);
			if (newly_own) landed.push(message.nonce);
			by_seq.set(message.seq, {
				kind: 'message',
				key: existing?.key ?? own_key ?? sent?.key ?? message.id,
				message,
				body: message.body,
				status: 'sent',
				error: null,
				own: (existing?.own ?? false) || own_key !== undefined || by_self
			});
		}
		if (unsent !== this.unsent) this.unsent = unsent;
		this.messages = Array.from(by_seq.values()).sort((a, b) => a.message.seq - b.message.seq);
		if (this.editing !== null) {
			const editing = this.messages.find((e) => e.key === this.editing);
			if (editing && editing.message.deleted_at !== null) this.editing = null;
		}
		this.#check_gaps(shown_to);
		this.#maybe_mark();
		if (this.#on_own_landed) for (const nonce of landed) this.#on_own_landed(nonce);
	}

	/**
	 * Merge reaction snapshots by `seq`: a message held takes one whose
	 * `reaction_revision` is higher than its own, unless it's deleted; one not
	 * held yet keeps the highest for when it arrives (the module doc).
	 */
	#merge_reactions(snapshots: ReadonlyArray<CordChatReactionSnapshot>): void {
		if (!snapshots.length) return;
		let messages: Array<CordChatMessageEntry> | null = null;
		for (const snapshot of snapshots) {
			const list = messages ?? this.messages;
			const index = list.findIndex((e) => e.message.seq === snapshot.seq);
			if (index === -1) {
				const early = this.#early_reactions.get(snapshot.seq);
				if (early && early.reaction_revision >= snapshot.reaction_revision) continue;
				// re-set, so the newest kept goes last and the oldest is dropped first
				this.#early_reactions.delete(snapshot.seq);
				this.#early_reactions.set(snapshot.seq, snapshot);
				if (this.#early_reactions.size > CORD_CHAT_HELD_PUSHES_MAX) {
					const [oldest] = this.#early_reactions.keys();
					if (oldest !== undefined) this.#early_reactions.delete(oldest);
				}
				continue;
			}
			const entry = list[index]!;
			const held = entry.message;
			if (held.id !== snapshot.message_id || held.deleted_at !== null) continue;
			if (snapshot.reaction_revision <= held.reaction_revision) continue;
			messages ??= [...this.messages];
			messages[index] = {
				...entry,
				message: {
					...held,
					reaction_revision: snapshot.reaction_revision,
					reactions: snapshot.reactions
				}
			};
			this.#forget_reaction_failures(held.id);
		}
		if (messages) this.messages = messages;
	}

	/** A change to a message's reactions leaves a refused reaction's words behind. */
	#forget_reaction_failures(message_id: Uuid): void {
		for (const emoji of CORD_REACTION_EMOJIS) {
			const key = to_cord_chat_reaction_key(message_id, emoji);
			if (this.reaction.failed(key)) this.reaction.delete(key);
		}
	}

	/** The `seq` just before the window: the earliest loaded's, or `0` once nothing lies earlier. */
	#window_start(): number {
		return this.has_earlier ? (this.messages[0]?.message.seq ?? 1) - 1 : 0;
	}

	/**
	 * The newest `seq` held with every one before it, down to the earliest
	 * loaded (or down to the first, once nothing lies earlier): what a gap's
	 * fill reads after. `0` when that's none.
	 */
	#edge(): number {
		const { messages } = this;
		let edge = this.#window_start();
		for (const entry of messages) {
			const { seq } = entry.message;
			if (seq === edge + 1) edge = seq;
			else if (seq > edge + 1) break;
		}
		return edge;
	}

	/** Whether messages are missing past the edge. */
	#has_gap(): boolean {
		return (this.messages.at(-1)?.message.seq ?? 0) > this.#edge();
	}

	/**
	 * Hold a gap past the edge back for `CORD_CHAT_GAP_GRACE`, then read to
	 * fill it; let go once none is left. Only once the newest page has loaded.
	 * A hold hides only the gaps above `shown_to`, the newest `seq` the log
	 * showed before, so a marker already showing stays.
	 */
	#check_gaps(shown_to: number): void {
		if (!this.loaded) return;
		if (!this.#has_gap()) {
			if (this.#gap_timer !== null) this.#timers.clear_timeout(this.#gap_timer);
			this.#gap_timer = null;
			this.gaps_held = false;
			return;
		}
		if (this.#gap_timer !== null || this.#filling || this.#catch_up.stopped) return;
		this.#gaps_shown_to = shown_to;
		this.gaps_held = true;
		this.#gap_timer = this.#timers.set_timeout(() => {
			this.#gap_timer = null;
			// a failed read waiting out its backoff fills the gap too, and a push
			// must not cut the wait short
			if (!this.#has_gap() || this.#catch_up.retrying) {
				this.gaps_held = false;
				return;
			}
			this.#filling = true;
			const newest = this.messages.at(-1)?.message.seq ?? 0;
			void this.#catch_up.run().then(() => {
				if (this.#disposed) return;
				this.#filling = false;
				this.gaps_held = false;
				// a gap past what the fill set out to reach (pushed meanwhile) is
				// held afresh; one it couldn't fill shows until a later push or
				// catch-up does, so a gap that stays never loops
				if ((this.messages.at(-1)?.message.seq ?? 0) > newest) this.#check_gaps(newest);
			});
		}, CORD_CHAT_GAP_GRACE);
	}

	/**
	 * Catch up again after a read found the space wasn't there for the reader,
	 * once the page has found it's still shown (`on_space_gone`'s reload). Reads
	 * nothing when the newest page never loaded: call `fetch` for that. Untracked.
	 */
	resume(): void {
		this.#catch_up.resume();
	}

	/**
	 * Stop catching up for a space a refused read (`error`) says isn't there
	 * for the reader, and tell the page; any other error does nothing.
	 */
	#check_space_gone(error: unknown): void {
		if (!is_cord_space_gone(error)) return;
		this.#catch_up.stop();
		this.#reread = null;
		try {
			this.#on_space_gone?.();
		} catch (error) {
			this.#log?.error('[cord_chat] on_space_gone failed:', error);
		}
	}

	/**
	 * Read what pushes may have missed, page by page until there are no more:
	 * with `missed_since`, the window from its start, or from where a failed
	 * read for that subscription got to, through the newest; without it, only
	 * the messages past the edge, to fill a gap.
	 */
	async #read_missed(signal: AbortSignal, missed_since: number | null): Promise<void> {
		const { cord_id, space_id } = this;
		if (missed_since === null) this.#reread = null;
		else if (this.#reread?.since !== missed_since) {
			this.#reread = { since: missed_since, after_seq: this.#window_start() };
		}
		const reread = this.#reread;
		let after_seq = reread?.after_seq ?? this.#edge();
		try {
			for (;;) {
				const page = await this.#api.cord_chat_message_find(
					{ cord_id, space_id, after_seq, limit: CORD_CHAT_MESSAGE_FIND_LIMIT_MAX },
					{ signal }
				);
				if (signal.aborted) return;
				this.#merge(page.messages);
				const read_to = reread ? (page.messages.at(-1)?.seq ?? after_seq) : this.#edge();
				// a page that moved nothing ends it, whatever it says lies past it
				if (!page.has_more || read_to <= after_seq) break;
				after_seq = read_to;
				if (reread) reread.after_seq = after_seq;
			}
		} catch (error) {
			if (!signal.aborted && !is_cord_space_gone(error)) {
				this.#log?.warn('[cord_chat] catching up failed:', error);
			}
			throw error;
		}
		this.#reread = null;
	}
}

/**
 * The log of a chat space: `messages`, given in `seq` order, with a `gap`
 * wherever two neighbours' `seq`s aren't consecutive, and a `divider` above the
 * first message in `divider`'s range someone else wrote and nobody deleted (as
 * the server counts what's unread), then `unsent`.
 *
 * @param show_gaps_to - mark only the gaps before a message whose `seq` is at
 *   most this; all by default
 * @param divider - the messages that were unread as the space opened; `null`
 *   or omitted, no divider
 */
export const to_cord_chat_log = (
	messages: ReadonlyArray<CordChatMessageEntry>,
	unsent: ReadonlyArray<CordChatUnsentEntry>,
	show_gaps_to = Infinity,
	divider: CordChatDividerRange | null = null
): Array<CordChatLogEntry> => {
	const log: Array<CordChatLogEntry> = [];
	let previous: number | null = null;
	let divided = false;
	for (const entry of messages) {
		const seq = entry.message.seq;
		if (seq <= show_gaps_to && previous !== null && seq > previous + 1) {
			log.push({ kind: 'gap', key: `gap:${seq}` });
		}
		if (
			divider &&
			!divided &&
			!entry.own &&
			entry.message.deleted_at === null &&
			seq > divider.after &&
			seq <= divider.through
		) {
			log.push({ kind: 'divider', key: 'divider' });
			divided = true;
		}
		log.push(entry);
		previous = seq;
	}
	log.push(...unsent);
	return log;
};
