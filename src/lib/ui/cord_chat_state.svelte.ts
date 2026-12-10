/**
 * Reactive state for one open chat space: its messages as far back as
 * they've loaded, and sending.
 *
 * A chat space's page (`CordChatSpace.svelte`) builds one. `fetch` loads the
 * newest page, `load_earlier` the page before the earliest loaded, `send`
 * writes a message, and `receive` takes one pushed as it's written
 * (`cord_chat_event`, routed by the root's `CordSubscriptionsState`).
 * Messages are ordered by their `seq` always, the order they committed in,
 * never by time; a message seen twice (pages that overlap, a send a later
 * page or a push also holds) is one entry, keeping the key it was first
 * shown under, so a log doesn't redraw it.
 *
 * `send` answers at once whether it took the text (`CordTextSent`, as
 * `CordCallState.send_text` does): it refuses a blank one or one over
 * `CORD_CHAT_MESSAGE_MAX` (`cord_text.ts`), and one before the space has
 * opened. A taken one shows at once in `unsent` as `pending`, after every
 * message with a `seq`, and settles as `sent`, joining the messages by the
 * `seq` the server gave it, or as `failed` or `unknown` (the connection
 * dropped on its way) with words, staying in `unsent`. Sends go one at a
 * time, each once the one before it is answered, so a burst is numbered in
 * the order it was written (the server runs a socket's requests
 * concurrently, and numbers messages as they commit); one that fails for
 * the connection fails the ones waiting behind it at once, unsent. No
 * queued send waits past `CORD_CHAT_SEND_DEADLINE` from when it was
 * written, and a send on the wire holds the ones behind it at most
 * `CORD_CHAT_SEND_STALL_MARGIN` past its own. Each send carries a nonce of its
 * own, which the message keeps: a message the signed-in actor wrote
 * (`get_self_actor_id`) that comes in by a push or a page with the nonce
 * of one still in `unsent` is that send, settling it as sent under its
 * first key. Only theirs: every reader sees the nonces, so another member
 * could repeat one, and with no actor known nothing settles by nonce. A
 * message is `own` when the signed-in actor wrote it. So the author's tab,
 * which hears its own message pushed before its send is answered, shows
 * it once, and a send the connection lost (`unknown`) settles once a
 * catch-up finds it.
 * `retry` sends a `failed` or `unknown` one again with the same nonce, which
 * the server answers with the message it already wrote, if it did.
 *
 * **Files.** A `send` may carry files (`CordChatSendFiles`, from the form's
 * `CordAttachmentUploads`): then a blank text is taken too, as the empty
 * body a message of files alone has, and the send isn't optimistic. It shows
 * in no entry; the form keeps its text and files (`CordTextSent`'s `keep`)
 * while the files finish uploading, then the create goes through the same
 * queue, carrying the files by hash under the form's nonce, and the message
 * shows once the server answers or pushes it. One that fails settles with
 * words for the form, which sends it again under the same nonce, with the
 * same hashes. An edit never changes a message's files, and may leave a
 * message that carries some with no words. Each message of the signed-in
 * actor's is told as it's first held (`on_own_landed`, by its nonce), so a
 * form still holding a send whose outcome was unknown lets it go once it's
 * found written.
 *
 * **Revisions.** A message changes after it's written: its author edits it,
 * or it's deleted, by its author or by an owner or steward, leaving a
 * tombstone in its place (an empty body, `deleted_at` set). Each change
 * bumps its `revision` and is pushed like a new message, and pushes and
 * pages race, so a copy of a message replaces the one held only when its
 * `revision` is at least as high: a late page or an out-of-order push never
 * brings back text an edit or a delete took away. An equal one replaces it,
 * since a purge nulls a message's author without a new revision, except
 * that a null author held stays (a page read before the purge). A push for
 * a message older than the earliest loaded, while earlier ones are still to
 * load, is dropped: the page that loads it brings its current copy. A push
 * that comes while a page is on its way that could decide that (the newest
 * page, before it has loaded; an earlier page, for a push below the
 * earliest held) waits for that page, then goes through the same rule, so
 * a page read before an edit or a delete committed can't bring the old text
 * back, and an old message's push can't open a false gap ahead of the
 * newest page. At most `CORD_CHAT_HELD_PUSHES_MAX` wait, the oldest dropped
 * past that.
 *
 * **Editing and deleting.** One of the signed-in actor's own messages at a
 * time is open for editing (`editing`, its entry's key; `start_edit`,
 * `cancel_edit`). `save_edit` answers as `send` does, refusing a blank text
 * (unless the message carries files) or one over `CORD_CHAT_MESSAGE_MAX`
 * with words, but isn't optimistic: the
 * message keeps its text until the server answers, then takes the row it
 * answers, and the edit closes; a failure keeps it open with words. An
 * unchanged text just closes it. `delete_message` deletes one, the caller's
 * own or, for an owner or steward, another's the tiers allow (the server
 * judges), merging the tombstone it answers. Each runs on a keyed slot by
 * the message's id (`message_update`, `message_delete`), whose failure a
 * component words. An edit open on a message that's deleted closes.
 *
 * **Reactions.** A message's reactions (`reactions`, from the palette) change
 * apart from its body, under their own `reaction_revision`, and arrive in
 * every copy of the message (a page, a push) and on their own
 * (`receive_reactions`, a `cord_chat_reaction_event`; a reaction verb's
 * answer). Of every copy, the message keeps the reactions with the higher
 * `reaction_revision`, an equal one keeping those held, whichever copy its
 * body came from, so a late edit's push never brings back reactions since
 * taken back. A deleted message holds none. A reaction push goes through the
 * same holds as a message's: it waits for a page on its way, and one older
 * than the earliest loaded is dropped while earlier ones are still to load.
 * One for a message not yet held (a push can still be on its way, or it
 * sits in a gap) is kept until the message arrives, at most
 * `CORD_CHAT_HELD_PUSHES_MAX` of them, since the message's copy may predate
 * it. A residual: a purged reactor's chip stays until the message's
 * reactions next change or the space is reloaded, since a purge takes their
 * reactions without bumping `reaction_revision`, and an equal revision keeps
 * the copy held. `react` adds the signed-in actor's reaction with an emoji, or takes it
 * back when they have it, on a keyed slot per message and emoji
 * (`reaction`, keyed by `to_cord_chat_reaction_key`); it isn't optimistic,
 * so the reactions change once the server answers. A message not yet sent
 * takes none.
 *
 * **Catching up.** A push reaches the space only while its cord is
 * subscribed on the socket's current connection, so whatever was written
 * before that is read: once the cord's subscription is answered
 * (`set_subscribed`, the token `CordSubscriptionsState.subscribed_since`
 * gives, which changes on every new connection), and the newest page has
 * loaded, the state reads every message after the last one it holds
 * without a break, page by page until there are no more. A newest page
 * read after that subscription was answered already covers it. A read the
 * server refuses because the space isn't there for the reader
 * (`cord_space_not_found`: deleted, or closed to them since it opened, or
 * `cord_not_found`, out of the cord) is never tried again: the state stops
 * catching up and filling gaps for that space and says so (`on_space_gone`),
 * so the page can load the cord's spaces again and show the space as gone;
 * if the space is still there after that (the refusal was a passing one,
 * such as a moment's closing and reopening), `resume` starts again.
 *
 * **Gaps.** A `seq` leaves no gap a committed message doesn't fill, so
 * where two loaded messages' `seq`s aren't consecutive, messages are
 * missing there. Pushes can arrive out of order (the server sends each
 * once its write commits, and two commits' pushes race), so a gap past the
 * messages held without a break is held back for `CORD_CHAT_GAP_GRACE`
 * (`gaps_held`), then read to fill it; `entries` puts a `gap` marker only
 * where one is left once that read settles (it failed, or more is still on
 * its way). A hold hides only gaps newer than the log showed when it
 * began, so a marker already showing stays through a later push.
 *
 * **Reading.** The reader's marker as the space opened (`set_read_seq`,
 * from the root's `CordChatReadState`) is kept for as long as it stays
 * open (`opened_read_seq`): `entries` puts a `divider` above the first
 * message past it that someone else wrote, among the messages already
 * written when the space opened (up to `opened_seq`), so it marks what was
 * unread then and doesn't move as the reader reads; nothing was unread, no
 * divider.
 *
 * **Opening.** Where the log opens (`opened_at`) is settled once the newest
 * page has loaded and the marker is known: with something unread, the state
 * first reads back to the marker when the newest page doesn't reach it, in
 * one page of at most `CORD_CHAT_MESSAGE_LIST_LIMIT_MAX` messages, the one
 * read just before the first unread included; then it opens at the
 * `divider`. A marker further back than that page reaches opens at the
 * earliest message loaded, the divider at its top and earlier messages
 * loading as they do. With nothing unread, it opens at the `bottom`. A state
 * built without `mark_read` opens at the bottom at once, and one whose
 * marker isn't known `CORD_CHAT_OPEN_READ_WAIT` after its newest page has
 * loaded opens at the bottom with no divider. A log open at the bottom
 * shows no divider: a marker that arrives after the wait adds none, since
 * the reader is already at the newest, and lets what's seen be marked.
 *
 * **Marking read.** A message counts as read once it has been in view while
 * the page is visible: while the log's bottom is in view
 * (`set_bottom_in_view`) and the page is visible (`set_visible`), once the
 * log has opened and its marker is known, the state asks to mark the space
 * read through the newest message held without a break (`mark_read`), never
 * past a gap, on every message merged and every change of either. So
 * reading down to the bottom marks everything above it. The root state
 * sends only what moves its marker, so asking again is cheap, and a mark
 * that failed is asked again on the next of those.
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
import { KeyedAsyncSlot } from '@fuzdev/fuz_app/ui/keyed_async_slot.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import type { FrontendActionsApi } from '../action_metatypes.ts';
import {
	CORD_CHAT_MESSAGE_LIST_LIMIT_MAX,
	CORD_CHAT_MESSAGE_MAX,
	CORD_CHAT_REACTION_EMOJIS,
	ERROR_CORD_NOT_FOUND,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordChatAttachmentInput,
	type CordChatEventParams,
	type CordChatMessageDeleteOutput,
	type CordChatMessageJson,
	type CordChatMessageUpdateOutput,
	type CordChatReactionEmoji,
	type CordChatReactionEventParams,
	type CordChatReactionOutput
} from '../cord_action_specs.ts';
import { cord_text_is_blank, cord_text_length, cord_text_trim } from '../cord_text.ts';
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
	rpc_error_reason,
	to_cord_chat_edit_failure,
	to_cord_chat_send_failure
} from './cord_errors.ts';
import { CORD_SOCKET_WAIT_TIMEOUT } from './cord_socket.svelte.ts';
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
 * How long a send may wait, from when it was written, behind the ones
 * before it to go out, in milliseconds: a queued send still waiting then
 * fails unsent. The socket's own wait for a connection, so a send written
 * offline fails about when the socket would give up on it. One on the wire
 * still unanswered then holds the ones behind it for
 * `CORD_CHAT_SEND_STALL_MARGIN` more, so the socket's own give-up at the
 * same moment lands first and fails them together, with its words; only a
 * send still unanswered after that stops holding them.
 */
