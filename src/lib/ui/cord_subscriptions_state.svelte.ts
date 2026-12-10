/**
 * The cords this tab hears live: a subscription (`cord_subscribe`) to each
 * cord in the rail, on the account's current socket, and the routing of what
 * the cords push to the views that show it.
 *
 * One `CordSubscriptionsState` lives in the root layout's context, beside
 * the cord list, and follows two things on its own: the socket's connection
 * (`CordSubscriptionsRpc.connection`, an identity that changes each time
 * the socket opens, as fuz_app's `RoomClient` follows it) and the cords the
 * rail holds (`get_cord_ids`, the signed-in account's `CordsState`, which
 * creating, joining, leaving, and a cord's not-found drop already keep). A
 * subscription belongs to one connection: when the connection changes, every
 * subscription is gone with the old one, and the whole rail is subscribed
 * again on the new one in one call; after that, only the difference goes as
 * the rail changes, subscribing the cords it gained and unsubscribing the
 * ones it lost.
 *
 * **One request at a time.** The server dispatches a socket's requests
 * concurrently, so an unsubscribe sent right after a subscribe of the same
 * cord could reach the registry first and leave the cord subscribed. Every
 * request goes through one runner, which sends whatever closes the gap
 * between what the rail wants and what the connection holds, one request at
 * a time, until they agree. While the socket is down nothing is sent; the
 * next connection subscribes the rail as it is then. Requests go straight
 * over the socket, never queued for a later connection
 * (`create_cord_subscriptions_rpc`), since a subscription only means
 * anything on the connection it was made on.
 *
 * **What the answer says.** A subscribe answers the cords it subscribed;
 * one it leaves out is one the caller isn't in (or that doesn't exist, the
 * server's mask). It isn't marked subscribed, and isn't asked again on this
 * connection; the rail is left alone, since the cord's own page finds it
 * missing and drops it (the cord layout's not-found drop). A subscribe
 * refused outright is retried on a backoff
 * (`CORD_SUBSCRIBE_RETRY_DELAY` up to `CORD_SUBSCRIBE_RETRY_DELAY_MAX`),
 * except past the socket's cap (`room_watch_limit`), which isn't: its
 * cords are marked denied until the next connection. The server refuses a
 * batch the connection's watches can't all take and admits none of it, so
 * nothing of a refused call is subscribed server-side. An unsubscribe
 * refused is forgotten: the worst it leaves is a cord heard and not shown.
 *
 * **Taken out of a cord.** A member removed from a cord, banned from it, or
 * leaving it from another tab is told `room_watch_ended` with the cord's id
 * as the room's. That ends the subscription, and the cord leaves the rail
 * (`on_ended`, as leaving does). The same notification reaches the call
 * state's room client, which holds only lines, keyed by their own ids, so
 * each ignores the other's.
 *
 * **Waiting on a subscription.** `subscribed_since(cord_id)` is a token, a
 * number that only grows, given each time the cord's subscription is
 * answered, or `null` while it isn't subscribed on the current connection.
 * A view that reads the cord (an open chat space) catches up once the token
 * changes: only then is every message written after it certain to be
 * pushed, so a read made after it misses nothing a push won't bring.
 *
 * **Routing.** `receive_chat_event` hands every `cord_chat_event` to
 * `on_chat_event` first (the root's `CordChatReadState`, which counts what's
 * unread in every space), then to the views listening on its space
 * (`listen_chat`): an open chat space's page. `receive_chat_reaction_event`
 * hands every `cord_chat_reaction_event` only to the views listening on its
 * space (`listen_chat_reactions`): a reaction is never unread.
 * `receive_spaces_changed` hands every `cord_spaces_changed` to
 * `on_spaces_changed` (the root's, which loads the cord's spaces, unread
 * counts, and space lists again). A change to who sees a space never ends
 * the cord's subscription: the server keeps the watch and filters what it
 * pushes, and only `room_watch_ended` takes a cord out of the rail.
 *
 * Every method reads nothing trackably but `sync`, which the state's own
 * effect calls, so a component may call them from an `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';
import { to_error_message } from '@fuzdev/fuz_util/error.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { JsonrpcErrorObject } from '@fuzdev/fuz_app/http/jsonrpc.ts';
import {
	jsonrpc_error_messages,
	to_thrown_jsonrpc_error
} from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { safe_parse_dropping_unknown_keys } from '@fuzdev/fuz_app/http/schema_helpers.ts';
import {
	ERROR_ROOM_WATCH_LIMIT,
	type RoomWatchEndedParams
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import type { RoomRpcSocket } from '@fuzdev/fuz_app/actions/room_client.svelte.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import {
	CORD_SUBSCRIBE_CORD_IDS_MAX,
	CordSubscribeOutput,
	CordUnsubscribeOutput,
	cord_subscribe_action_spec,
	cord_unsubscribe_action_spec,
	type CordChatEventParams,
	type CordChatReactionEventParams,
	type CordSpacesChangedParams
} from '../cord_action_specs.ts';
import type { FrontendActionHandlers } from '../frontend_action_types.ts';

/** How long after a refused subscribe it's tried again, at first, in milliseconds. */
export const CORD_SUBSCRIBE_RETRY_DELAY = 2_000;

