/**
 * The cords this tab hears live, and who's online in each: a watch
 * (`presence_watch`) and a hold (`presence_hold`) of each cord's presence set
 * in the rail, on the account's current socket, and the routing of what the
 * cords push to the views that show it.
 *
 * One `CordSubscriptionsState` lives in the root layout's context, beside the
 * cord list. It keeps one fuz_app `PresenceClient` over the account's socket
 * (`create_presence_rpc`), which follows the socket's connection and
 * converges each set's watch and hold one request at a time; this state
 * follows the cords the rail holds (`get_cord_ids`, the signed-in account's
 * `CordsState`, which creating, joining, leaving, and a cord's not-found drop
 * already keep) and tells the client what it wants of each: a cord the rail
 * gains is watched and held, and one it loses is unwatched, released, and
 * forgotten. A connection watches and holds at most `CORD_SUBSCRIPTION_MAX`
 * cords, so the state wants only the rail's first that many; any past them
 * aren't heard. A watch and a hold belong to one connection: when the socket
 * opens again, the client takes every wanted one again on the new
 * connection.
 *
 * **What the answer says.** A watch answers a snapshot for each cord it
 * watches; one it leaves out is one the caller isn't in (or that doesn't
 * exist, the server's mask). It isn't asked again on this connection, and the
 * rail is left alone, since the cord's own page finds it missing and drops it
 * (the cord layout's not-found drop). A refusal the client counts as
 * transient (`rate_limited`, a server error, a timeout) is retried on a
 * backoff; any other, past the socket's cap (`presence_watch_limit`)
 * included, gives up on its cords until the next connection.
 *
 * **Taken out of a cord.** A member removed from a cord, banned from it, or
 * leaving it from another tab is told `presence_watch_ended` with the cord's
 * id as the set's. That ends the subscription, and the cord leaves the rail
 * (`on_ended`, as leaving does), which lets its set go here. A line's watch
 * ends with its own notification, `room_watch_ended`, which only the call
 * state hears.
 *
 * **The roster.** Each cord's set says who's online there: `online` and
 * `is_online` read the client's members of the set, the snapshot its watch
 * answered and the `presence_joined` and `presence_left` after it. The
 * server decides where the member is shown, so the client never filters by
 * its own copy of the setting: a hold the server leaves out is simply not
 * held, and the member isn't shown. When a set turns the member shown in a
 * cord, the server tells their subscribed sockets `cord_presence_changed`,
 * this tab's own included, and the cord is held again
 * (`receive_presence_changed`); a set made here waits for that push rather
 * than holding on its answer, so the hold goes once. A hold the server ends
 * (`presence_hold_lost`, a hide or a removal) is not held again on this
 * connection: the next connection holds again, and the server decides, as
 * does the next push.
 *
 * **Waiting on a subscription.** `subscribed_since(cord_id)` is a token, a
 * number that only grows, given each time the cord's watch is answered, or
 * `null` while it isn't watched on the current connection. A view that reads
 * the cord (an open chat space) catches up once the token changes: only then
 * is every message written after it certain to be pushed, so a read made
 * after it misses nothing a push won't bring.
 *
 * **Routing.** What's pushed about one space (`CordSpaceEventMethod`: a chat
 * message, a message's reactions, a change to a forum's thread or post) comes to
 * `receive_space_event`, which hands it to the listeners of its method: first
 * those on every space (`listen_all_spaces`, the root's for
 * `CordChatReadState` and `CordForumReadState`, which count what's unread
 * whether or not its space is open; a reaction is never unread), then those
 * on its space
 * (`listen`, an open space's or thread's page). One that throws keeps no
 * other from hearing. An event for a cord the tab no longer hears (`hears`)
 * is dropped.
 *
 * `receive_spaces_changed` hands every `cord_spaces_changed` to
 * `on_spaces_changed` (the root's, which loads the cord's unread counts
 * again), then to those listening for it (`listen_spaces_changed`: the
 * root's, which loads the cord's spaces and space lists again, and the cord
 * layout's, which reads the open cord again, since a flip of its approval
 * switch pushes it too). A change to who sees a space never ends the cord's
 * subscription: the server keeps the watch and filters what it pushes, and
 * only `presence_watch_ended` takes a cord out of the rail.
 *
 * **What a socket that was down missed.** A push sent while the socket was
 * down is lost, so each new subscription to a cord after its first one
 * (a watch answered on a new connection) is handed to the
 * `listen_spaces_changed` listeners too, as though the cord's spaces had
 * changed, since they may have. `on_spaces_changed` isn't told: what it
 * reads, the unread counts, is read again on each new subscription already.
 * A cord's first subscription tells no one, since whatever shows the cord
 * reads it as it opens, and one the rail let go of and gained again starts
 * over.
 *
 * Every method reads nothing trackably but `sync`, which the state's own
 * effect calls, and the reads `subscribed`, `subscribed_since`, `online`, and
 * `is_online`, so a component may call the rest from an `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import {
	PresenceClient,
	type PresenceSetState
} from '@fuzdev/fuz_app/actions/presence_client.svelte.ts';
import {
	to_presence_notification_handlers,
	type PresenceRpc
} from '@fuzdev/fuz_app/actions/presence_rpc.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import {
	CORD_SUBSCRIPTION_MAX,
	type CordPresenceChangedParams,
	type CordSpacesChangedParams
} from '../cord_action_specs.ts';
import type { ActionInputs } from '../action_collections.ts';
import type { RemoteNotificationActionMethod } from '../action_metatypes.ts';
import type { FrontendActionHandlers } from '../frontend_action_types.ts';

/** The timers a refused watch or hold waits on. */
export interface CordSubscriptionsTimers {
	set_timeout: (callback: () => void, ms: number) => unknown;
	clear_timeout: (handle: unknown) => void;
}

