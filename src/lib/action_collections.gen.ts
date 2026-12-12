import type { Gen } from '@fuzdev/gro/gen.ts';
import type { ActionSpecUnion } from '@fuzdev/fuz_app/actions/action_spec.ts';
import {
	ImportBuilder,
	compose_gen_file,
	create_namespace_qualifier,
	generate_action_event_datas,
	generate_action_inputs_outputs,
	generate_action_specs_record
} from '@fuzdev/fuz_app/actions/action_codegen.ts';
import { heartbeat_action_spec } from '@fuzdev/fuz_app/actions/heartbeat.ts';
import { cancel_action_spec } from '@fuzdev/fuz_app/actions/cancel.ts';
import { peer_ping_action_spec } from '@fuzdev/fuz_app/actions/peer_ping.ts';
import { all_account_action_specs } from '@fuzdev/fuz_app/auth/account_action_specs.ts';
import { all_admin_action_specs } from '@fuzdev/fuz_app/auth/admin_action_specs.ts';
import { all_role_grant_offer_action_specs } from '@fuzdev/fuz_app/auth/role_grant_offer_action_specs.ts';
import { role_grant_offer_notification_action_specs } from '@fuzdev/fuz_app/auth/role_grant_offer_notifications.ts';
import {
	all_presence_action_specs,
	presence_notification_action_specs
} from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import {
	all_room_action_specs,
	room_notification_action_specs
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';

import {
	all_cord_domain_action_specs,
	cord_chat_notification_action_specs,
	cord_notification_action_specs,
	presence_hold_action_spec,
	presence_watch_action_spec,
	room_join_action_spec,
	room_watch_action_spec
} from './cord_action_specs.ts';

/** The room verbs cord restates, from `cord_action_specs.ts`. */
const CORD_ROOM_SPECS: ReadonlyArray<ActionSpecUnion> = [
	room_join_action_spec,
	room_watch_action_spec
];

/** The presence verbs cord restates, from `cord_action_specs.ts`. */
const CORD_PRESENCE_SPECS: ReadonlyArray<ActionSpecUnion> = [
	presence_watch_action_spec,
	presence_hold_action_spec
];

/** `specs` less the ones `restated` replaces, by method. */
const unrestated = (
	specs: ReadonlyArray<ActionSpecUnion>,
	restated: ReadonlyArray<ActionSpecUnion>
): Array<ActionSpecUnion> =>
	specs.filter((spec) => !restated.some((cord_spec) => cord_spec.method === spec.method));

/**
 * Generates `action_collections.ts`: the spec record, input/output types, and
 * event data types for every action in `all_cord_action_specs`.
 *
 * Each source is imported as a namespace in the generated file, so a spec's
 * identifier resolves from the module that defines it. The protocol specs are
 * one source per module because fuz_app's `actions/protocol.ts` exports them
 * only bundled. `include_protocol_actions: true` keeps them in the typed maps.
 * The room and presence notifications share their verbs' module and
 * namespace. Add a row
 * when the server mounts a new spec group.
 *
 * @nodocs
 */
export const gen: Gen = ({ origin_path }) => {
	const imports = new ImportBuilder();
	const { qualify_spec, all_specs } = create_namespace_qualifier(
		[
			{
				ns: 'heartbeat_specs',
				module: '@fuzdev/fuz_app/actions/heartbeat.ts',
				specs: [heartbeat_action_spec]
			},
			{
				ns: 'cancel_specs',
				module: '@fuzdev/fuz_app/actions/cancel.ts',
				specs: [cancel_action_spec]
			},
			{
				ns: 'peer_ping_specs',
				module: '@fuzdev/fuz_app/actions/peer_ping.ts',
				specs: [peer_ping_action_spec]
			},
			{
				ns: 'account_specs',
				module: '@fuzdev/fuz_app/auth/account_action_specs.ts',
				specs: all_account_action_specs
			},
			{
				ns: 'admin_specs',
				module: '@fuzdev/fuz_app/auth/admin_action_specs.ts',
				specs: all_admin_action_specs
			},
			{
				ns: 'role_grant_offer_specs',
				module: '@fuzdev/fuz_app/auth/role_grant_offer_action_specs.ts',
				specs: all_role_grant_offer_action_specs
			},
			{
				ns: 'role_grant_notifications',
				module: '@fuzdev/fuz_app/auth/role_grant_offer_notifications.ts',
				specs: role_grant_offer_notification_action_specs
			},
			{
				ns: 'cord_specs',
				module: './cord_action_specs.ts',
				// cord restates the room verbs' join and watch, and the presence
				// verbs' watch and hold, to take a cookie session only
				specs: [
					...all_cord_domain_action_specs,
					...cord_chat_notification_action_specs,
					...cord_notification_action_specs,
					...CORD_PRESENCE_SPECS,
					...CORD_ROOM_SPECS
				]
			},
			{
				ns: 'presence_specs',
				module: '@fuzdev/fuz_app/actions/presence_action_specs.ts',
				specs: [
					...unrestated(all_presence_action_specs, CORD_PRESENCE_SPECS),
					...presence_notification_action_specs
				]
			},
			{
				ns: 'room_specs',
				module: '@fuzdev/fuz_app/actions/room_action_specs.ts',
				specs: [
					...unrestated(all_room_action_specs, CORD_ROOM_SPECS),
					...room_notification_action_specs
				]
			}
		],
		imports
	);
	const options = { qualify_spec, include_protocol_actions: true };
	return compose_gen_file({
		origin_path,
		imports,
		blocks: [
			generate_action_specs_record(all_specs, imports, options),
			generate_action_inputs_outputs(all_specs, imports, options),
			generate_action_event_datas(all_specs, imports, options)
		]
	});
};
