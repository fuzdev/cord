import { assert, describe, test } from 'vitest';
import { ERROR_ROOM_FULL } from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import {
	JSONRPC_ERROR_CODES,
	jsonrpc_error_messages
} from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { FUZ_APP_TEXTS_EN } from '@fuzdev/fuz_app/ui/fuz_app_texts.ts';
import { ERROR_AUTHENTICATION_REQUIRED } from '@fuzdev/fuz_app/http/error_schemas.ts';
import { to_request_error } from '@fuzdev/fuz_app/ui/request_error.ts';

import type { CordCallEnded, CordLine } from '#lib/ui/cord_call_state.svelte.ts';
import {
	CORD_CATCH_UP_LOST_MESSAGE,
	CORD_CATCH_UP_RATE_LIMITED_MESSAGE,
	CORD_CATCH_UP_UNREACHABLE_MESSAGE,
	CORD_INVITE_REVOKE_REQUEST_ERROR_REASONS,
	CORD_SEAT_MOVED_MESSAGE,
	CORD_SIGNED_OUT_MESSAGE,
	CORD_SOCKET_LOST_MESSAGE,
	CORD_SOCKET_ACCOUNT_CHANGED_REASON,
	CORD_SOCKET_LOST_REASON,
	CORD_SOCKET_WAIT_TIMEOUT_REASON,
	format_cord_catch_up_error,
	format_cord_error,
	is_cord_connection_failure,
	CORD_SPACE_NOT_FOUND_MESSAGE,
	to_cord_call_ended_message,
	to_cord_forum_send_failure,
	to_cord_space_not_found_message,
	to_cord_watch_ended_message
} from '#lib/ui/cord_errors.ts';
import {
	CORD_LINE_MEMBER_MAX,
	ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
	ERROR_CORD_FORUM_THREAD_LOCKED,
	ERROR_CORD_INVITE_NOT_FOUND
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

/** A thrown RPC error in the words a page shows it in. */
const words = (e: unknown, reasons?: Parameters<typeof format_cord_error>[2]): string =>
	format_cord_error(to_request_error(e), FUZ_APP_TEXTS_EN, reasons);

describe('format_cord_error', () => {
	test('a reason cord knows reads in its words', () => {
		assert.strictEqual(words(FULL), FULL_MESSAGE);
		assert.strictEqual(
			words(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable)),
			CORD_SOCKET_LOST_MESSAGE
		);
	});

	test('no session, with no reason or the spines’ own, reads as signed out', () => {
		assert.strictEqual(
			words(rpc_error('', JSONRPC_ERROR_CODES.unauthenticated)),
			CORD_SIGNED_OUT_MESSAGE
		);
		assert.strictEqual(
			words(
				jsonrpc_error_messages.unauthenticated('unauthenticated', {
					reason: ERROR_AUTHENTICATION_REQUIRED
				})
			),
			CORD_SIGNED_OUT_MESSAGE
		);
	});

	test('a reason cord has no words for reads as its category, with its code', () => {
		assert.strictEqual(
			words(rpc_error('some_new_reason')),
			FUZ_APP_TEXTS_EN.error_with_code({
				message: FUZ_APP_TEXTS_EN.request_forbidden(),
				code: 'some_new_reason'
			})
		);
	});

	test('a rate limit reads as fuz_app words it, by its wait', () => {
		assert.strictEqual(
			words(rpc_error('', JSONRPC_ERROR_CODES.rate_limited)),
			FUZ_APP_TEXTS_EN.rate_limited()
		);
	});

	test('a revoke words a missing link as already gone, unlike a join', () => {
		const missing = rpc_error(ERROR_CORD_INVITE_NOT_FOUND, JSONRPC_ERROR_CODES.not_found);
		assert.strictEqual(
			words(missing, CORD_INVITE_REVOKE_REQUEST_ERROR_REASONS),
			"That link's already gone."
		);
		assert.strictEqual(words(missing), "This link doesn't work anymore.");
	});
});

describe('format_cord_catch_up_error', () => {
	const catch_up_words = (e: unknown): string =>
		format_cord_catch_up_error(to_request_error(e), FUZ_APP_TEXTS_EN);
	const { service_unavailable, timeout, rate_limited, unauthenticated } = JSONRPC_ERROR_CODES;

	test('a failure the read is tried again after says so, and asks for nothing', () => {
		for (const [error, expected] of [
			[rpc_error(CORD_SOCKET_LOST_REASON, service_unavailable), CORD_CATCH_UP_LOST_MESSAGE],
			[rpc_error(CORD_SOCKET_WAIT_TIMEOUT_REASON, timeout), CORD_CATCH_UP_UNREACHABLE_MESSAGE],
			[rpc_error('', timeout), CORD_CATCH_UP_UNREACHABLE_MESSAGE],
			[rpc_error('', service_unavailable), CORD_CATCH_UP_UNREACHABLE_MESSAGE],
			[rpc_error('', rate_limited), CORD_CATCH_UP_RATE_LIMITED_MESSAGE]
		] as const) {
			assert.strictEqual(catch_up_words(error), expected);
			assert.match(expected, /\. Trying again/);
		}
	});

	test('any other reads as everywhere else', () => {
		const signed_out = rpc_error('', unauthenticated);
		assert.strictEqual(catch_up_words(signed_out), words(signed_out));
		assert.strictEqual(catch_up_words(signed_out), CORD_SIGNED_OUT_MESSAGE);
	});
});

