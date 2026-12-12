import { test } from 'vitest';
import { all_presence_action_specs } from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import { all_room_action_specs } from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import { assert_rpc_surface_id_access_census } from '@fuzdev/fuz_app/testing/cross_backend/id_access_census.ts';

import { CORD_SESSION_COOKIE_NAME } from './cross_backend/cord_backend_config.ts';
import {
	CORD_ID_ACCESS_EXEMPTIONS,
	CORD_ID_ACCESS_OVERRIDES,
	CORD_LINE_ID_ACCESS_OVERRIDES,
	CORD_PRESENCE_ID_ACCESS_OVERRIDES
} from './cross_backend/cord_id_access_tables.ts';
import { cord_rpc_endpoints } from './cross_backend/cord_surface_spec.ts';

// cord's declared RPC surface, each method once, as the cross call's census
// reads it, plus the WebSocket-only room and presence verbs, which that census
// can't see — it runs in `gro check`, with no backend
test('every id field cord’s RPC surface, room verbs, and presence verbs take declares its access', () => {
	assert_rpc_surface_id_access_census({
		rpc_endpoints: cord_rpc_endpoints,
		session_cookie_name: CORD_SESSION_COOKIE_NAME,
		extra_specs: [...all_room_action_specs, ...all_presence_action_specs],
		exemptions: CORD_ID_ACCESS_EXEMPTIONS,
		overrides: {
			...CORD_ID_ACCESS_OVERRIDES,
			...CORD_LINE_ID_ACCESS_OVERRIDES,
			...CORD_PRESENCE_ID_ACCESS_OVERRIDES
		}
	});
});
