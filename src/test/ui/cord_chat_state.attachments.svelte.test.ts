import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { Result } from '@fuzdev/fuz_util/result.ts';
import { wait } from '@fuzdev/fuz_util/async.ts';

import {
	CORD_CHAT_MESSAGE_MAX,
	ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD,
	type CordChatAttachmentInput,
	type CordChatMessageJson,
	type CordChatMessageFindOutput
} from '#lib/cord_action_specs.ts';
import {
	CordAttachmentUploads,
	send_cord_chat_form
} from '#lib/ui/cord_attachment_uploads.svelte.ts';
import {
	CORD_CHAT_SEND_DEADLINE,
	CordChatState,
	type CordChatSendFiles
} from '#lib/ui/cord_chat_state.svelte.ts';
import {
	CORD_ATTACHMENT_NOT_UPLOADED_MESSAGE,
	CORD_ATTACHMENT_REUPLOAD_MESSAGE,
	CORD_CHAT_EDIT_EMPTY_MESSAGE,
	CORD_CHAT_MESSAGE_EMPTY_MESSAGE,
	CORD_CHAT_MESSAGE_TOO_LONG_MESSAGE,
	CORD_CHAT_MESSAGE_UNKNOWN_MESSAGE,
	CORD_SOCKET_LOST_REASON
} from '#lib/ui/cord_errors.ts';
import { CordTextDraft } from '#lib/ui/cord_text_draft.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import {
	HEARTH,
	IDS,
	ME,
	message,
	PORCH,
	settled_of,
	to_written
} from './cord_chat_state_test_helpers.ts';
import { FakeTimers } from './fake_timers.ts';
import { hold_calls } from './held_calls_test_helpers.ts';

const NONCE = 'files-nonce';
const FILE: CordChatAttachmentInput = {
	hash: `blake3:${'a'.repeat(64)}` as CordChatAttachmentInput['hash'],
	name: 'cat.png',
	content_type: 'image/png'
};

/** `m` as the signed-in actor wrote it with `FILE`, under `NONCE`. */
const mine_with_file = (m: CordChatMessageJson): CordChatMessageJson => ({
	...m,
	author_id: ME,
	nonce: NONCE,
	attachments: [{ ordinal: 0, name: FILE.name, content_type: FILE.content_type, size: 3 }]
});

type Api = ThrowingApi<FrontendActionsApi>;

/** A chat API whose finds answer the page set, its creates and edits answered by hand. */
const create_held_api = () => {
	const creates = hold_calls(['cord_chat_message_create'], to_written);
	const updates = hold_calls(['cord_chat_message_update'], to_written);
	let page: CordChatMessageFindOutput = { messages: [], has_more: false };
	const api = create_stub_api<Api>({
		...creates.methods,
		...updates.methods,
		cord_chat_message_find: () => Promise.resolve(page)
	});
	return {
		api,
		creates: creates.calls,
		updates: updates.calls,
		set_page: (p: CordChatMessageFindOutput) => (page = p)
	};
};

