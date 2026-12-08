import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { is } from '@fuzdev/fuz_schema/schema.ts';

import {
	CORD_CHAT_MESSAGE_MAX,
	CordChatMessageNonce,
	ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
	type CordChatMessageJson,
	type CordChatMessageListOutput
} from '#lib/cord_action_specs.ts';
import {
	CordChatState,
	to_cord_chat_log,
	type CordChatMessageEntry,
	type CordChatUnsentEntry,
	type CordChatLogEntry
} from '#lib/ui/cord_chat_state.svelte.ts';
import {
	CORD_CHAT_MESSAGE_EMPTY_MESSAGE,
	CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE,
	CORD_CHAT_MESSAGE_RULE,
	CORD_CHAT_MESSAGE_TOO_LONG_MESSAGE,
	CORD_CHAT_MESSAGE_UNKNOWN_MESSAGE,
	CORD_SOCKET_LOST_REASON
} from '#lib/ui/cord_errors.ts';
import type { CordTextSent } from '#lib/ui/cord_text_draft.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

const PORCH = '11111111-1111-4111-8111-111111111111' as Uuid;
const HEARTH = '22222222-2222-4222-8222-222222222222' as Uuid;
const YARD = '33333333-3333-4333-8333-333333333333' as Uuid;
const ADA = '44444444-4444-4444-8444-444444444444' as Uuid;

/** A message of `space_id` numbered `seq`, its id derived from both so a test can name it. */
const message = (seq: number, space_id: Uuid = HEARTH, body = `m${seq}`): CordChatMessageJson => ({
	id: `00000000-0000-4000-8000-${space_id.slice(0, 4)}${String(seq).padStart(8, '0')}` as Uuid,
	space_id,
	seq,
	author_id: ADA,
	body,
	created_at: '2026-01-01T00:00:00Z',
	edited_at: null,
	deleted_at: null,
	nonce: `n${seq}`
});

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
		answer: (output: CordChatMessageListOutput) => void;
		fail: (error: unknown) => void;
	}> = [];
	const creates: Array<{
		input: CreateInput;
		answer: (message: CordChatMessageJson) => void;
		fail: (error: unknown) => void;
	}> = [];
	const api = create_stub_api<Api>({
		cord_chat_message_list: (input: ListInput) =>
			new Promise<CordChatMessageListOutput>((resolve, reject) => {
				lists.push({ input, answer: resolve, fail: reject });
			}),
		cord_chat_message_create: (input: CreateInput) =>
			new Promise<{ message: CordChatMessageJson }>((resolve, reject) => {
				creates.push({ input, answer: (message) => resolve({ message }), fail: reject });
			})
	});
	return { api, lists, creates };
};

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The `seq`s of the messages loaded, in order. */
const seqs = (chat: CordChatState): Array<number> => chat.messages.map((e) => e.message.seq);

/** The log as `seq`s, `gap`s, and unsent bodies. */
const log_shape = (chat: CordChatState): Array<number | string> =>
	chat.entries.map((e) => (e.kind === 'gap' ? 'gap' : (e.message?.seq ?? `unsent:${e.body}`)));

