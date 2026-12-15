import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	CORD_CHAT_MESSAGE_LIST_LIMIT_MAX,
	CORD_CHAT_MESSAGE_MAX,
	ERROR_CORD_CHAT_MESSAGE_FORBIDDEN,
	ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordChatMessageJson,
	type CordChatMessageListOutput,
	type CordChatSentOutput,
	type CordHoldJson
} from '#lib/cord_action_specs.ts';
import { CORD_CATCH_UP_RETRY_DELAY } from '#lib/ui/cord_catch_up.svelte.ts';
import {
	CORD_CHAT_GAP_GRACE,
	CORD_CHAT_HELD_PUSHES_MAX,
	CordChatState,
	to_cord_chat_log,
	type CordChatMessageEntry
} from '#lib/ui/cord_chat_state.svelte.ts';
import {
	CORD_CHAT_EDIT_EMPTY_MESSAGE,
	CORD_CHAT_EDIT_GONE_MESSAGE,
	CORD_CHAT_EDIT_TOO_LONG_MESSAGE,
	CORD_EDIT_UNKNOWN_MESSAGE,
	CORD_SOCKET_LOST_REASON
} from '#lib/ui/cord_errors.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { create_chat_hold, create_chat_message, to_deleted, to_edited } from './cord_fixtures.ts';
import { FakeTimers } from './fake_timers.ts';
import { cord_error_text } from './cord_error_text.ts';

const PORCH = '11111111-1111-4111-8111-111111111111' as Uuid;
const HEARTH = '22222222-2222-4222-8222-222222222222' as Uuid;
const ADA = '44444444-4444-4444-8444-444444444444' as Uuid;
/** The signed-in actor, whose messages are this tab's own. */
const ME = '66666666-6666-4666-8666-666666666666' as Uuid;

/** A message of `HEARTH` numbered `seq`. */
const message = (seq: number, author_id: Uuid | null = ADA): CordChatMessageJson =>
	create_chat_message(seq, { space_id: HEARTH, author_id });

type Api = ThrowingApi<FrontendActionsApi>;
type ListInput = Parameters<Api['cord_chat_message_list']>[0];
type UpdateInput = Parameters<Api['cord_chat_message_update']>[0];
type DeleteInput = Parameters<Api['cord_chat_message_delete']>[0];

interface Held<I> {
	input: I;
	answer: (message: CordChatMessageJson) => void;
	/** Answers it as waiting for approval (an update's alone). */
	wait?: (hold: CordHoldJson) => void;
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
			new Promise<CordChatSentOutput>((resolve, reject) => {
				updates.push({
					input,
					answer: (m) => resolve({ outcome: 'written', message: m }),
					wait: (hold) => resolve({ outcome: 'waiting', hold }),
					fail: reject
				});
			}),
		cord_chat_message_delete: (input: DeleteInput) =>
			new Promise<{ message: CordChatMessageJson }>((resolve, reject) => {
				deletes.push({ input, answer: (m) => resolve({ message: m }), fail: reject });
			})
	});
	return { api, lists, updates, deletes };
};

/** The space every state here is for. */
const IDS = { cord_id: PORCH, space_id: HEARTH };

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Open `HEARTH` with its newest page `page`, its cord subscribed as of
 * `since` before the page was asked for (`null`: not subscribed).
 */
