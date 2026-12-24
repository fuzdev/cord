/**
 * Shared steps for the cord cross-backend suites against a spawned
 * `testing_cordd`: the per-test setup, calling a verb as a given account,
 * asserting a refusal's reason, and the cord and link steps most tests
 * start with. Not a test file itself: the cross-backend project runs only
 * `*.cross.test.ts`.
 *
 * @module
 */

import { assert } from 'vitest';
import type { TestAccount } from '@fuzdev/fuz_app/testing/test_app.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import { default_cross_process_setup } from '@fuzdev/fuz_app/testing/cross_backend/setup.ts';
import {
	cross_rpc_call,
	error_reason,
	expect_output
} from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { AuditLogFindOutput } from '@fuzdev/fuz_app/auth/admin_action_specs.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { open_session_ws } from '@fuzdev/fuz_app/testing/cross_backend/ws_endpoint.ts';
import { is_response_for } from '@fuzdev/fuz_app/testing/transports/ws_client.ts';
import type { WsTransportClient } from '@fuzdev/fuz_app/testing/transports/ws_transport.ts';
import { PresenceWatchOutput } from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';

import {
	CordApprovalSetOutput,
	CordCreateOutput,
	type CordChatMessageJson,
	type CordChatSentOutput,
	CordInviteAcceptOutput,
	CordInviteCreateOutput,
	CordMemberRoleSetOutput,
	CordSpaceCreateOutput,
	type CordJson,
	type CordSpaceKind
} from '#lib/cord_action_specs.ts';
import { CORD_MEMBER, type CordRole } from '#lib/cord_roles.ts';

const handle = inject_backend_handle();

/** Fire `_testing_reset` for a fresh keeper (an instance admin) and no cords. */
export const setup_test = default_cross_process_setup(handle);

export const { rpc_path } = handle.config;

/** The backend's WebSocket endpoint, for `open_session_ws`. */
export const ws_target = { base_url: handle.config.base_url, ws_path: handle.config.ws_path };

/** A test's fixture: the keeper, and how to make other accounts. */
export type Fixture = Awaited<ReturnType<typeof setup_test>>;

/** Whoever makes a call: the keeper's fixture or another account. */
export type Caller = Fixture | TestAccount;

/** Call `method` as `caller` on a clean cookie jar. */
export const call = (
	fixture: Fixture,
	caller: Pick<Caller, 'create_session_headers'>,
	method: string,
	params: unknown
): ReturnType<typeof cross_rpc_call> =>
	cross_rpc_call(
		fixture.fresh_transport(),
		rpc_path,
		method,
		params,
		caller.create_session_headers()
	);

/** Assert a call failed with `reason` (and `code`, when given). */
export const assert_refused = (
	res: Awaited<ReturnType<typeof cross_rpc_call>>,
	reason: string,
	code?: number
): void => {
	assert.ok(!res.ok, `expected ${reason}, got ${JSON.stringify(res.result)}`);
	assert.strictEqual(error_reason(res), reason);
	if (code !== undefined) assert.strictEqual(res.error?.code, code);
};

/**
 * Assert `res` is the refusal a spec's input schema answers: `invalid params`
 * with no reason.
 */
export const assert_invalid_params = (
	res: Awaited<ReturnType<typeof cross_rpc_call>>,
	label: string
): void => {
	assert.ok(!res.ok, `${label}: expected invalid params, got ${JSON.stringify(res.result)}`);
	assert.strictEqual(res.error?.code, JSONRPC_ERROR_CODES.invalid_params, label);
	assert.strictEqual(error_reason(res), undefined, `${label}: no reason`);
};

/** A JSON `POST` request, with any extra `headers`. */
export const json_post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
	method: 'POST',
	headers: { 'content-type': 'application/json', ...headers },
	body: JSON.stringify(body)
});

/** Create a cord as the keeper, who owns it. */
export const create_cord = async (fixture: Fixture, name = 'the porch'): Promise<CordJson> => {
	const cord = await create_cord_approving(fixture, name);
	return expect_output(
		await call(fixture, fixture, 'cord_approval_set', {
			cord_id: cord.id,
			approval_required: false
		}),
		CordApprovalSetOutput
	).cord;
};

/**
 * Create a cord as the keeper, its approval left on as a new cord's is, so
 * its members' posts wait; `create_cord` turns it off, for the suites that
 * aren't about approval.
 */
export const create_cord_approving = async (
	fixture: Fixture,
	name = 'the porch'
): Promise<CordJson> =>
	expect_output(await call(fixture, fixture, 'cord_create', { name }), CordCreateOutput).cord;

/** The message a create or an edit wrote, failing the test if it waits instead. */
export const to_written = (sent: CordChatSentOutput): CordChatMessageJson => {
	if (sent.outcome !== 'written') assert.fail(`expected written, got ${JSON.stringify(sent)}`);
	return sent.message;
};

/** Mint a link on `cord_id` as `caller`. */
export const mint = async (
	fixture: Fixture,
	caller: Caller,
	cord_id: string,
	options: { expires_in_seconds?: number; max_uses?: number; admits_newcomers?: boolean } = {}
): Promise<CordInviteCreateOutput> =>
	expect_output(
		await call(fixture, caller, 'cord_invite_create', { cord_id, ...options }),
		CordInviteCreateOutput
	);

