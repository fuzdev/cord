import { assert, describe, test } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import type { RequestResponseActionSpec } from '@fuzdev/fuz_app/actions/action_spec.ts';
import { create_db } from '@fuzdev/fuz_app/db/create_db.ts';
import { expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import { open_session_ws } from '@fuzdev/fuz_app/testing/cross_backend/ws_endpoint.ts';
import { PresenceWatchOutput } from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import { assert_frontend_specs_registered } from '@fuzdev/fuz_app/testing/cross_backend/action_manifest_parity.ts';

import { cord_kind_action_specs, to_cord_action_specs } from '#lib/action_specs.ts';
import {
	cord_hold_action_specs,
	CordFindOutput,
	CordSpaceFindOutput,
	CordSpaceKind,
	type CordKindMounts
} from '#lib/cord_action_specs.ts';

import {
	ABSENT_METHOD,
	answers_by_transport,
	call,
	create_cord,
	setup_test,
	ws_target
} from '../cord_cross_helpers.ts';

/**
 * A build that leaves the space kinds out, end to end: `testing_cordd` with
 * no kind mounted (`CORD_TESTING_KINDS`), as a consumer's binary would
 * leave one out. Every kind's verbs, and the hold verbs that mount with a
 * kind that holds posts, answer exactly as a method no server mounts does,
 * over HTTP and over `/api/ws`; space create refuses every kind as one it
 * doesn't know; a subscription to a cord and its roster still work, the
 * cords' presence sets being no kind's; the registry is the frontend's
 * specs for no kinds (`to_cord_action_specs`); `_testing_reset` still
 * empties the instance; and `/ready` passes with no kind's tables in the
 * database.
 */

const handle = inject_backend_handle();

/** What this backend mounts (`CORD_NO_KINDS_TESTING_KINDS`), as the frontend names it. */
const MOUNTS: CordKindMounts = { line: false, chat: false, forum: false };

/**
 * Each kind's own requests, which a server mounts only with the kind, and the
 * hold verbs, `cord_hold_context_find` among them, which mount only with a
 * kind that holds posts.
 */
const unmounted_methods = [
	...CordSpaceKind.def.flatMap((kind) => cord_kind_action_specs[kind]),
	...cord_hold_action_specs
]
	.filter((spec): spec is RequestResponseActionSpec => spec.kind === 'request_response')
	.map((spec) => spec.method);

describe('a build with no space kinds', () => {
	test("every kind's verbs answer as a method no server mounts", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const params = { cord_id: cord.id, space_id: cord.id };
		assert.isNotEmpty(unmounted_methods, 'the kinds have verbs to leave out');
		const control = await answers_by_transport(fixture, ABSENT_METHOD, params);
		assert.match(control['a session over /api/ws']!, /method not found/i);
		for (const [label, answer] of Object.entries(control)) {
			assert.match(answer, /method not found/i, label);
		}
		for (const method of unmounted_methods) {
			assert.deepEqual(await answers_by_transport(fixture, method, params), control, method);
		}
	});

	test('space create refuses every kind as one it does not know', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const create = async (kind: string): Promise<string> => {
			const { status, ok, result, error } = await call(fixture, fixture, 'cord_space_create', {
				cord_id: cord.id,
				kind,
				name: 'the room'
			});
			assert.ok(!ok, `${kind}: refused`);
			return JSON.stringify({ status, result, error }).replaceAll(`"${kind}"`, '"<kind>"');
		};
		const unknown = await create('lounge');
		for (const kind of CordSpaceKind.def) {
			assert.strictEqual(await create(kind), unknown, kind);
		}
		const { spaces } = expect_output(
			await call(fixture, fixture, 'cord_space_find', { cord_id: cord.id }),
			CordSpaceFindOutput
		);
		assert.deepEqual(spaces, []);
	});

	test('a subscription to a cord and its roster work without the kinds, and the frontend expects no kind’s push', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const socket = await open_session_ws(ws_target, fixture, { admitted: true });
		try {
			const answered = await socket.request('presence_watch', {
				set_ids: [cord.id, crypto.randomUUID()]
			});
			const { snapshots } = parse_or_throw(PresenceWatchOutput, answered);
			assert.deepEqual(
				snapshots.map((snapshot) => [snapshot.set_id, snapshot.members]),
				[[cord.id, []]]
			);
			// the roster mounts whatever the kinds
			await socket.request('cord_presence_set', { visible: true });
			const held = await socket.request('presence_hold', { set_ids: [cord.id] });
			assert.deepEqual(held, { set_ids: [cord.id] });
		} finally {
			await socket.close();
		}
		const pushes = to_cord_action_specs(MOUNTS).map((spec) => spec.method);
		assert.notInclude(pushes, 'cord_chat_event');
		assert.notInclude(pushes, 'cord_chat_reaction_event');
		assert.notInclude(pushes, 'cord_forum_event');
		for (const method of [
			'presence_joined',
			'presence_left',
			'presence_watch_ended',
			'presence_hold_lost'
		]) {
			assert.include(pushes, method, "a cord's presence set mounts whatever the kinds");
		}
		assert.notInclude(pushes, 'room_watch_ended', "a line's room events are a line's alone");
		assert.include(pushes, 'cord_presence_changed');
	});

	test("registers the frontend's specs for no kinds", async () => {
		await assert_frontend_specs_registered(handle, to_cord_action_specs(MOUNTS));
	});

	test('a reset empties the instance', async () => {
		const first = await setup_test();
		await create_cord(first);
		const second = await setup_test();
		const { cords } = expect_output(await call(second, second, 'cord_find', {}), CordFindOutput);
		assert.deepEqual(cords, []);
	});

	test('is ready with no kind’s tables in the database', async () => {
		const fixture = await setup_test();
		const res = await fixture.fresh_transport({ origin: null })('/ready', { method: 'GET' });
		assert.strictEqual(res.status, 200);
		assert.deepEqual(await res.json(), { ready: true });

		const database_url = handle.config.env.DATABASE_URL;
		assert.ok(database_url, 'the backend names its database');
		const { db, close } = await create_db(database_url);
		try {
			const tables = (
				await db.query<{ table_name: string }>(
					`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
				)
			).map((row) => row.table_name);
			assert.include(tables, 'cord_ban', 'the base chain migrated');
			for (const prefix of ['cord_chat', 'cord_forum']) {
				assert.deepEqual(
					tables.filter((table) => table.startsWith(prefix)),
					[],
					`the ${prefix} namespace didn't migrate`
				);
			}
		} finally {
			await close();
		}
	});
});
