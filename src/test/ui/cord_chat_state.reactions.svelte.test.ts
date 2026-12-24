import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
	type CordChatMessageJson,
	type CordReactionEmoji,
	type CordChatReactionJson,
	type CordChatReactionOutput
} from '#lib/cord_action_specs.ts';
import {
	CORD_CHAT_HELD_PUSHES_MAX,
	CordChatState,
	to_cord_chat_reaction_key
} from '#lib/ui/cord_chat_state.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import {
	ADA,
	entry_of,
	HEARTH,
	IDS,
	ME,
	message,
	open_chat,
	PORCH,
	push
} from './cord_chat_state_test_helpers.ts';
import { to_deleted, to_edited, to_row_id } from './cord_fixtures.ts';
import { FakeTimers } from './fake_timers.ts';
import { hold_calls } from './held_calls_test_helpers.ts';

const STOOP = '33333333-3333-4333-8333-333333333333' as Uuid;
const BEA = '55555555-5555-4555-8555-555555555555' as Uuid;

const THUMBS: CordReactionEmoji = '\u{1F44D}';
const HEART: CordReactionEmoji = '\u{2764}\u{FE0F}';

/** The id of `HEARTH`'s message numbered `seq`. */
const id_of = (seq: number): Uuid => to_row_id(seq, HEARTH);

/** `m` with `reactions` at `reaction_revision`. */
const reacted = (
	m: CordChatMessageJson,
	reaction_revision: number,
	reactions: Array<CordChatReactionJson>
): CordChatMessageJson => ({ ...m, reaction_revision, reactions });

/** A snapshot of `seq`'s reactions at `reaction_revision`. */
const snapshot = (
	seq: number,
	reaction_revision: number,
	reactions: Array<CordChatReactionJson>
): CordChatReactionOutput => ({ message_id: id_of(seq), seq, reaction_revision, reactions });

type Api = ThrowingApi<FrontendActionsApi>;

/** A chat API whose answers the test gives by hand, in call order. */
const create_held_api = () => {
	const finds = hold_calls(['cord_chat_message_find']);
	const reactions = hold_calls(['cord_chat_reaction_add', 'cord_chat_reaction_remove']);
	const api = create_stub_api<Api>({
		...finds.methods,
		...reactions.methods,
		// a send stays on its way
		cord_chat_message_create: () => new Promise(() => {})
	});
	return { api, finds: finds.calls, reactions: reactions.calls };
};

const create_chat = (api: Api) =>
	new CordChatState({ api, ...IDS, timers: new FakeTimers(), get_self_actor_id: () => ME });

const open = (page: Array<CordChatMessageJson>, has_more = false) =>
	open_chat(create_held_api(), page, has_more);

const push_reactions = (chat: CordChatState, s: CordChatReactionOutput): void =>
	chat.receive_reactions({ cord_id: PORCH, space_id: HEARTH, ...s });

const ONE = [{ emoji: THUMBS, actor_ids: [ADA] }];
const TWO = [{ emoji: THUMBS, actor_ids: [ADA, BEA] }];
const THREE = [
	{ emoji: THUMBS, actor_ids: [ADA, BEA] },
	{ emoji: HEART, actor_ids: [ME] }
];

