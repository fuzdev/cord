/**
 * cord's typed RPC client.
 *
 * `create_cord_rpc` builds a JSON-RPC client over two transports, typed by
 * the generated `FrontendActionsApi`, and routes by session. Signed in, every
 * request goes over the account's WebSocket on `/api/ws` and never over
 * HTTP; how a request waits for a down socket, and how it fails when it
 * can't be sent or the connection drops under it, is the socket's story
 * (`ui/cord_socket.svelte.ts`). Signed out, there's no socket, so the calls
 * made then (an invite link's preview and redemption) go over HTTP on
 * `/api/rpc`, where fuz_app derives each call's method from its spec: a read
 * goes as a `GET` (a `POST` when its input carries a secret or personal
 * value, or its URL runs too long), everything else as a `POST`.
 *
 * Both carry the same session cookie and answer with the same JSON-RPC
 * envelopes, and the server's per-action rate limits count calls from both
 * alike; nginx's per-IP request limit, though, sees a socket only as its one
 * upgrade, not the requests sent over it.
 *
 * The server pushes notifications over the socket. Each dispatches to the
 * `receive` handler for its method in `handlers`, the generated
 * `FrontendActionHandlers` map; a listed notification with no handler is
 * parsed and dropped. The server pushes the room notifications to a socket
 * seated on or watching a line, which the root layout hands to the call
 * state's room client (`create_cord_room_handlers`); a seat coming, going,
 * or lost in a cord's roster to a socket subscribed to or seated on it,
 * which goes to the roster instead (`create_cord_room_routing_handlers`
 * routes those three by room); `cord_chat_event`,
 * `cord_chat_reaction_event`, `cord_spaces_changed`,
 * `cord_presence_changed`, and `room_watch_ended` to a socket subscribed
 * to a cord, which it hands to the
 * subscriptions (`create_cord_subscription_handlers`, merged with the room
 * handlers by `merge_frontend_action_handlers`, since both hear
 * `room_watch_ended`); and the spine's role-grant and offer notifications,
 * which cord lists but doesn't handle.
 * The room verbs don't go through `api`: the call state's room client sends
 * them straight over the socket (fuz_app's `create_room_rpc`).
 *
 * The client registers the specs of the space kinds the build mounts
 * (`to_cord_action_specs`), which the handle carries as `mounts` for the
 * views that show spaces; a verb of a kind left out throws on `api`, unsent.
 *
 * The handle is `api`, the throwing Proxy: `await api.foo(input)` returns the
 * value or throws an `Error` carrying the JSON-RPC `{code, data}`, whose
 * `data.reason` `ui/cord_errors.ts` reads.
 *
 * @module
 */

import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { create_frontend_rpc_client } from '@fuzdev/fuz_app/actions/frontend_rpc_client.ts';
import type { ActionEventPhase } from '@fuzdev/fuz_app/actions/action_spec.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import { to_cord_action_specs } from '../action_specs.ts';
import type { CordKindMounts } from '../cord_action_specs.ts';
import type { FrontendActionsApi } from '../action_metatypes.ts';
import type { FrontendActionHandlers } from '../frontend_action_types.ts';
import type { CordSocket } from './cord_socket.svelte.ts';

/** The typed RPC handle, provided once at the root layout. */
export interface CordRpc {
	/** The throwing Proxy. */
	api: ThrowingApi<FrontendActionsApi>;
	/** The WebSocket the signed-in requests go over and the pushes arrive on. */
	socket: CordSocket;
	/** The space kinds the build mounts, whose verbs `api` sends. */
	mounts: CordKindMounts;
}

/** Svelte context for the `CordRpc` handle. */
export const cord_rpc_context = create_context<CordRpc>();

export interface CreateCordRpcOptions {
	/** The signed-in account's socket; the root layout drives its lifecycle. */
	socket: CordSocket;
	/**
	 * The space kinds the build mounts, matching its server's; required, so
	 * every build says which it shows.
	 */
	mounts: CordKindMounts;
	/**
	 * Handlers for pushed notifications (and any other phase), read at each
	 * dispatch, so handlers added to the object later are found.
	 */
	handlers?: FrontendActionHandlers;
}

/**
 * Build cord's RPC handle. Construction allocates and makes no network call,
 * so the root layout builds it once and shares it through `cord_rpc_context`.
 * A method missing from the registered specs throws `rpc method not found`
 * when called, sending nothing, so the spec list must track the server's
 * action registry.
 */
export const create_cord_rpc = (options: CreateCordRpcOptions): CordRpc => {
	const { socket, mounts, handlers = {} } = options;
	const { api } = create_frontend_rpc_client<FrontendActionsApi>({
		specs: to_cord_action_specs(mounts),
		path: '/api/rpc',
		// queue: a signed-in request waits out a down socket rather than
		// falling back to HTTP, which the transport does only once the
		// connection stops saying `will_reconnect` (signed out)
		ws: { client: socket, queue: true },
		lookup_action_handler: (method, phase) => lookup_handler(handlers, method, phase)
	});
	return { api, socket, mounts };
};

const lookup_handler = (
	handlers: FrontendActionHandlers,
	method: string,
	phase: ActionEventPhase
): ((event: any) => any) | undefined =>
	(handlers as Record<string, Partial<Record<ActionEventPhase, (event: any) => any>> | undefined>)[
		method
	]?.[phase];

/**
 * Merge handler maps: where several handle the same method and phase, each
 * runs, in the order given, even when one before it throws, so two views of
 * one notification (the call state's room client and the subscriptions, for
 * `room_watch_ended`) both hear it.
 *
 * @param handler_maps - the maps to merge
 * @returns one map with every handler
 */
export const merge_frontend_action_handlers = (
	...handler_maps: Array<FrontendActionHandlers>
): FrontendActionHandlers => {
	const merged: Record<string, Partial<Record<ActionEventPhase, Array<(event: any) => any>>>> = {};
	for (const handlers of handler_maps) {
		for (const [method, phases] of Object.entries(handlers)) {
			const target = (merged[method] ??= {});
			for (const [phase, handler] of Object.entries(phases ?? {})) {
				if (handler)
					(target[phase as ActionEventPhase] ??= []).push(handler as (event: any) => any);
			}
		}
	}
	const result: Record<string, Partial<Record<ActionEventPhase, (event: any) => any>>> = {};
	for (const [method, phases] of Object.entries(merged)) {
		const entry: Partial<Record<ActionEventPhase, (event: any) => any>> = {};
		for (const [phase, list] of Object.entries(phases)) {
			entry[phase as ActionEventPhase] =
				list.length === 1
					? list[0]
					: async (event: any) => {
							// each runs even when one before it throws, and the first failure surfaces
							let failure: { error: unknown } | null = null;
							for (const handler of list) {
								try {
									await handler(event);
								} catch (error) {
									failure ??= { error };
								}
							}
							if (failure) throw failure.error;
						};
		}
		result[method] = entry;
	}
	return result as FrontendActionHandlers;
};
