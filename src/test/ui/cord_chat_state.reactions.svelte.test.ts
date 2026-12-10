import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
	type CordChatMessageJson,
	type CordChatMessageListOutput,
	type CordChatReactionEmoji,
	type CordChatReactionJson,
	type CordChatReactionOutput
} from '#lib/cord_action_specs.ts';
import {
	CORD_CHAT_HELD_PUSHES_MAX,
	CordChatState,
	to_cord_chat_reaction_key,
	type CordChatMessageEntry
} from '#lib/ui/cord_chat_state.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { FakeTimers } from './fake_timers.ts';

const PORCH = '11111111-1111-4111-8111-111111111111' as Uuid;
const HEARTH = '22222222-2222-4222-8222-222222222222' as Uuid;
const STOOP = '33333333-3333-4333-8333-333333333333' as Uuid;
const ADA = '44444444-4444-4444-8444-444444444444' as Uuid;
const BEA = '55555555-5555-4555-8555-555555555555' as Uuid;
/** The signed-in actor. */
const ME = '66666666-6666-4666-8666-666666666666' as Uuid;

const THUMBS: CordChatReactionEmoji = '\u{1F44D}';
const HEART: CordChatReactionEmoji = '\u{2764}\u{FE0F}';

/** The id of the message numbered `seq`. */
const id_of = (seq: number): Uuid =>
	`00000000-0000-4000-8000-${String(seq).padStart(12, '0')}` as Uuid;

/** A message of `HEARTH` numbered `seq`. */
const message = (seq: number, author_id: Uuid | null = ADA): CordChatMessageJson => ({
	id: id_of(seq),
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

/** `m` with `reactions` at `reaction_revision`. */
const reacted = (
	m: CordChatMessageJson,
	reaction_revision: number,
	reactions: Array<CordChatReactionJson>
): CordChatMessageJson => ({ ...m, reaction_revision, reactions });

/** `m` edited, its reactions as they were. */
const edited = (m: CordChatMessageJson): CordChatMessageJson => ({
	...m,
	body: `${m.body} again`,
	edited_at: '2026-01-01T00:00:02Z',
	revision: m.revision + 1
});

/** `m` deleted by its author. */
const deleted = (m: CordChatMessageJson): CordChatMessageJson => ({
	...m,
	body: '',
	deleted_at: '2026-01-01T00:00:03Z',
	deleted_by_author: true,
	revision: m.revision + 1
});

/** A snapshot of `seq`'s reactions at `reaction_revision`. */
const snapshot = (
	seq: number,
	reaction_revision: number,
	reactions: Array<CordChatReactionJson>
): CordChatReactionOutput => ({ message_id: id_of(seq), seq, reaction_revision, reactions });

type Api = ThrowingApi<FrontendActionsApi>;
type ListInput = Parameters<Api['cord_chat_message_list']>[0];
type ReactionInput = Parameters<Api['cord_chat_reaction_add']>[0];

interface HeldReaction {
	method: 'add' | 'remove';
	input: ReactionInput;
	answer: (output: CordChatReactionOutput) => void;
	fail: (error: unknown) => void;
}

/** A chat API whose answers the test gives by hand, in call order. */
const create_held_api = () => {
	const lists: Array<{
		input: ListInput;
		answer: (output: CordChatMessageListOutput) => void;
		fail: (error: unknown) => void;
	}> = [];
	const reactions: Array<HeldReaction> = [];
	const held_reaction =
		(method: 'add' | 'remove') =>
		(input: ReactionInput): Promise<CordChatReactionOutput> =>
			new Promise((resolve, reject) => {
				reactions.push({ method, input, answer: resolve, fail: reject });
			});
	const api = create_stub_api<Api>({
		cord_chat_message_list: (input: ListInput) =>
			new Promise<CordChatMessageListOutput>((resolve, reject) => {
				lists.push({ input, answer: resolve, fail: reject });
			}),
		// a send stays on its way
		cord_chat_message_create: () => new Promise(() => {}),
		cord_chat_reaction_add: held_reaction('add'),
		cord_chat_reaction_remove: held_reaction('remove')
	});
	return { api, lists, reactions };
};

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const create_chat = (api: Api) =>
	new CordChatState({ api, timers: new FakeTimers(), get_self_actor_id: () => ME });

/** Open `HEARTH` with its newest page `page`. */
const open = async (page: Array<CordChatMessageJson>, has_more = false) => {
	const held = create_held_api();
	const chat = create_chat(held.api);
	const fetched = chat.fetch(PORCH, HEARTH);
	held.lists[0]!.answer({ messages: page, has_more });
	await fetched;
	return { ...held, chat };
};

const push = (chat: CordChatState, m: CordChatMessageJson): void =>
	chat.receive({ cord_id: PORCH, space_id: HEARTH, message: m });

const push_reactions = (chat: CordChatState, s: CordChatReactionOutput): void =>
	chat.receive_reactions({ cord_id: PORCH, space_id: HEARTH, ...s });

const entry_of = (chat: CordChatState, seq: number): CordChatMessageEntry => {
	const entry = chat.messages.find((e) => e.message.seq === seq);
	assert.ok(entry, `seq ${seq}`);
	return entry;
};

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
		push(chat, edited(message(1)));
		const entry = entry_of(chat, 1);
		assert.strictEqual(entry.key, key);
		assert.strictEqual(entry.body, 'm1 again');
		assert.strictEqual(entry.message.revision, 1);
		assert.strictEqual(entry.message.reaction_revision, 2);
		assert.deepEqual(entry.message.reactions, TWO);
	});

	test('a copy with an older body and newer reactions brings only the reactions', async () => {
		const { chat } = await open([message(2), message(1)]);
		push(chat, edited(message(2)));
		// copied before the edit committed, after a reaction did
		push(chat, reacted(message(2), 1, ONE));
		const entry = entry_of(chat, 2);
		assert.strictEqual(entry.body, 'm2 again', 'the body stays the edit');
		assert.deepEqual(entry.message.reactions, ONE, 'the reactions are the newer');
	});

	test('a deleted message shows no reactions, whatever a copy carries', async () => {
		const { chat } = await open([reacted(message(1), 2, TWO)]);
		// a delete that dropped no rows keeps the reaction_revision, so a stale snapshot ties it
		push(chat, { ...deleted(message(1)), reaction_revision: 2, reactions: TWO });
		assert.deepEqual(entry_of(chat, 1).message.reactions, []);
		push_reactions(chat, snapshot(1, 5, THREE));
		assert.deepEqual(entry_of(chat, 1).message.reactions, [], 'a push for a tombstone drops');
	});

	test('a tombstone loaded in a page shows none', async () => {
		const { chat } = await open([reacted(deleted(message(1)), 3, ONE)]);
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
		const fetched = chat.fetch(PORCH, HEARTH);
		push_reactions(chat, snapshot(5, 3, TWO));
		// the page was read before the reaction committed
		held.lists[0]!.answer({ messages: [reacted(message(5), 2, ONE)], has_more: false });
		await fetched;
		assert.deepEqual(entry_of(chat, 5).message.reactions, TWO);
	});

	test('a reaction push for an old message during the first page’s load is dropped below the window', async () => {
		const held = create_held_api();
		const chat = create_chat(held.api);
		const fetched = chat.fetch(PORCH, HEARTH);
		push_reactions(chat, snapshot(3, 3, TWO));
		held.lists[0]!.answer({ messages: [message(6), message(5)], has_more: true });
		await fetched;
		const earlier = chat.load_earlier();
		held.lists[1]!.answer({ messages: [message(4), message(3)], has_more: false });
		await earlier;
		assert.deepEqual(entry_of(chat, 3).message.reactions, [], 'the page brings its own copy');
	});

	test('a reaction push below the window while earlier ones are to load is dropped', async () => {
		const { chat, lists } = await open([message(6), message(5)], true);
		push_reactions(chat, snapshot(3, 3, TWO));
		const earlier = chat.load_earlier();
		lists[1]!.answer({ messages: [message(4), message(3)], has_more: false });
		await earlier;
		assert.deepEqual(entry_of(chat, 3).message.reactions, []);
	});

	test('a reaction push waits for an earlier page on its way, then outlasts its older copy', async () => {
		const { chat, lists } = await open([message(6), message(5)], true);
		const earlier = chat.load_earlier();
		push_reactions(chat, snapshot(4, 2, TWO));
		lists[1]!.answer({ messages: [reacted(message(4), 1, ONE), message(3)], has_more: false });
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
		const fetched = chat.fetch(PORCH, HEARTH);
		push_reactions(chat, snapshot(1, 1, ONE));
		for (let seq = 2; seq <= CORD_CHAT_HELD_PUSHES_MAX + 1; seq++) push(chat, message(seq));
		held.lists[0]!.answer({ messages: [message(1)], has_more: false });
		await fetched;
		assert.deepEqual(entry_of(chat, 1).message.reactions, [], 'the oldest dropped');
	});

	test('moving to another space forgets the kept reaction pushes', async () => {
		const { chat, lists } = await open([message(1)]);
		push_reactions(chat, snapshot(2, 1, ONE));
		const fetched = chat.fetch(PORCH, STOOP);
		lists[1]!.answer({ messages: [], has_more: false });
		await fetched;
		const back = chat.fetch(PORCH, HEARTH);
		lists[2]!.answer({ messages: [message(1)], has_more: false });
		await back;
		push(chat, message(2));
		assert.deepEqual(entry_of(chat, 2).message.reactions, []);
	});
});

