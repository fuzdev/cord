import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	CORD_CHAT_MESSAGE_MAX,
	ERROR_CORD_CHAT_MESSAGE_FORBIDDEN,
	ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
	type CordChatMessageJson,
	type CordChatMessageListOutput
} from '#lib/cord_action_specs.ts';
import {
	CORD_CHAT_HELD_PUSHES_MAX,
	CordChatState,
	to_cord_chat_log,
	type CordChatMessageEntry
} from '#lib/ui/cord_chat_state.svelte.ts';
import {
	CORD_CHAT_EDIT_EMPTY_MESSAGE,
	CORD_CHAT_EDIT_GONE_MESSAGE,
	CORD_CHAT_EDIT_TOO_LONG_MESSAGE,
	CORD_CHAT_EDIT_UNKNOWN_MESSAGE,
	CORD_SOCKET_LOST_REASON
} from '#lib/ui/cord_errors.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { FakeTimers } from './fake_timers.ts';
import { cord_error_text } from './cord_error_text.ts';

const PORCH = '11111111-1111-4111-8111-111111111111' as Uuid;
const HEARTH = '22222222-2222-4222-8222-222222222222' as Uuid;
const STOOP = '33333333-3333-4333-8333-333333333333' as Uuid;
const ADA = '44444444-4444-4444-8444-444444444444' as Uuid;
/** The signed-in actor, whose messages are this tab's own. */
const ME = '66666666-6666-4666-8666-666666666666' as Uuid;

