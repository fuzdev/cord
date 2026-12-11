/**
 * Action specs for cord's frontend RPC client.
 *
 * Mirrors the action surface `cordd` mounts: the protocol actions and the
 * spine's room verbs (a cord's lines), which run over `/api/ws` alone, plus
 * the spine's standard auth surface (account self-service, admin, and
 * role-grant offers) and cord's own actions (`cord_action_specs.ts`), which
 * run over either, and the notifications the server pushes over `/api/ws`.
 * Keep it in step with the server's action registry, which the
 * `action_manifest` cross suite holds it to; the generated
 * `action_collections.ts`, `action_metatypes.ts`, and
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
	room_member_joined_action_spec,
	room_member_left_action_spec,
	room_notification_action_specs,
	room_seat_lost_action_spec,
	room_watch_ended_action_spec
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import { all_account_action_specs } from '@fuzdev/fuz_app/auth/account_action_specs.ts';
import { all_admin_action_specs } from '@fuzdev/fuz_app/auth/admin_action_specs.ts';
import { all_role_grant_offer_action_specs } from '@fuzdev/fuz_app/auth/role_grant_offer_action_specs.ts';
import { role_grant_offer_notification_action_specs } from '@fuzdev/fuz_app/auth/role_grant_offer_notifications.ts';

import {
	all_cord_domain_action_specs,
	cord_chat_action_specs,
	cord_chat_notification_action_specs,
	cord_notification_action_specs,
	cord_room_action_specs,
	cord_roster_action_specs,
	cord_subscription_action_specs,
	CordSpaceKind,
	type CordKindMounts
} from './cord_action_specs.ts';

/**
 * The room notifications the cords' push rooms send whatever the kinds, so
 * they mount with every build: `room_watch_ended`, when a member taken out of
 * a cord stops hearing it, and the roster's seats coming and going
 * (`room_member_joined`, `room_member_left`) and one ending under its tab
 * (`room_seat_lost`).
 */
const cord_room_notification_action_specs: Array<ActionSpecUnion> = [
	room_member_joined_action_spec,
	room_member_left_action_spec,
	room_seat_lost_action_spec,
	room_watch_ended_action_spec
];

/**
 * The room notifications only a line's rooms send: a member's state
 * (`room_member_state`) and the messages relayed between seats
 * (`room_message`); a roster seat carries no state and relays nothing.
 */
const line_room_notification_action_specs: Array<ActionSpecUnion> =
	room_notification_action_specs.filter(
		(spec) => !cord_room_notification_action_specs.includes(spec)
	);

/**
 * Every action spec the cord server mounts with every kind, and the
 * notifications it pushes. The protocol actions (`heartbeat`, `cancel`,
 * `peer/ping`), the subscriptions (`cord_subscribe`, `cord_unsubscribe`),
 * the roster seats (`cord_roster_join`, `cord_roster_leave`), and the room
 * verbs (cord's, with join and watch taking a cookie session only) work only
 * over the `/api/ws` WebSocket; sent over `/api/rpc` they fail with
 * method-not-found or `peer_no_transport`. The room notifications reach a
 * socket seated on or watching a line, and `ui/rpc.ts` routes them to the
 * call state's room client; `room_watch_ended` also reaches a socket
 * subscribed to a cord it was taken out of, the roster's seats coming and
 * going (`room_member_joined`, `room_member_left`, `room_seat_lost`) one
 * subscribed to or seated on a cord's roster, `cord_presence_changed` the
 * sockets subscribed to a cord its actor is now shown in, and `cord_chat_event` and
 * `cord_chat_reaction_event` one subscribed to the cord a message was
 * written in or reacted to (only its viewers, for a restricted space), and
 * `cord_spaces_changed` one subscribed to the cord whose spaces changed. A
 * pushed notification
 * the client lists but has no handler for is parsed and dropped quietly; one
 * it doesn't list logs a method-not-found warning, so every push the server
 * sends is listed here.
 */
export const all_cord_action_specs: Array<ActionSpecUnion> = [
	...protocol_action_specs,
	...all_account_action_specs,
	...all_admin_action_specs,
	...all_role_grant_offer_action_specs,
	...role_grant_offer_notification_action_specs,
	...all_cord_domain_action_specs,
	...cord_chat_notification_action_specs,
	...cord_notification_action_specs,
	...cord_subscription_action_specs,
	...cord_roster_action_specs,
	...cord_room_notification_action_specs,
	...cord_room_action_specs,
	...line_room_notification_action_specs
];

/**
 * Each space kind's own specs, which a server mounts only with the kind: a
 * line's room verbs and the room notifications only they bring (a member's
 * state and the relayed messages), and chat's
 * verbs and its notification. Every other spec in `all_cord_action_specs`
 * mounts whatever the kinds.
 */
export const cord_kind_action_specs: Readonly<
	Record<CordSpaceKind, ReadonlyArray<ActionSpecUnion>>
> = {
	line: [...cord_room_action_specs, ...line_room_notification_action_specs],
	chat: [...cord_chat_action_specs, ...cord_chat_notification_action_specs]
};

/**
 * The specs a build over `mounts` registers: `all_cord_action_specs`, in
 * its order, less the specs of each kind it leaves out, which its server
 * answers as unknown methods. The RPC client is built over these, so a verb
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
	return all_cord_action_specs.filter((spec) => !unmounted.has(spec));
};