describe('to_cord_call_ended_message', () => {
	test('a move names the line it went to when the tab knows it, asking for `moved_to`', () => {
		const asked: Array<string> = [];
		const names: Record<string, string> = { [KITCHEN]: 'kitchen' };
		assert.strictEqual(
			to_cord_call_ended_message(
				ended('moved', { moved_to: KITCHEN }),
				(space_id) => {
					asked.push(space_id);
					return names[space_id] ?? null;
				},
				FUZ_APP_TEXTS_EN
			),
			"You joined \u2068kitchen\u2069 from another tab or device, so you've left this line here."
		);
		assert.deepEqual(asked, [KITCHEN]);
		assert.strictEqual(
			to_cord_call_ended_message(ended('moved', { moved_to: KITCHEN }), no_names, FUZ_APP_TEXTS_EN),
			"You joined another line from another tab or device, so you've left this one here."
		);
	});

	test('a move to the same line, and one the server didn’t place', () => {
		assert.strictEqual(
			to_cord_call_ended_message(
				ended('moved', { moved_to: PORCH }),
				() => 'porch',
				FUZ_APP_TEXTS_EN
			),
			"You're on this line from another tab or device now, so you've left it here."
		);
		assert.strictEqual(
			to_cord_call_ended_message(ended('moved'), no_names, FUZ_APP_TEXTS_EN),
			CORD_SEAT_MOVED_MESSAGE
		);
	});

	test('an eviction, a line closed to you, and a deleted line', () => {
		assert.strictEqual(
			to_cord_call_ended_message(ended('removed'), no_names, FUZ_APP_TEXTS_EN),
			"You're not in this cord anymore, so the call ended."
		);
		assert.strictEqual(
			to_cord_call_ended_message(ended('access_ended'), no_names, FUZ_APP_TEXTS_EN),
			"This line isn't open to you anymore, so the call ended."
		);
		assert.strictEqual(
			to_cord_call_ended_message(ended('room_closed'), no_names, FUZ_APP_TEXTS_EN),
			'This line was deleted, so the call ended.'
		);
	});

	test('a refusal says why, or that the join failed', () => {
		assert.strictEqual(
			to_cord_call_ended_message(ended('refused', { error: FULL }), no_names, FUZ_APP_TEXTS_EN),
			FULL_MESSAGE
		);
		assert.strictEqual(
			to_cord_call_ended_message(ended('refused'), no_names, FUZ_APP_TEXTS_EN),
			"Couldn't join the line."
		);
	});
});

describe('to_cord_watch_ended_message', () => {
	test('why the server ended a watch comes before any refusal', () => {
		assert.strictEqual(
			to_cord_watch_ended_message('removed', FULL, FUZ_APP_TEXTS_EN),
			"You're not in this cord anymore."
		);
		assert.strictEqual(
			to_cord_watch_ended_message('access_ended', FULL, FUZ_APP_TEXTS_EN),
			"This line isn't open to you anymore."
		);
		assert.strictEqual(
			to_cord_watch_ended_message('room_closed', null, FUZ_APP_TEXTS_EN),
			'This line was deleted.'
		);
	});

	test('a refusal says why, and nothing to say is null', () => {
		assert.strictEqual(to_cord_watch_ended_message(null, FULL, FUZ_APP_TEXTS_EN), FULL_MESSAGE);
		assert.isNull(to_cord_watch_ended_message(null, null, FUZ_APP_TEXTS_EN));
	});
});

describe('to_cord_space_not_found_message', () => {
	test('a line the server took from this tab says which way it went', () => {
		assert.strictEqual(
			to_cord_space_not_found_message('access_ended'),
			"This line isn't open to you anymore."
		);
		assert.strictEqual(to_cord_space_not_found_message('room_closed'), 'This line was deleted.');
	});

	test('anything else takes the words that cover a space gone and one closed to you', () => {
		assert.strictEqual(CORD_SPACE_NOT_FOUND_MESSAGE, "This space is gone, or isn't open to you.");
		assert.strictEqual(to_cord_space_not_found_message(null), CORD_SPACE_NOT_FOUND_MESSAGE);
		// a seat moved to another line, or a removal from the cord (whose
		// pages the cord layout's own not-found view replaces), says nothing
		// of this space
		assert.strictEqual(to_cord_space_not_found_message('moved'), CORD_SPACE_NOT_FOUND_MESSAGE);
		assert.strictEqual(to_cord_space_not_found_message('removed'), CORD_SPACE_NOT_FOUND_MESSAGE);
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

test('a reply refused in a locked thread says who can write there', () => {
	const error = rpc_error(ERROR_CORD_FORUM_THREAD_LOCKED, JSONRPC_ERROR_CODES.forbidden);
	assert.deepEqual(to_cord_forum_send_failure(error), {
		status: 'failed',
		message: "This thread is locked. Only the cord's owners and stewards can write in it."
	});
});