/** A message of `HEARTH` numbered `seq`, its id derived from it so a test can name it. */
const message = (seq: number, author_id: Uuid | null = ADA): CordChatMessageJson => ({
	id: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}` as Uuid,
	space_id: HEARTH,
	seq,
	author_id,
	body: `m${seq}`,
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

/** `m` edited to `body`. */
const edited = (m: CordChatMessageJson, body = `${m.body} again`): CordChatMessageJson => ({
	...m,
	body,
	edited_at: '2026-01-01T00:00:02Z',
	revision: m.revision + 1
});

/** `m` deleted, by its author unless `by_author` is false. */
const deleted = (m: CordChatMessageJson, by_author = true): CordChatMessageJson => ({
	...m,
	body: '',
	deleted_at: '2026-01-01T00:00:03Z',
	deleted_by_author: by_author,
	revision: m.revision + 1
});

type Api = ThrowingApi<FrontendActionsApi>;
type ListInput = Parameters<Api['cord_chat_message_list']>[0];
type UpdateInput = Parameters<Api['cord_chat_message_update']>[0];
type DeleteInput = Parameters<Api['cord_chat_message_delete']>[0];

interface Held<I> {
	input: I;
	answer: (message: CordChatMessageJson) => void;
	fail: (error: unknown) => void;
}

/** A chat API whose answers the test gives by hand, in call order. */
const create_held_api = () => {
	const lists: Array<{
		input: ListInput;
		answer: (output: CordChatMessageListOutput) => void;
		fail: (error: unknown) => void;
	}> = [];
	const updates: Array<Held<UpdateInput>> = [];
	const deletes: Array<Held<DeleteInput>> = [];
	const api = create_stub_api<Api>({
		cord_chat_message_list: (input: ListInput) =>
			new Promise<CordChatMessageListOutput>((resolve, reject) => {
				lists.push({ input, answer: resolve, fail: reject });
			}),
		cord_chat_message_update: (input: UpdateInput) =>
			new Promise<{ message: CordChatMessageJson }>((resolve, reject) => {
				updates.push({ input, answer: (m) => resolve({ message: m }), fail: reject });
			}),
		cord_chat_message_delete: (input: DeleteInput) =>
			new Promise<{ message: CordChatMessageJson }>((resolve, reject) => {
				deletes.push({ input, answer: (m) => resolve({ message: m }), fail: reject });
			})
	});
	return { api, lists, updates, deletes };
};

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Open `HEARTH` with its newest page `page`. */
const open = async (page: Array<CordChatMessageJson>, has_more = false) => {
	const held = create_held_api();
	const chat = new CordChatState({
		api: held.api,
		timers: new FakeTimers(),
		get_self_actor_id: () => ME
	});
	const fetched = chat.fetch(PORCH, HEARTH);
	held.lists[0]!.answer({ messages: page, has_more });
	await fetched;
	return { ...held, chat };
};

const push = (chat: CordChatState, m: CordChatMessageJson): void =>
	chat.receive({ cord_id: PORCH, space_id: HEARTH, message: m });

/** The entry for `seq`. */
const entry_of = (chat: CordChatState, seq: number): CordChatMessageEntry => {
	const entry = chat.messages.find((e) => e.message.seq === seq);
	assert.ok(entry, `seq ${seq}`);
	return entry;
};

describe('CordChatState revisions', () => {
	test('a higher revision replaces the copy held, keeping its key', async () => {
		const { chat } = await open([message(2), message(1)]);
		const key = entry_of(chat, 2).key;
		push(chat, edited(message(2), 'better'));
		assert.strictEqual(entry_of(chat, 2).body, 'better');
		assert.strictEqual(entry_of(chat, 2).key, key);
		push(chat, deleted(edited(message(2), 'better')));
		assert.strictEqual(entry_of(chat, 2).body, '');
		assert.isNotNull(entry_of(chat, 2).message.deleted_at);
	});

	test('a lower revision never replaces the copy held, so a late page never brings text back', async () => {
		const { chat, lists } = await open([message(2), message(1)], true);
		push(chat, deleted(message(2)));
		push(chat, message(2));
		assert.strictEqual(entry_of(chat, 2).body, '', 'an out-of-order push');
		// a page read before the delete, answered after it
		const earlier = chat.load_earlier();
		lists[1]!.answer({ messages: [message(2), message(1)], has_more: false });
		await earlier;
		assert.strictEqual(entry_of(chat, 2).body, '', 'a late page');
		assert.isNotNull(entry_of(chat, 2).message.deleted_at);
	});

	test("an equal revision replaces it, as a purge nulls its author's without one", async () => {
		const { chat } = await open([message(1)]);
		push(chat, { ...message(1), author_id: null });
		assert.isNull(entry_of(chat, 1).message.author_id);
	});

	test('a null author held stays over a copy at the same revision that names one', async () => {
		const { chat, lists } = await open([{ ...message(2), author_id: null }, message(1)]);
		// a page read before the purge, answered after it
		const refetched = chat.fetch(PORCH, HEARTH);
		lists[1]!.answer({ messages: [message(2), message(1)], has_more: false });
		await refetched;
		assert.isNull(entry_of(chat, 2).message.author_id);
		push(chat, edited({ ...message(2), author_id: null }));
		assert.strictEqual(entry_of(chat, 2).body, 'm2 again', 'a higher revision still replaces it');
	});

	test('a push older than the earliest loaded is dropped while earlier ones are still to load', async () => {
		const { chat } = await open([message(6), message(5)], true);
		push(chat, deleted(message(3)));
		assert.deepEqual(
			chat.messages.map((e) => e.message.seq),
			[5, 6]
		);
		assert.isFalse(
			chat.entries.some((e) => e.kind === 'gap'),
			'no false gap'
		);
		assert.isFalse(chat.gaps_held);
	});

	test('a push for the earliest held merges, while earlier ones are still to load', async () => {
		const { chat } = await open([message(6), message(5)], true);
		push(chat, edited(message(5)));
		assert.strictEqual(entry_of(chat, 5).body, 'm5 again');
	});

	test("a push for an old message during the first page's load opens no gap", async () => {
		const held = create_held_api();
		const chat = new CordChatState({
			api: held.api,
			timers: new FakeTimers(),
			get_self_actor_id: () => ME
		});
		chat.set_subscribed(1);
		const fetched = chat.fetch(PORCH, HEARTH);
		push(chat, deleted(message(3)));
		push(chat, message(61));
		const page = Array.from({ length: 10 }, (_, i) => message(60 - i));
		held.lists[0]!.answer({ messages: page, has_more: true });
		await fetched;
		await settle();
		assert.deepEqual(
			chat.messages.map((e) => e.message.seq),
			[51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61],
			'the old one dropped, the new one kept'
		);
		assert.isFalse(chat.gaps_held);
		assert.isFalse(chat.entries.some((e) => e.kind === 'gap'));
		assert.strictEqual(held.lists.length, 1, 'no catch-up through the history');
	});

	test('a delete pushed while an earlier page is on its way outlasts that page’s older copy', async () => {
		const { chat, lists } = await open([message(6), message(5)], true);
		const earlier = chat.load_earlier();
		// the page was read before the delete committed, and answers after its push
		push(chat, deleted(message(4)));
		push(chat, edited(message(6)));
		assert.strictEqual(entry_of(chat, 6).body, 'm6 again', 'one in the window merges at once');
		lists[1]!.answer({ messages: [message(4), message(3)], has_more: false });
		await earlier;
		assert.strictEqual(entry_of(chat, 4).body, '');
		assert.isNotNull(entry_of(chat, 4).message.deleted_at);
	});

	test('a push that waited on an earlier page that failed is dropped below the window', async () => {
		const { chat, lists } = await open([message(6), message(5)], true);
		const earlier = chat.load_earlier();
		push(chat, deleted(message(2)));
		lists[1]!.fail(new Error('gone'));
		await earlier;
		assert.deepEqual(
			chat.messages.map((e) => e.message.seq),
			[5, 6]
		);
		assert.isFalse(chat.gaps_held);
	});

	test('a delete pushed while the open reads back outlasts that page’s older copy', async () => {
		const held = create_held_api();
		const chat = new CordChatState({
			api: held.api,
			timers: new FakeTimers(),
			get_self_actor_id: () => ME,
			mark_read: () => {}
		});
		const fetched = chat.fetch(PORCH, HEARTH);
		held.lists[0]!.answer({ messages: [message(6), message(5)], has_more: true });
		await fetched;
		chat.set_read_seq(2);
		assert.strictEqual(held.lists.length, 2, 'reading back to the marker');
		// the page was read before the delete committed, and answers after its push
		push(chat, deleted(message(4)));
		held.lists[1]!.answer({ messages: [message(4), message(3), message(2)], has_more: true });
		await settle();
		assert.strictEqual(chat.opened_at, 'divider');
		assert.strictEqual(entry_of(chat, 4).body, '');
		assert.isNotNull(entry_of(chat, 4).message.deleted_at);
	});

	test("moving to another space mid-load leaves the last space's held pushes behind", async () => {
		const held = create_held_api();
		const chat = new CordChatState({
			api: held.api,
			timers: new FakeTimers(),
			get_self_actor_id: () => ME
		});
		const first = chat.fetch(PORCH, HEARTH);
		push(chat, message(61));
		const second = chat.fetch(PORCH, STOOP);
		held.lists[0]!.answer({ messages: [message(60)], has_more: false });
		held.lists[1]!.answer({ messages: [{ ...message(1), space_id: STOOP }], has_more: false });
		await Promise.all([first, second]);
		await settle();
		assert.deepEqual(
			chat.messages.map((e) => e.message.seq),
			[1]
		);
	});

	test('past the bound, the oldest held push is dropped', async () => {
		const held = create_held_api();
		const chat = new CordChatState({
			api: held.api,
			timers: new FakeTimers(),
			get_self_actor_id: () => ME
		});
		const fetched = chat.fetch(PORCH, HEARTH);
		for (let seq = 2; seq <= CORD_CHAT_HELD_PUSHES_MAX + 2; seq++) push(chat, message(seq));
		held.lists[0]!.answer({ messages: [message(1)], has_more: false });
		await fetched;
		const seqs = new Set(chat.messages.map((e) => e.message.seq));
		assert.isFalse(seqs.has(2), 'the oldest dropped');
		assert.isTrue(seqs.has(3));
		assert.isTrue(seqs.has(CORD_CHAT_HELD_PUSHES_MAX + 2), 'the newest kept');
	});

	test('with nothing earlier to load, a push for any message held merges', async () => {
		const { chat } = await open([message(2), message(1)]);
		push(chat, edited(message(1)));
		assert.strictEqual(entry_of(chat, 1).body, 'm1 again');
	});

	test('the divider skips a deleted message, as the server counts unread', () => {
		const as_entry = (m: CordChatMessageJson): CordChatMessageEntry => ({
			kind: 'message',
			key: m.id,
			message: m,
			body: m.body,
			status: 'sent',
			error: null,
			own: false
		});
		const log = to_cord_chat_log(
			[as_entry(message(1)), as_entry(deleted(message(2))), as_entry(message(3))],
			[],
			Infinity,
			{ after: 1, through: 3 }
		);
		assert.deepEqual(
			log.map((e) => (e.kind === 'message' ? e.message?.seq : e.kind)),
			[1, 2, 'divider', 3]
		);
	});
});

describe('CordChatState editing', () => {
	test('only your own sent message that stands opens for editing', async () => {
		const { chat } = await open([deleted(message(3, ME)), message(2, ME), message(1)]);
		assert.isFalse(chat.start_edit(entry_of(chat, 1).key), "someone else's");
		assert.isFalse(chat.start_edit(entry_of(chat, 3).key), 'deleted');
		assert.isFalse(chat.start_edit('local:1'), 'not one');
		assert.isNull(chat.editing);
		assert.isTrue(chat.start_edit(entry_of(chat, 2).key));
		assert.strictEqual(chat.editing, entry_of(chat, 2).key);
		chat.cancel_edit();
		assert.isNull(chat.editing);
	});

	test('a save is not optimistic: the message keeps its text until the answer, then takes its row', async () => {
		const { chat, updates } = await open([message(1, ME)]);
		chat.start_edit(entry_of(chat, 1).key);
		const sent = chat.save_edit('  m1, better  ');
		assert.ok(sent.ok);
		assert.deepEqual(updates[0]!.input, {
			cord_id: PORCH,
			space_id: HEARTH,
			message_id: message(1).id,
			body: 'm1, better'
		});
		assert.strictEqual(entry_of(chat, 1).body, 'm1', 'unchanged while on its way');
		assert.isTrue(chat.message_update.loading(message(1).id));
		assert.isNotNull(chat.editing, 'still open');
		updates[0]!.answer(edited(message(1, ME), 'm1, better'));
		assert.deepEqual(await sent.settled, { ok: true });
		assert.strictEqual(entry_of(chat, 1).body, 'm1, better');
		assert.isNotNull(entry_of(chat, 1).message.edited_at);
		assert.isNull(chat.editing, 'closed once saved');
	});

	test('a refused save stays open with the words for why', async () => {
		const { chat, updates } = await open([message(1, ME)]);
		chat.start_edit(entry_of(chat, 1).key);
		const sent = chat.save_edit('new words');
		assert.ok(sent.ok);
		updates[0]!.fail(rpc_error(ERROR_CORD_CHAT_MESSAGE_NOT_FOUND));
		const settled = await sent.settled;
		assert.ok(!settled.ok);
		assert.strictEqual(settled.status, 'failed');
		assert.strictEqual(settled.message, "That message isn't here anymore.");
		assert.isNotNull(chat.editing);
		assert.strictEqual(entry_of(chat, 1).body, 'm1');
	});

	test('a save the connection lost on its way is unknown, and safe to save again', async () => {
		const { chat, updates } = await open([message(1, ME)]);
		chat.start_edit(entry_of(chat, 1).key);
		const sent = chat.save_edit('new words');
		assert.ok(sent.ok);
		updates[0]!.fail(rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable));
		const settled = await sent.settled;
		assert.ok(!settled.ok);
		assert.deepEqual(
			[settled.status, settled.message],
			['unknown', CORD_CHAT_EDIT_UNKNOWN_MESSAGE]
		);
	});

	test('a blank save, one over the cap, and one for no open edit are refused, sending nothing', async () => {
		const { chat, updates } = await open([message(1, ME)]);
		assert.deepEqual(chat.save_edit('words'), { ok: false, message: CORD_CHAT_EDIT_GONE_MESSAGE });
		chat.start_edit(entry_of(chat, 1).key);
		assert.deepEqual(chat.save_edit(' \n '), { ok: false, message: CORD_CHAT_EDIT_EMPTY_MESSAGE });
		assert.deepEqual(chat.save_edit('x'.repeat(CORD_CHAT_MESSAGE_MAX + 1)), {
			ok: false,
			message: CORD_CHAT_EDIT_TOO_LONG_MESSAGE
		});
		assert.strictEqual(updates.length, 0);
		assert.isNotNull(chat.editing);
	});

	test('an unchanged save just closes the edit', async () => {
		const { chat, updates } = await open([message(1, ME)]);
		chat.start_edit(entry_of(chat, 1).key);
		const sent = chat.save_edit(' m1 ');
		assert.ok(sent.ok);
		assert.deepEqual(await sent.settled, { ok: true });
		assert.isNull(chat.editing);
		assert.strictEqual(updates.length, 0);
	});

	test('an edit open on a message deleted meanwhile closes', async () => {
		const { chat } = await open([message(1, ME)]);
		chat.start_edit(entry_of(chat, 1).key);
		push(chat, edited(message(1, ME)));
		assert.isNotNull(chat.editing, 'an edit from elsewhere leaves it open');
		push(chat, deleted(edited(message(1, ME))));
		assert.isNull(chat.editing);
	});

	test("a save answered after the edit closed doesn't close another opened since", async () => {
		const { chat, updates } = await open([message(2, ME), message(1, ME)]);
		chat.start_edit(entry_of(chat, 1).key);
		const sent = chat.save_edit('one');
		assert.ok(sent.ok);
		chat.start_edit(entry_of(chat, 2).key);
		updates[0]!.answer(edited(message(1, ME), 'one'));
		await sent.settled;
		assert.strictEqual(entry_of(chat, 1).body, 'one');
		assert.strictEqual(chat.editing, entry_of(chat, 2).key);
	});
});

describe('CordChatState deleting', () => {
	test("a delete merges the tombstone it's answered with", async () => {
		const { chat, deletes } = await open([message(1)]);
		const done = chat.delete_message(entry_of(chat, 1).key);
		assert.deepEqual(deletes[0]!.input, {
			cord_id: PORCH,
			space_id: HEARTH,
			message_id: message(1).id
		});
		assert.isTrue(chat.message_delete.loading(message(1).id));
		assert.strictEqual(entry_of(chat, 1).body, 'm1', 'not optimistic');
		deletes[0]!.answer(deleted(message(1), false));
		assert.isTrue(await done);
		assert.deepEqual(
			[entry_of(chat, 1).body, entry_of(chat, 1).message.deleted_by_author],
			['', false]
		);
	});

	test('a refused delete keeps the message, its failure on the slot', async () => {
		const { chat, deletes } = await open([message(1)]);
		const done = chat.delete_message(entry_of(chat, 1).key);
		deletes[0]!.fail(rpc_error(ERROR_CORD_CHAT_MESSAGE_FORBIDDEN));
		assert.isFalse(await done);
		assert.strictEqual(entry_of(chat, 1).body, 'm1');
		assert.strictEqual(
			cord_error_text(chat.message_delete.error(message(1).id)),
			"That message isn't yours to change."
		);
	});

	test("a refused delete's failure goes once the message changes", async () => {
		const { chat, deletes } = await open([message(1)]);
		const done = chat.delete_message(entry_of(chat, 1).key);
		deletes[0]!.fail(rpc_error(ERROR_CORD_CHAT_MESSAGE_FORBIDDEN));
		await done;
		push(chat, message(1));
		assert.isTrue(chat.message_delete.failed(message(1).id), 'the same copy changes nothing');
		push(chat, edited(message(1)));
		assert.isFalse(chat.message_delete.has(message(1).id));
	});

	test('a deleted message, a missing one, and one not sent ask nothing', async () => {
		const { chat, deletes } = await open([deleted(message(1))]);
		assert.isFalse(await chat.delete_message(entry_of(chat, 1).key));
		assert.isFalse(await chat.delete_message('local:1'));
		assert.strictEqual(deletes.length, 0);
	});

	test('moving to another space forgets the edits and deletes', async () => {
		const { chat, deletes } = await open([message(1, ME)]);
		chat.start_edit(entry_of(chat, 1).key);
		void chat.delete_message(entry_of(chat, 1).key);
		chat.reset();
		assert.isNull(chat.editing);
		assert.isFalse(chat.message_delete.has(message(1).id));
		deletes[0]!.answer(deleted(message(1, ME)));
		await settle();
		assert.strictEqual(chat.messages.length, 0);
	});
});
