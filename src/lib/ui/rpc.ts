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
 * `/api/rpc`. What isn't JSON-RPC stays on HTTP, signed in or not: a chat
 * message's files (`/api/attachments`), the account routes (`/api/account`),
 * and the admin audit stream.
 *
 * The room and presence verbs don't go through `api`: their clients send them
 * straight over the socket (fuz_app's `create_room_rpc` and
 * `create_presence_rpc`).
 *
 * The server pushes notifications over the socket. Each dispatches to the
 * `receive` handler for its method in `handlers`; a listed notification with
 * no handler is parsed and dropped.
 *
 * @module
 */

import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { create_frontend_rpc_client } from '@fuzdev/fuz_app/actions/frontend_rpc_client.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import { to_cord_action_specs } from '../action_specs.ts';
import type { CordKindMounts } from '../cord_action_specs.ts';
import type { FrontendActionsApi } from '../action_metatypes.ts';
import type { FrontendActionHandlers } from '../frontend_action_types.ts';
import type { CordSocket } from './cord_socket.svelte.ts';

/** The typed RPC handle, provided once at the root layout. */
export interface CordRpc {
	/**
	 * The typed calls: `await api.foo(input)` returns the value or throws an
	 * `Error` carrying the JSON-RPC `{code, data}`, whose `data.reason`
	 * `rpc_error_reason` reads.
	 */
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
 * Build cord's RPC handle. Construction makes no network call. The client
 * registers the specs a server with the same `mounts` has
 * (`to_cord_action_specs`). A method missing from them, as a verb of a kind left
 * out is, throws `rpc method not found` when called, sending nothing.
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
		action_handlers: handlers
	});
	return { api, socket, mounts };
};