describe('CordChatState reactions merge', () => {
	test('the higher reaction_revision wins in every arrival order', async () => {
		const snapshots = [snapshot(1, 1, ONE), snapshot(1, 2, TWO), snapshot(1, 3, THREE)];
		const orders = [
			[0, 1, 2],
			[0, 2, 1],
			[1, 0, 2],
			[1, 2, 0],
			[2, 0, 1],
			[2, 1, 0]
		];
		for (const order of orders) {
			const { chat } = await open([message(1)]);
			for (const i of order) push_reactions(chat, snapshots[i]!);
			const { message: m } = entry_of(chat, 1);
			assert.strictEqual(m.reaction_revision, 3, `order ${order.join()}`);
			assert.deepEqual(m.reactions, THREE, `order ${order.join()}`);
		}
	});

	test('an equal reaction_revision keeps the reactions held', async () => {
		const { chat } = await open([reacted(message(1), 2, TWO)]);
		const before = entry_of(chat, 1).message;
		push_reactions(chat, snapshot(1, 2, ONE));
		assert.strictEqual(entry_of(chat, 1).message, before, 'nothing replaced');
	});

	test('a late edit push keeps the newer reactions held, and takes its body', async () => {
		const { chat } = await open([message(1)]);
		const key = entry_of(chat, 1).key;
		push_reactions(chat, snapshot(1, 2, TWO));
		// the edit was published before the reactions changed, and came after
		push(chat, to_edited(message(1)));
		const entry = entry_of(chat, 1);
		assert.strictEqual(entry.key, key);
		assert.strictEqual(entry.body, 'm1 again');
		assert.strictEqual(entry.message.revision, 1);
		assert.strictEqual(entry.message.reaction_revision, 2);
		assert.deepEqual(entry.message.reactions, TWO);
	});

	test('a copy with an older body and newer reactions brings only the reactions', async () => {
		const { chat } = await open([message(2), message(1)]);
		push(chat, to_edited(message(2)));
		// copied before the edit committed, after a reaction did
		push(chat, reacted(message(2), 1, ONE));
		const entry = entry_of(chat, 2);
		assert.strictEqual(entry.body, 'm2 again', 'the body stays the edit');
		assert.deepEqual(entry.message.reactions, ONE, 'the reactions are the newer');
	});

	test('a deleted message shows no reactions, whatever a copy carries', async () => {
		const { chat } = await open([reacted(message(1), 2, TWO)]);
		// a delete that dropped no rows keeps the reaction_revision, so a stale snapshot ties it
		push(chat, { ...to_deleted(message(1)), reaction_revision: 2, reactions: TWO });
		assert.deepEqual(entry_of(chat, 1).message.reactions, []);
		push_reactions(chat, snapshot(1, 5, THREE));
		assert.deepEqual(entry_of(chat, 1).message.reactions, [], 'a push for a tombstone drops');
	});

	test('a tombstone loaded in a page shows none', async () => {
		const { chat } = await open([reacted(to_deleted(message(1)), 3, ONE)]);
		assert.deepEqual(entry_of(chat, 1).message.reactions, []);
	});

	test('a reaction push for another message at the same seq is ignored', async () => {
		const { chat } = await open([message(1)]);
		push_reactions(chat, { ...snapshot(1, 4, ONE), message_id: id_of(9) });
		assert.deepEqual(entry_of(chat, 1).message.reactions, []);
	});

	test('a reaction push for another space or cord is dropped', async () => {
		const { chat } = await open([message(1)]);
		chat.receive_reactions({ cord_id: PORCH, space_id: STOOP, ...snapshot(1, 4, ONE) });
		chat.receive_reactions({ cord_id: STOOP, space_id: HEARTH, ...snapshot(1, 4, ONE) });
		assert.deepEqual(entry_of(chat, 1).message.reactions, []);
	});

	test('pending messages take no reactions', async () => {
		const { chat } = await open([message(1)]);
		const sent = chat.send('hello');
		assert.ok(sent.ok);
		assert.strictEqual(chat.unsent.length, 1);
		assert.isFalse(await chat.react(chat.unsent[0]!.key, THUMBS), 'nothing asked');
	});
});