/** Open `HEARTH` with its newest page `page`. */
const open = async (page: Array<CordChatMessageJson>, has_more: boolean) => {
	const held = create_held_api();
	const chat = new CordChatState({ api: held.api });
	const fetched = chat.fetch(PORCH, HEARTH);
	held.lists[0]!.answer({ messages: page, has_more });
	await fetched;
	return { ...held, chat };
};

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
			assert.isTrue(chat.is_loaded(HEARTH));
			assert.isFalse(chat.is_loaded(YARD));
			assert.deepEqual(seqs(chat), [58, 59, 60]);
			assert.isTrue(chat.has_earlier);
			assert.strictEqual(chat.opened_seq, 60);
			assert.strictEqual(chat.joined_from, 3, 'everything loaded was written before it opened');
		});

		test('fetching the open space again keeps what its first page said', async () => {
			const { chat, lists } = await open(newest_first(60, 3), true);
			const again = chat.fetch(PORCH, HEARTH);
			lists[1]!.answer({ messages: newest_first(62, 3), has_more: false });
			await again;
			assert.deepEqual(seqs(chat), [58, 59, 60, 61, 62]);
			assert.isTrue(chat.has_earlier, 'still earlier than the first page');
			assert.strictEqual(chat.opened_seq, 60, 'the space opened at the first page');
			assert.strictEqual(chat.joined_from, 3, 'the newer ones joined since');
		});

		test('an empty space opens with nothing earlier', async () => {
			const { chat } = await open([], false);
			assert.isTrue(chat.is_loaded(HEARTH));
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
			const chat = new CordChatState({ api: unopened.api });
			await chat.load_earlier();
			void chat.fetch(PORCH, HEARTH);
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
			const chat = new CordChatState({ api: held.api });
			const first = chat.fetch(PORCH, HEARTH);
			held.lists[0]!.fail(new Error('down'));
			await first;
			assert.strictEqual(chat.list.error, 'down');
			assert.isFalse(chat.is_loaded(HEARTH));
			const retry = chat.fetch(PORCH, HEARTH);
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
			const unsent: CordChatUnsentEntry = { ...entry(0), key: 'local:1', message: null };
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
		test('refuses a blank text, one over the cap, and one before the space opens', () => {
			const held = create_held_api();
			const chat = new CordChatState({ api: held.api });
			assert.deepEqual(chat.send('hi'), { ok: false, message: CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE });
			void chat.fetch(PORCH, HEARTH);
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
			assert.ok(is(CordChatMessageNonce, nonce), 'a nonce of its own');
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

		test('a send past messages not loaded leaves a gap before it', async () => {
			const { chat, creates } = await open([message(2), message(1)], false);
			const sent = chat.send('hi');
			creates[0]!.answer(message(6, HEARTH, 'hi'));
			await settled_of(sent);
			assert.deepEqual(log_shape(chat), [1, 2, 'gap', 6]);
		});

		test('sends settling out of order still land by seq, after the earlier ones', async () => {
			const { chat, creates } = await open([message(1)], false);
			const first = chat.send('one');
			const second = chat.send('two');
			creates[1]!.answer(message(3, HEARTH, 'two'));
			await settled_of(second);
			assert.deepEqual(log_shape(chat), [1, 'gap', 3, 'unsent:one']);
			creates[0]!.answer(message(2, HEARTH, 'one'));
			await settled_of(first);
			assert.deepEqual(log_shape(chat), [1, 2, 3]);
		});

		test('a send a refresh already brought in is one entry', async () => {
			const { chat, creates, lists } = await open([message(1)], false);
			const sent = chat.send('hi');
			const refreshed = chat.fetch(PORCH, HEARTH);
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
			const refreshed = chat.fetch(PORCH, HEARTH);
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

	describe('moving spaces', () => {
		test('a page for a space the state moved off is dropped', async () => {
			const held = create_held_api();
			const chat = new CordChatState({ api: held.api });
			const hearth = chat.fetch(PORCH, HEARTH);
			const yard = chat.fetch(PORCH, YARD);
			held.lists[0]!.answer({ messages: [message(1, HEARTH)], has_more: false });
			held.lists[1]!.answer({ messages: [message(7, YARD)], has_more: true });
			await Promise.all([hearth, yard]);
			assert.isFalse(chat.is_loaded(HEARTH));
			assert.isTrue(chat.is_loaded(YARD));
			assert.deepEqual(
				chat.messages.map((e) => e.message.space_id),
				[YARD]
			);
			assert.isTrue(chat.has_earlier);
		});

		test('moving forgets the last space’s messages, and its sends settle without landing', async () => {
			const { chat, creates, lists } = await open([message(1)], true);
			const earlier = chat.load_earlier();
			const sent = chat.send('hi');
			const moved = chat.fetch(PORCH, YARD);
			assert.deepEqual(chat.entries, [], 'nothing of the last space shows');
			assert.isFalse(chat.has_earlier);
			creates[0]!.answer(message(2, HEARTH, 'hi'));
			assert.deepEqual(await settled_of(sent), { ok: true }, 'it did go through');
			lists[1]!.answer({ messages: [message(1, HEARTH)], has_more: false });
			await earlier;
			lists[2]!.answer({ messages: [], has_more: false });
			await moved;
			assert.deepEqual(chat.entries, []);
			assert.isTrue(chat.is_loaded(YARD));
		});

		test('a failed send for a space the state moved off leaves the new one alone', async () => {
			const { chat, creates } = await open([message(1)], false);
			const sent = chat.send('hi');
			void chat.fetch(PORCH, YARD);
			creates[0]!.fail(rpc_error(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID));
			await settled_of(sent);
			assert.deepEqual(chat.unsent, []);
		});

		test('reset forgets everything', async () => {
			const { chat } = await open([message(1)], true);
			chat.send('hi');
			chat.reset();
			assert.isNull(chat.space_id);
			assert.isNull(chat.cord_id);
			assert.isFalse(chat.is_loaded(HEARTH));
			assert.deepEqual(chat.entries, []);
			assert.isFalse(chat.has_earlier);
			assert.deepEqual(chat.send('again'), {
				ok: false,
				message: CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE
			});
			await settle();
		});
	});
});
