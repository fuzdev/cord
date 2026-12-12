/**
 * fuz_app's shipped spine suites against `testing_cordd` — one
 * `describe_spine_cross_suites` call. Each suite gates its cases on the
 * capabilities `cord_backend_config.ts` states, so a mount cord gains or drops
 * changes what runs here, and a suite fuz_app adds reaches cord without a new
 * file. The suites cord can't run are excluded with their reasons; the
 * override adds cord's own testing backdoor to the backdoor suite's
 * credential-gate rows.
 *
 * @module
 */

import { ROLE_ADMIN, ROLE_KEEPER } from '@fuzdev/fuz_app/auth/role_schema.ts';
import { declare_skips } from '@fuzdev/fuz_app/testing/cross_backend/declared_skips.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import {
	describe_spine_cross_suites,
	type SuiteOverrides
} from '@fuzdev/fuz_app/testing/cross_backend/spine_suites.ts';

import { CORD_SESSION_COOKIE_NAME } from './cord_backend_config.ts';
import { CORD_ID_ACCESS_EXEMPTIONS, CORD_ID_ACCESS_OVERRIDES } from './cord_id_access_tables.ts';
import { CORD_ID_SEEDERS } from './cord_id_seeders.ts';
import { cord_roles, cord_rpc_endpoints, cord_surface_source } from './cord_surface_spec.ts';

const handle = inject_backend_handle();

const overrides: SuiteOverrides = {
	// cord's own daemon-token seam, held to the spine backdoors' credential gate;
	// the gate refuses before the handler, so any well-formed id serves
	testing_backdoor: {
		extra_methods: [
			{
				method: '_testing_cord_invite_expire',
				params: { invite_id: '00000000-0000-4000-8000-000000000000' }
			}
		]
	}
};

// the gated skips this backend owes: each capability flag it lacks, with why,
// then the skips no flag explains — a skip nobody declared fails the run
// (`check_declared_skips`)
const NO_CELL_VERBS =
	"cord mounts its own verbs over cells, not the spine's cell verbs (cell_crud, cell_relations, cell_gated_create)";
const NO_FACT_ROUTES =
	"cord serves a chat message's files through its own routes, never the spine's fact routes (fact_serving, fact_serving_admin_hash)";
const ROOMS_OVER_CORDS_AUTHORIZER =
	'cord mounts the room verbs over its own line authorizer, not the test room authorizer the rooms suite drives (rooms); cord_lines covers them';
const PRESENCE_OVER_CORDS_AUTHORIZER =
	"cord mounts the presence verbs over its own cords' authorizer, not the test presence authorizer and gate the presence suite drives (presence); cord_subscriptions and cord_roster cover them";
const NO_ROLE_GATED_WS =
	'testing_cordd mounts no role-gated WS endpoint beside /api/ws (ws_role_gated)';
const CONFERRAL_IS_ADMIN =
	"cord's own roles have no grant path, so the conferral role is admin: global-only (no scoped case) and the audit stream's own gate (no other role to revoke)";

describe_spine_cross_suites(handle, {
	surface_source: cord_surface_source,
	session_cookie_name: CORD_SESSION_COOKIE_NAME,
	rpc_endpoints: cord_rpc_endpoints,
	roles: cord_roles,
	// cord's own roles have no grant path: keeper for the role-shaped cell
	// grants (a suite that skips here, with no cell verbs), admin for the conferral
	suite_roles: { cell_grant: ROLE_KEEPER, conferral: ROLE_ADMIN },
	exclude: {
		actor_lookup: 'testing_cordd mounts no actor_lookup resolver',
		actor_search: 'testing_cordd mounts no actor_search resolver',
		self_service_role:
			"testing_cordd mounts no self_service_role_set, and registers none of the spine's self-service or revoked_with roles"
	},
	overrides,
	// every cord-owned side-effecting or public spec carries a rate class
	// (`crates/cord_server/tests/rate_limit_census.rs` holds the same table)
	rate_limit_exemptions: {},
	// `id_access_census.test.ts` runs the same census in-process
	id_access_exemptions: CORD_ID_ACCESS_EXEMPTIONS,
	id_access_overrides: CORD_ID_ACCESS_OVERRIDES,
	// cord's own masked verbs, each over a cord world (the spine's seeders
	// are inherited; cord mounts none of the spine's masked cell verbs)
	id_seeders: CORD_ID_SEEDERS,
	id_seeding_skips: {},
	expected_capability_skips: {
		cell_crud: NO_CELL_VERBS,
		cell_relations: NO_CELL_VERBS,
		cell_gated_create: NO_CELL_VERBS,
		fact_serving: NO_FACT_ROUTES,
		fact_serving_admin_hash: NO_FACT_ROUTES,
		rooms: ROOMS_OVER_CORDS_AUTHORIZER,
		presence: PRESENCE_OVER_CORDS_AUTHORIZER,
		ws_role_gated: NO_ROLE_GATED_WS
	},
	expected_skips: {
		...declare_skips(CONFERRAL_IS_ADMIN, [
			'role_grant_offer WS notifications (cross-process) > a scoped revoke delivers its scope_kind and scope_id to the revokee WS',
			'role-gated participation conferral (success paths) > admin assigns a scoped admin grant that round-trips scope_kind',
			"role-gated participation conferral (success paths) > a scope's delete revokes its admin grants and supersedes its offers (scope_destroyed)",
			'cross-process sse > a revoke of a global grant of another role leaves the stream open'
		])
	}
});