describe('CordChatState reaction holds', () => {
	test('a reaction push during the first page’s load waits for it, then merges', async () => {
		const held = create_held_api();
		const chat = create_chat(held.api);
		const fetched = chat.fetch();
		push_reactions(chat, snapshot(5, 3, TWO));
		// the page was read before the reaction committed
		held.finds[0]!.answer({ messages: [reacted(message(5), 2, ONE)], has_more: false });
		await fetched;
		assert.deepEqual(entry_of(chat, 5).message.reactions, TWO);
	});

	test('a reaction push for an old message during the first page’s load is dropped below the window', async () => {
		const held = create_held_api();
		const chat = create_chat(held.api);
		const fetched = chat.fetch();
		push_reactions(chat, snapshot(3, 3, TWO));
		held.finds[0]!.answer({ messages: [message(6), message(5)], has_more: true });
		await fetched;
		const earlier = chat.load_earlier();
		held.finds[1]!.answer({ messages: [message(4), message(3)], has_more: false });
		await earlier;
		assert.deepEqual(entry_of(chat, 3).message.reactions, [], 'the page brings its own copy');
	});

	test('a reaction push below the window while earlier ones are to load is dropped', async () => {
		const { chat, finds } = await open([message(6), message(5)], true);
		push_reactions(chat, snapshot(3, 3, TWO));
		const earlier = chat.load_earlier();
		finds[1]!.answer({ messages: [message(4), message(3)], has_more: false });
		await earlier;
		assert.deepEqual(entry_of(chat, 3).message.reactions, []);
	});

	test('a reaction push waits for an earlier page on its way, then outlasts its older copy', async () => {
		const { chat, finds } = await open([message(6), message(5)], true);
		const earlier = chat.load_earlier();
		push_reactions(chat, snapshot(4, 2, TWO));
		finds[1]!.answer({ messages: [reacted(message(4), 1, ONE), message(3)], has_more: false });
		await earlier;
		assert.deepEqual(entry_of(chat, 4).message.reactions, TWO);
	});

	test('a reaction push that came before its message is kept until the message arrives', async () => {
		const { chat } = await open([message(1)]);
		push_reactions(chat, snapshot(2, 1, ONE));
		push(chat, message(2));
		assert.deepEqual(entry_of(chat, 2).message.reactions, ONE);
		assert.strictEqual(entry_of(chat, 2).message.reaction_revision, 1);
	});

	test('a kept reaction push older than the message’s copy gives way to it', async () => {
		const { chat } = await open([message(1)]);
		push_reactions(chat, snapshot(2, 1, ONE));
		push(chat, reacted(message(2), 2, TWO));
		assert.deepEqual(entry_of(chat, 2).message.reactions, TWO);
	});

	test('of reaction pushes kept for a message still to come, the highest is kept', async () => {
		const { chat } = await open([message(1)]);
		push_reactions(chat, snapshot(2, 2, TWO));
		push_reactions(chat, snapshot(2, 1, ONE));
		push(chat, message(2));
		assert.strictEqual(entry_of(chat, 2).message.reaction_revision, 2);
		assert.deepEqual(entry_of(chat, 2).message.reactions, TWO);
	});

	test('past the bound, the oldest kept reaction push for a message still to come is dropped', async () => {
		const { chat } = await open([message(1)]);
		const last = CORD_CHAT_HELD_PUSHES_MAX + 2;
		for (let seq = 2; seq <= last; seq++) push_reactions(chat, snapshot(seq, 1, ONE));
		push(chat, message(2));
		push(chat, message(3));
		push(chat, message(last));
		assert.deepEqual(entry_of(chat, 2).message.reactions, [], 'the oldest dropped');
		assert.deepEqual(entry_of(chat, 3).message.reactions, ONE);
		assert.deepEqual(entry_of(chat, last).message.reactions, ONE, 'the newest kept');
	});

	test('past the bound, the oldest held reaction push is dropped', async () => {
		const held = create_held_api();
		const chat = create_chat(held.api);
		const fetched = chat.fetch();
		push_reactions(chat, snapshot(1, 1, ONE));
		for (let seq = 2; seq <= CORD_CHAT_HELD_PUSHES_MAX + 1; seq++) push(chat, message(seq));
		held.finds[0]!.answer({ messages: [message(1)], has_more: false });
		await fetched;
		assert.deepEqual(entry_of(chat, 1).message.reactions, [], 'the oldest dropped');
	});
});