const open = async (
	page: Array<CordChatMessageJson>,
	has_more = false,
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
		push(chat, to_edited(message(2), 'better'));
		assert.strictEqual(entry_of(chat, 2).body, 'better');
		assert.strictEqual(entry_of(chat, 2).key, key);
		push(chat, to_deleted(to_edited(message(2), 'better')));
		assert.strictEqual(entry_of(chat, 2).body, '');
		assert.isNotNull(entry_of(chat, 2).message.deleted_at);
	});

	test('a lower revision never replaces the copy held, so a late page never brings text back', async () => {
		const { chat, lists } = await open([message(2), message(1)], true);
		push(chat, to_deleted(message(2)));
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
		const refetched = chat.fetch();
		lists[1]!.answer({ messages: [message(2), message(1)], has_more: false });
		await refetched;
		assert.isNull(entry_of(chat, 2).message.author_id);
		push(chat, to_edited({ ...message(2), author_id: null }));
		assert.strictEqual(entry_of(chat, 2).body, 'm2 again', 'a higher revision still replaces it');
	});

	test('a push older than the earliest loaded is dropped while earlier ones are still to load', async () => {
		const { chat } = await open([message(6), message(5)], true);
		push(chat, to_deleted(message(3)));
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
		push(chat, to_edited(message(5)));
		assert.strictEqual(entry_of(chat, 5).body, 'm5 again');
	});

	test("a push for an old message during the first page's load opens no gap", async () => {
		const held = create_held_api();
		const chat = new CordChatState({
			api: held.api,
			...IDS,
			timers: new FakeTimers(),
			get_self_actor_id: () => ME
		});
		chat.set_subscribed(1);
		const fetched = chat.fetch();
		push(chat, to_deleted(message(3)));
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
		push(chat, to_deleted(message(4)));
		push(chat, to_edited(message(6)));
		assert.strictEqual(entry_of(chat, 6).body, 'm6 again', 'one in the window merges at once');
		lists[1]!.answer({ messages: [message(4), message(3)], has_more: false });
		await earlier;
		assert.strictEqual(entry_of(chat, 4).body, '');
		assert.isNotNull(entry_of(chat, 4).message.deleted_at);
	});

	test('a push that waited on an earlier page that failed is dropped below the window', async () => {
		const { chat, lists } = await open([message(6), message(5)], true);
		const earlier = chat.load_earlier();
		push(chat, to_deleted(message(2)));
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
			...IDS,
			timers: new FakeTimers(),
			get_self_actor_id: () => ME,
			mark_read: () => {}
		});
		const fetched = chat.fetch();
		held.lists[0]!.answer({ messages: [message(6), message(5)], has_more: true });
		await fetched;
		chat.set_read_seq(2);
		assert.strictEqual(held.lists.length, 2, 'reading back to the marker');
		// the page was read before the delete committed, and answers after its push
		push(chat, to_deleted(message(4)));
		held.lists[1]!.answer({ messages: [message(4), message(3), message(2)], has_more: true });
		await settle();
		assert.strictEqual(chat.opened_at, 'divider');
		assert.strictEqual(entry_of(chat, 4).body, '');
		assert.isNotNull(entry_of(chat, 4).message.deleted_at);
	});

	test('past the bound, the oldest held push is dropped', async () => {
		const held = create_held_api();
		const chat = new CordChatState({
			api: held.api,
			...IDS,
			timers: new FakeTimers(),
			get_self_actor_id: () => ME
		});
		const fetched = chat.fetch();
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
		push(chat, to_edited(message(1)));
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
			[as_entry(message(1)), as_entry(to_deleted(message(2))), as_entry(message(3))],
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
		const { chat } = await open([to_deleted(message(3, ME)), message(2, ME), message(1)]);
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
		updates[0]!.answer(to_edited(message(1, ME), 'm1, better'));
		assert.deepEqual(await sent.settled, { ok: true });
		assert.strictEqual(entry_of(chat, 1).body, 'm1, better');
		assert.isNotNull(entry_of(chat, 1).message.edited_at);
		assert.isNull(chat.editing, 'closed once saved');
	});

	test('a save that waits for approval closes, the message as it stands, its hold handed over', async () => {
		const { chat, updates, held_holds } = await open([message(1, ME)]);
		chat.start_edit(entry_of(chat, 1).key);
		const sent = chat.save_edit('new words');
		assert.ok(sent.ok);
		const hold = create_chat_hold(1, {
			space_id: HEARTH,
			author_id: ME,
			act: 'edit',
			nonce: null,
			edits_id: message(1).id,
			body: 'new words'
		});
		updates[0]!.wait!(hold);
		assert.deepEqual(await sent.settled, { ok: true });
		assert.isNull(chat.editing);
		assert.strictEqual(entry_of(chat, 1).body, 'm1');
		assert.deepEqual(held_holds, [hold]);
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
		assert.deepEqual([settled.status, settled.message], ['unknown', CORD_EDIT_UNKNOWN_MESSAGE]);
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
		push(chat, to_edited(message(1, ME)));
		assert.isNotNull(chat.editing, 'an edit from elsewhere leaves it open');
		push(chat, to_deleted(to_edited(message(1, ME))));
		assert.isNull(chat.editing);
	});

	test("a save answered after the edit closed doesn't close another opened since", async () => {
		const { chat, updates } = await open([message(2, ME), message(1, ME)]);
		chat.start_edit(entry_of(chat, 1).key);
		const sent = chat.save_edit('one');
		assert.ok(sent.ok);
		chat.start_edit(entry_of(chat, 2).key);
		updates[0]!.answer(to_edited(message(1, ME), 'one'));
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
		deletes[0]!.answer(to_deleted(message(1), false));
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
		push(chat, to_edited(message(1)));
		assert.isFalse(chat.message_delete.has(message(1).id));
	});

	test('a deleted message, a missing one, and one not sent ask nothing', async () => {
		const { chat, deletes } = await open([to_deleted(message(1))]);
		assert.isFalse(await chat.delete_message(entry_of(chat, 1).key));
		assert.isFalse(await chat.delete_message('local:1'));
		assert.strictEqual(deletes.length, 0);
	});

	test('an edit and a delete answered after the page closed change nothing', async () => {
		const { chat, updates, deletes } = await open([message(2, ME), message(1, ME)]);
		const first = entry_of(chat, 1);
		chat.start_edit(first.key);
		const saved = chat.save_edit('better');
		const removed = chat.delete_message(entry_of(chat, 2).key);
		const { messages } = chat;
		chat.dispose();
		updates[0]!.answer(to_edited(message(1, ME), 'better'));
		deletes[0]!.answer(to_deleted(message(2, ME)));
		assert.isFalse(saved.ok && (await saved.settled).ok);
		assert.isFalse(await removed);
		assert.strictEqual(chat.messages, messages);
	});

	test('an edit and a delete whose answers land as the page closes change nothing', async () => {
		// the page can close between an answer and what it would change
		for (let turns = 0; turns < 6; turns++) {
			const { chat, updates, deletes } = await open([message(2, ME), message(1, ME)]);
			chat.start_edit(entry_of(chat, 1).key);
			chat.save_edit('better');
			void chat.delete_message(entry_of(chat, 2).key);
			updates[0]!.answer(to_edited(message(1, ME), 'better'));
			deletes[0]!.answer(to_deleted(message(2, ME)));
			for (let i = 0; i < turns; i++) await Promise.resolve();
			chat.dispose();
			const { messages } = chat;
			await settle();
			assert.strictEqual(chat.messages, messages, `closed ${turns} turns after the answers`);
		}
	});
});

