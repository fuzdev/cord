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
 * value, or its URL runs too long), everything else as a `POST`. What isn't
 * JSON-RPC stays on HTTP, signed in or not: a chat message's files
 * (`/api/attachments`), the account routes (`/api/account`), and the admin
 * audit stream.
 *
 * Both carry the same session cookie and answer with the same JSON-RPC
 * envelopes, and the server's per-action rate limits count calls from both
 * alike; nginx's per-IP request limit, though, sees a socket only as its one
 * upgrade, not the requests sent over it.
 *
 * The server pushes notifications over the socket. Each dispatches to the
 * `receive` handler for its method in `handlers`, the generated
 * `FrontendActionHandlers` map, which `create_frontend_rpc_client` reads at
 * each dispatch; a listed notification with no handler is parsed and
 * dropped. The server pushes the room notifications to a socket seated on or
 * watching a line, which the root layout hands to the call state's room
 * client (fuz_app's `to_room_notification_handlers`); the presence
 * notifications (`presence_joined`, `presence_left`, `presence_watch_ended`,
 * `presence_hold_lost`) to a socket watching or holding a cord's presence
 * set, and `cord_chat_event`, `cord_chat_reaction_event`,
 * `cord_forum_event`, `cord_spaces_changed`, and `cord_presence_changed` to
 * a socket subscribed to a cord, which all go to the subscriptions
 * (`create_cord_subscription_handlers`; the two maps merged by fuz_app's
 * `merge_frontend_action_handlers`); and the spine's role-grant and offer
 * notifications, which cord lists but doesn't handle. The room verbs don't go
 * through `api`: the call state's room client sends them straight over the
 * socket (fuz_app's `create_room_rpc`).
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
		action_handlers: handlers
	});
	return { api, socket, mounts };
};