/** The longest wait between tries of a subscribe that keeps being refused, in milliseconds. */
export const CORD_SUBSCRIBE_RETRY_DELAY_MAX = 60_000;

/** A subscription verb's answer: its output, or the JSON-RPC error it failed with. */
export type CordSubscriptionsRpcResult<T> = Result<{ value: T }, { error: JsonrpcErrorObject }>;

/**
 * The subscription verbs over one socket, and the socket's identity: what
 * `CordSubscriptionsState` needs of the connection.
 * `create_cord_subscriptions_rpc` builds it over the account's socket; a
 * test passes a fake.
 */
export interface CordSubscriptionsRpc {
	/**
	 * The open connection, a value that changes each time the socket opens,
	 * compared by identity, or `null` while it's down. Reactive, so the
	 * state's effect reruns on a change.
	 */
	readonly connection: object | null;
	cord_subscribe: (
		cord_ids: Array<Uuid>
	) => Promise<CordSubscriptionsRpcResult<CordSubscribeOutput>>;
	cord_unsubscribe: (
		cord_ids: Array<Uuid>
	) => Promise<CordSubscriptionsRpcResult<CordUnsubscribeOutput>>;
}

/**
 * The subscription verbs straight over the socket's `request`, unqueued: a
 * request made while the socket is down fails at once rather than going out
 * on a later connection, where it would mean nothing. Answers are parsed
 * forward-compatibly, as fuz_app's `create_room_rpc` parses the room verbs'.
 *
 * @param socket - the account's socket
 * @returns the verbs, and `connection`: the open `WebSocket`, else `null`
 */
export const create_cord_subscriptions_rpc = (socket: RoomRpcSocket): CordSubscriptionsRpc => {
	const call =
		<T>(method: string, output: Parameters<typeof safe_parse_dropping_unknown_keys>[0]) =>
		async (cord_ids: Array<Uuid>): Promise<CordSubscriptionsRpcResult<T>> => {
			let result: unknown;
			try {
				result = await socket.request(method, { cord_ids }, { queue: false });
			} catch (error) {
				return {
					ok: false,
					error:
						to_thrown_jsonrpc_error(error) ??
						jsonrpc_error_messages.internal_error(to_error_message(error))
				};
			}
			const parsed = safe_parse_dropping_unknown_keys(output, result);
			if (!parsed.ok) {
				return {
					ok: false,
					error: jsonrpc_error_messages.internal_error(`${method}: malformed answer`)
				};
			}
			return { ok: true, value: parsed.value as T };
		};
	return {
		cord_subscribe: call<CordSubscribeOutput>(
			cord_subscribe_action_spec.method,
			CordSubscribeOutput
		),
		cord_unsubscribe: call<CordUnsubscribeOutput>(
			cord_unsubscribe_action_spec.method,
			CordUnsubscribeOutput
		),
		get connection() {
			return socket.connected ? socket.ws : null;
		}
	};
};

/** The timers a refused subscribe waits on. */
export interface CordSubscriptionsTimers {
	set_timeout: (callback: () => void, ms: number) => unknown;
	clear_timeout: (handle: unknown) => void;
}