describe('CordChatState after a reconnect', () => {
	/** The connection drops, and the cord is subscribed again as of `since`. */
	const reconnect = (chat: CordChatState, since: number): void => {
		chat.set_subscribed(null);
		chat.set_subscribed(since);
	};

	const bodies = (chat: CordChatState): Array<string> => chat.messages.map((e) => e.body);

	const down = () => rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable);

	test('an edit, a delete, and a reaction made while the socket was down reach the messages loaded', async () => {
		const { chat, lists } = await open(
			[message(13), message(12), message(11), message(10)],
			true,
			1
		);
		const keys = chat.messages.map((e) => e.key);
		reconnect(chat, 2);
		assert.deepEqual(lists[1]!.input, {
			cord_id: PORCH,
			space_id: HEARTH,
			after_seq: 9,
			limit: CORD_CHAT_MESSAGE_LIST_LIMIT_MAX
		});
		const reactions = [{ emoji: '👍' as const, actor_ids: [ADA] }];
		lists[1]!.answer({
			messages: [
				to_edited(message(10)),
				to_deleted(message(11)),
				{ ...message(12), reaction_revision: 1, reactions },
				message(13),
				message(14)
			],
			has_more: false
		});
		await settle();
		assert.deepEqual(bodies(chat), ['m10 again', '', 'm12', 'm13', 'm14']);
		assert.isNotNull(entry_of(chat, 11).message.deleted_at);
		assert.deepEqual(entry_of(chat, 12).message.reactions, reactions);
		assert.deepEqual(
			chat.messages.slice(0, 4).map((e) => e.key),
			keys,
			'each where it was, under its key'
		);
		assert.isTrue(chat.has_earlier, 'what lies before the window is as it was');
		assert.strictEqual(lists.length, 2);
	});

	test('an edit open on a message found deleted closes', async () => {
		const { chat, lists } = await open([message(2, ME), message(1)], false, 1);
		assert.isTrue(chat.start_edit(entry_of(chat, 2).key));
		reconnect(chat, 2);
		lists[1]!.answer({ messages: [message(1), to_deleted(message(2, ME))], has_more: false });
		await settle();
		assert.isNull(chat.editing);
	});

	test('the window is read a page at a time through to the newest, whatever its messages hold', async () => {
		const { chat, lists } = await open([message(4), message(3), message(2), message(1)], false, 1);
		reconnect(chat, 2);
		lists[1]!.answer({ messages: [message(1), message(2)], has_more: true });
		await settle();
		assert.strictEqual(lists.length, 3, 'a page that changed nothing is not the last');
		assert.strictEqual(lists[2]!.input.after_seq, 2);
		// pushed while the page that predates it is on its way
		push(chat, to_deleted(message(3)));
		lists[2]!.answer({ messages: [message(3), message(4), message(5)], has_more: true });
		await settle();
		assert.strictEqual(lists[3]!.input.after_seq, 5);
		lists[3]!.answer({ messages: [], has_more: true });
		await settle();
		assert.strictEqual(lists.length, 4, 'an empty page ends it');
		assert.deepEqual(bodies(chat), ['m1', 'm2', '', 'm4', 'm5']);
	});

	test('a retry goes on from the page that failed; a newer subscription starts over', async () => {
		const { chat, lists, timers } = await open(
			[message(4), message(3), message(2), message(1)],
			false,
			1
		);
		reconnect(chat, 2);
		lists[1]!.answer({ messages: [message(1), message(2)], has_more: true });
		await settle();
		lists[2]!.fail(down());
		await settle();
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(lists[3]!.input.after_seq, 2);
		lists[3]!.fail(down());
		await settle();
		reconnect(chat, 3);
		assert.strictEqual(lists[4]!.input.after_seq, 0, 'the first page may have changed since');
	});

	test('a failed catch-up says so until one succeeds', async () => {
		const { chat, lists, timers } = await open([message(1)], false, 1);
		assert.isNull(chat.catching_up.error);
		reconnect(chat, 2);
		lists[1]!.fail(down());
		await settle();
		assert.ok(chat.catching_up.error);
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.ok(chat.catching_up.error, 'still said while it’s tried again');
		lists[2]!.answer({ messages: [message(1)], has_more: false });
		await settle();
		assert.isNull(chat.catching_up.error);
	});

	test('a gap is filled from the edge, the window not read again', async () => {
		const { chat, lists, timers } = await open([message(2), message(1)], false, 1);
		push(chat, message(4));
		timers.advance(CORD_CHAT_GAP_GRACE);
		assert.strictEqual(lists[1]!.input.after_seq, 2);
		lists[1]!.answer({ messages: [message(3), message(4)], has_more: false });
		await settle();
		reconnect(chat, 2);
		lists[2]!.answer({
			messages: [message(1), message(2), message(3), message(4)],
			has_more: false
		});
		await settle();
		push(chat, message(6));
		timers.advance(CORD_CHAT_GAP_GRACE);
		assert.strictEqual(lists[3]!.input.after_seq, 4, 'nor once it has been');
	});

	test('a push while a failed read waits out its backoff reads nothing', async () => {
		const { chat, lists, timers } = await open([message(1)], false, 1);
		reconnect(chat, 2);
		lists[1]!.fail(down());
		await settle();
		push(chat, message(3));
		timers.advance(CORD_CHAT_GAP_GRACE);
		assert.strictEqual(lists.length, 2);
		assert.isFalse(chat.gaps_held, 'the gap shows meanwhile');
		timers.advance(CORD_CATCH_UP_RETRY_DELAY - CORD_CHAT_GAP_GRACE);
		assert.strictEqual(lists.length, 3);
		lists[2]!.answer({ messages: [message(1), message(2), message(3)], has_more: false });
		await settle();
		assert.deepEqual(bodies(chat), ['m1', 'm2', 'm3']);
		assert.strictEqual(timers.pending_count, 0);
	});

	test('an earlier page on its way as the cord is subscribed again is read again', async () => {
		const { chat, lists } = await open([message(4), message(3)], true, 1);
		const loading = chat.load_earlier();
		reconnect(chat, 2);
		assert.strictEqual(lists[2]!.input.after_seq, 2, 'the window without it');
		// read before a delete no push brought
		lists[1]!.answer({ messages: [message(2), message(1)], has_more: false });
		await settle();
		assert.strictEqual(lists[3]!.input.before_seq, 3);
		lists[3]!.answer({ messages: [message(2), to_deleted(message(1))], has_more: false });
		await loading;
		assert.deepEqual(bodies(chat), ['', 'm2', 'm3', 'm4']);
		assert.isFalse(chat.has_earlier);
	});

	test('the newest page loaded again covers only itself, not the window', async () => {
		const { chat, lists } = await open([message(4), message(3)], true, 1);
		const loading = chat.load_earlier();
		lists[1]!.answer({ messages: [message(2), message(1)], has_more: false });
		await loading;
		chat.set_subscribed(null);
		const again = chat.fetch();
		lists[2]!.fail(down());
		await again;
		chat.set_subscribed(2);
		lists[3]!.fail(down());
		await settle();
		const refetch = chat.fetch();
		lists[4]!.answer({ messages: [message(4), message(3)], has_more: true });
		await refetch;
		assert.strictEqual(lists[5]?.input.after_seq, 0);
	});

	test('a space found gone partway through the window has it read again from its start', async () => {
		const { chat, lists } = await open([message(3), message(2), message(1)], false, 1);
		reconnect(chat, 2);
		lists[1]!.answer({ messages: [message(1), message(2)], has_more: true });
		await settle();
		lists[2]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await settle();
		chat.resume();
		assert.strictEqual(lists[3]!.input.after_seq, 0, 'not from the page refused');
	});

	test('an earlier page answered as the socket drops is kept, not asked for again', async () => {
		const { chat, lists } = await open([message(4), message(3)], true, 1);
		const loading = chat.load_earlier();
		chat.set_subscribed(null);
		lists[1]!.answer({ messages: [message(2), message(1)], has_more: false });
		await loading;
		assert.strictEqual(lists.length, 2);
		chat.set_subscribed(2);
		assert.strictEqual(lists[2]!.input.after_seq, 0, 'the window read again holds it');
	});

	test('a space found gone, then still shown, has its window read again', async () => {
		const { chat, lists, timers } = await open([message(2), message(1)], false, 1);
		push(chat, message(4));
		timers.advance(CORD_CHAT_GAP_GRACE);
		lists[1]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await settle();
		chat.resume();
		assert.strictEqual(
			lists[2]!.input.after_seq,
			0,
			'nothing written while it was closed was pushed here'
		);
	});
});
