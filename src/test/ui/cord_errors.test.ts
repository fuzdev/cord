import { assert, describe, test } from 'vitest';
import {
	ERROR_ROOM_FULL,
	ERROR_ROOM_SEAT_MOVED
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import {
	JSONRPC_ERROR_CODES,
	jsonrpc_error_messages
} from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordCallEnded, CordLine } from '#lib/ui/cord_call_state.svelte.ts';
import {
	CORD_ERROR_MESSAGES,
	CORD_SOCKET_ACCOUNT_CHANGED_REASON,
	CORD_SOCKET_LOST_REASON,
	CORD_SOCKET_WAIT_TIMEOUT_REASON,
	is_cord_connection_failure,
	to_cord_call_ended_message,
	to_cord_watch_ended_message
} from '#lib/ui/cord_errors.ts';
import {
	CORD_LINE_MEMBER_MAX,
	ERROR_CORD_CHAT_MESSAGE_BODY_INVALID
} from '#lib/cord_action_specs.ts';

const CORD = 'c0000000-0000-4000-8000-000000000000' as Uuid;
const PORCH = '10000000-0000-4000-8000-000000000001' as Uuid;
const KITCHEN = '10000000-0000-4000-8000-000000000002' as Uuid;

const porch: CordLine = {
	cord_id: CORD,
	space_id: PORCH,
	cord_name: 'the house',
	space_name: 'porch'
};

const FULL = jsonrpc_error_messages.conflict('full', { reason: ERROR_ROOM_FULL });
const FULL_MESSAGE = `This line is full. It holds up to ${CORD_LINE_MEMBER_MAX} people at once.`;

const ended = (
	reason: CordCallEnded['reason'],
	fields: Partial<Pick<CordCallEnded, 'moved_to' | 'error'>> = {}
): CordCallEnded => ({ line: porch, reason, moved_to: null, error: null, ...fields });

const no_names = (): string | null => null;

describe('to_cord_call_ended_message', () => {
	test('a move names the line it went to when the tab knows it, asking for `moved_to`', () => {
		const asked: Array<string> = [];
		const names: Record<string, string> = { [KITCHEN]: 'kitchen' };
		assert.strictEqual(
			to_cord_call_ended_message(ended('moved', { moved_to: KITCHEN }), (space_id) => {
				asked.push(space_id);
				return names[space_id] ?? null;
			}),
			"You joined kitchen from another tab or device, so you've left this line here."
		);
		assert.deepEqual(asked, [KITCHEN]);
		assert.strictEqual(
			to_cord_call_ended_message(ended('moved', { moved_to: KITCHEN }), no_names),
			"You joined another line from another tab or device, so you've left this one here."
		);
	});

	test('a move to the same line, and one the server didn’t place', () => {
		assert.strictEqual(
			to_cord_call_ended_message(ended('moved', { moved_to: PORCH }), () => 'porch'),
			"You're on this line from another tab or device now, so you've left it here."
		);
		assert.strictEqual(
			to_cord_call_ended_message(ended('moved'), no_names),
			CORD_ERROR_MESSAGES[ERROR_ROOM_SEAT_MOVED]
		);
	});

	test('an eviction and a deleted line', () => {
		assert.strictEqual(
			to_cord_call_ended_message(ended('evicted'), no_names),
			"You're not in this cord anymore, so the call ended."
		);
		assert.strictEqual(
			to_cord_call_ended_message(ended('room_closed'), no_names),
			'This line was deleted, so the call ended.'
		);
	});

	test('a refusal says why, or that the join failed', () => {
		assert.strictEqual(
			to_cord_call_ended_message(ended('refused', { error: FULL }), no_names),
			FULL_MESSAGE
		);
		assert.strictEqual(
			to_cord_call_ended_message(ended('refused'), no_names),
			"Couldn't join the line."
		);
	});
});

describe('to_cord_watch_ended_message', () => {
	test('why the server ended a watch comes before any refusal', () => {
		assert.strictEqual(
			to_cord_watch_ended_message('evicted', FULL),
			"You're not in this cord anymore."
		);
		assert.strictEqual(to_cord_watch_ended_message('room_closed', null), 'This line was deleted.');
	});

	test('a refusal says why, and nothing to say is null', () => {
		assert.strictEqual(to_cord_watch_ended_message(null, FULL), FULL_MESSAGE);
		assert.isNull(to_cord_watch_ended_message(null, null));
	});
});

describe('is_cord_connection_failure', () => {
	test('a send the connection failed, or that never found one', () => {
		for (const error of [
			rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable),
			rpc_error(CORD_SOCKET_WAIT_TIMEOUT_REASON, JSONRPC_ERROR_CODES.timeout),
			rpc_error(CORD_SOCKET_ACCOUNT_CHANGED_REASON, JSONRPC_ERROR_CODES.unauthenticated),
			// signed out, and no socket: no reason, only the code
			rpc_error('', JSONRPC_ERROR_CODES.unauthenticated),
			rpc_error('', JSONRPC_ERROR_CODES.service_unavailable)
		]) {
			assert.isTrue(is_cord_connection_failure(error), String(error));
		}
	});

	test('a refusal of the message itself is not', () => {
		assert.isFalse(is_cord_connection_failure(rpc_error(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID)));
		assert.isFalse(
			is_cord_connection_failure(rpc_error('rate_limited', JSONRPC_ERROR_CODES.rate_limited))
		);
		assert.isFalse(is_cord_connection_failure(new Error('a bug')));
	});
});
