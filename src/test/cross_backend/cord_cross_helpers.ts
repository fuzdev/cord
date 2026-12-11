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
import {
	capture_action_manifest,
	default_cross_process_setup
} from '@fuzdev/fuz_app/testing/cross_backend/setup.ts';
import {
	cross_rpc_call,
	error_reason,
	expect_output
} from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { AuditLogListOutput } from '@fuzdev/fuz_app/auth/admin_action_specs.ts';
import { is_protocol_action_method } from '@fuzdev/fuz_app/actions/action_codegen.ts';
import type {
	ActionSpecUnion,
	RequestResponseActionSpec
} from '@fuzdev/fuz_app/actions/action_spec.ts';
import { all_room_action_specs } from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import { build_action_manifest } from '@fuzdev/fuz_app/testing/cross_backend/action_manifest.ts';
import { assert_action_manifests_equal } from '@fuzdev/fuz_app/testing/cross_backend/action_manifest_parity.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';

import {
	CordCreateOutput,
	CordInviteCreateOutput,
	cord_roster_action_specs,
	cord_subscription_action_specs,
	type CordJson
} from '#lib/cord_action_specs.ts';

const handle = inject_backend_handle();

/** Fire `_testing_reset` for a fresh keeper (an instance admin) and no cords. */
export const setup_test = default_cross_process_setup(handle);

export const { rpc_path } = handle.config;

/** A test's fixture: the keeper, and how to make other accounts. */
export type Fixture = Awaited<ReturnType<typeof setup_test>>;

/** Whoever makes a call: the keeper's fixture or another account. */
export type Caller = Fixture | TestAccount;

/** Call `method` as `caller` on a clean cookie jar. */
export const call = (
	fixture: Fixture,
	caller: Caller,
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
export const create_cord = async (fixture: Fixture, name = 'the porch'): Promise<CordJson> =>
	expect_output(await call(fixture, fixture, 'cord_create', { name }), CordCreateOutput).cord;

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

/** Audit events of `event_type`, oldest first, read by the keeper. */
export const audit_events = async (
	fixture: Fixture,
	event_type: string
): Promise<AuditLogListOutput['events']> =>
	expect_output(
		await call(fixture, fixture, 'audit_log_list', { event_type }),
		AuditLogListOutput
	).events.reverse();

/** The WebSocket-only requests: the room verbs, the cord subscriptions, and the roster seats. */
const ws_only_methods: ReadonlySet<string> = new Set(
	[...all_room_action_specs, ...cord_subscription_action_specs, ...cord_roster_action_specs].map(
		(spec) => spec.method
	)
);

/**
 * Assert the requests in `specs` are exactly what the backend registers:
 * each method's input shape, auth axes, `side_effects`, rate-limit class,
 * id access, and transport (the room verbs, the subscriptions, and the roster seats `ws`). The protocol actions are
 * out of both sides, and the `_testing_*` actions out of the server's: test
 * seams, not the frontend's surface.
 *
 * @param specs - the specs a frontend registers
 */
export const assert_frontend_specs_registered = async (
	specs: ReadonlyArray<ActionSpecUnion>
): Promise<void> => {
	// requests the server answers: a request it initiates has no handler there
	const requests = specs.filter(
		(spec): spec is RequestResponseActionSpec =>
			spec.kind === 'request_response' &&
			spec.initiator !== 'backend' &&
			!is_protocol_action_method(spec.method)
	);
	const declared = build_action_manifest(
		requests.filter((spec) => !ws_only_methods.has(spec.method)),
		requests.filter((spec) => ws_only_methods.has(spec.method))
	);
	const registered = await capture_action_manifest(handle);
	assert_action_manifests_equal(
		declared,
		{ methods: registered.methods.filter((entry) => !entry.method.startsWith('_testing_')) },
		{ a: 'the frontend specs', b: handle.config.name }
	);
};
