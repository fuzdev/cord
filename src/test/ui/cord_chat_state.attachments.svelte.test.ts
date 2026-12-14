import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';

import {
	CORD_CHAT_MESSAGE_MAX,
	ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD,
	type CordChatAttachmentInput,
	type CordChatMessageJson,
	type CordChatMessageListOutput,
	type CordChatMessageUpdateOutput
} from '#lib/cord_action_specs.ts';
import { CordChatState, type CordChatSendFiles } from '#lib/ui/cord_chat_state.svelte.ts';
import {
	CORD_ATTACHMENT_NOT_UPLOADED_MESSAGE,
	CORD_ATTACHMENT_REUPLOAD_MESSAGE,
	CORD_CHAT_EDIT_EMPTY_MESSAGE,
	CORD_CHAT_MESSAGE_EMPTY_MESSAGE,
	CORD_CHAT_MESSAGE_TOO_LONG_MESSAGE,
	CORD_CHAT_MESSAGE_UNKNOWN_MESSAGE,
	CORD_SOCKET_LOST_REASON
} from '#lib/ui/cord_errors.ts';
import { CordTextDraft, type CordTextSent } from '#lib/ui/cord_text_draft.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { FakeTimers } from './fake_timers.ts';

const PORCH = '11111111-1111-4111-8111-111111111111' as Uuid;
const HEARTH = '22222222-2222-4222-8222-222222222222' as Uuid;
const ADA = '44444444-4444-4444-8444-444444444444' as Uuid;
/** The signed-in actor. */
const ME = '66666666-6666-4666-8666-666666666666' as Uuid;
const NONCE = 'files-nonce';
const FILE: CordChatAttachmentInput = {
	hash: `blake3:${'a'.repeat(64)}` as CordChatAttachmentInput['hash'],
	name: 'cat.png',
	content_type: 'image/png'
};