const open = async (page: Array<CordChatMessageJson> = [message(1)]) => {
	const held = create_held_api();
	held.set_page({ messages: page.toReversed(), has_more: false });
	const timers = new FakeTimers();
	const chat = new CordChatState({
		api: held.api,
		...IDS,
		timers,
		get_self_actor_id: () => ME
	});
	await chat.fetch();
	return { ...held, chat, timers };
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

describe('CordChatState files', () => {
	test('a send with files keeps the form, waits for them, then creates with them', async () => {
		const { chat, creates } = await open();
		const { files, finish } = held_files();
		const sent = chat.send('  look ', files);
		assert.ok(sent.ok);
		assert.isTrue(sent.keep, 'the form keeps its text and files');
		assert.deepEqual(chat.unsent, [], 'shown nowhere until it lands');
		await wait();
		assert.strictEqual(creates.length, 0, 'waits for the uploads');

		finish({ ok: true, attachments: [FILE] });
		await wait();
		assert.deepEqual(creates[0]!.input, {
			cord_id: PORCH,
			space_id: HEARTH,
			body: 'look',
			nonce: NONCE,
			attachments: [FILE]
		});
		creates[0]!.answer(mine_with_file(message(2, { body: 'look' })));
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
		await wait();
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
		await wait();
		assert.deepEqual(creates[0]!.input, {
			cord_id: PORCH,
			space_id: HEARTH,
			body: 'look',
			nonce: NONCE
		});
		creates[0]!.answer({ ...message(2, { body: 'look' }), author_id: ME, nonce: NONCE });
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
		await wait();
		creates[0]!.fail(rpc_error(ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD));
		assert.deepEqual(await settled_of(first), {
			ok: false,
			status: 'failed',
			message: CORD_ATTACHMENT_REUPLOAD_MESSAGE,
			reason: ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD
		});
		assert.deepEqual(chat.unsent, [], 'no log entry to retry from: the form holds it');

		const again = chat.send('look', uploaded);
		await wait();
		assert.strictEqual(creates.length, 2);
		assert.strictEqual(creates[1]!.input.nonce, creates[0]!.input.nonce);
		assert.deepEqual(creates[1]!.input.attachments, creates[0]!.input.attachments);
		creates[1]!.answer(mine_with_file(message(2, { body: 'look' })));
		assert.deepEqual(await settled_of(again), { ok: true });
	});

	test('a create the connection lost, found pushed meanwhile, settles as sent', async () => {
		const { chat, creates } = await open();
		const sent = chat.send('look', uploaded);
		await wait();
		chat.receive({
			cord_id: PORCH,
			space_id: HEARTH,
			message: mine_with_file(message(2, { body: 'look' }))
		});
		creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		assert.deepEqual(await settled_of(sent), { ok: true });
		assert.deepEqual(
			chat.messages.map((e) => e.message.seq),
			[1, 2]
		);
	});

	test('another member repeating the nonce of a send with files doesn’t settle it', async () => {
		const { chat, creates } = await open();
		const sent = chat.send('look', uploaded);
		await wait();
		chat.receive({
			cord_id: PORCH,
			space_id: HEARTH,
			message: { ...message(2, { body: 'look' }), nonce: NONCE }
		});
		creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		assert.include(await settled_of(sent), { ok: false, status: 'unknown' });
	});

	test('a send whose files were all taken off, found pushed meanwhile, settles as sent', async () => {
		const { chat, creates } = await open();
		const { files, finish } = held_files();
		const sent = chat.send('look', files);
		finish({ ok: true, attachments: [] });
		await wait();
		chat.receive({
			cord_id: PORCH,
			space_id: HEARTH,
			message: { ...message(2, { body: 'look' }), author_id: ME, nonce: NONCE }
		});
		creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		assert.deepEqual(await settled_of(sent), { ok: true });
		assert.deepEqual(
			chat.messages.map((e) => e.message.seq),
			[1, 2]
		);
	});

	describe('a send again after an unknown one, found written while it waits its turn', () => {
		/** The send again, waiting behind `creates[1]`, its message pushed since. */
		const open_waiting = async () => {
			const { chat, creates, timers } = await open();
			const first = chat.send('look', uploaded);
			await wait();
			creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			assert.include(await settled_of(first), { ok: false, status: 'unknown' });
			chat.send('ahead of it');
			const again = chat.send('look', uploaded);
			await wait();
			chat.receive({
				cord_id: PORCH,
				space_id: HEARTH,
				message: mine_with_file(message(2, { body: 'look' }))
			});
			assert.strictEqual(creates.length, 2, 'the send again waits its turn');
			return { creates, timers, again };
		};

		test('settles as sent when the connection drops', async () => {
			const { creates, again } = await open_waiting();
			creates[1]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			assert.deepEqual(await settled_of(again), { ok: true });
			assert.strictEqual(creates.length, 2);
		});

		test('settles as sent at its deadline', async () => {
			const { creates, timers, again } = await open_waiting();
			timers.advance(CORD_CHAT_SEND_DEADLINE);
			assert.deepEqual(await settled_of(again), { ok: true });
			assert.strictEqual(creates.length, 2);
		});

		test('settles as sent when its turn comes past its deadline, the timer not yet run', async () => {
			const { creates, timers, again } = await open_waiting();
			// a throttled tab: the clock is past the deadline, its timer still pending
			timers.now = () => CORD_CHAT_SEND_DEADLINE;
			creates[1]!.answer({
				...message(3, { body: 'ahead of it' }),
				author_id: ME,
				nonce: creates[1]!.input.nonce
			});
			assert.deepEqual(await settled_of(again), { ok: true });
			assert.strictEqual(creates.length, 2);
		});
	});

	test('a create the connection lost, not found, settles unknown', async () => {
		const { chat, creates } = await open();
		const sent = chat.send('look', uploaded);
		await wait();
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
		await wait();
		creates[0]!.answer(mine_with_file(message(2, { body: 'look' })));
		await wait();
		await wait();
		assert.isFalse(draft.pending);
		assert.strictEqual(draft.text, '');
	});

	test('a draft keeps its text and the words when a send with files fails', async () => {
		const { chat, creates } = await open();
		const draft = new CordTextDraft({ text: 'look' });
		draft.submit((text) => chat.send(text, uploaded));
		await wait();
		creates[0]!.fail(rpc_error(ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD));
		await wait();
		await wait();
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
		await wait();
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
		const own = mine_with_file(message(2, { body: 'look' }));
		chat.receive({ cord_id: PORCH, space_id: HEARTH, message: own });
		assert.deepEqual(landed, [NONCE]);
		chat.receive({ cord_id: PORCH, space_id: HEARTH, message: { ...own, revision: 1 } });
		assert.deepEqual(landed, [NONCE], 'once, as it’s first held');
	});

	test('one first held before its actor was known is told once it’s found theirs', async () => {
		const held = create_held_api();
		held.set_page({ messages: [message(1)], has_more: false });
		const landed: Array<string> = [];
		let self: Uuid | null = null;
		const chat = new CordChatState({
			api: held.api,
			...IDS,
			timers: new FakeTimers(),
			get_self_actor_id: () => self,
			on_own_landed: (nonce) => landed.push(nonce)
		});
		await chat.fetch();
		const sent = chat.send('look', uploaded);
		await wait();
		held.creates[0]!.fail(
			rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable)
		);
		assert.include(await settled_of(sent), { ok: false, status: 'unknown' });
		const written = mine_with_file(message(2, { body: 'look' }));
		chat.receive({ cord_id: PORCH, space_id: HEARTH, message: written });
		assert.deepEqual(landed, [], 'no actor known, so no one’s yet');
		self = ME;
		chat.receive({ cord_id: PORCH, space_id: HEARTH, message: written });
		assert.deepEqual(landed, [NONCE]);
		chat.receive({ cord_id: PORCH, space_id: HEARTH, message: written });
		assert.deepEqual(landed, [NONCE], 'once');
	});

	test('a send that ended unknown, found written, lets the draft go', async () => {
		const { chat, creates } = await open();
		const draft = new CordTextDraft({ text: 'look' });
		draft.submit((text) => chat.send(text, uploaded));
		await wait();
		creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		await wait();
		await wait();
		assert.strictEqual(draft.refusal, CORD_CHAT_MESSAGE_UNKNOWN_MESSAGE);
		draft.landed('look');
		assert.strictEqual(draft.text, '');
		assert.isNull(draft.refusal);

		const changed = new CordTextDraft({ text: 'look, and more' });
		changed.landed('look');
		assert.strictEqual(changed.text, 'look, and more', 'what was typed since stays');
	});

	describe('sending the form', () => {
		/** The form after `look` went out alone, its one file taken off while it waited, and was lost. */
		const lost_without_its_file = async () => {
			const { chat, creates } = await open();
			const uploads = new CordAttachmentUploads({
				...IDS,
				transport: () => new Promise(() => {}),
				object_urls: null,
				timers: new FakeTimers()
			});
			const draft = new CordTextDraft({ text: 'look' });
			const submit = async () => {
				draft.submit((text) => send_cord_chat_form(chat, uploads, text));
				await wait();
			};
			uploads.add([Object.assign(new Blob(['abc'], { type: 'image/png' }), { name: 'cat.png' })]);
			await submit();
			assert.strictEqual(creates.length, 0, 'waits for the file');
			uploads.remove(uploads.files[0]!.key);
			await wait();
			assert.notProperty(creates[0]!.input, 'attachments');
			creates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
			await wait();
			assert.strictEqual(draft.refusal, CORD_CHAT_MESSAGE_UNKNOWN_MESSAGE);
			assert.strictEqual(draft.text, 'look');
			return { chat, creates, uploads, draft, submit };
		};

		test('the same words again repeat the nonce, until they land', async () => {
			const { chat, creates, draft, submit } = await lost_without_its_file();
			await submit();
			assert.strictEqual(creates.length, 2);
			assert.strictEqual(creates[1]!.input.nonce, creates[0]!.input.nonce);
			creates[1]!.answer({ ...message(2, { body: 'look' }), author_id: ME });
			await wait();
			assert.strictEqual(draft.text, '');
			assert.lengthOf(chat.messages, 2);
			// written, so the same words are a new message now
			draft.text = 'look';
			await submit();
			assert.notStrictEqual(creates[2]!.input.nonce, creates[0]!.input.nonce);
		});

		test('other words after that are a message of their own, shown at once', async () => {
			const { chat, creates, draft, submit } = await lost_without_its_file();
			draft.text = 'never mind';
			await submit();
			assert.strictEqual(draft.text, '', 'cleared with no wait on the server');
			assert.deepEqual(
				chat.unsent.map((e) => e.body),
				['never mind']
			);
			assert.notStrictEqual(creates[1]!.input.nonce, creates[0]!.input.nonce);
		});
	});

	describe('editing', () => {
		test('a message carrying files may be left with no words', async () => {
			const own = mine_with_file(message(1, { body: 'look' }));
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
			const own = { ...message(1, { body: 'look' }), author_id: ME };
			const { chat, updates } = await open([own]);
			chat.start_edit(chat.messages[0]!.key);
			assert.deepEqual(chat.save_edit('  '), { ok: false, message: CORD_CHAT_EDIT_EMPTY_MESSAGE });
			assert.strictEqual(updates.length, 0);
		});
	});
});
