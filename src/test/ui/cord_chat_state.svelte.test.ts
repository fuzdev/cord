import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { is } from '@fuzdev/fuz_schema/schema.ts';

import {
	CORD_CHAT_MESSAGE_LIST_LIMIT_MAX,
	CORD_CHAT_MESSAGE_MAX,
	CordNonce,
	ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
	ERROR_CORD_NOT_FOUND,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordChatMessageJson,
	type CordChatMessageListOutput,
	type CordChatSentOutput,
	type CordHoldJson
} from '#lib/cord_action_specs.ts';
import {
	CORD_CHAT_GAP_GRACE,
	CORD_CHAT_OPEN_READ_WAIT,
	CORD_CHAT_SEND_DEADLINE,
	CORD_CHAT_SEND_STALL_MARGIN,
	CordChatState,
	to_cord_chat_log,
	type CordChatMessageEntry,
	type CordChatUnsentEntry,
	type CordChatLogEntry
} from '#lib/ui/cord_chat_state.svelte.ts';
import {
	CORD_CHAT_MESSAGE_DEADLINE_MESSAGE,
	CORD_CHAT_MESSAGE_NOT_SENT_MESSAGE,
	CORD_CHAT_MESSAGE_EMPTY_MESSAGE,
	CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE,
	CORD_CHAT_MESSAGE_RULE,
	CORD_CHAT_MESSAGE_TOO_LONG_MESSAGE,
	CORD_CHAT_MESSAGE_UNKNOWN_MESSAGE,
	CORD_SOCKET_LOST_REASON,
	CORD_SOCKET_WAIT_TIMEOUT_MESSAGE,
	CORD_SOCKET_WAIT_TIMEOUT_REASON
} from '#lib/ui/cord_errors.ts';
import { CORD_CATCH_UP_RETRY_DELAY } from '#lib/ui/cord_catch_up.svelte.ts';
import type { CordTextSent, CordTextSettled } from '#lib/ui/cord_text_draft.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { create_chat_hold, create_chat_message } from './cord_fixtures.ts';
import { FakeTimers } from './fake_timers.ts';

const PORCH = '11111111-1111-4111-8111-111111111111' as Uuid;
const HEARTH = '22222222-2222-4222-8222-222222222222' as Uuid;
const YARD = '33333333-3333-4333-8333-333333333333' as Uuid;
const ADA = '44444444-4444-4444-8444-444444444444' as Uuid;
/** The signed-in actor, whose messages are this tab's own. */
const ME = '66666666-6666-4666-8666-666666666666' as Uuid;
/** Someone else in the cord. */
const MAL = '55555555-5555-4555-8555-555555555555' as Uuid;

/** `m` as the signed-in actor wrote it, under `nonce`. */
const mine = (m: CordChatMessageJson, nonce: string): CordChatMessageJson => ({
	...m,
	author_id: ME,
	nonce
});

/** A message of `space_id` numbered `seq`, by ada. */
const message = (seq: number, space_id: Uuid = HEARTH, body = `m${seq}`): CordChatMessageJson =>
	create_chat_message(seq, { space_id, author_id: ADA, body });

/** `count` messages ending at `newest`, newest first, as a page answers them. */
const newest_first = (newest: number, count: number, space_id: Uuid = HEARTH) =>
	Array.from({ length: count }, (_, i) => message(newest - i, space_id)).filter((m) => m.seq >= 1);

type Api = ThrowingApi<FrontendActionsApi>;
type ListInput = Parameters<Api['cord_chat_message_list']>[0];
type CreateInput = Parameters<Api['cord_chat_message_create']>[0];

/** A chat API whose list and create answers the test gives by hand, in call order. */
const create_held_api = () => {
	const lists: Array<{
		input: ListInput;
		signal: AbortSignal | undefined;
		answer: (output: CordChatMessageListOutput) => void;
		fail: (error: unknown) => void;
	}> = [];
	const creates: Array<{
		input: CreateInput;
		answer: (message: CordChatMessageJson) => void;
		wait: (hold: CordHoldJson) => void;
		fail: (error: unknown) => void;
	}> = [];
	const api = create_stub_api<Api>({
		cord_chat_message_list: (input: ListInput, options?: { signal?: AbortSignal }) =>
			new Promise<CordChatMessageListOutput>((resolve, reject) => {
				lists.push({ input, signal: options?.signal, answer: resolve, fail: reject });
			}),
		cord_chat_message_create: (input: CreateInput) =>
			new Promise<CordChatSentOutput>((resolve, reject) => {
				creates.push({
					input,
					answer: (message) => resolve({ outcome: 'written', message }),
					wait: (hold) => resolve({ outcome: 'waiting', hold }),
					fail: reject
				});
			})
	});
	return { api, lists, creates };
};

/** The space every state here is for. */
const IDS = { cord_id: PORCH, space_id: HEARTH };

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The `seq`s of the messages loaded, in order. */
const seqs = (chat: CordChatState): Array<number> => chat.messages.map((e) => e.message.seq);

/** The log as `seq`s, `gap`s, and unsent bodies. */
const log_shape = (chat: CordChatState): Array<number | string> =>
	chat.entries.map((e) => (e.kind === 'message' ? (e.message?.seq ?? `unsent:${e.body}`) : e.kind));

/**
 * Open `HEARTH` with its newest page `page`, its cord subscribed as of
 * `since` before the page was asked for (`null`: not subscribed).
 */
const open = async (
	page: Array<CordChatMessageJson>,
	has_more: boolean,
	since: number | null = null
) => {
	const held = create_held_api();
	const timers = new FakeTimers();
	const held_holds: Array<CordHoldJson> = [];
	const chat = new CordChatState({
		api: held.api,
		...IDS,
		timers,
		get_self_actor_id: () => ME,
		on_held: (hold) => held_holds.push(hold)
	});
	chat.set_subscribed(since);
	const fetched = chat.fetch();
	held.lists[0]!.answer({ messages: page, has_more });
	await fetched;
	return { ...held, chat, timers, held_holds };
};

/** A push of `message` to `HEARTH`. */
const push = (chat: CordChatState, m: CordChatMessageJson): void =>
	chat.receive({ cord_id: PORCH, space_id: m.space_id, message: m });

/** How a text `send` took will settle. */
const settled_of = (sent: CordTextSent) => {
	assert.ok(sent.ok, 'taken');
	return sent.settled;
};

