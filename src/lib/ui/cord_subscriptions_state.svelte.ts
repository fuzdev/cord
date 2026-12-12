/**
 * The cords this tab hears live: a watch (`presence_watch`) of each cord's
 * presence set in the rail, on the account's current socket, and the routing
 * of what the cords push to the views that show it.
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
 * the rail changes, watching the cords it gained and unwatching the ones it
 * lost.
 *
 * **One request at a time.** The server dispatches a socket's requests
 * concurrently, so an unwatch sent right after a watch of the same cord
 * could reach the registry first and leave the cord watched. Every request
 * goes through one runner, which sends whatever closes the gap between what
 * the rail wants and what the connection holds, one request at a time,
 * until they agree. While the socket is down nothing is sent; the next
 * connection subscribes the rail as it is then. Requests go straight over
 * the socket, never queued for a later connection
 * (`create_cord_subscriptions_rpc`), since a watch only means anything on
 * the connection it was made on.
 *
 * **What the answer says.** A watch answers a snapshot for each cord it
 * watches; one it leaves out is one the caller isn't in (or that doesn't
 * exist, the server's mask). It isn't marked subscribed, and isn't asked
 * again on this connection; the rail is left alone, since the cord's own
 * page finds it missing and drops it (the cord layout's not-found drop). A
 * watch refused outright is retried on a backoff
 * (`CORD_SUBSCRIBE_RETRY_DELAY` up to `CORD_SUBSCRIBE_RETRY_DELAY_MAX`),
 * except past the socket's cap (`presence_watch_limit`), which isn't: its
 * cords are marked denied until the next connection. The server refuses a
 * batch the connection's watches can't all take and admits none of it, so
 * nothing of a refused call is subscribed server-side. An unwatch refused is
 * forgotten: the worst it leaves is a cord heard and not shown.
 *
 * **Taken out of a cord.** A member removed from a cord, banned from it, or
 * leaving it from another tab is told `presence_watch_ended` with the cord's
 * id as the set's. That ends the subscription, and the cord leaves the rail
 * (`on_ended`, as leaving does). A line's watch ends with its own
 * notification, `room_watch_ended`, which only the call state hears.
 *
 * **The roster.** Each watch's answer carries the cords' snapshots, handed
 * to `on_subscribed` (the root's `CordRosterState`), and then this tab holds
 * the set of every cord it subscribed (`presence_hold`, one call per
 * answered batch, through the same runner, so it goes on the connection the
 * subscription lives on). The server
 * decides where the member is shown, so the client never filters by its own
 * copy of the setting: a cord left out of the answer, or a hold refused, is
 * simply not held, and nothing is shown. A hold refused as `rate_limited`
 * alone goes again on the subscriptions' backoff; any other refusal (the
 * holds cap, a hide's withdrawal racing the hold) leaves the tab unheld
 * until the next push or connection. When a set turns the member shown in a
 * cord, the server tells their subscribed sockets `cord_presence_changed`,
 * this tab's own included, and that cord is held
 * (`receive_presence_changed`); a set made here waits for that push rather
 * than holding on its answer, so the hold goes once. A hold that ends
 * (`presence_hold_lost`, a hide or a removal, which nothing here hears:
 * the set's `presence_left` tells the roster) is never held again on its
 * own: only the next connection's watch, or the next push, holds. A cord
 * let go of, by an unwatch or its watch ending, goes to `on_released`, and
 * every cord, when the connection or account changes, to
 * `on_cleared`, so the roster forgets what belonged to the old one.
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
 * pushes, and only `presence_watch_ended` takes a cord out of the rail.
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
	JSONRPC_ERROR_CODES,
	jsonrpc_error_messages,
	to_thrown_jsonrpc_error
} from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { safe_parse_dropping_unknown_keys } from '@fuzdev/fuz_app/http/schema_helpers.ts';
import {
	ERROR_PRESENCE_WATCH_LIMIT,
	PresenceSetIdsOutput,
	PresenceWatchOutput,
	presence_unwatch_action_spec,
	type PresenceWatchEndedParams
} from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import type { RoomRpcSocket } from '@fuzdev/fuz_app/actions/room_client.svelte.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import {
	CORD_SUBSCRIBE_CORD_IDS_MAX,
	presence_hold_action_spec,
	presence_watch_action_spec,
	type CordChatEventParams,
	type CordChatReactionEventParams,
	type CordPresenceChangedParams,
	type CordSpacesChangedParams
} from '../cord_action_specs.ts';
import type { FrontendActionHandlers } from '../frontend_action_types.ts';

/** How long after a refused subscribe it's tried again, at first, in milliseconds. */
export const CORD_SUBSCRIBE_RETRY_DELAY = 2_000;