describe('CordChatState react', () => {
	test('adds a reaction you lack, merging the answer; not optimistic', async () => {
		const { chat, reactions } = await open([message(1)]);
		const done = chat.react(entry_of(chat, 1).key, THUMBS);
		assert.strictEqual(reactions.length, 1);
		assert.strictEqual(reactions[0]!.method, 'add');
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
		assert.strictEqual(reactions[0]!.method, 'remove');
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
		push(chat, edited(message(1)));
		assert.isTrue(chat.reaction.failed(slot_key), 'kept while the reactions stand');
		push(chat, reacted(edited(message(1)), 1, ONE));
		assert.isFalse(chat.reaction.failed(slot_key));
	});

	test('a deleted message, a missing one, and no signed-in actor ask nothing', async () => {
		const { chat, reactions } = await open([deleted(message(1))]);
		assert.isFalse(await chat.react(entry_of(chat, 1).key, THUMBS));
		assert.isFalse(await chat.react('nope', THUMBS));
		const anon = new CordChatState({ api: create_held_api().api, timers: new FakeTimers() });
		assert.isFalse(await anon.react('nope', THUMBS));
		assert.strictEqual(reactions.length, 0);
	});

	test('an answer for a space moved off is dropped', async () => {
		const { chat, reactions, lists } = await open([message(1)]);
		const done = chat.react(entry_of(chat, 1).key, THUMBS);
		const moved = chat.fetch(PORCH, STOOP);
		lists[1]!.answer({ messages: [{ ...message(1), space_id: STOOP }], has_more: false });
		await moved;
		reactions[0]!.answer(snapshot(1, 1, ONE));
		await done;
		await settle();
		assert.deepEqual(entry_of(chat, 1).message.reactions, []);
	});
});