describe('CordChatState', () => {
	describe('paging', () => {
		test('fetch loads the newest page, shown oldest first by seq', async () => {
			const { chat, lists } = await open(newest_first(60, 3), true);
			assert.deepEqual(lists[0]!.input, { cord_id: PORCH, space_id: HEARTH });
			assert.isTrue(chat.loaded);
			assert.deepEqual(seqs(chat), [58, 59, 60]);
			assert.isTrue(chat.has_earlier);
			assert.strictEqual(chat.opened_seq, 60);
			assert.strictEqual(chat.joined_from, 3, 'everything loaded was written before it opened');
		});

		test('fetching the open space again keeps what its first page said', async () => {
			const { chat, lists } = await open(newest_first(60, 3), true);
			const again = chat.fetch();
			lists[1]!.answer({ messages: newest_first(62, 3), has_more: false });
			await again;
			assert.deepEqual(seqs(chat), [58, 59, 60, 61, 62]);
			assert.isTrue(chat.has_earlier, 'still earlier than the first page');
			assert.strictEqual(chat.opened_seq, 60, 'the space opened at the first page');
			assert.strictEqual(chat.joined_from, 3, 'the newer ones joined since');
		});

		test('an empty space opens with nothing earlier', async () => {
			const { chat } = await open([], false);
			assert.isTrue(chat.loaded);
			assert.deepEqual(chat.entries, []);
			assert.isFalse(chat.has_earlier);
			assert.strictEqual(chat.opened_seq, 0);
		});

		test('load_earlier asks for the page before the earliest, and puts it first', async () => {
			const { chat, lists } = await open(newest_first(60, 3), true);
			const keys_before = chat.messages.map((e) => e.key);
			const loading = chat.load_earlier();
			assert.isTrue(chat.earlier.loading);
			assert.deepEqual(lists[1]!.input, { cord_id: PORCH, space_id: HEARTH, before_seq: 58 });
			lists[1]!.answer({ messages: newest_first(57, 2), has_more: false });
			await loading;
			assert.deepEqual(seqs(chat), [56, 57, 58, 59, 60]);
			assert.deepEqual(
				chat.messages.slice(2).map((e) => e.key),
				keys_before,
				'the loaded ones keep their keys'
			);
			assert.isFalse(chat.has_earlier);
			assert.strictEqual(chat.joined_from, 5, 'earlier messages are history too');
		});

		test('load_earlier does nothing with nothing earlier, before opening, or while one runs', async () => {
			const none = await open(newest_first(3, 3), false);
			await none.chat.load_earlier();
			assert.strictEqual(none.lists.length, 1);

			const unopened = create_held_api();
			const chat = new CordChatState({ api: unopened.api, ...IDS });
			await chat.load_earlier();
			void chat.fetch();
			void chat.load_earlier();
			assert.strictEqual(unopened.lists.length, 1, 'only the first page, still loading');

			const some = await open(newest_first(60, 3), true);
			void some.chat.load_earlier();
			void some.chat.load_earlier();
			assert.strictEqual(some.lists.length, 2, 'one earlier page at a time');
		});

		test('an earlier page that fails says why and leaves what loaded', async () => {
			const { chat, lists } = await open(newest_first(60, 3), true);
			const loading = chat.load_earlier();
			lists[1]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			await loading;
			assert.isNotNull(chat.earlier.error);
			assert.deepEqual(seqs(chat), [58, 59, 60]);
			assert.isTrue(chat.has_earlier, 'still there to retry');
		});

		test('a first page that fails says why, and a retry opens it', async () => {
			const held = create_held_api();
			const chat = new CordChatState({ api: held.api, ...IDS });
			const first = chat.fetch();
			held.lists[0]!.fail(new Error('down'));
			await first;
			assert.deepEqual(chat.list.error, { kind: 'unexpected', message: 'down' });
			assert.isFalse(chat.loaded);
			const retry = chat.fetch();
			held.lists[1]!.answer({ messages: [message(1)], has_more: false });
			await retry;
			assert.isNull(chat.list.error);
			assert.deepEqual(seqs(chat), [1]);
		});
	});

	describe('ordering', () => {
		test('overlapping pages are one entry per seq, keeping the first key', async () => {
			const { chat, lists } = await open([message(5), message(4), message(3)], true);
			const loading = chat.load_earlier();
			lists[1]!.answer({ messages: [message(4), message(3), message(2)], has_more: false });
			await loading;
			assert.deepEqual(seqs(chat), [2, 3, 4, 5]);
			assert.deepEqual(log_shape(chat), [2, 3, 4, 5]);
		});

		test('seq orders the log whatever order or time messages come in', async () => {
			const late = { ...message(2), created_at: '2030-01-01T00:00:00Z' };
			const { chat } = await open([message(1), message(3), late], false);
			assert.deepEqual(seqs(chat), [1, 2, 3], 'by seq, never by created_at');
		});

		test('a gap in the seqs is marked in the log', () => {
			const entry = (seq: number): CordChatMessageEntry => ({
				kind: 'message',
				key: `k${seq}`,
				message: message(seq),
				body: `m${seq}`,
				status: 'sent',
				error: null,
				own: false
			});
			const unsent: CordChatUnsentEntry = {
				...entry(0),
				key: 'local:1',
				message: null,
				nonce: 'n0'
			};
			const log: Array<CordChatLogEntry> = to_cord_chat_log(
				[entry(1), entry(2), entry(5), entry(9)],
				[unsent]
			);
			assert.deepEqual(
				log.map((e) => e.key),
				['k1', 'k2', 'gap:5', 'k5', 'gap:9', 'k9', 'local:1']
			);
			assert.deepEqual(
				to_cord_chat_log([entry(1), entry(3)], []).map((e) => e.key),
				['k1', 'gap:3', 'k3'],
				'one message missing is a gap too'
			);
		});
	});

	describe('send', () => {
		test('refuses a blank text and one over the cap', () => {
			const held = create_held_api();
			const chat = new CordChatState({ api: held.api, ...IDS });
			assert.deepEqual(chat.send(' \n​️ '), {
				ok: false,
				message: CORD_CHAT_MESSAGE_EMPTY_MESSAGE
			});
			assert.deepEqual(chat.send('x'.repeat(CORD_CHAT_MESSAGE_MAX + 1)), {
				ok: false,
				message: CORD_CHAT_MESSAGE_TOO_LONG_MESSAGE
			});
			// the cap counts code points after trimming
			assert.isTrue(chat.send(`  ${'😀'.repeat(CORD_CHAT_MESSAGE_MAX)}  `).ok);
			assert.strictEqual(held.creates.length, 1);
		});

		test('a taken text shows at once as pending, then joins the log by its seq', async () => {
			const { chat, creates } = await open([message(2), message(1)], false);
			const sent = chat.send('  hello there \n');
			assert.isTrue(sent.ok, 'taken before the server answers');
			const { nonce, ...input } = creates[0]!.input;
			assert.deepEqual(input, {
				cord_id: PORCH,
				space_id: HEARTH,
				body: 'hello there'
			});
			assert.ok(is(CordNonce, nonce), 'a nonce of its own');
			assert.deepEqual(log_shape(chat), [1, 2, 'unsent:hello there']);
			const pending = chat.unsent[0]!;
			assert.strictEqual(pending.status, 'pending');
			assert.isTrue(pending.own);
			assert.strictEqual(chat.joined_from, 2, 'your own send is announced');

			creates[0]!.answer(message(3, HEARTH, 'hello there'));
			assert.deepEqual(await settled_of(sent), { ok: true });
			assert.deepEqual(log_shape(chat), [1, 2, 3]);
			const joined = chat.messages[2]!;
			assert.strictEqual(joined.key, pending.key, 'the log keeps its key, so it isn’t redrawn');
			assert.strictEqual(joined.status, 'sent');
			assert.isTrue(joined.own);
			assert.strictEqual(chat.joined_from, 2);
		});

		test('a send that waits for approval settles, its hold handed over as it leaves the log', async () => {
			const { chat, creates, held_holds } = await open([message(2), message(1)], false);
			const sent = chat.send('hold on');
			const { nonce } = creates[0]!.input;
			const hold = create_chat_hold(9, { space_id: HEARTH, body: 'hold on', nonce });
			creates[0]!.wait(hold);
			assert.deepEqual(await settled_of(sent), { ok: true });
			assert.deepEqual(log_shape(chat), [1, 2]);
			assert.deepEqual(chat.unsent, []);
			assert.deepEqual(held_holds, [hold]);
		});

		test('a send past messages not loaded holds the gap, then reads it in', async () => {
			const { chat, creates, lists, timers } = await open([message(2), message(1)], false);
			const sent = chat.send('hi');
			creates[0]!.answer(message(6, HEARTH, 'hi'));
			await settled_of(sent);
			assert.deepEqual(log_shape(chat), [1, 2, 6], 'held back');
			assert.isTrue(chat.gaps_held);
			timers.advance(CORD_CHAT_GAP_GRACE);
			assert.deepEqual(lists[1]!.input, {
				cord_id: PORCH,
				space_id: HEARTH,
				after_seq: 2,
				limit: CORD_CHAT_MESSAGE_LIST_LIMIT_MAX
			});
			lists[1]!.answer({ messages: [3, 4, 5, 6].map((n) => message(n)), has_more: false });
			await settle();
			assert.deepEqual(log_shape(chat), [1, 2, 3, 4, 5, 6]);
			assert.isFalse(chat.gaps_held);
		});

		test('a gap a read couldn’t fill is marked', async () => {
			const { chat, creates, lists, timers } = await open([message(2), message(1)], false);
			const sent = chat.send('hi');
			creates[0]!.answer(message(6, HEARTH, 'hi'));
			await settled_of(sent);
			timers.advance(CORD_CHAT_GAP_GRACE);
			lists[1]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			await settle();
			assert.deepEqual(log_shape(chat), [1, 2, 'gap', 6]);
			assert.isFalse(chat.gaps_held);
		});

		test('a send waits for the one before it to be answered, so a burst keeps its order', async () => {
			const { chat, creates } = await open([message(1)], false);
			const first = chat.send('one');
			const second = chat.send('two');
			assert.strictEqual(creates.length, 1, 'the second waits');
			assert.deepEqual(log_shape(chat), [1, 'unsent:one', 'unsent:two']);
			creates[0]!.fail(rpc_error(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID));
			await settled_of(first);
			assert.strictEqual(creates.length, 2, 'a failure lets the next go too');
			assert.strictEqual(creates[1]!.input.body, 'two');
			creates[1]!.answer(message(2, HEARTH, 'two'));
			await settled_of(second);
			assert.deepEqual(log_shape(chat), [1, 2, 'unsent:one']);
		});

		test('a send a refresh already brought in is one entry', async () => {
			const { chat, creates, lists } = await open([message(1)], false);
			const sent = chat.send('hi');
			const refreshed = chat.fetch();
			lists[1]!.answer({ messages: [message(2, HEARTH, 'hi'), message(1)], has_more: false });
			await refreshed;
			creates[0]!.answer(message(2, HEARTH, 'hi'));
			await settled_of(sent);
			assert.deepEqual(log_shape(chat), [1, 2]);
			assert.isTrue(chat.messages[1]!.own);
			assert.strictEqual(
				chat.messages[1]!.key,
				'00000000-0000-4000-8000-222200000002',
				'the key the refresh showed it under'
			);
		});

		test('a sent message a refresh brings in again stays your own', async () => {
			const { chat, creates, lists } = await open([message(1)], false);
			const sent = chat.send('hi');
			creates[0]!.answer(message(2, HEARTH, 'hi'));
			await settled_of(sent);
			const refreshed = chat.fetch();
			lists[1]!.answer({ messages: [message(2, HEARTH, 'hi'), message(1)], has_more: false });
			await refreshed;
			assert.deepEqual(log_shape(chat), [1, 2]);
			assert.isTrue(chat.messages[1]!.own);
		});

		test('a refused send fails with the words for why, and stays in the log', async () => {
			const { chat, creates } = await open([message(1)], false);
			const sent = chat.send('hi');
			creates[0]!.fail(rpc_error(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID));
			assert.deepEqual(await settled_of(sent), {
				ok: false,
				status: 'failed',
				message: CORD_CHAT_MESSAGE_RULE
			});
			const entry = chat.unsent[0]!;
			assert.strictEqual(entry.status, 'failed');
			assert.strictEqual(entry.error, CORD_CHAT_MESSAGE_RULE);
			assert.strictEqual(entry.body, 'hi');
		});

		test('a send the connection lost on its way is unknown', async () => {
			const { chat, creates } = await open([message(1)], false);
			const sent = chat.send('hi');
			creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			assert.deepEqual(await settled_of(sent), {
				ok: false,
				status: 'unknown',
				message: CORD_CHAT_MESSAGE_UNKNOWN_MESSAGE
			});
			assert.strictEqual(chat.unsent[0]!.status, 'unknown');
		});
	});

	describe('closing', () => {
		test('a page on its way is aborted, and its late answer changes nothing', async () => {
			const held = create_held_api();
			const chat = new CordChatState({ api: held.api, ...IDS });
			const fetched = chat.fetch();
			push(chat, message(2));
			chat.dispose();
			assert.isTrue(held.lists[0]!.signal?.aborted);
			held.lists[0]!.answer({ messages: [message(1)], has_more: false });
			await fetched;
			assert.isFalse(chat.loaded);
			assert.deepEqual(chat.entries, []);

			const opened = await open([message(5)], true);
			const earlier = opened.chat.load_earlier();
			push(opened.chat, message(4));
			opened.chat.dispose();
			assert.isTrue(opened.lists[1]!.signal?.aborted);
			opened.lists[1]!.answer({ messages: [message(4)], has_more: false });
			await earlier;
			assert.deepEqual(seqs(opened.chat), [5]);
		});

		test('a send on the wire settles by its answer, changing nothing', async () => {
			const landed = await open([message(1)], false);
			const sent = landed.chat.send('hi');
			const { messages, unsent } = landed.chat;
			landed.chat.dispose();
			landed.creates[0]!.answer(message(2, HEARTH, 'hi'));
			assert.deepEqual(await settled_of(sent), { ok: true }, 'it did go through');
			assert.strictEqual(landed.chat.messages, messages);
			assert.strictEqual(landed.chat.unsent, unsent);

			const refused = await open([message(1)], false);
			const late = refused.chat.send('hi');
			refused.chat.dispose();
			refused.creates[0]!.fail(rpc_error(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID));
			assert.isFalse((await settled_of(late)).ok);
			assert.strictEqual(refused.chat.unsent[0]!.status, 'pending');
		});

		test('a push after it changes nothing, and a new subscription reads nothing', async () => {
			const { chat, lists } = await open([message(1)], false);
			chat.dispose();
			push(chat, message(2));
			chat.set_subscribed(1);
			assert.deepEqual(seqs(chat), [1]);
			assert.strictEqual(lists.length, 1);
		});

		test('a catch-up and a held gap stop', async () => {
			const { chat, lists, timers } = await open([message(1)], false);
			push(chat, message(3));
			chat.set_subscribed(1);
			chat.dispose();
			assert.strictEqual(timers.pending_count, 0);
			assert.isTrue(lists[1]!.signal?.aborted);
			lists[1]!.answer({ messages: [message(2)], has_more: false });
			timers.advance(CORD_CHAT_GAP_GRACE);
			await settle();
			assert.deepEqual(seqs(chat), [1, 3]);
			assert.strictEqual(lists.length, 2);
		});

		test('a gap’s fill on its way stops, the log as it was', async () => {
			const { chat, lists, timers } = await open([message(1)], false);
			push(chat, message(3));
			timers.advance(CORD_CHAT_GAP_GRACE);
			chat.dispose();
			lists[1]!.answer({ messages: [message(2), message(3)], has_more: false });
			await settle();
			assert.deepEqual(seqs(chat), [1, 3]);
			assert.isTrue(chat.gaps_held);
			assert.strictEqual(timers.pending_count, 0);
		});
	});

	describe('live', () => {
		test('a pushed message joins the log by its seq; one for another space is dropped', async () => {
			const { chat } = await open([message(2), message(1)], false);
			push(chat, message(3));
			push(chat, message(3));
			push(chat, message(1, YARD));
			chat.receive({ cord_id: YARD, space_id: HEARTH, message: message(4) });
			assert.deepEqual(log_shape(chat), [1, 2, 3], 'once each, only this space’s');
			assert.isFalse(chat.messages[2]!.own);
			assert.strictEqual(chat.joined_from, 2, 'a pushed one is announced');
		});

		test('your own message pushed before its answer is one entry under the key it was first shown with', async () => {
			const { chat, creates } = await open([message(1)], false);
			const sent = chat.send('hi');
			const pending_key = chat.unsent[0]!.key;
			const { nonce } = creates[0]!.input;
			const written = mine(message(2, HEARTH, 'hi'), nonce);
			push(chat, written);
			assert.deepEqual(log_shape(chat), [1, 2], 'settled by its nonce');
			assert.strictEqual(chat.messages[1]!.key, pending_key);
			assert.strictEqual(chat.messages[1]!.status, 'sent');
			assert.isTrue(chat.messages[1]!.own);
			creates[0]!.answer(written);
			assert.deepEqual(await settled_of(sent), { ok: true });
			assert.deepEqual(log_shape(chat), [1, 2], 'the answer merges nothing new');
			assert.strictEqual(chat.messages[1]!.key, pending_key);
		});

		test('a send that fails after its push landed still settles as sent', async () => {
			const { chat, creates } = await open([message(1)], false);
			const sent = chat.send('hi');
			const { nonce } = creates[0]!.input;
			push(chat, mine(message(2, HEARTH, 'hi'), nonce));
			creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			assert.deepEqual(await settled_of(sent), { ok: true });
			assert.deepEqual(log_shape(chat), [1, 2]);
		});

		test('a retry repeats the nonce, and its answer settles it', async () => {
			const { chat, creates } = await open([message(1)], false);
			const sent = chat.send('hi');
			const key = chat.unsent[0]!.key;
			creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			await settled_of(sent);
			assert.strictEqual(chat.unsent[0]!.status, 'unknown');
			assert.isNull(chat.retry('local:nope'), 'no such send');
			const retried = chat.retry(key);
			assert.ok(retried);
			assert.strictEqual(chat.unsent[0]!.status, 'pending');
			assert.isNull(chat.retry(key), 'not while pending');
			assert.strictEqual(creates.length, 2);
			assert.deepEqual(creates[1]!.input, creates[0]!.input, 'the same body and nonce');
			// the server answers the message the first send wrote
			creates[1]!.answer(mine(message(2, HEARTH, 'hi'), creates[0]!.input.nonce));
			assert.deepEqual(await retried, { ok: true });
			assert.deepEqual(log_shape(chat), [1, 2]);
			assert.strictEqual(chat.messages[1]!.key, key);
		});

		test('a refused send can be retried too', async () => {
			const { chat, creates } = await open([message(1)], false);
			const sent = chat.send('hi');
			creates[0]!.fail(rpc_error(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID));
			await settled_of(sent);
			const retried = chat.retry(chat.unsent[0]!.key);
			creates[1]!.fail(rpc_error(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID));
			assert.deepEqual(await retried, {
				ok: false,
				status: 'failed',
				message: CORD_CHAT_MESSAGE_RULE
			});
			assert.strictEqual(chat.unsent[0]!.status, 'failed');
		});

		test('catch-up waits for the subscription, then reads from the earliest loaded until done', async () => {
			const { chat, lists } = await open([message(3), message(2), message(1)], false);
			await settle();
			assert.strictEqual(lists.length, 1, 'not subscribed: nothing to catch up on');
			chat.set_subscribed(1);
			assert.deepEqual(lists[1]!.input, {
				cord_id: PORCH,
				space_id: HEARTH,
				after_seq: 0,
				limit: CORD_CHAT_MESSAGE_LIST_LIMIT_MAX
			});
			lists[1]!.answer({
				messages: [message(1), message(2), message(3), message(4), message(5)],
				has_more: true
			});
			await settle();
			assert.strictEqual(lists[2]!.input.after_seq, 5, 'the next page');
			lists[2]!.answer({ messages: [message(6)], has_more: false });
			await settle();
			assert.deepEqual(seqs(chat), [1, 2, 3, 4, 5, 6]);
			chat.set_subscribed(1);
			await settle();
			assert.strictEqual(lists.length, 3, 'the same subscription catches up once');
			chat.set_subscribed(null);
			chat.set_subscribed(2);
			assert.strictEqual(lists.length, 4, 'a new connection catches up again');
		});

		test('a subscription before the first page loads catches up once it has', async () => {
			const held = create_held_api();
			const chat = new CordChatState({ api: held.api, ...IDS, timers: new FakeTimers() });
			const fetched = chat.fetch();
			chat.set_subscribed(1);
			assert.strictEqual(held.lists.length, 1, 'waits for the page');
			held.lists[0]!.answer({ messages: [message(2), message(1)], has_more: false });
			await fetched;
			assert.strictEqual(held.lists[1]!.input.after_seq, 0);
		});

		test('a page read after the subscription needs no catch-up', async () => {
			const { lists } = await open([message(2), message(1)], false, 1);
			await settle();
			assert.strictEqual(lists.length, 1);
		});

		test('an empty space catches up from its start', async () => {
			const { chat, lists } = await open([], false);
			chat.set_subscribed(1);
			assert.strictEqual(lists[1]!.input.after_seq, 0);
		});

		test('a catch-up settles an unknown send by its nonce', async () => {
			const { chat, creates, lists } = await open([message(1)], false);
			const sent = chat.send('hi');
			const key = chat.unsent[0]!.key;
			creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			await settled_of(sent);
			chat.set_subscribed(1);
			lists[1]!.answer({
				messages: [mine(message(2, HEARTH, 'hi'), creates[0]!.input.nonce)],
				has_more: false
			});
			await settle();
			assert.deepEqual(log_shape(chat), [1, 2]);
			assert.deepEqual(chat.unsent, []);
			assert.strictEqual(chat.messages[1]!.key, key);
			assert.isTrue(chat.messages[1]!.own);
		});

		test('an out-of-order push holds its gap, and the late one fills it before the grace ends', async () => {
			const { chat, lists, timers } = await open([message(1)], false);
			push(chat, message(3));
			assert.isTrue(chat.gaps_held);
			assert.deepEqual(log_shape(chat), [1, 3]);
			timers.advance(CORD_CHAT_GAP_GRACE - 1);
			push(chat, message(2));
			assert.isFalse(chat.gaps_held);
			timers.advance(CORD_CHAT_GAP_GRACE);
			assert.strictEqual(lists.length, 1, 'nothing to read');
			assert.strictEqual(timers.pending_count, 0);
			assert.deepEqual(log_shape(chat), [1, 2, 3]);
		});

		test('a gap the grace outlasts is read in', async () => {
			const { chat, lists, timers } = await open([message(1)], false);
			push(chat, message(4));
			timers.advance(CORD_CHAT_GAP_GRACE);
			assert.strictEqual(lists[1]!.input.after_seq, 1);
			assert.isTrue(chat.gaps_held, 'still held while it reads');
			lists[1]!.answer({ messages: [message(2), message(3), message(4)], has_more: false });
			await settle();
			assert.deepEqual(log_shape(chat), [1, 2, 3, 4]);
			assert.isFalse(chat.gaps_held);
		});

		test('a gap below earlier pages yet to load is no gap', async () => {
			const { chat, timers } = await open([message(60), message(59)], true);
			push(chat, message(61));
			assert.isFalse(chat.gaps_held);
			assert.strictEqual(timers.pending_count, 0);
			assert.deepEqual(log_shape(chat), [59, 60, 61]);
		});

		test('pushes before the first page loads join it', async () => {
			const held = create_held_api();
			const chat = new CordChatState({ api: held.api, ...IDS, timers: new FakeTimers() });
			const fetched = chat.fetch();
			push(chat, message(3));
			held.lists[0]!.answer({ messages: [message(2), message(1)], has_more: false });
			await fetched;
			assert.deepEqual(log_shape(chat), [1, 2, 3]);
			assert.strictEqual(chat.opened_seq, 2);
			assert.isFalse(chat.gaps_held);
		});
	});

	describe('who settles a send', () => {
		test('another member repeating your pending nonce is their own message, not yours', async () => {
			const { chat, creates } = await open([message(1)], false);
			const sent = chat.send('mine');
			const { nonce } = creates[0]!.input;
			push(chat, { ...message(2, HEARTH, 'forged'), author_id: MAL, nonce });
			assert.deepEqual(log_shape(chat), [1, 2, 'unsent:mine'], 'a separate message');
			assert.isFalse(chat.messages[1]!.own);
			assert.strictEqual(chat.unsent[0]!.status, 'pending', 'yours is still on its way');
			creates[0]!.answer(mine(message(3, HEARTH, 'mine'), nonce));
			assert.deepEqual(await settled_of(sent), { ok: true });
			assert.deepEqual(log_shape(chat), [1, 2, 3]);
			assert.isTrue(chat.messages[2]!.own);
		});

		test('another member repeating your unknown send’s nonce leaves it unknown', async () => {
			const { chat, creates } = await open([message(1)], false, 1);
			const sent = chat.send('mine');
			creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			await settled_of(sent);
			push(chat, {
				...message(2, HEARTH, 'forged'),
				author_id: MAL,
				nonce: creates[0]!.input.nonce
			});
			const forged = chat.messages.find((e) => e.body === 'forged');
			assert.ok(forged);
			assert.isFalse(forged.own);
			assert.notStrictEqual(forged.key, chat.unsent[0]?.key);
			assert.strictEqual(chat.unsent[0]!.status, 'unknown');
		});

		test('with no signed-in actor known, nothing settles by nonce', async () => {
			const held = create_held_api();
			const chat = new CordChatState({ api: held.api, ...IDS, timers: new FakeTimers() });
			const fetched = chat.fetch();
			held.lists[0]!.answer({ messages: [message(1)], has_more: false });
			await fetched;
			chat.send('hi');
			push(chat, mine(message(2, HEARTH, 'hi'), held.creates[0]!.input.nonce));
			assert.deepEqual(log_shape(chat), [1, 2, 'unsent:hi']);
			assert.isFalse(chat.messages[1]!.own);
		});

		test('a message the signed-in actor wrote elsewhere is your own', async () => {
			const { chat } = await open([message(1)], false);
			push(chat, mine(message(2), 'another-tab'));
			assert.isTrue(chat.messages[1]!.own);
		});
	});

	describe('catch-up failures', () => {
		test('a failed catch-up is tried again on a backoff, and marks nothing caught up until it succeeds', async () => {
			const { chat, lists, timers } = await open([message(1)], false);
			chat.set_subscribed(1);
			lists[1]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			await settle();
			assert.strictEqual(lists.length, 2);
			timers.advance(CORD_CATCH_UP_RETRY_DELAY);
			assert.strictEqual(lists.length, 3, 'tried again');
			assert.strictEqual(lists[2]!.input.after_seq, 0);
			lists[2]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			await settle();
			// not caught up: the same subscription asked again reads at once
			chat.set_subscribed(1);
			assert.strictEqual(lists.length, 4, 'read at once, not after the backoff');
			lists[3]!.answer({ messages: [message(2)], has_more: false });
			await settle();
			assert.deepEqual(seqs(chat), [1, 2]);
			chat.set_subscribed(1);
			await settle();
			assert.strictEqual(lists.length, 4, 'caught up now');
			assert.strictEqual(timers.pending_count, 0);
		});

		test('a newer subscription mid catch-up gets its own read, even when the first fails', async () => {
			const { chat, lists } = await open([message(1)], false);
			chat.set_subscribed(1);
			assert.strictEqual(lists.length, 2);
			chat.set_subscribed(2); // a reconnect while the first catch-up is in flight
			lists[1]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			await settle();
			assert.strictEqual(lists.length, 3, 'the newer one reads');
			lists[2]!.answer({ messages: [message(2)], has_more: false });
			await settle();
			assert.deepEqual(seqs(chat), [1, 2]);
		});

		test('a catch-up refused because the space is gone stops for good and says so once', async () => {
			const held = create_held_api();
			const timers = new FakeTimers();
			const gone = { count: 0 };
			const chat = new CordChatState({
				api: held.api,
				...IDS,
				timers,
				get_self_actor_id: () => ME,
				on_space_gone: () => gone.count++
			});
			const fetched = chat.fetch();
			held.lists[0]!.answer({ messages: [message(1)], has_more: false });
			await fetched;
			chat.set_subscribed(1);
			assert.strictEqual(held.lists.length, 2);
			held.lists[1]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
			await settle();
			assert.strictEqual(gone.count, 1);
			assert.strictEqual(timers.pending_count, 0, 'no retry waits');
			timers.advance(CORD_CATCH_UP_RETRY_DELAY * 100);
			chat.set_subscribed(2); // a reconnect reads nothing for a space that's gone
			push(chat, message(5)); // nor does a gap a push opens
			timers.advance(CORD_CHAT_GAP_GRACE);
			await settle();
			assert.strictEqual(held.lists.length, 2, 'nothing more read');
			assert.strictEqual(gone.count, 1, 'said once');
		});

		test('resume catches up again once the space is found still shown', async () => {
			const held = create_held_api();
			const gone = { count: 0 };
			const chat = new CordChatState({
				api: held.api,
				...IDS,
				timers: new FakeTimers(),
				on_space_gone: () => gone.count++
			});
			const fetched = chat.fetch();
			held.lists[0]!.answer({ messages: [message(1)], has_more: false });
			await fetched;
			chat.resume(); // nothing stopped, so nothing to do
			chat.set_subscribed(1);
			held.lists[1]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
			await settle();
			assert.strictEqual(gone.count, 1);
			assert.strictEqual(held.lists.length, 2);
			chat.resume();
			assert.strictEqual(held.lists.length, 3, 'the catch-up reads again');
			assert.strictEqual(held.lists[2]!.input.after_seq, 0);
			held.lists[2]!.answer({ messages: [message(2)], has_more: false });
			await settle();
			assert.deepEqual(seqs(chat), [1, 2]);
			// stopped again, it says so again
			chat.set_subscribed(2);
			held.lists[3]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
			await settle();
			assert.strictEqual(gone.count, 2);
		});

		test('a newest page refused because the space is gone says so too', async () => {
			const held = create_held_api();
			const gone = { count: 0 };
			const chat = new CordChatState({
				api: held.api,
				...IDS,
				timers: new FakeTimers(),
				on_space_gone: () => gone.count++
			});
			const fetched = chat.fetch();
			held.lists[0]!.fail(rpc_error(ERROR_CORD_NOT_FOUND));
			await fetched;
			assert.strictEqual(gone.count, 1);
		});

		test('a catch-up refused for another reason still retries, and tells nothing', async () => {
			const held = create_held_api();
			const timers = new FakeTimers();
			const gone = { count: 0 };
			const chat = new CordChatState({
				api: held.api,
				...IDS,
				timers,
				on_space_gone: () => gone.count++
			});
			const fetched = chat.fetch();
			held.lists[0]!.answer({ messages: [message(1)], has_more: false });
			await fetched;
			chat.set_subscribed(1);
			held.lists[1]!.fail(
				rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable)
			);
			await settle();
			timers.advance(CORD_CATCH_UP_RETRY_DELAY);
			assert.strictEqual(held.lists.length, 3);
			assert.strictEqual(gone.count, 0);
		});

		test('a newer subscription mid catch-up reads again after a success too', async () => {
			const { chat, lists } = await open([message(1)], false);
			chat.set_subscribed(1);
			chat.set_subscribed(2);
			lists[1]!.answer({ messages: [], has_more: false });
			await settle();
			assert.strictEqual(lists.length, 3);
		});

		test('a catch-up that keeps failing waits twice as long each time, and starts over once one succeeds', async () => {
			const { chat, lists, timers } = await open([message(1)], false);
			const down = () =>
				rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable);
			chat.set_subscribed(1);
			lists[1]!.fail(down());
			await settle();
			timers.advance(CORD_CATCH_UP_RETRY_DELAY);
			assert.strictEqual(lists.length, 3);
			lists[2]!.fail(down());
			await settle();
			timers.advance(CORD_CATCH_UP_RETRY_DELAY);
			assert.strictEqual(lists.length, 3, 'not yet: the wait doubled');
			timers.advance(CORD_CATCH_UP_RETRY_DELAY);
			assert.strictEqual(lists.length, 4);
			lists[3]!.answer({ messages: [], has_more: false });
			await settle();
			chat.set_subscribed(2); // a new connection, and its catch-up fails
			lists[4]!.fail(down());
			await settle();
			timers.advance(CORD_CATCH_UP_RETRY_DELAY);
			assert.strictEqual(lists.length, 6, 'the first wait again');
		});

		test('closing the space stops a catch-up’s retry', async () => {
			const { chat, lists, timers } = await open([message(1)], false);
			chat.set_subscribed(1);
			lists[1]!.fail(new Error('down'));
			await settle();
			chat.dispose();
			assert.strictEqual(
				timers.pending_count,
				0,
				'the retry is cleared, not left to find the space gone'
			);
			timers.advance(CORD_CATCH_UP_RETRY_DELAY * 4);
			assert.strictEqual(lists.length, 2);
			assert.strictEqual(timers.pending_count, 0);
		});
	});

	describe('the send queue', () => {
		test('a send released at its deadline that fails later leaves the next queue alone', async () => {
			const { chat, creates, timers } = await open([message(1)], false);
			const a = chat.send('a');
			chat.send('b');
			// b fails at its own deadline while queued; a is released after the margin
			timers.advance(CORD_CHAT_SEND_DEADLINE);
			timers.advance(CORD_CHAT_SEND_STALL_MARGIN);
			await settle();
			const c = chat.send('c');
			chat.send('d');
			assert.strictEqual(creates.length, 2, 'c went out once a was released');
			creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			await settled_of(a);
			await settle();
			assert.strictEqual(
				chat.unsent.find((e) => e.body === 'd')!.status,
				'pending',
				'd still queued'
			);
			creates[1]!.answer(message(2, HEARTH, 'c'));
			assert.deepEqual(await settled_of(c), { ok: true });
			assert.strictEqual(creates.length, 3, 'd went out after c');
		});

		test('closing the space during the stall margin leaves no timer', async () => {
			const { chat, creates, timers } = await open([message(1)], false);
			chat.send('one');
			timers.advance(CORD_CHAT_SEND_DEADLINE);
			assert.strictEqual(timers.pending_count, 1, 'the margin');
			chat.dispose();
			assert.strictEqual(timers.pending_count, 0);
			creates[0]!.answer(message(2, HEARTH, 'one'));
			await settle();
		});

		test('a send lost with the connection fails the ones queued behind it at once, unsent', async () => {
			const { chat, creates } = await open([message(1)], false);
			const first = chat.send('one');
			const second = chat.send('two');
			const third = chat.send('three');
			creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			assert.strictEqual((await settled_of(first)).ok, false);
			const failed: CordTextSettled = {
				ok: false,
				status: 'failed',
				message: CORD_CHAT_MESSAGE_NOT_SENT_MESSAGE
			};
			assert.deepEqual(await settled_of(second), failed);
			assert.deepEqual(await settled_of(third), failed);
			assert.strictEqual(creates.length, 1, 'neither went out');
			assert.deepEqual(
				chat.unsent.map((e) => e.status),
				['unknown', 'failed', 'failed']
			);
			// each keeps its nonce for its retry
			const nonce = chat.unsent[1]!.nonce;
			void chat.retry(chat.unsent[1]!.key);
			assert.strictEqual(creates[1]!.input.nonce, nonce);
		});

		test('a send that never found a socket fails the queue with its words', async () => {
			const { chat, creates } = await open([message(1)], false);
			const first = chat.send('one');
			const second = chat.send('two');
			creates[0]!.fail(rpc_error(CORD_SOCKET_WAIT_TIMEOUT_REASON, JSONRPC_ERROR_CODES.timeout));
			await settled_of(first);
			assert.deepEqual(await settled_of(second), {
				ok: false,
				status: 'failed',
				message: CORD_SOCKET_WAIT_TIMEOUT_MESSAGE
			});
			assert.strictEqual(creates.length, 1);
		});

		test('a refusal of the message itself lets the next one go', async () => {
			const { chat, creates } = await open([message(1)], false);
			chat.send('one');
			chat.send('two');
			creates[0]!.fail(rpc_error(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID));
			await settle();
			assert.strictEqual(creates.length, 2);
		});

		test('a send never answered holds the queue only until its deadline and the stall margin; one waiting past its own fails unsent', async () => {
			const { chat, creates, timers } = await open([message(1)], false);
			chat.send('one');
			timers.advance(CORD_CHAT_SEND_DEADLINE / 2);
			const second = chat.send('two');
			timers.advance(CORD_CHAT_SEND_DEADLINE / 2);
			assert.strictEqual(creates.length, 1, 'held through the margin');
			timers.advance(CORD_CHAT_SEND_STALL_MARGIN);
			assert.strictEqual(creates.length, 2, 'the first stopped holding it');
			creates[1]!.answer(message(2, HEARTH, 'two'));
			assert.deepEqual(await settled_of(second), { ok: true });

			// written together, the queued one's deadline comes with the first's
			const third = chat.send('three');
			const fourth = chat.send('four');
			timers.advance(CORD_CHAT_SEND_DEADLINE);
			assert.deepEqual(await settled_of(fourth), {
				ok: false,
				status: 'failed',
				message: CORD_CHAT_MESSAGE_DEADLINE_MESSAGE
			});
			assert.strictEqual(creates.length, 3, 'it never went out late');
			creates[2]!.answer(message(3, HEARTH, 'three'));
			assert.deepEqual(await settled_of(third), { ok: true });
		});

		test('an answered send leaves no deadline behind', async () => {
			const { chat, creates, timers } = await open([message(1)], false);
			const sent = chat.send('one');
			creates[0]!.answer(mine(message(2, HEARTH, 'one'), creates[0]!.input.nonce));
			await settled_of(sent);
			assert.strictEqual(timers.pending_count, 0);
		});

		test('a send the socket gives up on at its deadline fails the queue with the socket’s words', async () => {
			const { chat, creates, timers } = await open([message(1)], false);
			// the socket's own wait ends at the same moment as the chat's deadline
			const push_create = creates.push.bind(creates);
			creates.push = (...items) => {
				for (const create of items) {
					timers.set_timeout(
						() =>
							create.fail(rpc_error(CORD_SOCKET_WAIT_TIMEOUT_REASON, JSONRPC_ERROR_CODES.timeout)),
						CORD_CHAT_SEND_DEADLINE
					);
				}
				return push_create(...items);
			};
			chat.send('a');
			timers.advance(1000);
			const b = chat.send('b');
			timers.advance(CORD_CHAT_SEND_DEADLINE - 1000);
			await settle();
			assert.strictEqual(creates.length, 1, 'b never went out');
			assert.deepEqual(await settled_of(b), {
				ok: false,
				status: 'failed',
				message: CORD_SOCKET_WAIT_TIMEOUT_MESSAGE
			});
		});

		test('closing the space stops its queued sends', async () => {
			const { chat, creates, timers } = await open([message(1)], false);
			chat.send('one');
			const second = chat.send('two');
			chat.dispose();
			assert.deepEqual(await settled_of(second), {
				ok: false,
				status: 'failed',
				message: CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE
			});
			creates[0]!.answer(message(2, HEARTH, 'one'));
			await settle();
			assert.strictEqual(creates.length, 1);
			assert.strictEqual(timers.pending_count, 0);
		});
	});

	describe('gap after a fill', () => {
		test('a push before the first page holds its gap, not flashed', async () => {
			const held = create_held_api();
			const timers = new FakeTimers();
			const chat = new CordChatState({
				api: held.api,
				...IDS,
				timers,
				get_self_actor_id: () => ME
			});
			const fetched = chat.fetch();
			push(chat, message(5));
			held.lists[0]!.answer({ messages: [message(3), message(2), message(1)], has_more: false });
			await fetched;
			assert.isTrue(chat.gaps_held);
			assert.deepEqual(log_shape(chat), [1, 2, 3, 5]);
		});

		test('a push past the fill’s reach during the fill is held afresh, not flashed', async () => {
			const { chat, lists, timers } = await open([message(1)], false);
			push(chat, message(3));
			timers.advance(CORD_CHAT_GAP_GRACE);
			push(chat, message(5)); // arrives while the fill reads, 4 still in flight
			lists[1]!.answer({ messages: [message(2), message(3)], has_more: false });
			await settle();
			assert.isTrue(chat.gaps_held, 'held again for the new gap');
			assert.deepEqual(log_shape(chat), [1, 2, 3, 5]);
			push(chat, message(4));
			assert.isFalse(chat.gaps_held);
			assert.deepEqual(log_shape(chat), [1, 2, 3, 4, 5]);
		});

		test('a gap the fill couldn’t close stays marked through a later push', async () => {
			const { chat, lists, timers } = await open([message(1)], false);
			push(chat, message(3));
			timers.advance(CORD_CHAT_GAP_GRACE);
			lists[1]!.answer({ messages: [], has_more: false });
			await settle();
			assert.deepEqual(log_shape(chat), [1, 'gap', 3]);
			push(chat, message(5));
			assert.isTrue(chat.gaps_held, 'the new gap is held');
			assert.deepEqual(log_shape(chat), [1, 'gap', 3, 5], 'the old marker stays');
		});

		test('a gap the fill couldn’t close shows, without another fill', async () => {
			const { chat, lists, timers } = await open([message(1)], false);
			push(chat, message(3));
			timers.advance(CORD_CHAT_GAP_GRACE);
			lists[1]!.answer({ messages: [], has_more: false });
			await settle();
			assert.isFalse(chat.gaps_held);
			assert.deepEqual(log_shape(chat), [1, 'gap', 3]);
			timers.advance(CORD_CHAT_GAP_GRACE * 4);
			assert.strictEqual(lists.length, 2, 'no loop');
		});
	});
});

