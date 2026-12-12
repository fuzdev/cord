/**
 * Holds the frontend's request specs to what `testing_cordd` mounts: the
 * methods `all_cord_action_specs` lists, each one's input shape, auth axes,
 * role and credential gates, `side_effects`, rate-limit class, and transport
 * (the room and presence verbs are WebSocket-only, `transport: 'ws'`),
 * equal the server's registry, the spine's surface and cord's own alike. A spec added,
 * dropped, or changed on one side alone fails here; a method the frontend
 * doesn't list would throw `rpc method not found` on the RPC proxy.
 *
 * The server's side is `_testing_action_manifest`, which `testing_cordd`
 * builds over the assembled spec list (its `final_action_specs_factory`
 * seam); `assert_frontend_specs_registered` holds the two equal.
 *
 * @module
 */

import { test } from 'vitest';

import { all_cord_action_specs } from '#lib/action_specs.ts';

import { assert_frontend_specs_registered } from './cord_cross_helpers.ts';

test("the frontend's request specs match the server's registered specs", async () => {
	await assert_frontend_specs_registered(all_cord_action_specs);
});