const message = (seq: number, body = `m${seq}`): CordChatMessageJson => ({
	id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}` as Uuid,
	space_id: HEARTH,
	seq,
	author_id: ADA,
	body,
	created_at: '2026-01-01T00:00:00Z',
	edited_at: null,
	deleted_at: null,
	nonce: `n${seq}`,
	revision: 0,
	deleted_by_author: null,
	mentions: [],
	reaction_revision: 0,
	reactions: [],
	attachments: []
});

/** `m` as the signed-in actor wrote it with `FILE`, under `NONCE`. */
const mine_with_file = (m: CordChatMessageJson): CordChatMessageJson => ({
	...m,
	author_id: ME,
	nonce: NONCE,
	attachments: [{ ordinal: 0, name: FILE.name, content_type: FILE.content_type, size: 3 }]
});

type Api = ThrowingApi<FrontendActionsApi>;
type CreateInput = Parameters<Api['cord_chat_message_create']>[0];
type UpdateInput = Parameters<Api['cord_chat_message_update']>[0];

const create_held_api = () => {
	const creates: Array<{
		input: CreateInput;
		answer: (message: CordChatMessageJson) => void;
		fail: (error: unknown) => void;
	}> = [];
	const updates: Array<{
		input: UpdateInput;
		answer: (message: CordChatMessageJson) => void;
	}> = [];
	let page: CordChatMessageListOutput = { messages: [], has_more: false };
	const api = create_stub_api<Api>({
		cord_chat_message_list: () => Promise.resolve(page),
		cord_chat_message_create: (input: CreateInput) =>
			new Promise((resolve, reject) => {
				creates.push({ input, answer: (m) => resolve({ message: m }), fail: reject });
			}),
		cord_chat_message_update: (input: UpdateInput) =>
			new Promise<CordChatMessageUpdateOutput>((resolve) => {
				updates.push({ input, answer: (m) => resolve({ message: m }) });
			})
	});
	return {
		api,
		creates,
		updates,
		set_page: (p: CordChatMessageListOutput) => (page = p)
	};
};

/** The space every state here is for. */
const IDS = { cord_id: PORCH, space_id: HEARTH };

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const open = async (page: Array<CordChatMessageJson> = [message(1)]) => {
	const held = create_held_api();
	held.set_page({ messages: page.toReversed(), has_more: false });
	const chat = new CordChatState({
		api: held.api,
		...IDS,
		timers: new FakeTimers(),
		get_self_actor_id: () => ME
	});
	await chat.fetch();
	return { ...held, chat };
};

/** Files whose uploads the test finishes by hand. */
const held_files = () => {
	let finish!: (
		r: Result<{ attachments: Array<CordChatAttachmentInput> }, { message: string }>
	) => void;
	const files: CordChatSendFiles = {
		nonce: NONCE,
		ready: () =>
			new Promise((resolve) => {
				finish = resolve;
			})
	};
	return { files, finish: (r: Parameters<typeof finish>[0]) => finish(r) };
};

/** Files already uploaded. */
const uploaded: CordChatSendFiles = {
	nonce: NONCE,
	ready: () => Promise.resolve({ ok: true, attachments: [FILE] })
};

const settled_of = (sent: CordTextSent) => {
	assert.ok(sent.ok, 'taken');
	return sent.settled;
};

describe('CordChatState files', () => {
	test('a send with files keeps the form, waits for them, then creates with them', async () => {
		const { chat, creates } = await open();
		const { files, finish } = held_files();
		const sent = chat.send('  look ', files);
		assert.ok(sent.ok);
		assert.isTrue(sent.keep, 'the form keeps its text and files');
		assert.deepEqual(chat.unsent, [], 'shown nowhere until it lands');
		await settle();
		assert.strictEqual(creates.length, 0, 'waits for the uploads');

		finish({ ok: true, attachments: [FILE] });
		await settle();
		assert.deepEqual(creates[0]!.input, {
			cord_id: PORCH,
			space_id: HEARTH,
			body: 'look',
			nonce: NONCE,
			attachments: [FILE]
		});
		creates[0]!.answer(mine_with_file(message(2, 'look')));
		assert.deepEqual(await sent.settled, { ok: true });
		assert.deepEqual(
			chat.messages.map((e) => [e.message.seq, e.own, e.message.attachments.length]),
			[
				[1, false, 0],
				[2, true, 1]
			]
		);
	});

	test('files alone send with an empty body', async () => {
		const { chat, creates } = await open();
		const sent = chat.send(' \n ', uploaded);
		assert.ok(sent.ok);
		await settle();
		assert.strictEqual(creates[0]!.input.body, '');
		assert.deepEqual(creates[0]!.input.attachments, [FILE]);
	});

	test('a blank text with no files is still refused, and a long one with', async () => {
		const { chat } = await open();
		assert.deepEqual(chat.send('  '), { ok: false, message: CORD_CHAT_MESSAGE_EMPTY_MESSAGE });
		assert.deepEqual(chat.send('x'.repeat(CORD_CHAT_MESSAGE_MAX + 1), uploaded), {
			ok: false,
			message: CORD_CHAT_MESSAGE_TOO_LONG_MESSAGE
		});
	});

	test('a file that didn’t upload settles the send with words, nothing created', async () => {
		const { chat, creates } = await open();
		const { files, finish } = held_files();
		const sent = chat.send('look', files);
		finish({ ok: false, message: CORD_ATTACHMENT_NOT_UPLOADED_MESSAGE });
		assert.deepEqual(await settled_of(sent), {
			ok: false,
			status: 'failed',
			message: CORD_ATTACHMENT_NOT_UPLOADED_MESSAGE
		});
		assert.strictEqual(creates.length, 0);
	});

	test('every file taken off while it waited sends the words alone, or nothing', async () => {
		const { chat, creates } = await open();
		const words = held_files();
		const with_words = chat.send('look', words.files);
		words.finish({ ok: true, attachments: [] });
		await settle();
		assert.deepEqual(creates[0]!.input, {
			cord_id: PORCH,
			space_id: HEARTH,
			body: 'look',
			nonce: NONCE
		});
		creates[0]!.answer({ ...message(2, 'look'), author_id: ME, nonce: NONCE });
		await settled_of(with_words);

		const blank = held_files();
		const without = chat.send('', blank.files);
		blank.finish({ ok: true, attachments: [] });
		assert.deepEqual(await settled_of(without), {
			ok: false,
			status: 'failed',
			message: CORD_CHAT_MESSAGE_EMPTY_MESSAGE
		});
		assert.strictEqual(creates.length, 1);
	});

	test('a failed create is sent again under the same nonce with the same hashes', async () => {
		const { chat, creates } = await open();
		const first = chat.send('look', uploaded);
		await settle();
		creates[0]!.fail(rpc_error(ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD));
		assert.deepEqual(await settled_of(first), {
			ok: false,
			status: 'failed',
			message: CORD_ATTACHMENT_REUPLOAD_MESSAGE,
			reason: ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD
		});
		assert.deepEqual(chat.unsent, [], 'no log entry to retry from: the form holds it');

		const again = chat.send('look', uploaded);
		await settle();
		assert.strictEqual(creates.length, 2);
		assert.strictEqual(creates[1]!.input.nonce, creates[0]!.input.nonce);
		assert.deepEqual(creates[1]!.input.attachments, creates[0]!.input.attachments);
		creates[1]!.answer(mine_with_file(message(2, 'look')));
		assert.deepEqual(await settled_of(again), { ok: true });
	});

	test('a create the connection lost, found pushed meanwhile, settles as sent', async () => {
		const { chat, creates } = await open();
		const sent = chat.send('look', uploaded);
		await settle();
		chat.receive({ cord_id: PORCH, space_id: HEARTH, message: mine_with_file(message(2, 'look')) });
		creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		assert.deepEqual(await settled_of(sent), { ok: true });
		assert.deepEqual(
			chat.messages.map((e) => e.message.seq),
			[1, 2]
		);
	});

	test('a create the connection lost, not found, settles unknown', async () => {
		const { chat, creates } = await open();
		const sent = chat.send('look', uploaded);
		await settle();
		creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		assert.deepEqual(await settled_of(sent), {
			ok: false,
			status: 'unknown',
			message: CORD_CHAT_MESSAGE_UNKNOWN_MESSAGE
		});
	});

	test('a draft keeps its text while files send, clearing once it lands', async () => {
		const { chat, creates } = await open();
		const draft = new CordTextDraft({ text: 'look' });
		assert.isTrue(draft.submit((text) => chat.send(text, uploaded)));
		assert.strictEqual(draft.text, 'look');
		assert.isTrue(draft.pending);
		assert.isFalse(
			draft.submit((text) => chat.send(text, uploaded)),
			'no second submit while it sends'
		);
		await settle();
		creates[0]!.answer(mine_with_file(message(2, 'look')));
		await settle();
		await settle();
		assert.isFalse(draft.pending);
		assert.strictEqual(draft.text, '');
	});

	test('a draft keeps its text and the words when a send with files fails', async () => {
		const { chat, creates } = await open();
		const draft = new CordTextDraft({ text: 'look' });
		draft.submit((text) => chat.send(text, uploaded));
		await settle();
		creates[0]!.fail(rpc_error(ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD));
		await settle();
		await settle();
		assert.isFalse(draft.pending);
		assert.strictEqual(draft.text, 'look');
		assert.strictEqual(draft.refusal, CORD_ATTACHMENT_REUPLOAD_MESSAGE);
	});

	test('a send whose files finish after the space closes creates nothing', async () => {
		const { chat, creates } = await open();
		const { files, finish } = held_files();
		const sent = chat.send('look', files);
		chat.dispose();
		finish({ ok: true, attachments: [FILE] });
		assert.strictEqual((await settled_of(sent)).ok, false);
		await settle();
		assert.strictEqual(creates.length, 0);
	});

	test('each of your own messages is told by its nonce as it’s first held', async () => {
		const held = create_held_api();
		held.set_page({ messages: [message(1)], has_more: false });
		const landed: Array<string> = [];
		const chat = new CordChatState({
			api: held.api,
			...IDS,
			timers: new FakeTimers(),
			get_self_actor_id: () => ME,
			on_own_landed: (nonce) => landed.push(nonce)
		});
		await chat.fetch();
		assert.deepEqual(landed, [], 'someone else’s isn’t');
		const own = mine_with_file(message(2, 'look'));
		chat.receive({ cord_id: PORCH, space_id: HEARTH, message: own });
		assert.deepEqual(landed, [NONCE]);
		chat.receive({ cord_id: PORCH, space_id: HEARTH, message: { ...own, revision: 1 } });
		assert.deepEqual(landed, [NONCE], 'once, as it’s first held');
	});

	test('a send that ended unknown, found written, lets the draft go', async () => {
		const { chat, creates } = await open();
		const draft = new CordTextDraft({ text: 'look' });
		draft.submit((text) => chat.send(text, uploaded));
		await settle();
		creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		await settle();
		await settle();
		assert.strictEqual(draft.refusal, CORD_CHAT_MESSAGE_UNKNOWN_MESSAGE);
		draft.landed('look');
		assert.strictEqual(draft.text, '');
		assert.isNull(draft.refusal);

		const changed = new CordTextDraft({ text: 'look, and more' });
		changed.landed('look');
		assert.strictEqual(changed.text, 'look, and more', 'what was typed since stays');
	});

	describe('editing', () => {
		test('a message carrying files may be left with no words', async () => {
			const own = mine_with_file(message(1, 'look'));
			const { chat, updates } = await open([own]);
			const key = chat.messages[0]!.key;
			assert.isTrue(chat.start_edit(key));
			const sent = chat.save_edit('   ');
			assert.ok(sent.ok);
			assert.deepEqual(updates[0]!.input, {
				cord_id: PORCH,
				space_id: HEARTH,
				message_id: own.id,
				body: ''
			});
			assert.notProperty(updates[0]!.input, 'attachments', 'an edit never touches the files');
			updates[0]!.answer({ ...own, body: '', revision: 1 });
			assert.deepEqual(await sent.settled, { ok: true });
			assert.strictEqual(chat.messages[0]!.message.body, '');
		});

		test('one carrying none may not', async () => {
			const own = { ...message(1, 'look'), author_id: ME };
			const { chat, updates } = await open([own]);
			chat.start_edit(chat.messages[0]!.key);
			assert.deepEqual(chat.save_edit('  '), { ok: false, message: CORD_CHAT_EDIT_EMPTY_MESSAGE });
			assert.strictEqual(updates.length, 0);
		});
	});
});
