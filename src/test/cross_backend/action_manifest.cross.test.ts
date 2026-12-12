/**
 * Holds the frontend's request specs to what `testing_cordd` mounts: the
 * methods `all_cord_action_specs` lists, each one's input shape, auth axes,
 * role and credential gates, `side_effects`, rate-limit class, and transport
 * (the room and presence verbs are WebSocket-only, `transport: 'ws'`),
 * equal the server's registry, the spine's surface and cord's own alike. A
 * spec added, dropped, or changed on one side alone fails here; a method the frontend
 * doesn't list would throw `rpc method not found` on the RPC proxy.
 *
 * The server's side is `_testing_action_manifest`, which `testing_cordd`
 * builds over the assembled spec list (its `final_action_specs_factory`
 * seam); the spine's `assert_frontend_specs_registered` holds the two equal,
 * the protocol actions out of both sides and the `_testing_*` actions out of
 * the server's.
 *
 * @module
 */

import { test } from 'vitest';
import { assert_frontend_specs_registered } from '@fuzdev/fuz_app/testing/cross_backend/action_manifest_parity.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';

import { all_cord_action_specs } from '#lib/action_specs.ts';

const handle = inject_backend_handle();

test("the frontend's request specs match the server's registered specs", async () => {
	await assert_frontend_specs_registered(handle, all_cord_action_specs);
});