describe('CordChatState reading', () => {
	/** Open `HEARTH` with `page` as its newest page, recording what it marks read. */
	const open_reading = async (page: Array<CordChatMessageJson>, has_more = false) => {
		const held = create_held_api();
		const timers = new FakeTimers();
		const marks: Array<number> = [];
		const chat = new CordChatState({
			api: held.api,
			...IDS,
			timers,
			get_self_actor_id: () => ME,
			mark_read: (seq) => marks.push(seq)
		});
		const fetched = chat.fetch();
		held.lists[0]!.answer({ messages: page, has_more });
		await fetched;
		return { ...held, chat, timers, marks };
	};

	/** Seen: the log's bottom in view on a visible page. */
	const see = (chat: CordChatState): void => {
		chat.set_visible(true);
		chat.set_bottom_in_view(true);
	};

	describe('marking read', () => {
		/** The `seq`s asked, each once, in the order first asked: what the read state would send. */
		const asked = (marks: Array<number>): Array<number> => [...new Set(marks)];

		test('marks through the newest once seen, the marker known', async () => {
			const { chat, marks } = await open_reading(newest_first(5, 5));
			see(chat);
			assert.deepEqual(marks, [], 'not before the marker it opened with is known');
			chat.set_read_seq(4);
			assert.strictEqual(chat.opened_at, 'divider');
			assert.deepEqual(asked(marks), [5]);
		});

		test('a hidden page marks nothing', async () => {
			const { chat, marks } = await open_reading(newest_first(5, 5));
			chat.set_read_seq(4);
			chat.set_bottom_in_view(true);
			assert.deepEqual(marks, []);
			chat.set_visible(true);
			assert.deepEqual(asked(marks), [5]);
		});

		test("a log whose bottom isn't in view marks nothing", async () => {
			const { chat, marks } = await open_reading(newest_first(5, 5));
			chat.set_read_seq(4);
			chat.set_visible(true);
			assert.deepEqual(marks, []);
			chat.set_bottom_in_view(true);
			assert.deepEqual(asked(marks), [5]);
			chat.set_bottom_in_view(false);
			push(chat, message(6));
			assert.deepEqual(asked(marks), [5], 'scrolled up, the new one is unseen');
			chat.set_bottom_in_view(true);
			assert.deepEqual(asked(marks), [5, 6]);
		});

		test('asks again on every merge and change, so a failed mark is asked again', async () => {
			const { chat, marks } = await open_reading(newest_first(5, 5));
			chat.set_read_seq(4);
			see(chat);
			const before = marks.length;
			chat.set_visible(false);
			chat.set_visible(true);
			assert.ok(marks.length > before, 'returning to the page asks again');
			assert.deepEqual(asked(marks), [5]);
			push(chat, message(6));
			assert.strictEqual(marks.at(-1), 6);
		});

		test('nothing marks before the newest page has loaded', async () => {
			const held = create_held_api();
			const marks: Array<number> = [];
			const chat = new CordChatState({
				api: held.api,
				...IDS,
				timers: new FakeTimers(),
				get_self_actor_id: () => ME,
				mark_read: (seq) => marks.push(seq)
			});
			const fetched = chat.fetch();
			chat.set_read_seq(2);
			see(chat);
			push(chat, message(3));
			assert.deepEqual(marks, [], 'a push merged before the page loads marks nothing');
			held.lists[0]!.answer({ messages: newest_first(3, 3), has_more: false });
			await fetched;
			assert.deepEqual(asked(marks), [3]);
		});

		test('never past a gap', async () => {
			const { chat, marks, timers, lists } = await open_reading(newest_first(5, 5));
			chat.set_read_seq(4);
			see(chat);
			push(chat, message(8));
			assert.deepEqual(asked(marks), [5], 'held without a break only through 5');
			timers.advance(CORD_CHAT_GAP_GRACE);
			lists[1]!.answer({ messages: [message(6), message(7), message(8)], has_more: false });
			await settle();
			assert.deepEqual(asked(marks), [5, 8], 'once the gap fills');
		});

		test('nothing marks once the page has closed, not even as it reads back', async () => {
			const { chat, marks, lists } = await open_reading(newest_first(60, 5), true);
			chat.set_read_seq(50);
			see(chat);
			assert.strictEqual(lists.length, 2, 'reading back to the marker');
			chat.dispose();
			lists[1]!.answer({ messages: newest_first(55, 6), has_more: true });
			await settle();
			assert.strictEqual(chat.opened_at, null);
			assert.deepEqual(marks, []);
		});

		test('closing before the marker is known leaves no wait for it', async () => {
			const { chat, timers } = await open_reading(newest_first(5, 5));
			assert.strictEqual(timers.pending_count, 1, 'the wait');
			chat.dispose();
			assert.strictEqual(timers.pending_count, 0);
			assert.strictEqual(chat.opened_at, null);
		});

		test('an empty space marks nothing', async () => {
			const { chat, marks } = await open_reading([]);
			chat.set_read_seq(0);
			see(chat);
			assert.deepEqual(marks, []);
		});
	});

	describe('opening', () => {
		test('with nothing unread, opens at the bottom', async () => {
			const { chat, lists } = await open_reading(newest_first(60, 50), true);
			assert.strictEqual(chat.opened_at, null, 'not before the marker is known');
			chat.set_read_seq(60);
			assert.strictEqual(chat.opened_at, 'bottom');
			assert.strictEqual(lists.length, 1);
		});

		test('reads back to the marker, then opens at the divider above the first unread', async () => {
			const { chat, lists, marks } = await open_reading(newest_first(100, 50), true);
			chat.set_read_seq(30);
			assert.strictEqual(chat.opened_at, null, 'reading back first');
			assert.deepEqual(lists[1]!.input, {
				cord_id: PORCH,
				space_id: HEARTH,
				before_seq: 51,
				limit: 21
			});
			lists[1]!.answer({ messages: newest_first(50, 21), has_more: true });
			await settle();
			assert.strictEqual(chat.opened_at, 'divider');
			const shape = log_shape(chat);
			assert.deepEqual(
				shape.slice(0, 3),
				[30, 'divider', 31],
				'the one read, then the first unread'
			);
			assert.strictEqual(shape.length, 72);
			assert.isTrue(chat.has_earlier);
			chat.set_visible(true);
			assert.deepEqual(marks, [], 'opened at the divider, the bottom unseen');
			chat.set_bottom_in_view(true);
			assert.deepEqual([...new Set(marks)], [100], 'reading to the bottom marks everything');
		});

		test('a marker past what one page reaches opens at the earliest loaded, the divider at its top', async () => {
			const { chat, lists } = await open_reading(newest_first(1000, 50), true);
			chat.set_read_seq(10);
			assert.strictEqual(lists[1]!.input.limit, CORD_CHAT_MESSAGE_LIST_LIMIT_MAX);
			lists[1]!.answer({
				messages: newest_first(950, CORD_CHAT_MESSAGE_LIST_LIMIT_MAX),
				has_more: true
			});
			await settle();
			assert.strictEqual(chat.opened_at, 'divider');
			assert.deepEqual(log_shape(chat).slice(0, 2), ['divider', 751]);
			assert.isTrue(chat.has_earlier, 'earlier messages load as they do');
			assert.strictEqual(lists.length, 2, 'one page back, no more');
		});

		test('opens at the divider without reading back when the newest page reaches the marker', async () => {
			const { chat, lists } = await open_reading(newest_first(10, 10), false);
			chat.set_read_seq(7);
			assert.strictEqual(chat.opened_at, 'divider');
			assert.strictEqual(lists.length, 1);
		});

		test('only your own unread: opens at the bottom', async () => {
			const page = [mine(message(5), 'n5'), mine(message(4), 'n4'), message(3)];
			const { chat } = await open_reading(page);
			chat.set_read_seq(3);
			assert.strictEqual(chat.opened_at, 'bottom');
		});

		test('a marker never known opens at the bottom after the wait, with no divider', async () => {
			const { chat, timers } = await open_reading(newest_first(5, 5));
			assert.strictEqual(chat.opened_at, null);
			timers.advance(CORD_CHAT_OPEN_READ_WAIT);
			assert.strictEqual(chat.opened_at, 'bottom');
			assert.deepEqual(log_shape(chat), [1, 2, 3, 4, 5]);
		});

		test('a marker known after the wait adds no divider and marks what’s seen', async () => {
			const { chat, timers, marks } = await open_reading(newest_first(5, 5));
			timers.advance(CORD_CHAT_OPEN_READ_WAIT);
			see(chat);
			assert.deepEqual(marks, [], 'no marker yet');
			chat.set_read_seq(2);
			assert.strictEqual(chat.opened_at, 'bottom');
			assert.deepEqual(log_shape(chat), [1, 2, 3, 4, 5]);
			assert.deepEqual([...new Set(marks)], [5]);
		});

		test('a state that marks nothing opens at the bottom at once', async () => {
			const { chat } = await open(newest_first(5, 5), false);
			assert.strictEqual(chat.opened_at, 'bottom');
		});
	});

	describe('the divider', () => {
		test("stands above the first message unread as the space opened, someone else's", async () => {
			const page = [message(5), mine(message(4), 'n4'), message(3), message(2), message(1)];
			const { chat } = await open_reading(page);
			assert.deepEqual(log_shape(chat), [1, 2, 3, 4, 5], 'none before the marker is known');
			chat.set_read_seq(2);
			assert.deepEqual(log_shape(chat), [1, 2, 'divider', 3, 4, 5]);
			assert.strictEqual(chat.opened_read_seq, 2);
			assert.strictEqual(chat.joined_from, 6, 'the divider is history');
		});

		test("doesn't move as the reader reads, nor for what comes after", async () => {
			const { chat } = await open_reading(newest_first(5, 5));
			chat.set_read_seq(2);
			see(chat);
			chat.set_read_seq(5);
			push(chat, message(6));
			assert.deepEqual(log_shape(chat), [1, 2, 'divider', 3, 4, 5, 6]);
			assert.strictEqual(chat.joined_from, 6, 'the pushed one is announced');
		});

		test('none when nothing was unread as it opened', async () => {
			const { chat } = await open_reading(newest_first(5, 5));
			chat.set_read_seq(5);
			push(chat, message(6));
			assert.deepEqual(log_shape(chat), [1, 2, 3, 4, 5, 6]);
		});

		test('none above your own messages', async () => {
			const page = [mine(message(4), 'n4'), mine(message(3), 'n3'), message(2), message(1)];
			const { chat } = await open_reading(page);
			chat.set_read_seq(2);
			assert.deepEqual(log_shape(chat), [1, 2, 3, 4]);
			assert.ok(chat.send('hello').ok);
			assert.deepEqual(log_shape(chat), [1, 2, 3, 4, 'unsent:hello']);
		});

		test('to_cord_chat_log places it after a gap, before the message', () => {
			const entry = (seq: number, own = false): CordChatMessageEntry => ({
				kind: 'message',
				key: `k${seq}`,
				message: message(seq),
				body: `m${seq}`,
				status: 'sent',
				error: null,
				own
			});
			const keys = (log: Array<CordChatLogEntry>) => log.map((e) => e.key);
			assert.deepEqual(
				keys(
					to_cord_chat_log([entry(1), entry(3), entry(4)], [], Infinity, { after: 1, through: 4 })
				),
				['k1', 'gap:3', 'divider', 'k3', 'k4']
			);
			assert.deepEqual(
				keys(
					to_cord_chat_log([entry(1), entry(2, true), entry(3)], [], Infinity, {
						after: 1,
						through: 2
					})
				),
				['k1', 'k2', 'k3'],
				'only your own in range: none'
			);
			assert.deepEqual(keys(to_cord_chat_log([entry(1), entry(2)], [], Infinity, null)), [
				'k1',
				'k2'
			]);
		});
	});
});
