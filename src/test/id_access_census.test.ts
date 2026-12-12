import { test } from 'vitest';
import { all_room_action_specs } from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import { assert_id_access_census } from '@fuzdev/fuz_app/testing/cross_backend/id_access_census.ts';
import { resolve_rpc_endpoints_for_setup } from '@fuzdev/fuz_app/testing/rpc_helpers.ts';

import { cord_presence_verb_action_specs } from '#lib/cord_action_specs.ts';

import { CORD_SESSION_COOKIE_NAME } from './cross_backend/cord_backend_config.ts';
import {
	CORD_ID_ACCESS_EXEMPTIONS,
	CORD_ID_ACCESS_OVERRIDES,
	CORD_LINE_ID_ACCESS_OVERRIDES,
	CORD_PRESENCE_ID_ACCESS_OVERRIDES
} from './cross_backend/cord_id_access_tables.ts';
import { cord_rpc_endpoints } from './cross_backend/cord_surface_spec.ts';

// the request-response specs of cord's declared RPC surface, each method once,
// as the cross call's census reads them, plus the WebSocket-only room and
// presence verbs, which that census can't see — it runs in `gro check`, with
// no backend
test('every id field cord’s RPC surface, room verbs, and presence verbs take declares its access', () => {
	const seen: Set<string> = new Set();
	const specs = resolve_rpc_endpoints_for_setup(cord_rpc_endpoints, CORD_SESSION_COOKIE_NAME)
		.flatMap((endpoint) => endpoint.actions)
		.flatMap(({ spec }) => {
			if (spec.kind !== 'request_response' || seen.has(spec.method)) return [];
			seen.add(spec.method);
			return [spec];
		});
	assert_id_access_census(
		[...specs, ...all_room_action_specs, ...cord_presence_verb_action_specs],
		{
			exemptions: CORD_ID_ACCESS_EXEMPTIONS,
			overrides: {
				...CORD_ID_ACCESS_OVERRIDES,
				...CORD_LINE_ID_ACCESS_OVERRIDES,
				...CORD_PRESENCE_ID_ACCESS_OVERRIDES
			}
		}
	);
});
