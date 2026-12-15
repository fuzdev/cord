/**
 * Action specs for cord's frontend RPC client.
 *
 * Mirrors the action surface `cordd` mounts: the protocol actions, the
 * spine's presence verbs (the cords' sets), and the spine's room verbs (a
 * cord's lines), which run over `/api/ws` alone, plus the spine's standard
 * auth surface (account self-service, admin, and role-grant offers) and
 * cord's own actions (`cord_action_specs.ts`), which run over either, and the
 * notifications the server pushes over `/api/ws`. Keep it in step with the
 * server's action registry, which the `action_manifest` cross suite holds it
 * to; the generated `action_collections.ts`, `action_metatypes.ts`, and
 * `frontend_action_types.ts` derive their types from the same sources,
 * always the full list, so the typed surface is one whatever a build mounts.
 * What a client registers follows its build's space kinds
 * (`to_cord_action_specs`).
 *
 * @module
 */

import type { ActionSpecUnion } from '@fuzdev/fuz_app/actions/action_spec.ts';
import { protocol_action_specs } from '@fuzdev/fuz_app/actions/protocol.ts';
import {
	all_presence_action_specs,
	presence_notification_action_specs
} from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import {
	all_room_action_specs,
	room_notification_action_specs
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import { all_account_action_specs } from '@fuzdev/fuz_app/auth/account_action_specs.ts';
import { all_admin_action_specs } from '@fuzdev/fuz_app/auth/admin_action_specs.ts';
import { all_role_grant_offer_action_specs } from '@fuzdev/fuz_app/auth/role_grant_offer_action_specs.ts';
import { role_grant_offer_notification_action_specs } from '@fuzdev/fuz_app/auth/role_grant_offer_notifications.ts';

import {
	all_cord_domain_action_specs,
	cord_chat_action_specs,
	cord_chat_notification_action_specs,
	cord_forum_action_specs,
	cord_forum_notification_action_specs,
	cord_hold_action_specs,
	cord_hold_notification_action_specs,
	cord_notification_action_specs,
	CordSpaceKind,
	type CordKindMounts
} from './cord_action_specs.ts';

/**
 * Every action spec the cord server mounts with every kind, and the
 * notifications it pushes. The protocol actions (`heartbeat`, `cancel`,
 * `peer/ping`), the spine's presence verbs (`presence_watch`,
 * `presence_unwatch`, `presence_hold`, `presence_release`), and its room verbs
 * (a cord's lines) work only over the `/api/ws` WebSocket, the verbs that
 * admit (presence watch and hold, room join and watch) taking a cookie session
 * only, as the spine declares them; sent over `/api/rpc` they fail with
 * method-not-found or `peer_no_transport`. The presence notifications reach a
 * socket watching a cord's set (`presence_joined`, `presence_left`, and
 * `presence_watch_ended` when its member is taken out of the cord) or holding
 * it (`presence_hold_lost`); `cord_presence_changed` the sockets subscribed to
 * a cord its actor is now shown in, `cord_chat_event` and
 * `cord_chat_reaction_event` one subscribed to the cord a message was written
 * in or reacted to, and `cord_forum_event` one subscribed to the cord a
 * thread was started or replied to in (each only to its viewers, for a
 * restricted space), `cord_hold_event` its author's and the cord's owners'
 * and stewards' sockets subscribed to the cord a post waits for approval in,
 * and `cord_spaces_changed` one subscribed to the cord
 * whose spaces changed. The room notifications reach a socket seated on or
 * watching a line, and `ui/rpc.ts` routes them to the call state's room
 * client. A pushed notification the client lists but has no handler for is
 * parsed and dropped quietly; one it doesn't list logs a method-not-found
 * warning, so every push the server sends is listed here.
 */
export const all_cord_action_specs: Array<ActionSpecUnion> = [
	...protocol_action_specs,
	...all_account_action_specs,
	...all_admin_action_specs,
	...all_role_grant_offer_action_specs,
	...role_grant_offer_notification_action_specs,
	...all_cord_domain_action_specs,
	...cord_chat_notification_action_specs,
	...cord_forum_notification_action_specs,
	...cord_hold_notification_action_specs,
	...cord_notification_action_specs,
	...all_presence_action_specs,
	...presence_notification_action_specs,
	...all_room_action_specs,
	...room_notification_action_specs
];

/**
 * Each space kind's own specs, which a server mounts only with the kind: a
 * line's room verbs and the room notifications, chat's verbs and its
 * notifications, and the forum's verbs and its notification. Every other spec in
 * `all_cord_action_specs` mounts whatever the kinds.
 */
export const cord_kind_action_specs: Readonly<
	Record<CordSpaceKind, ReadonlyArray<ActionSpecUnion>>
> = {
	line: [...all_room_action_specs, ...room_notification_action_specs],
	chat: [...cord_chat_action_specs, ...cord_chat_notification_action_specs],
	forum: [...cord_forum_action_specs, ...cord_forum_notification_action_specs]
};

/**
 * The verbs over what waits for approval and their notification, which a
 * server mounts with a kind that holds posts, chat or the forum, and with
 * neither leaves out.
 */
export const cord_hold_kind_action_specs: ReadonlyArray<ActionSpecUnion> = [
	...cord_hold_action_specs,
	...cord_hold_notification_action_specs
];

/**
 * The specs a build over `mounts` registers: `all_cord_action_specs`, in
 * its order, less the specs of each kind it leaves out, and the hold verbs
 * when it leaves out both chat and the forum, which its server answers as
 * unknown methods. The RPC client is built over these, so a verb
 * of an unmounted kind throws on its `api`, unsent, and a push of one is
 * warned about as unknown.
 *
 * @param mounts - the space kinds the build mounts
 * @returns the specs the build's client registers
 */
export const to_cord_action_specs = (mounts: CordKindMounts): Array<ActionSpecUnion> => {
	const unmounted: Set<ActionSpecUnion> = new Set(
		CordSpaceKind.def
			.filter((kind) => !mounts[kind])
			.flatMap((kind) => cord_kind_action_specs[kind])
	);
	if (!mounts.chat && !mounts.forum) {
		for (const spec of cord_hold_kind_action_specs) unmounted.add(spec);
	}
	return all_cord_action_specs.filter((spec) => !unmounted.has(spec));
};
