/**
 * Every action spec cord's frontend knows, kept in step with the action
 * registry `cordd` mounts: the spine's own, cord's (`cord_action_specs.ts`),
 * and the notifications the server pushes.
 *
 * The generated `action_collections.ts`, `action_metatypes.ts`, and
 * `frontend_action_types.ts` cover the full list, so the typed surface is one
 * whatever a build mounts. What a client registers follows its build's space
 * kinds (`to_cord_action_specs`).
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
 * Every action spec the cord server mounts with every kind, and every
 * notification it pushes. The client logs a method-not-found warning for a push
 * missing here, and drops one listed that has no handler.
 *
 * The protocol actions and the spine's `presence_*` and `room_*` verbs work only
 * over the `/api/ws` WebSocket. The sockets subscribed to a cord, which its
 * pushes go to, are the ones watching it (`presence_watch`).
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
 * Each space kind's own specs, which a server mounts only with the kind. The
 * specs over what waits for approval belong to two kinds, so they're apart
 * (`cord_hold_kind_action_specs`). Every other spec in `all_cord_action_specs`
 * mounts whatever the kinds.
 */
export const cord_kind_action_specs: Readonly<
	Record<CordSpaceKind, ReadonlyArray<ActionSpecUnion>>
> = {
	line: [...all_room_action_specs, ...room_notification_action_specs],
	chat: [...cord_chat_action_specs, ...cord_chat_notification_action_specs],
	forum: [...cord_forum_action_specs, ...cord_forum_notification_action_specs]
};

/**
 * The verbs over what waits for approval and their notification, which a server
 * mounts with chat or the forum, the kinds that hold posts.
 */
export const cord_hold_kind_action_specs: ReadonlyArray<ActionSpecUnion> = [
	...cord_hold_action_specs,
	...cord_hold_notification_action_specs
];

/**
 * The specs a build over `mounts` registers with its client:
 * `all_cord_action_specs`, in its order, less those a server with the same
 * mounts leaves out. A verb left out throws on the client's `api`, unsent, and
 * a push left out is warned about as unknown.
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