export const CORD_CHAT_SEND_DEADLINE = CORD_SOCKET_WAIT_TIMEOUT;

/**
 * How long past its deadline a send still on the wire holds the ones
 * behind it, in milliseconds (`CORD_CHAT_SEND_DEADLINE`).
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
 * The most pushes that wait for a page on its way (the module doc), the
 * oldest dropped past it: a burst that big while one page loads is far past
 * what a space sees. A dropped new message's comes back through a gap's read
 * or a catch-up; a dropped edit or delete can leave a page's older copy
 * showing until the space opens again.
 */
export const CORD_CHAT_HELD_PUSHES_MAX = 1_000;

/** How long after a failed catch-up it's tried again, at first, in milliseconds. */
export const CORD_CHAT_CATCH_UP_RETRY_DELAY = 2_000;

/** The longest wait between tries of a catch-up that keeps failing, in milliseconds. */
export const CORD_CHAT_CATCH_UP_RETRY_DELAY_MAX = 60_000;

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
export const to_cord_chat_reaction_key = (message_id: Uuid, emoji: CordChatReactionEmoji): string =>
	`${message_id}:${emoji}`;

/** A send waiting its turn, or on the wire. */
interface CordChatQueuedSend {
	cord_id: Uuid;
	space_id: Uuid;
	key: string;
	body: string;
	nonce: string;
	/** The files it carries, `null` with none; such a send shows in no entry until it lands. */
	attachments: Array<CordChatAttachmentInput> | null;
	/** When it was written (or retried), by `CordChatTimers.now`. */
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

/** The clock and timers a gap, a catch-up's retry, and a send's deadline wait on. */
export interface CordChatTimers {
	now: () => number;
	set_timeout: (callback: () => void, ms: number) => unknown;
	clear_timeout: (handle: unknown) => void;
}

const default_timers: CordChatTimers = {
	now: () => Date.now(),
	set_timeout: (callback, ms) => setTimeout(callback, ms),
	clear_timeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

/**
 * The files a `send` carries: the message's key, kept by the form across
 * its retries (`CordAttachmentUploads.nonce`), and what waits for the files
 * to upload, answering what the create names or words for why it can't go
 * (`CordAttachmentUploads.ready`).
 */
export interface CordChatSendFiles {
	nonce: string;
	ready: () => Promise<
		Result<{ attachments: Array<CordChatAttachmentInput> }, { message: string }>
	>;
}

/** What `CordChatState` needs. */
export interface CordChatStateOptions {
	api: ThrowingApi<FrontendActionsApi>;
	timers?: CordChatTimers;
	/**
	 * The signed-in actor: a message of theirs is this tab's own, and only one
	 * of theirs settles a send by its nonce, since every reader sees the
	 * nonces. `null` while unknown; then nothing settles by nonce.
	 */
	get_self_actor_id?: () => Uuid | null;
	/**
	 * Marks the space read through a `seq` its reader has seen (the root's
	 * `CordChatReadState.mark_read`); omitted, nothing is marked.
	 */
	mark_read?: (cord_id: Uuid, space_id: Uuid, seq: number) => void;
	/**
	 * Called once when a read finds the space isn't there for the reader
	 * anymore (the module doc's catching up), so the page can load the cord's
	 * spaces again; omitted, nothing is told.
	 */
	on_space_gone?: (cord_id: Uuid, space_id: Uuid) => void;
	/**
	 * Called with the nonce of each message of the signed-in actor's as it's
	 * first held, however it came (an answer, a push, a page), so a form
	 * holding a send under that nonce can let it go; omitted, nothing is told.
	 */
	on_own_landed?: (nonce: string) => void;
	/** Where a failed catch-up goes; `null` or omitted, nowhere. */
	log?: Logger | null;
}

/** An open chat space's messages, and sending. See the module doc. */
export class CordChatState {
	readonly #api: ThrowingApi<FrontendActionsApi>;
	readonly #timers: CordChatTimers;
	readonly #get_self_actor_id: () => Uuid | null;
	readonly #mark_read: ((cord_id: Uuid, space_id: Uuid, seq: number) => void) | null;
	readonly #on_space_gone: ((cord_id: Uuid, space_id: Uuid) => void) | null;
	readonly #on_own_landed: ((nonce: string) => void) | null;
	readonly #log: Logger | null;

	/** The newest page's load. */
	readonly list: AsyncSlot = new AsyncSlot();
	/** An earlier page's load. */
	readonly earlier: AsyncSlot = new AsyncSlot();
	/** Edits, by the message's id. */
	readonly message_update: KeyedAsyncSlot<Uuid, CordChatMessageUpdateOutput> = new KeyedAsyncSlot();
	/** Deletes, by the message's id. */
	readonly message_delete: KeyedAsyncSlot<Uuid, CordChatMessageDeleteOutput> = new KeyedAsyncSlot();
	/** Reactions added or taken back, by `to_cord_chat_reaction_key`. */
	readonly reaction: KeyedAsyncSlot<string, CordChatReactionOutput> = new KeyedAsyncSlot();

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
			this.opened_read_seq === null ||
				this.opened_at === 'bottom' ||
				!this.space_id ||
				!this.is_loaded(this.space_id)
				? null
				: { after: this.opened_read_seq, through: this.opened_seq }
		)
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
	/** Bumped each time the state forgets a space, so a catch-up for it stops. */
	#epoch = 0;
	/** The token of the cord's subscription on the current connection, else `null`. */
	#subscribed_since: number | null = null;
	/** The subscription token the messages are caught up to. */
	#caught_up_since: number | null = null;
	/** The subscription token the running catch-up reads for. */
	#catching_up_since: number | null = null;
	/** A read found the space isn't there for the reader: no more catching up. */
	#space_gone = false;
	#catch_up_promise: Promise<void> | null = null;
	#catch_up_again = false;
	#catch_up_retry_timer: unknown = null;
	#catch_up_retry_delay = CORD_CHAT_CATCH_UP_RETRY_DELAY;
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
		this.#timers = options.timers ?? default_timers;
		this.#get_self_actor_id = options.get_self_actor_id ?? (() => null);
		this.#mark_read = options.mark_read ?? null;
		this.#on_space_gone = options.on_space_gone ?? null;
		this.#on_own_landed = options.on_own_landed ?? null;
		this.#log = options.log ?? null;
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
		// the subscription this page is read under: a page read after it covers it
		const since = untrack(() => {
			if (this.space_id !== space_id || this.cord_id !== cord_id) this.#forget();
			this.cord_id = cord_id;
			this.space_id = space_id;
			return this.#subscribed_since;
		});
		await this.list.run(async (signal) => {
			const page = await this.#api.cord_chat_message_list({ cord_id, space_id }, { signal });
			if (signal.aborted || !this.#is_on(cord_id, space_id)) return;
			const first = this.loaded_space_id !== space_id;
			if (first) {
				this.has_earlier = page.has_more;
				this.opened_seq = page.messages.reduce((max, m) => Math.max(max, m.seq), 0);
				this.loaded_space_id = space_id;
			}
			if (since !== null && since === this.#subscribed_since) this.#caught_up_since = since;
			// before its first page the log showed nothing, so every gap is held
			this.#merge(page.messages, undefined, first ? 0 : undefined);
			this.#merge_held_pushes();
			this.#maybe_open();
			this.#maybe_mark();
			this.#maybe_catch_up();
		});
		// the newest page refused for a space that isn't there is told as a
		// catch-up's is; its error stays on `list`
		if (this.#is_on(cord_id, space_id) && is_cord_space_gone(this.list.error_data)) {
			this.#stop_space_gone();
		}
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
			if (!this.#is_on(params.cord_id, params.space_id)) return;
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
	 * (`cord_chat_reaction_event`): kept when their `reaction_revision` is
	 * higher than the message's, under the same holds as `receive`, and kept
	 * for a message not yet held until it arrives (the module doc). Untracked.
	 */
	receive_reactions(params: CordChatReactionEventParams): void {
		untrack(() => {
			if (!this.#is_on(params.cord_id, params.space_id)) return;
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
		if (!this.space_id || !this.is_loaded(this.space_id)) return true;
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
		if (!this.#held_pushes.length || !this.space_id || !this.is_loaded(this.space_id)) return;
		if (this.earlier.loading) return;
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
		untrack(() => {
			this.#subscribed_since = since;
			this.#maybe_catch_up();
		});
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
			if (read_seq === null || this.opened_read_seq !== null || !this.space_id) return;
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
	 * state drops what doesn't move its marker.
	 */
	#maybe_mark(): void {
		if (!this.#mark_read || !this.#bottom_in_view || !this.#visible) return;
		const { cord_id, space_id } = this;
		if (!cord_id || !space_id || !this.is_loaded(space_id)) return;
		if (this.opened_at === null || this.opened_read_seq === null) return;
		const edge = this.#edge();
		if (edge > 0) this.#mark_read(cord_id, space_id, edge);
	}

	/** Settle where the log opens, once it can be (the module doc). */
	#maybe_open(): void {
		if (this.opened_at !== null || this.#opening) return;
		const { cord_id, space_id } = this;
		if (!cord_id || !space_id || !this.is_loaded(space_id)) return;
		const read_seq = this.opened_read_seq;
		if (read_seq === null) {
			if (!this.#mark_read || this.#open_wait_expired) {
				this.#settle_open();
			} else if (this.#open_wait_timer === null) {
				const epoch = this.#epoch;
				this.#open_wait_timer = this.#timers.set_timeout(() => {
					if (epoch !== this.#epoch) return;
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
			const epoch = this.#epoch;
			void this.earlier
				.run(async (signal) => {
					const page = await this.#api.cord_chat_message_list(
						{
							cord_id,
							space_id,
							before_seq: first,
							limit: Math.min(first - read_seq, CORD_CHAT_MESSAGE_LIST_LIMIT_MAX)
						},
						{ signal }
					);
					if (signal.aborted || !this.#is_on(cord_id, space_id)) return;
					this.#merge(page.messages);
					this.has_earlier = page.has_more;
					this.#merge_held_pushes();
				})
				.then(() => {
					if (epoch !== this.#epoch) return;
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
			this.#merge_held_pushes();
		});
		if (this.#is_on(cord_id, space_id)) this.#replay_held_pushes();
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
	send(text: string, files?: CordChatSendFiles): CordTextSent {
		return untrack((): CordTextSent => {
			const trimmed = cord_text_trim(text);
			const blank = cord_text_is_blank(trimmed);
			if (blank && !files) return { ok: false, message: CORD_CHAT_MESSAGE_EMPTY_MESSAGE };
			const body = blank ? '' : trimmed;
			if (cord_text_length(body) > CORD_CHAT_MESSAGE_MAX) {
				return { ok: false, message: CORD_CHAT_MESSAGE_TOO_LONG_MESSAGE };
			}
			const { cord_id, space_id } = this;
			if (!cord_id || !space_id) return { ok: false, message: CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE };
			if (files) {
				const key = `local:${++this.#local_keys}`;
				const settled = files.ready().then((ready): Promise<CordTextSettled> | CordTextSettled => {
					if (!ready.ok) return { ok: false, status: 'failed', message: ready.message };
					if (!this.#is_on(cord_id, space_id)) {
						return { ok: false, status: 'failed', message: CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE };
					}
					const { attachments } = ready;
					// every file taken off while it waited: words alone, or nothing
					if (!attachments.length && body === '') {
						return { ok: false, status: 'failed', message: CORD_CHAT_MESSAGE_EMPTY_MESSAGE };
					}
					return this.#post(
						cord_id,
						space_id,
						key,
						body,
						files.nonce,
						attachments.length ? attachments : null
					);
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
			return { ok: true, settled: this.#post(cord_id, space_id, key, body, nonce, null) };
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
			const { cord_id, space_id } = this;
			const entry = this.unsent.find((e) => e.key === key);
			if (!cord_id || !space_id || !entry || entry.status === 'pending') return null;
			this.unsent = this.unsent.map((e) =>
				e.key === key ? { ...e, status: 'pending', error: null } : e
			);
			return this.#post(cord_id, space_id, key, entry.body, entry.nonce, null);
		});
	}

	/**
	 * Queue the unsent entry `key` to be written, settling it by the answer.
	 * Sends go one at a time, each once the last is answered: the server runs
	 * a socket's requests concurrently, so two in flight could commit, and be
	 * numbered, in either order. One that fails for the connection while it
	 * still holds the queue fails the ones queued behind it at once, unsent,
	 * and each waits at most
	 * `CORD_CHAT_SEND_DEADLINE` from when it was written.
	 */
	#post(
		cord_id: Uuid,
		space_id: Uuid,
		key: string,
		body: string,
		nonce: string,
		attachments: Array<CordChatAttachmentInput> | null
	): Promise<CordTextSettled> {
		return new Promise((settle) => {
			const send: CordChatQueuedSend = {
				cord_id,
				space_id,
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
		// one whose deadline has come fails unsent rather than going out late
		while (send && this.#timers.now() - send.written_at >= CORD_CHAT_SEND_DEADLINE) {
			this.#mark_unsent(send, 'failed', CORD_CHAT_MESSAGE_DEADLINE_MESSAGE);
			this.#finish(send, {
				ok: false,
				status: 'failed',
				message: CORD_CHAT_MESSAGE_DEADLINE_MESSAGE
			});
			send = this.#queue.shift();
		}
		if (!send) return;
		this.#in_flight = send;
		const { cord_id, space_id, body, nonce, attachments } = send;
		this.#api
			.cord_chat_message_create(
				attachments
					? { cord_id, space_id, body, nonce, attachments }
					: { cord_id, space_id, body, nonce }
			)
			.then(
				({ message }) => {
					if (this.#is_on(cord_id, space_id)) {
						this.unsent = this.unsent.filter((e) => e.key !== send.key);
						// a push may have settled it first: then this merges nothing new
						this.#merge([message], send.key);
					}
					this.#finish(send, { ok: true });
				},
				(error: unknown) => {
					// a push or a catch-up found it written while this was failing (a
					// send carrying files has no entry, so it's found by its nonce)
					if (this.#is_on(cord_id, space_id) && this.#is_written(send)) {
						this.#finish(send, { ok: true });
						return;
					}
					const failure = to_cord_chat_send_failure(error);
					this.#mark_unsent(send, failure.status, failure.message);
					if (is_cord_connection_failure(error) && this.#in_flight === send) {
						// what waits behind it would meet the same, so it fails now, unsent
						const words =
							failure.status === 'unknown' ? CORD_CHAT_MESSAGE_NOT_SENT_MESSAGE : failure.message;
						for (const queued of this.#queue.splice(0)) {
							this.#mark_unsent(queued, 'failed', words);
							this.#finish(queued, { ok: false, status: 'failed', message: words });
						}
					}
					this.#finish(send, { ok: false, ...failure });
				}
			);
	}

	/**
	 * A send's deadline: one still queued fails unsent; one on the wire stops
	 * holding the queue once `CORD_CHAT_SEND_STALL_MARGIN` more has passed.
	 */
	#send_deadline(send: CordChatQueuedSend): void {
		send.deadline = null;
		const index = this.#queue.indexOf(send);
		if (index !== -1) {
			this.#queue.splice(index, 1);
			this.#mark_unsent(send, 'failed', CORD_CHAT_MESSAGE_DEADLINE_MESSAGE);
			send.settle({ ok: false, status: 'failed', message: CORD_CHAT_MESSAGE_DEADLINE_MESSAGE });
			return;
		}
		if (this.#in_flight !== send) return;
		if (!send.stalled) {
			// the socket gives up on a send it never sent at this same moment,
			// failing the queue with its words; wait a moment for that first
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

	/** Whether `send` is among the messages held: under its key, or, carrying files, as an own message with its nonce. */
	#is_written(send: CordChatQueuedSend): boolean {
		return this.messages.some(
			(e) =>
				e.key === send.key || (send.attachments !== null && e.own && e.message.nonce === send.nonce)
		);
	}

	/** Show the unsent entry of `send` as `status` with `error`, if its space is still open. */
	#mark_unsent(send: CordChatQueuedSend, status: CordChatMessageStatus, error: string): void {
		if (!this.#is_on(send.cord_id, send.space_id)) return;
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
	 * first (`cord_text.ts`); a blank one, one over `CORD_CHAT_MESSAGE_MAX`,
	 * and one for a message that's gone are refused with words and nothing
	 * sent, and one unchanged closes the edit, sending nothing. A taken one
	 * isn't shown until the server answers: then its row is merged and the
	 * edit closes, or it settles `failed` or `unknown` with words, the edit
	 * still open.
	 *
	 * @returns at once, whether it took the text, and how it will settle
	 */
	save_edit(text: string): CordTextSent {
		return untrack((): CordTextSent => {
			const key = this.editing;
			const entry = key === null ? undefined : this.messages.find((e) => e.key === key);
			const { cord_id, space_id } = this;
			if (!key || !entry || entry.message.deleted_at !== null || !cord_id || !space_id) {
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
							: { ok: false, ...to_cord_chat_edit_failure(thrown) };
					}
					if (this.#is_on(cord_id, space_id)) {
						this.#merge([output.message]);
						if (this.editing === key) this.editing = null;
					}
					return { ok: true };
				});
			return { ok: true, settled };
		});
	}

	/**
	 * Delete the message `key`, merging the tombstone the server answers.
	 * The server judges whether it's the caller's to delete; a refusal is on
	 * `message_delete`. Reads nothing trackably.
	 *
	 * @returns whether it was deleted
	 */
	async delete_message(key: string): Promise<boolean> {
		const target = untrack(() => {
			const entry = this.messages.find((e) => e.key === key);
			const { cord_id, space_id } = this;
			if (!entry || entry.message.deleted_at !== null || !cord_id || !space_id) return null;
			return { cord_id, space_id, message_id: entry.message.id };
		});
		if (!target) return false;
		const output = await this.message_delete.run(target.message_id, (signal) =>
			this.#api.cord_chat_message_delete(target, { signal })
		);
		if (!output) return false;
		if (this.#is_on(target.cord_id, target.space_id)) this.#merge([output.message]);
		return true;
	}

	/**
	 * Add the signed-in actor's reaction `emoji` to the message `key`, or take
	 * it back when they have it, merging the reactions the server answers. A
	 * message not yet sent, a deleted one, and one with no signed-in actor
	 * known ask nothing, as does one whose write for that emoji is on its way.
	 * A refusal is on `reaction`. Reads nothing trackably.
	 *
	 * @returns whether the server answered
	 */
	async react(key: string, emoji: CordChatReactionEmoji): Promise<boolean> {
		const target = untrack(() => {
			const entry = this.messages.find((e) => e.key === key);
			const { cord_id, space_id } = this;
			const self = this.#get_self_actor_id();
			if (!entry || entry.message.deleted_at !== null || !cord_id || !space_id || !self) {
				return null;
			}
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
		if (this.#is_on(input.cord_id, input.space_id)) this.#merge_reactions([output]);
		return true;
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
		this.#epoch++;
		this.list.reset();
		this.earlier.reset();
		this.loaded_space_id = null;
		this.messages = [];
		this.unsent = [];
		this.has_earlier = false;
		this.opened_seq = 0;
		this.opened_read_seq = null;
		this.opened_at = null;
		this.editing = null;
		this.#held_pushes = [];
		this.#early_reactions = new Map();
		this.message_update.reset();
		this.message_delete.reset();
		this.reaction.reset();
		this.#opening = false;
		if (this.#open_wait_timer !== null) this.#timers.clear_timeout(this.#open_wait_timer);
		this.#open_wait_timer = null;
		this.#open_wait_expired = false;
		this.#bottom_in_view = false;
		this.gaps_held = false;
		if (this.#gap_timer !== null) this.#timers.clear_timeout(this.#gap_timer);
		this.#gap_timer = null;
		this.#filling = false;
		this.#caught_up_since = null;
		this.#catching_up_since = null;
		this.#space_gone = false;
		this.#catch_up_promise = null;
		this.#catch_up_again = false;
		if (this.#catch_up_retry_timer !== null) this.#timers.clear_timeout(this.#catch_up_retry_timer);
		this.#catch_up_retry_timer = null;
		this.#catch_up_retry_delay = CORD_CHAT_CATCH_UP_RETRY_DELAY;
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
	 * Merge messages into `messages` by `seq`: one already there keeps its key
	 * and takes the new row unless its `revision` is lower than the one held, or
	 * the same with a null author held (the module doc), forgetting a refused
	 * delete's failure once it changes, closing an edit open on it once it's
	 * deleted; a new one is keyed by its id, by `own_key` for this tab's own
	 * send, or, when the signed-in actor wrote it with the nonce of a send still
	 * in `unsent`, by that send's key, settling it. Then hold or fill a gap it
	 * opened, hiding only gaps above `shown_to`, by default the newest `seq`
	 * before the merge.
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
			const sent = existing || !by_self ? undefined : unsent.find((e) => e.nonce === message.nonce);
			if (sent) unsent = unsent.filter((e) => e !== sent);
			if (!existing && by_self) landed.push(message.nonce);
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
		for (const emoji of CORD_CHAT_REACTION_EMOJIS) {
			const key = to_cord_chat_reaction_key(message_id, emoji);
			if (this.reaction.failed(key)) this.reaction.delete(key);
		}
	}

	/**
	 * The newest `seq` held with every one before it, down to the earliest
	 * loaded (or down to the first, once nothing lies earlier): what a
	 * catch-up reads after. `0` when that's none.
	 */
	#edge(): number {
		const { messages } = this;
		let edge = this.has_earlier ? (messages[0]?.message.seq ?? 1) - 1 : 0;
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
		if (!this.space_id || !this.is_loaded(this.space_id)) return;
		if (!this.#has_gap()) {
			if (this.#gap_timer !== null) this.#timers.clear_timeout(this.#gap_timer);
			this.#gap_timer = null;
			this.gaps_held = false;
			return;
		}
		if (this.#gap_timer !== null || this.#filling || this.#space_gone) return;
		this.#gaps_shown_to = shown_to;
		this.gaps_held = true;
		const epoch = this.#epoch;
		this.#gap_timer = this.#timers.set_timeout(() => {
			if (epoch !== this.#epoch) return;
			this.#gap_timer = null;
			if (!this.#has_gap()) {
				this.gaps_held = false;
				return;
			}
			this.#filling = true;
			const newest = this.messages.at(-1)?.message.seq ?? 0;
			void this.#catch_up().then(() => {
				if (epoch !== this.#epoch) return;
				this.#filling = false;
				this.gaps_held = false;
				// a gap past what the fill set out to reach (pushed meanwhile) is
				// held afresh; one it couldn't fill shows until a later push or
				// catch-up does, so a gap that stays never loops
				if ((this.messages.at(-1)?.message.seq ?? 0) > newest) this.#check_gaps(newest);
			});
		}, CORD_CHAT_GAP_GRACE);
	}

	/** Catch up when the cord's subscription is newer than what the messages cover. */
	#maybe_catch_up(): void {
		const since = this.#subscribed_since;
		if (since === null || since === this.#caught_up_since || this.#space_gone) return;
		if (this.#catch_up_promise && since === this.#catching_up_since) return;
		if (!this.space_id || !this.is_loaded(this.space_id)) return;
		void this.#catch_up();
	}

	/**
	 * Read every message after the edge, page by page, until there are no
	 * more. One runs at a time: asked while one runs, it reads again once
	 * that one ends, whether it failed or not. A read that succeeds marks
	 * the messages caught up to the subscription it began under; one that
	 * fails is logged and tried again on a backoff
	 * (`CORD_CHAT_CATCH_UP_RETRY_DELAY` up to
	 * `CORD_CHAT_CATCH_UP_RETRY_DELAY_MAX`) until the space closes, except a
	 * refusal saying the space isn't there for the reader, which stops it
	 * for good and calls `on_space_gone`.
	 *
	 * @returns resolves once no catch-up is running; never rejects
	 */
	#catch_up(): Promise<void> {
		if (this.#catch_up_promise) {
			this.#catch_up_again = true;
			return this.#catch_up_promise;
		}
		if (this.#catch_up_retry_timer !== null) {
			this.#timers.clear_timeout(this.#catch_up_retry_timer);
			this.#catch_up_retry_timer = null;
		}
		const epoch = this.#epoch;
		let done!: () => void;
		const promise = new Promise<void>((resolve) => (done = resolve));
		this.#catch_up_promise = promise;
		void (async () => {
			let failed = false;
			do {
				this.#catch_up_again = false;
				const since = this.#subscribed_since;
				this.#catching_up_since = since;
				try {
					await this.#catch_up_pages(epoch);
					failed = false;
					if (epoch === this.#epoch && since !== null) this.#caught_up_since = since;
				} catch (error) {
					if (epoch === this.#epoch && is_cord_space_gone(error)) {
						failed = false;
						this.#stop_space_gone();
						break;
					}
					failed = true;
					this.#log?.warn('[cord_chat] catching up failed:', error);
				}
			} while (this.#catch_up_again && epoch === this.#epoch);
			if (this.#catch_up_promise === promise) {
				this.#catch_up_promise = null;
				this.#catching_up_since = null;
			}
			if (epoch === this.#epoch) {
				if (failed) {
					const delay = this.#catch_up_retry_delay;
					this.#catch_up_retry_delay = Math.min(delay * 2, CORD_CHAT_CATCH_UP_RETRY_DELAY_MAX);
					this.#catch_up_retry_timer = this.#timers.set_timeout(() => {
						this.#catch_up_retry_timer = null;
						if (epoch === this.#epoch) void this.#catch_up();
					}, delay);
				} else {
					this.#catch_up_retry_delay = CORD_CHAT_CATCH_UP_RETRY_DELAY;
				}
			}
			done();
		})();
		return promise;
	}

	/**
	 * Catch up again after a read found the space wasn't there for the reader,
	 * once the page has found it's still shown (`on_space_gone`'s reload).
	 * Untracked.
	 */
	resume(): void {
		untrack(() => {
			if (!this.#space_gone) return;
			this.#space_gone = false;
			this.#maybe_catch_up();
		});
	}

	/** Stop catching up for a space a read found isn't there, and say so once. */
	#stop_space_gone(): void {
		if (this.#space_gone) return;
		this.#space_gone = true;
		const { cord_id, space_id } = this;
		if (!cord_id || !space_id) return;
		try {
			this.#on_space_gone?.(cord_id, space_id);
		} catch (error) {
			this.#log?.error('[cord_chat] on_space_gone failed:', error);
		}
	}

	async #catch_up_pages(epoch: number): Promise<void> {
		for (;;) {
			const { cord_id, space_id } = this;
			if (epoch !== this.#epoch || !cord_id || !space_id || !this.is_loaded(space_id)) return;
			const after_seq = this.#edge();
			const page = await this.#api.cord_chat_message_list({
				cord_id,
				space_id,
				after_seq,
				limit: CORD_CHAT_MESSAGE_LIST_LIMIT_MAX
			});
			if (epoch !== this.#epoch) return;
			this.#merge(page.messages);
			// a page that moved nothing ends it, whatever it says lies past it
			if (!page.has_more || this.#edge() <= after_seq) return;
		}
	}
}

/**
 * Whether a refused read says the space isn't there for the reader: deleted,
 * closed to them, or its cord no longer theirs.
 */
const is_cord_space_gone = (error: unknown): boolean => {
	const reason = rpc_error_reason(error);
	return reason === ERROR_CORD_SPACE_NOT_FOUND || reason === ERROR_CORD_NOT_FOUND;
};

/**
 * The log of a chat space: `messages` in `seq` order with a `gap` wherever
 * two neighbours' `seq`s aren't consecutive, and a `divider` above the first
 * message in `divider`'s range someone else wrote and nobody deleted (as the
 * server counts what's unread), then `unsent`.
 *
 * @param messages - the messages with a `seq`, in `seq` order
 * @param unsent - this tab's sends without one
 * @param show_gaps_to - mark only the gaps before a `seq` at most this; all
 *   by default, fewer while some are held back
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