export interface CordSubscriptionsStateOptions {
	/** The presence verbs over the account's socket (`create_presence_rpc`). */
	rpc: PresenceRpc;
	/** The cords to hear: the rail's. Read in the state's effect, so reactive. */
	get_cord_ids: () => ReadonlyArray<Uuid>;
	/** Called with a cord the server took this account out of (`presence_watch_ended`). */
	on_ended?: (cord_id: Uuid) => void;
	/**
	 * Called with every cord whose spaces, or who sees them, changed
	 * (`cord_spaces_changed`), as pushed, before the `listen_spaces_changed`
	 * listeners; never for a new subscription.
	 */
	on_spaces_changed?: (params: CordSpacesChangedParams) => void;
	/** Defaults to the global `setTimeout` and `clearTimeout`. */
	timers?: CordSubscriptionsTimers;
	/** Where a failure goes; `null` or omitted, nowhere. */
	log?: Logger | null;
}

/**
 * The notifications the server pushes about one space, each naming its cord
 * and its space: read off the specs, so a new one is listened to by its
 * method, and `create_cord_subscription_handlers` doesn't typecheck until it
 * routes it.
 */
export type CordSpaceEventMethod = {
	[M in RemoteNotificationActionMethod]: ActionInputs[M] extends { cord_id: Uuid; space_id: Uuid }
		? M
		: never;
}[RemoteNotificationActionMethod];

/** A listener for what's pushed under `M`. */
export type CordSpaceEventListener<M extends CordSpaceEventMethod> = (
	params: ActionInputs[M]
) => void;

/** One method's listeners: on every space, and by space. */
interface CordSpaceEventListeners<M extends CordSpaceEventMethod> {
	all: Set<CordSpaceEventListener<M>>;
	by_space: Map<Uuid, Set<CordSpaceEventListener<M>>>;
}

/** The cords this tab hears live, and where their pushes go. See the module doc. */
export class CordSubscriptionsState {
	/** The presence sets of the rail's cords over the account's socket. */
	readonly client: PresenceClient;