/** The longest wait between tries of a subscribe that keeps being refused, in milliseconds. */
export const CORD_SUBSCRIBE_RETRY_DELAY_MAX = 60_000;

/** A presence verb's answer: its output, or the JSON-RPC error it failed with. */
export type CordSubscriptionsRpcResult<T> = Result<{ value: T }, { error: JsonrpcErrorObject }>;

/**
 * The presence verbs over one socket, each naming cords by their sets, and
 * the socket's identity: what `CordSubscriptionsState` needs of the
 * connection.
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
	presence_watch: (
		cord_ids: Array<Uuid>
	) => Promise<CordSubscriptionsRpcResult<PresenceWatchOutput>>;
	presence_unwatch: (
		cord_ids: Array<Uuid>
	) => Promise<CordSubscriptionsRpcResult<PresenceSetIdsOutput>>;
	presence_hold: (
		cord_ids: Array<Uuid>
	) => Promise<CordSubscriptionsRpcResult<PresenceSetIdsOutput>>;
}

/**
 * The presence verbs straight over the socket's `request`, unqueued: a
 * request made while the socket is down fails at once rather than going out
 * on a later connection, where it would mean nothing. A cord's set is its
 * id, so the cords go as `set_ids` as they are. Answers are parsed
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
				result = await socket.request(method, { set_ids: cord_ids }, { queue: false });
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
		presence_watch: call<PresenceWatchOutput>(
			presence_watch_action_spec.method,
			PresenceWatchOutput
		),
		presence_unwatch: call<PresenceSetIdsOutput>(
			presence_unwatch_action_spec.method,
			PresenceSetIdsOutput
		),
		presence_hold: call<PresenceSetIdsOutput>(
			presence_hold_action_spec.method,
			PresenceSetIdsOutput
		),
		get connection() {
			return socket.connected ? socket.ws : null;
		}
	};
};

/** The timers a refused watch or hold waits on. */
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
	/** Called with a cord the server took this account out of (`presence_watch_ended`). */
	on_ended?: (cord_id: Uuid) => void;
	/** Called with every pushed chat message, before the views listening on its space. */
	on_chat_event?: (params: CordChatEventParams) => void;
	/** Called with every cord whose spaces, or who sees them, changed (`cord_spaces_changed`). */
	on_spaces_changed?: (params: CordSpacesChangedParams) => void;
	/** Called with each watch's answer on the current connection: the cords' snapshots. */
	on_subscribed?: (output: PresenceWatchOutput) => void;
	/** Called with the cords let go of: unsubscribed, or their watch ended. */
	on_released?: (cord_ids: ReadonlyArray<Uuid>) => void;
	/** Called when every subscription is gone: the connection changed, or a reset. */
	on_cleared?: () => void;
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
	readonly #on_subscribed: ((output: PresenceWatchOutput) => void) | null;
	readonly #on_released: ((cord_ids: ReadonlyArray<Uuid>) => void) | null;
	readonly #on_cleared: (() => void) | null;
	readonly #timers: CordSubscriptionsTimers;
	readonly #log: Logger | null;

	/** The cords the rail holds. */
	#wanted: ReadonlySet<Uuid> = new Set();
	/** Cords a watch on this connection left out, ended, or gave up on: not asked again on it. */
	readonly #denied: Set<Uuid> = new Set();
	/** Subscribed cords whose set this connection is to hold, once the runner gets to it. */
	readonly #roster_owed: Set<Uuid> = new Set();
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
		this.#on_subscribed = options.on_subscribed ?? null;
		this.#on_released = options.on_released ?? null;
		this.#on_cleared = options.on_cleared ?? null;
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
	 * Whether the tab hears `cord_id`: subscribed on the current connection,
	 * or wanted by the rail and not given up on there (a cord a watch
	 * left out, whose watch ended, or past the cap), so a late event for a
	 * cord let go of is no cord's. Untracked.
	 */
	hears(cord_id: string): boolean {
		return untrack(
			() =>
				this.subscribed.has(cord_id as Uuid) ||
				(this.#wanted.has(cord_id as Uuid) && !this.#denied.has(cord_id as Uuid))
		);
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
	 * Take `presence_watch_ended`: for a cord this tab subscribed to or
	 * wants, the server took the account out of it, so its subscription ends
	 * and the cord leaves the rail. Any other set is ignored.
	 */
	receive_watch_ended(params: PresenceWatchEndedParams): void {
		untrack(() => {
			const cord_id = params.set_id as Uuid;
			if (!this.subscribed.has(cord_id) && !this.#wanted.has(cord_id)) return;
			this.#denied.add(cord_id);
			this.#roster_owed.delete(cord_id);
			if (this.subscribed.has(cord_id)) {
				const subscribed = new Map(this.subscribed);
				subscribed.delete(cord_id);
				this.subscribed = subscribed;
			}
			this.#release([cord_id]);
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
		if (!this.hears(params.cord_id)) return;
		try {
			this.#on_spaces_changed?.(params);
		} catch (error) {
			this.#log?.error('[cord_subscriptions] spaces changed handler failed:', error);
		}
	}

	/**
	 * Take `cord_presence_changed`: the member is now shown in the cord, so
	 * this tab holds its set, when the cord is subscribed on the current
	 * connection. One still being subscribed is held with its answer anyway.
	 */
	receive_presence_changed(params: CordPresenceChangedParams): void {
		untrack(() => {
			const cord_id = params.cord_id;
			if (!this.subscribed.has(cord_id)) return;
			this.#roster_owed.add(cord_id);
			this.#kick();
		});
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
		this.#roster_owed.clear();
		try {
			this.#on_cleared?.();
		} catch (error) {
			this.#log?.error('[cord_subscriptions] cleared handler failed:', error);
		}
		if (this.#retry_timer !== null) this.#timers.clear_timeout(this.#retry_timer);
		this.#retry_timer = null;
		this.#retry_delay = CORD_SUBSCRIBE_RETRY_DELAY;
	}

	#release(cord_ids: ReadonlyArray<Uuid>): void {
		try {
			this.#on_released?.(cord_ids);
		} catch (error) {
			this.#log?.error('[cord_subscriptions] released handler failed:', error);
		}
	}

	/** Wait the current backoff, doubling it for the next, then run again. */
	#back_off(generation: number): void {
		const delay = this.#retry_delay;
		this.#retry_delay = Math.min(delay * 2, CORD_SUBSCRIBE_RETRY_DELAY_MAX);
		this.#retry_timer = this.#timers.set_timeout(() => {
			if (generation !== this.#generation) return;
			this.#retry_timer = null;
			this.#kick();
		}, delay);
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
	 * let go of first, then the holds owed, then what it gained.
	 *
	 * @returns whether one was sent
	 */
	async #step(): Promise<boolean> {
		if (!this.#connection) return false;
		const generation = this.#generation;
		const unwanted = [...this.subscribed.keys()].filter((id) => !this.#wanted.has(id));
		if (unwanted.length) {
			const batch = unwanted.slice(0, CORD_SUBSCRIBE_CORD_IDS_MAX);
			const result = await this.#rpc.presence_unwatch(batch);
			if (generation !== this.#generation) return true;
			if (!result.ok) this.#log?.warn('[cord_subscriptions] unwatch refused:', result.error);
			// refused or not, it's forgotten: the worst left is a cord heard and not shown
			const subscribed = new Map(this.subscribed);
			for (const id of batch) {
				subscribed.delete(id);
				this.#roster_owed.delete(id);
			}
			this.subscribed = subscribed;
			this.#release(batch);
			return true;
		}
		if (this.#retry_timer !== null) return false;
		const owed = [...this.#roster_owed].filter((id) => this.subscribed.has(id));
		this.#roster_owed.clear();
		if (owed.length) {
			const batch = owed.slice(0, CORD_SUBSCRIBE_CORD_IDS_MAX);
			for (const id of owed.slice(CORD_SUBSCRIBE_CORD_IDS_MAX)) this.#roster_owed.add(id);
			const result = await this.#rpc.presence_hold(batch);
			if (generation !== this.#generation) return true;
			if (!result.ok && result.error.code === JSONRPC_ERROR_CODES.rate_limited) {
				// over the budget: the same cords go again after the backoff
				this.#log?.debug('[cord_subscriptions] hold rate limited');
				for (const id of batch) this.#roster_owed.add(id);
				this.#back_off(generation);
				return false;
			}
			// the server decides where the member is shown: a cord it left out,
			// or a hold refused otherwise, stays unheld until the next push or
			// connection
			if (!result.ok) this.#log?.debug('[cord_subscriptions] hold refused:', result.error);
			return true;
		}
		const missing = [...this.#wanted].filter(
			(id) => !this.subscribed.has(id) && !this.#denied.has(id)
		);
		if (!missing.length) return false;
		const batch = missing.slice(0, CORD_SUBSCRIBE_CORD_IDS_MAX);
		const result = await this.#rpc.presence_watch(batch);
		if (generation !== this.#generation) return true;
		if (!result.ok) {
			if (
				(result.error.data as { reason?: unknown } | undefined)?.reason ===
				ERROR_PRESENCE_WATCH_LIMIT
			) {
				// the socket holds all it can; these wait for the next connection
				this.#log?.warn('[cord_subscriptions] at the subscription cap');
				for (const id of batch) this.#denied.add(id);
				return true;
			}
			this.#log?.warn('[cord_subscriptions] watch refused:', result.error);
			this.#back_off(generation);
			return false;
		}
		this.#retry_delay = CORD_SUBSCRIBE_RETRY_DELAY;
		const token = ++this.#tokens;
		const answered = new Set(result.value.snapshots.map((snapshot) => snapshot.set_id));
		const subscribed = new Map(this.subscribed);
		for (const id of batch) {
			if (answered.has(id)) {
				subscribed.set(id, token);
				this.#roster_owed.add(id);
			} else {
				this.#denied.add(id);
			}
		}
		this.subscribed = subscribed;
		try {
			this.#on_subscribed?.(result.value);
		} catch (error) {
			this.#log?.error('[cord_subscriptions] subscribed handler failed:', error);
		}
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
 * `cord_chat_event`, `cord_chat_reaction_event`, `cord_spaces_changed`,
 * `cord_presence_changed`, and `presence_watch_ended`. The root layout
 * merges them with the roster's and the call state's room handlers
 * (`merge_frontend_action_handlers`).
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
	cord_presence_changed: {
		receive: ({ data }) => subscriptions.receive_presence_changed(data.input)
	},
	presence_watch_ended: { receive: ({ data }) => subscriptions.receive_watch_ended(data.input) }
});

/** Svelte context for the one `CordSubscriptionsState`, which the root layout provides. */
export const cord_subscriptions_state_context = create_context<CordSubscriptionsState>();