describe('CordChatState react', () => {
	test('adds a reaction you lack, merging the answer; not optimistic', async () => {
		const { chat, reactions } = await open([message(1)]);
		const done = chat.react(entry_of(chat, 1).key, THUMBS);
		assert.strictEqual(reactions.length, 1);
		assert.strictEqual(reactions[0]!.method, 'cord_chat_reaction_add');
		assert.deepEqual(reactions[0]!.input, {
			cord_id: PORCH,
			space_id: HEARTH,
			message_id: id_of(1),
			emoji: THUMBS
		});
		assert.deepEqual(entry_of(chat, 1).message.reactions, [], 'nothing until the answer');
		assert.isTrue(chat.reaction.loading(to_cord_chat_reaction_key(id_of(1), THUMBS)));
		reactions[0]!.answer(snapshot(1, 1, [{ emoji: THUMBS, actor_ids: [ME] }]));
		assert.isTrue(await done);
		assert.deepEqual(entry_of(chat, 1).message.reactions, [{ emoji: THUMBS, actor_ids: [ME] }]);
	});

	test('takes back a reaction you have', async () => {
		const { chat, reactions } = await open([reacted(message(1), 1, THREE)]);
		const done = chat.react(entry_of(chat, 1).key, HEART);
		assert.strictEqual(reactions[0]!.method, 'cord_chat_reaction_remove');
		reactions[0]!.answer(snapshot(1, 2, TWO));
		await done;
		assert.deepEqual(entry_of(chat, 1).message.reactions, TWO);
	});

	test('one on its way for the same emoji asks nothing more; another emoji goes', async () => {
		const { chat, reactions } = await open([message(1)]);
		const key = entry_of(chat, 1).key;
		void chat.react(key, THUMBS);
		assert.isFalse(await chat.react(key, THUMBS));
		void chat.react(key, HEART);
		assert.strictEqual(reactions.length, 2);
	});

	test('an answer older than a push already merged changes nothing', async () => {
		const { chat, reactions } = await open([message(1)]);
		const done = chat.react(entry_of(chat, 1).key, THUMBS);
		push_reactions(chat, snapshot(1, 2, TWO));
		reactions[0]!.answer(snapshot(1, 1, ONE));
		await done;
		assert.deepEqual(entry_of(chat, 1).message.reactions, TWO);
	});

	test('a refusal is on the slot, and goes once the reactions change', async () => {
		const { chat, reactions } = await open([message(1)]);
		const slot_key = to_cord_chat_reaction_key(id_of(1), THUMBS);
		const done = chat.react(entry_of(chat, 1).key, THUMBS);
		reactions[0]!.fail(rpc_error(ERROR_CORD_CHAT_MESSAGE_NOT_FOUND));
		assert.isFalse(await done);
		assert.isTrue(chat.reaction.failed(slot_key));
		push_reactions(chat, snapshot(1, 1, ONE));
		assert.isFalse(chat.reaction.failed(slot_key));
	});

	test("a refusal goes once a message's copy brings newer reactions", async () => {
		const { chat, reactions } = await open([message(1)]);
		const slot_key = to_cord_chat_reaction_key(id_of(1), THUMBS);
		const done = chat.react(entry_of(chat, 1).key, THUMBS);
		reactions[0]!.fail(rpc_error(ERROR_CORD_CHAT_MESSAGE_NOT_FOUND));
		await done;
		assert.isTrue(chat.reaction.failed(slot_key));
		// an edit's push at the same reactions leaves it
		push(chat, to_edited(message(1)));
		assert.isTrue(chat.reaction.failed(slot_key), 'kept while the reactions stand');
		push(chat, reacted(to_edited(message(1)), 1, ONE));
		assert.isFalse(chat.reaction.failed(slot_key));
	});

	test('a deleted message, a missing one, and no signed-in actor ask nothing', async () => {
		const { chat, reactions } = await open([to_deleted(message(1))]);
		assert.isFalse(await chat.react(entry_of(chat, 1).key, THUMBS));
		assert.isFalse(await chat.react('nope', THUMBS));
		const anon = new CordChatState({
			api: create_held_api().api,
			...IDS,
			timers: new FakeTimers()
		});
		assert.isFalse(await anon.react('nope', THUMBS));
		assert.strictEqual(reactions.length, 0);
	});

	test('an answer after the page closed changes nothing', async () => {
		const { chat, reactions } = await open([message(1)]);
		const asked = chat.react(entry_of(chat, 1).key, THUMBS);
		chat.dispose();
		reactions[0]!.answer(snapshot(1, 1, ONE));
		assert.isFalse(await asked);
		assert.deepEqual(entry_of(chat, 1).message.reactions, []);
	});
});