/** Bring `account` into the cord through a fresh link of the keeper's, then give them `role`. */
export const join_cord = async (
	fixture: Fixture,
	cord_id: string,
	account: TestAccount,
	role: CordRole = CORD_MEMBER
): Promise<void> => {
	const { token } = await mint(fixture, fixture, cord_id);
	expect_output(
		await call(fixture, account, 'cord_invite_accept', { token }),
		CordInviteAcceptOutput
	);
	if (role !== CORD_MEMBER) {
		expect_output(
			await call(fixture, fixture, 'cord_member_role_set', {
				cord_id,
				actor_id: account.actor.id,
				role
			}),
			CordMemberRoleSetOutput
		);
	}
};

/**
 * Create a space of `kind` in `cord_id` as the keeper, restricted to
 * `actor_ids` when `audience` says so, returning its id.
 */
export const create_space = async (
	fixture: Fixture,
	cord_id: string,
	kind: CordSpaceKind,
	name: string,
	audience: { restricted?: true; actor_ids?: Array<string> } = {}
): Promise<string> =>
	expect_output(
		await call(fixture, fixture, 'cord_space_create', { cord_id, kind, name, ...audience }),
		CordSpaceCreateOutput
	).space.id;

/** Audit events of `event_type`, oldest first, read by the keeper. */
export const audit_events = async (
	fixture: Fixture,
	event_type: string
): Promise<AuditLogFindOutput['events']> =>
	expect_output(
		await call(fixture, fixture, 'audit_log_find', { event_type }),
		AuditLogFindOutput
	).events.reverse();

/** Every wait on a socket a broken case could otherwise turn into a hang. */
export const WAIT_MS = 5000;

/** Open `account`'s session socket, admitted, so pushes reach it. */
export const open_socket = (account: Caller): Promise<WsTransportClient> =>
	open_session_ws(ws_target, account, { admitted: true, default_timeout_ms: WAIT_MS });

/** Close every socket, ignoring the ones already closed. */
export const close_all = async (sockets: Array<WsTransportClient>): Promise<void> => {
	await Promise.all(sockets.map((socket) => socket.close()));
};

/**
 * A round trip on `socket` (an unwatch of a cord it never named), so every
 * frame the server queued for it before is in its `messages` when this
 * returns: a socket's frames arrive in order.
 */
export const settle = async (socket: WsTransportClient): Promise<void> => {
	await socket.request(
		'presence_unwatch',
		{ set_ids: [crypto.randomUUID()] },
		{ timeout_ms: WAIT_MS }
	);
};

/** Subscribe `socket` to `cord_ids` (`presence_watch`), answering the snapshots. */
export const subscribe = async (
	socket: WsTransportClient,
	cord_ids: Array<string>
): Promise<PresenceWatchOutput> =>
	parse_or_throw(
		PresenceWatchOutput,
		await socket.request('presence_watch', { set_ids: cord_ids }, { timeout_ms: WAIT_MS })
	);

/** An answer's frame: a `result`, or a refusal's `error`. */
export interface ResponseFrame {
	result?: unknown;
	error?: { code: number; message?: string; data?: { reason?: string } };
}

let next_frame_id = 0;

/** Send `method` over `socket` and read the answer's frame, a refusal or not. */
export const request_frame = async (
	socket: WsTransportClient,
	method: string,
	params: unknown,
	timeout_ms = WAIT_MS
): Promise<ResponseFrame> => {
	const id = `frame_${++next_frame_id}`;
	const response = socket.wait_for<ResponseFrame>(is_response_for(id), timeout_ms);
	await socket.send({ jsonrpc: '2.0', id, method, params });
	return response;
};

/**
 * `method` over `socket`, throwing a refusal as its JSON-RPC error object,
 * `data.reason` and all, as the RPC client's thrown errors carry it (the
 * transport's own `request` throws only words).
 */
export const request_rpc = async (
	socket: WsTransportClient,
	method: string,
	params: unknown,
	timeout_ms = WAIT_MS
): Promise<unknown> => {
	const frame = await request_frame(socket, method, params, timeout_ms);
	if (frame.error !== undefined) {
		throw Object.assign(new Error(frame.error.message ?? method), frame.error);
	}
	return frame.result;
};

/** A method no server mounts, the control every unmounted verb is held to. */
export const ABSENT_METHOD = 'cord_kind_absent_probe';

/** An answer with `method` written as `ABSENT_METHOD`, wherever it appears. */
const as_absent = (answer: unknown, method: string): string =>
	JSON.stringify(answer).replaceAll(method, ABSENT_METHOD);

/**
 * Each way of sending `method` with `params` (anonymous, a session, and a
 * token over HTTP, and a session over `/api/ws`), by label, its answer
 * normalized to `ABSENT_METHOD`'s name, so an unmounted verb's answers equal
 * the control's.
 */
export const answers_by_transport = async (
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
	const socket = await open_session_ws(ws_target, fixture, { admitted: false });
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