const default_timers: CordSubscriptionsTimers = {
	set_timeout: (callback, ms) => setTimeout(callback, ms),
	clear_timeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

export interface CordSubscriptionsStateOptions {
	rpc: CordSubscriptionsRpc;
	/** The cords to hear: the rail's. Read in the state's effect, so reactive. */
	get_cord_ids: () => ReadonlyArray<Uuid>;
	/** Called with a cord the server took this account out of (`room_watch_ended`). */
	on_ended?: (cord_id: Uuid) => void;
	/** Called with every pushed chat message, before the views listening on its space. */
	on_chat_event?: (params: CordChatEventParams) => void;
	/** Called with every cord whose spaces, or who sees them, changed (`cord_spaces_changed`). */
	on_spaces_changed?: (params: CordSpacesChangedParams) => void;
	timers?: CordSubscriptionsTimers;
	/** Where a runner failure goes; `null` or omitted, nowhere. */
	log?: Logger | null;
}

/** A listener for a chat space's pushed messages. */
export type CordChatEventListener = (params: CordChatEventParams) => void;

/** A listener for a chat space's pushed reactions. */
export type CordChatReactionEventListener = (params: CordChatReactionEventParams) => void;

/** The cords this tab hears live, and where their pushes go. See the module doc. */
export class CordSubscriptionsState {
	/**
	 * The cords subscribed on the current connection, each with the token of
	 * the answer that subscribed it (`subscribed_since`).
	 */
	subscribed: ReadonlyMap<Uuid, number> = $state.raw(new Map());

	readonly #rpc: CordSubscriptionsRpc;
	readonly #get_cord_ids: () => ReadonlyArray<Uuid>;
	readonly #on_ended: ((cord_id: Uuid) => void) | null;
	readonly #on_chat_event: ((params: CordChatEventParams) => void) | null;
	readonly #on_spaces_changed: ((params: CordSpacesChangedParams) => void) | null;
	readonly #timers: CordSubscriptionsTimers;
	readonly #log: Logger | null;

	/** The cords the rail holds. */
	#wanted: ReadonlySet<Uuid> = new Set();
	/** Cords a subscribe on this connection left out, ended, or gave up on: not asked again on it. */
	readonly #denied: Set<Uuid> = new Set();
	/** The connection the subscriptions live on, `undefined` before the first sync and after a reset. */
	#connection: object | null | undefined = undefined;
	/** Bumped on each connection change and reset, so an answer for an earlier one is dropped. */
	#generation = 0;
	#tokens = 0;
	#running = false;
	#dirty = false;
	#retry_timer: unknown = null;
	#retry_delay = CORD_SUBSCRIBE_RETRY_DELAY;
	readonly #chat_listeners: Map<Uuid, Set<CordChatEventListener>> = new Map();
	readonly #reaction_listeners: Map<Uuid, Set<CordChatReactionEventListener>> = new Map();

	constructor(options: CordSubscriptionsStateOptions) {
		this.#rpc = options.rpc;
		this.#get_cord_ids = options.get_cord_ids;
		this.#on_ended = options.on_ended ?? null;
		this.#on_chat_event = options.on_chat_event ?? null;
		this.#on_spaces_changed = options.on_spaces_changed ?? null;
		this.#timers = options.timers ?? default_timers;
		this.#log = options.log ?? null;
		// follows the connection and the rail; on the server the compiler makes
		// this a no-op, and the root layout's state lives as long as the page
		$effect.root(() => {
			$effect(() => this.sync());
		});
	}

	/**
	 * The token of the cord's subscription on the current connection, which
	 * grows with each new one, or `null` while it isn't subscribed.
	 */
	subscribed_since(cord_id: Uuid): number | null {
		return this.subscribed.get(cord_id) ?? null;
	}

	/**
	 * Read the connection and the rail's cords, the only reads tracked, and
	 * send whatever brings the connection's subscriptions to the rail's. The
	 * state's own effect calls it on every change; tests call it themselves.
	 */
	sync(): void {
		const connection = this.#rpc.connection;
		const cord_ids = this.#get_cord_ids();
		untrack(() => {
			this.#sync_connection(connection);
			const wanted = new Set(cord_ids);
			// a cord the rail let go of may be asked again once it's back
			for (const cord_id of this.#denied) {
				if (!wanted.has(cord_id)) this.#denied.delete(cord_id);
			}
			this.#wanted = wanted;
			this.#kick();
		});
	}

	/**
	 * Forget every subscription, as on an account change, and subscribe the
	 * rail afresh on the connection as it is now. Untracked.
	 */
	reset(): void {
		untrack(() => {
			this.#connection = undefined;
			this.#clear();
			this.sync();
		});
	}

	/**
	 * Take `room_watch_ended`: for a cord this tab subscribed to or wants,
	 * the server took the account out of it, so its subscription ends and
	 * the cord leaves the rail. Any other room's (a line's) is ignored.
	 */
	receive_watch_ended(params: RoomWatchEndedParams): void {
		untrack(() => {
			const cord_id = params.room_id as Uuid;
			if (!this.subscribed.has(cord_id) && !this.#wanted.has(cord_id)) return;
			this.#denied.add(cord_id);
			if (this.subscribed.has(cord_id)) {
				const subscribed = new Map(this.subscribed);
				subscribed.delete(cord_id);
				this.subscribed = subscribed;
			}
			this.#on_ended?.(cord_id);
		});
	}

	/** Hand a pushed chat message to `on_chat_event`, then the views listening on its space. */
	receive_chat_event(params: CordChatEventParams): void {
		try {
			this.#on_chat_event?.(params);
		} catch (error) {
			this.#log?.error('[cord_subscriptions] chat event handler failed:', error);
		}
		this.#dispatch(this.#chat_listeners, params.space_id, params, 'chat listener');
	}

	/**
	 * Hand a pushed reaction change to the views listening on its space; not
	 * to `on_chat_event`, since a reaction is never unread.
	 */
	receive_chat_reaction_event(params: CordChatReactionEventParams): void {
		this.#dispatch(this.#reaction_listeners, params.space_id, params, 'reaction listener');
	}

	/**
	 * Hand a cord's `cord_spaces_changed` to `on_spaces_changed`, for a cord
	 * the rail holds; it never touches the cord's subscription.
	 */
	receive_spaces_changed(params: CordSpacesChangedParams): void {
		const held = untrack(
			() => this.subscribed.has(params.cord_id) || this.#wanted.has(params.cord_id)
		);
		if (!held) return;
		try {
			this.#on_spaces_changed?.(params);
		} catch (error) {
			this.#log?.error('[cord_subscriptions] spaces changed handler failed:', error);
		}
	}

	/**
	 * Hear the messages pushed to the chat space `space_id`.
	 *
	 * @returns a function that stops listening
	 */
	listen_chat(space_id: Uuid, listener: CordChatEventListener): () => void {
		return listen(this.#chat_listeners, space_id, listener);
	}

	/**
	 * Hear the reaction changes pushed to the chat space `space_id`.
	 *
	 * @returns a function that stops listening
	 */
	listen_chat_reactions(space_id: Uuid, listener: CordChatReactionEventListener): () => void {
		return listen(this.#reaction_listeners, space_id, listener);
	}

	#dispatch<T>(
		by_space: Map<Uuid, Set<(params: T) => void>>,
		space_id: Uuid,
		params: T,
		what: string
	): void {
		const listeners = by_space.get(space_id);
		if (!listeners) return;
		for (const listener of [...listeners]) {
			try {
				listener(params);
			} catch (error) {
				this.#log?.error(`[cord_subscriptions] ${what} failed:`, error);
			}
		}
	}

	#sync_connection(connection: object | null): void {
		if (connection === this.#connection) return;
		this.#connection = connection;
		this.#clear();
	}

	#clear(): void {
		this.#generation++;
		this.subscribed = new Map();
		this.#denied.clear();
		if (this.#retry_timer !== null) this.#timers.clear_timeout(this.#retry_timer);
		this.#retry_timer = null;
		this.#retry_delay = CORD_SUBSCRIBE_RETRY_DELAY;
	}

	#kick(): void {
		if (this.#running) {
			this.#dirty = true;
			return;
		}
		void this.#run();
	}

	async #run(): Promise<void> {
		this.#running = true;
		try {
			for (;;) {
				this.#dirty = false;
				const sent = await this.#step();
				if (!sent && !this.#dirty) break;
			}
		} catch (error) {
			this.#log?.error('[cord_subscriptions] runner failed:', error);
		} finally {
			this.#running = false;
		}
	}

	/**
	 * Send the one request that most closes the gap, if any: what the rail
	 * let go of first, then what it gained.
	 *
	 * @returns whether one was sent
	 */
	async #step(): Promise<boolean> {
		if (!this.#connection) return false;
		const generation = this.#generation;
		const unwanted = [...this.subscribed.keys()].filter((id) => !this.#wanted.has(id));
		if (unwanted.length) {
			const batch = unwanted.slice(0, CORD_SUBSCRIBE_CORD_IDS_MAX);
			const result = await this.#rpc.cord_unsubscribe(batch);
			if (generation !== this.#generation) return true;
			if (!result.ok) this.#log?.warn('[cord_subscriptions] unsubscribe refused:', result.error);
			// refused or not, it's forgotten: the worst left is a cord heard and not shown
			const subscribed = new Map(this.subscribed);
			for (const id of batch) subscribed.delete(id);
			this.subscribed = subscribed;
			return true;
		}
		if (this.#retry_timer !== null) return false;
		const missing = [...this.#wanted].filter(
			(id) => !this.subscribed.has(id) && !this.#denied.has(id)
		);
		if (!missing.length) return false;
		const batch = missing.slice(0, CORD_SUBSCRIBE_CORD_IDS_MAX);
		const result = await this.#rpc.cord_subscribe(batch);
		if (generation !== this.#generation) return true;
		if (!result.ok) {
			if (
				(result.error.data as { reason?: unknown } | undefined)?.reason === ERROR_ROOM_WATCH_LIMIT
			) {
				// the socket holds all it can; these wait for the next connection
				this.#log?.warn('[cord_subscriptions] at the subscription cap');
				for (const id of batch) this.#denied.add(id);
				return true;
			}
			this.#log?.warn('[cord_subscriptions] subscribe refused:', result.error);
			const delay = this.#retry_delay;
			this.#retry_delay = Math.min(delay * 2, CORD_SUBSCRIBE_RETRY_DELAY_MAX);
			this.#retry_timer = this.#timers.set_timeout(() => {
				if (generation !== this.#generation) return;
				this.#retry_timer = null;
				this.#kick();
			}, delay);
			return false;
		}
		this.#retry_delay = CORD_SUBSCRIBE_RETRY_DELAY;
		const token = ++this.#tokens;
		const answered = new Set(result.value.cord_ids);
		const subscribed = new Map(this.subscribed);
		for (const id of batch) {
			if (answered.has(id)) subscribed.set(id, token);
			else this.#denied.add(id);
		}
		this.subscribed = subscribed;
		return true;
	}
}

/** Add `listener` to `by_space`'s set for `space_id`, answering a function that takes it out. */
const listen = <T>(
	by_space: Map<Uuid, Set<(params: T) => void>>,
	space_id: Uuid,
	listener: (params: T) => void
): (() => void) => {
	let listeners = by_space.get(space_id);
	if (!listeners) by_space.set(space_id, (listeners = new Set()));
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
		if (!listeners.size && by_space.get(space_id) === listeners) by_space.delete(space_id);
	};
};

/**
 * The `receive` handlers the subscriptions take, for `create_cord_rpc`:
 * `cord_chat_event`, `cord_chat_reaction_event`, `cord_spaces_changed`, and
 * `room_watch_ended`. The
 * root layout merges them with the call state's room handlers
 * (`merge_frontend_action_handlers`), since both hear `room_watch_ended`.
 */
export const create_cord_subscription_handlers = (
	subscriptions: CordSubscriptionsState
): FrontendActionHandlers => ({
	cord_chat_event: { receive: ({ data }) => subscriptions.receive_chat_event(data.input) },
	cord_chat_reaction_event: {
		receive: ({ data }) => subscriptions.receive_chat_reaction_event(data.input)
	},
	cord_spaces_changed: {
		receive: ({ data }) => subscriptions.receive_spaces_changed(data.input)
	},
	room_watch_ended: { receive: ({ data }) => subscriptions.receive_watch_ended(data.input) }
});

/** Svelte context for the one `CordSubscriptionsState`, which the root layout provides. */
export const cord_subscriptions_state_context = create_context<CordSubscriptionsState>();
