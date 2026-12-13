import { assert, describe, test } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import type { RequestResponseActionSpec } from '@fuzdev/fuz_app/actions/action_spec.ts';
import { create_db } from '@fuzdev/fuz_app/db/create_db.ts';
import { cross_rpc_call, expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import { open_session_ws } from '@fuzdev/fuz_app/testing/cross_backend/ws_endpoint.ts';
import { is_response_for } from '@fuzdev/fuz_app/testing/transports/ws_client.ts';
import { PresenceWatchOutput } from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import { assert_frontend_specs_registered } from '@fuzdev/fuz_app/testing/cross_backend/action_manifest_parity.ts';

import { cord_kind_action_specs, to_cord_action_specs } from '#lib/action_specs.ts';
import {
	CordListOutput,
	CordSpaceKind,
	CordSpaceListOutput,
	type CordKindMounts
} from '#lib/cord_action_specs.ts';

import { call, create_cord, rpc_path, setup_test, type Fixture } from '../cord_cross_helpers.ts';

/**
 * A build that leaves the space kinds out, end to end: `testing_cordd` with
 * no kind mounted (`CORD_TESTING_KINDS`), as a consumer's binary would
 * leave one out. Every kind's verbs answer exactly as a method no server
 * mounts does, over HTTP and over `/api/ws`; space create refuses every kind
 * as one it doesn't know; a subscription to a cord and its roster still
 * work, the cords' presence sets being no kind's; the registry is the
 * frontend's specs for no kinds (`to_cord_action_specs`); `_testing_reset` still empties the instance; and
 * `/ready` passes with no kind's tables in the database.
 */

const handle = inject_backend_handle();
const target = { base_url: handle.config.base_url, ws_path: handle.config.ws_path };

/** What this backend mounts (`CORD_NO_KINDS_TESTING_KINDS`), as the frontend names it. */
const MOUNTS: CordKindMounts = { line: false, chat: false, forum: false };

/** A method no server mounts, the control every unmounted verb is held to. */
const ABSENT_METHOD = 'cord_kind_absent_probe';

/** Each kind's own requests, which a server mounts only with the kind. */
const unmounted_methods = CordSpaceKind.def.flatMap((kind) =>
	cord_kind_action_specs[kind]
		.filter((spec): spec is RequestResponseActionSpec => spec.kind === 'request_response')
		.map((spec) => spec.method)
);

/** An answer with `method` written as `ABSENT_METHOD`, wherever it appears. */
const as_absent = (answer: unknown, method: string): string =>
	JSON.stringify(answer).replaceAll(method, ABSENT_METHOD);

/** Each way of sending `method` with `params`, by label, its answer normalized to the control's name. */
const answers = async (
	fixture: Fixture,
	method: string,
	params: unknown
): Promise<Record<string, string>> => {
	const http = async (headers: Record<string, string>): Promise<string> => {
		const { status, ok, result, error } = await cross_rpc_call(
			fixture.fresh_transport(),
			rpc_path,
			method,
			params,
			headers
		);
		return as_absent({ status, ok, result, error }, method);
	};
	const socket = await open_session_ws(target, fixture, { admitted: false });
	let ws: string;
	try {
		await socket.send({ jsonrpc: '2.0', id: 'probe', method, params });
		const { error, result } = await socket.wait_for<{ error?: unknown; result?: unknown }>(
			is_response_for('probe')
		);
		ws = as_absent({ error, result }, method);
	} finally {
		await socket.close();
	}
	return {
		'anonymous over HTTP': await http({}),
		'a session over HTTP': await http(fixture.create_session_headers()),
		'a token over HTTP': await http(fixture.create_bearer_headers()),
		'a session over /api/ws': ws
	};
};

describe('a build with no space kinds', () => {
	test("every kind's verbs answer as a method no server mounts", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const params = { cord_id: cord.id, space_id: cord.id };
		assert.isNotEmpty(unmounted_methods, 'the kinds have verbs to leave out');
		const control = await answers(fixture, ABSENT_METHOD, params);
		assert.match(control['a session over /api/ws']!, /method not found/i);
		for (const [label, answer] of Object.entries(control)) {
			assert.match(answer, /method not found/i, label);
		}
		for (const method of unmounted_methods) {
			assert.deepEqual(await answers(fixture, method, params), control, method);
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
			await call(fixture, fixture, 'cord_space_list', { cord_id: cord.id }),
			CordSpaceListOutput
		);
		assert.deepEqual(spaces, []);
	});

	test('a subscription to a cord and its roster work without the kinds, and chat pushes nothing', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const socket = await open_session_ws(target, fixture, { admitted: true });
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
		const { cords } = expect_output(await call(second, second, 'cord_list', {}), CordListOutput);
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