	/**
	 * The cords watched on the current connection, each with the token of the
	 * answer that admitted its watch (`subscribed_since`).
	 */
	readonly subscribed: ReadonlyMap<Uuid, number> = $derived.by(() => {
		const subscribed: Map<Uuid, number> = new Map();
		for (const [cord_id, set] of this.client.sets) {
			if (set.watching_since !== null) subscribed.set(cord_id as Uuid, set.watching_since);
		}
		return subscribed;
	});

	readonly #get_cord_ids: () => ReadonlyArray<Uuid>;
	readonly #on_ended: ((cord_id: Uuid) => void) | null;
	readonly #on_spaces_changed: ((params: CordSpacesChangedParams) => void) | null;
	readonly #log: Logger | null;

	/** The rail's cords as last synced. */
	#wanted: ReadonlySet<Uuid> = new Set();
	readonly #spaces_changed_listeners: Set<(params: CordSpacesChangedParams) => void> = new Set();
	/** The cords watched at least once since the rail gained them, so a watch again is a new subscription. */
	readonly #watched_before: Set<Uuid> = new Set();
	readonly #listeners: { readonly [M in CordSpaceEventMethod]: CordSpaceEventListeners<M> } = {
		cord_chat_event: { all: new Set(), by_space: new Map() },
		cord_chat_reaction_event: { all: new Set(), by_space: new Map() },
		cord_forum_event: { all: new Set(), by_space: new Map() },
		cord_hold_event: { all: new Set(), by_space: new Map() }
	};

	constructor(options: CordSubscriptionsStateOptions) {
		this.#get_cord_ids = options.get_cord_ids;
		this.#on_ended = options.on_ended ?? null;
		this.#on_spaces_changed = options.on_spaces_changed ?? null;
		this.#log = options.log ?? null;
		this.client = new PresenceClient(options.rpc, {
			log: this.#log,
			max_watches_per_connection: CORD_SUBSCRIPTION_MAX,
			max_holds_per_connection: CORD_SUBSCRIPTION_MAX,
			set_timeout: options.timers?.set_timeout,
			clear_timeout: options.timers?.clear_timeout
		});
		this.client.add_listener({
			watched: (set) => this.#watched(set),
			watch_ended: (set) => this.#watch_ended(set)
		});
		// follows the rail; on the server the compiler makes this a no-op, and
		// the root layout's state lives as long as the page
		$effect.root(() => {
			$effect(() => this.sync());
		});
	}

	/**
	 * The token of the cord's watch on the current connection, which grows
	 * with each new one, or `null` while it isn't watched.
	 */
	subscribed_since(cord_id: Uuid): number | null {
		return this.client.sets.get(cord_id)?.watching_since ?? null;
	}

	/**
	 * Whether the tab hears `cord_id`: watched on the current connection, or
	 * wanted by the rail and not given up on there (a cord a watch left out,
	 * whose watch ended, or past the cap), so a late event for a cord let go
	 * of is no cord's. Untracked.
	 */
	hears(cord_id: string): boolean {
		return this.client.hears(cord_id);
	}

	/**
	 * The actors online in `cord_id`, in the order they came, or `null` while
	 * the tab isn't watching it.
	 */
	online(cord_id: Uuid): ReadonlyArray<Uuid> | null {
		const set = this.client.sets.get(cord_id);
		if (!set || set.seq === null) return null;
		return set.members.map((m) => m.actor_id);
	}

	/** Whether `actor_id` is online in `cord_id`, as its watch last told it. */
	is_online(cord_id: Uuid, actor_id: Uuid): boolean {
		return this.client.sets.get(cord_id)?.is_present(actor_id) ?? false;
	}

	/**
	 * Read the rail's cords, the only read tracked, and tell the client what
	 * changed: a cord gained is watched and held, one lost let go of. The
	 * state's own effect calls it on every change; tests call it themselves.
	 * It wants at most the first `CORD_SUBSCRIPTION_MAX` cords of the rail,
	 * the server's cap on one connection's watches and holds, so a rail past
	 * it hears its first cords alike on every connection rather than whatever
	 * the batches the server refuses whole leave over.
	 */
	sync(): void {
		const cord_ids = this.#get_cord_ids();
		untrack(() => {
			const wanted = new Set([...new Set(cord_ids)].slice(0, CORD_SUBSCRIPTION_MAX));
			for (const cord_id of this.#wanted) {
				if (!wanted.has(cord_id)) this.#let_go(cord_id);
			}
			for (const cord_id of wanted) {
				if (this.#wanted.has(cord_id)) continue;
				const set = this.client.set(cord_id);
				void set.watch();
				void set.hold();
			}
			this.#wanted = wanted;
		});
	}

	/**
	 * Let go of every cord, as on an account change, and hear the rail afresh
	 * as it is now. Untracked.
	 */
	reset(): void {
		untrack(() => {
			for (const cord_id of this.#wanted) this.#let_go(cord_id);
			this.#wanted = new Set();
			this.sync();
		});
	}

	/**
	 * Hand what was pushed about a space to the listeners of `method`, the ones
	 * on every space first, for a cord the tab hears.
	 */
	receive_space_event<M extends CordSpaceEventMethod>(method: M, params: ActionInputs[M]): void {
		if (!this.hears(params.cord_id)) return;
		const { all, by_space } = this.#listeners[method];
		for (const listener of [...all, ...(by_space.get(params.space_id) ?? [])]) {
			try {
				listener(params);
			} catch (error) {
				this.#log?.error(`[cord_subscriptions] ${method} listener failed:`, error);
			}
		}
	}

	/**
	 * Hand a cord's `cord_spaces_changed` to `on_spaces_changed`, then to its
	 * listeners, for a cord the tab hears; it never touches the cord's
	 * subscription. One that throws keeps no other from hearing.
	 */
	receive_spaces_changed(params: CordSpacesChangedParams): void {
		if (!this.hears(params.cord_id)) return;
		this.#spaces_changed([this.#on_spaces_changed, ...this.#spaces_changed_listeners], params);
	}

	/**
	 * Hear every `cord_spaces_changed` for a cord the tab hears, after
	 * `on_spaces_changed`, and every new subscription to a cord after its
	 * first, which may have missed one while the socket was down.
	 *
	 * @returns a function that stops listening
	 */
	listen_spaces_changed(listener: (params: CordSpacesChangedParams) => void): () => void {
		this.#spaces_changed_listeners.add(listener);
		return () => {
			this.#spaces_changed_listeners.delete(listener);
		};
	}

	/**
	 * Take `cord_presence_changed`: the member is now shown in the cord, so
	 * this tab holds its set again, when it hears the cord.
	 */
	receive_presence_changed(params: CordPresenceChangedParams): void {
		if (!this.hears(params.cord_id)) return;
		void this.client.set(params.cord_id).hold();
	}

	/**
	 * Hear what's pushed about the space `space_id` under `method`.
	 *
	 * @returns a function that stops listening
	 */
	listen<M extends CordSpaceEventMethod>(
		method: M,
		space_id: Uuid,
		listener: CordSpaceEventListener<M>
	): () => void {
		const { by_space } = this.#listeners[method];
		let listeners = by_space.get(space_id);
		if (!listeners) by_space.set(space_id, (listeners = new Set()));
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			if (!listeners.size && by_space.get(space_id) === listeners) by_space.delete(space_id);
		};
	}

	/**
	 * Hear what's pushed about any space under `method`, before the space's own
	 * listeners do.
	 *
	 * @returns a function that stops listening
	 */
	listen_all_spaces<M extends CordSpaceEventMethod>(
		method: M,
		listener: CordSpaceEventListener<M>
	): () => void {
		const { all } = this.#listeners[method];
		all.add(listener);
		return () => {
			all.delete(listener);
		};
	}

	/** Hand `params` to each of `handlers`, one that throws keeping no other from hearing. */
	#spaces_changed(
		handlers: Iterable<((params: CordSpacesChangedParams) => void) | null>,
		params: CordSpacesChangedParams
	): void {
		for (const handler of handlers) {
			try {
				handler?.(params);
			} catch (error) {
				this.#log?.error('[cord_subscriptions] spaces changed handler failed:', error);
			}
		}
	}

	/**
	 * A watch answer admitted a cord's set: after its first, a new
	 * subscription, which reaches the `listen_spaces_changed` listeners as
	 * what it may have missed.
	 */
	#watched(set: PresenceSetState): void {
		const cord_id = set.set_id as Uuid;
		if (!this.#watched_before.has(cord_id)) {
			this.#watched_before.add(cord_id);
			return;
		}
		this.#spaces_changed([...this.#spaces_changed_listeners], { cord_id });
	}

	/** Stop wanting the cord's set, and drop it once nothing of it is owed the server. */
	#let_go(cord_id: Uuid): void {
		this.#watched_before.delete(cord_id);
		const set = this.client.sets.get(cord_id);
		if (!set) return;
		// a cord the rail gains again meanwhile is wanted again, and stays
		void Promise.all([set.unwatch(), set.release()]).then(() => this.client.forget(cord_id));
	}

	/**
	 * The server ended a cord's watch: it took this account out of the cord,
	 * so the hold goes too, and the cord leaves the rail.
	 */
	#watch_ended(set: PresenceSetState): void {
		const cord_id = set.set_id as Uuid;
		this.#watched_before.delete(cord_id);
		void set.release();
		try {
			this.#on_ended?.(cord_id);
		} catch (error) {
			this.#log?.error('[cord_subscriptions] ended handler failed:', error);
		}
	}
}

/** The handlers of every `CordSpaceEventMethod`. */
const to_space_event_handlers = (
	subscriptions: CordSubscriptionsState
): Required<Pick<FrontendActionHandlers, CordSpaceEventMethod>> => ({
	cord_chat_event: {
		receive: ({ data }) => subscriptions.receive_space_event('cord_chat_event', data.input)
	},
	cord_chat_reaction_event: {
		receive: ({ data }) => subscriptions.receive_space_event('cord_chat_reaction_event', data.input)
	},
	cord_forum_event: {
		receive: ({ data }) => subscriptions.receive_space_event('cord_forum_event', data.input)
	},
	// the cord layout's `CordHoldsState` hears every space's
	cord_hold_event: {
		receive: ({ data }) => subscriptions.receive_space_event('cord_hold_event', data.input)
	}
});

/**
 * The `receive` handlers the subscriptions take, for `create_cord_rpc`: every
 * presence notification, to the presence client (`presence_joined`,
 * `presence_left`, `presence_watch_ended`, `presence_hold_lost`), and
 * `cord_chat_event`, `cord_chat_reaction_event`, `cord_forum_event`,
 * `cord_hold_event`, `cord_spaces_changed`, and `cord_presence_changed`. The root layout merges
 * them with the call state's room handlers
 * (`merge_frontend_action_handlers`).
 */
export const create_cord_subscription_handlers = (
	subscriptions: CordSubscriptionsState
): FrontendActionHandlers => ({
	...to_presence_notification_handlers((method, params) =>
		subscriptions.client.receive(method, params)
	),
	...to_space_event_handlers(subscriptions),
	cord_spaces_changed: {
		receive: ({ data }) => subscriptions.receive_spaces_changed(data.input)
	},
	cord_presence_changed: {
		receive: ({ data }) => subscriptions.receive_presence_changed(data.input)
	}
});

/** Svelte context for the one `CordSubscriptionsState`, which the root layout provides. */
export const cord_subscriptions_state_context = create_context<CordSubscriptionsState>();
