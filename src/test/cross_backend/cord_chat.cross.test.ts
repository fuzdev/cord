import { assert, describe, test } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import type { TestAccount } from '@fuzdev/fuz_app/testing/test_app.ts';
import { cross_rpc_call, expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '@fuzdev/fuz_app/http/error_schemas.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import { open_session_ws } from '@fuzdev/fuz_app/testing/cross_backend/ws_endpoint.ts';

import {
	assert_invalid_params,
	assert_refused,
	call,
	create_cord,
	mint,
	rpc_path,
	setup_test,
	type Caller,
	type Fixture
} from './cord_cross_helpers.ts';
import {
	CordChatMessageCreateOutput,
	CordChatMessageDeleteOutput,
	CordChatMessageListOutput,
	CordChatMessageUpdateOutput,
	CordChatReactionOutput,
	CordChatReadSetOutput,
	CORD_CHAT_REACTION_EMOJIS,
	CordChatUnreadListOutput,
	CordInviteAcceptOutput,
	CordSpaceCreateOutput,
	ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
	ERROR_CORD_CHAT_MESSAGE_FORBIDDEN,
	ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
	ERROR_CORD_NOT_FOUND,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordSpaceKind
} from '#lib/cord_action_specs.ts';

/**
 * A cord's chat spaces end to end against a spawned `testing_cordd`: a
 * member writes a message and reads it back, over HTTP and over `/api/ws`,
 * pages by `seq`, can't write over an API token, and anyone outside the cord
 * gets `cord_not_found` from both verbs while a member naming a space that
 * isn't a chat space of the cord gets `cord_space_not_found`; an author
 * edits and deletes their message and an owner deletes a member's, over
 * HTTP and over `/api/ws`, a token doing neither, with the same masks and
 * a message the space doesn't hold `cord_chat_message_not_found`; members
 * react to a message over HTTP and over `/api/ws`, in the palette's order,
 * a repeat changing nothing, anything off the palette and a token refused,
 * and a delete dropping the reactions; and each
 * member's read state: a mark set, only moving forward and never past the
 * newest message, and the unread counts it leaves, the reader's own
 * messages left out, a token reading and setting, and the masks; and a
 * member who joins starting at the newest message. Each test
 * starts from a fresh keeper and no cords (`_testing_reset`).
 */

const handle = inject_backend_handle();
const target_ws = { base_url: handle.config.base_url, ws_path: handle.config.ws_path };

/** Bring `account` into the cord through a fresh link. */
const join = async (fixture: Fixture, cord_id: string, account: TestAccount): Promise<void> => {
	const { token } = await mint(fixture, fixture, cord_id);
	expect_output(
		await call(fixture, account, 'cord_invite_accept', { token }),
		CordInviteAcceptOutput
	);
};

/** Create a space of `kind` in `cord_id` as the keeper, returning its id. */
const create_space = async (
	fixture: Fixture,
	cord_id: string,
	kind: CordSpaceKind,
	name: string
): Promise<string> =>
	expect_output(
		await call(fixture, fixture, 'cord_space_create', { cord_id, kind, name }),
		CordSpaceCreateOutput
	).space.id;

/** Write `body` to `space_id` as `caller`. */
const send = async (
	fixture: Fixture,
	caller: Caller,
	cord_id: string,
	space_id: string,
	body: string
): Promise<CordChatMessageCreateOutput['message']> =>
	expect_output(
		await call(fixture, caller, 'cord_chat_message_create', {
			cord_id,
			space_id,
			body,
			nonce: crypto.randomUUID()
		}),
		CordChatMessageCreateOutput
	).message;

describe('cord chat', () => {
	test('a member writes a message and the cord reads it back', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, cord.id, ada);

		const message = await send(fixture, ada, cord.id, table, '  hello, table\n');
		assert.strictEqual(message.space_id, table);
		assert.strictEqual(message.seq, 1);
		assert.strictEqual(message.author_id, ada.actor.id);
		assert.strictEqual(message.body, 'hello, table');
		assert.strictEqual(message.edited_at, null);
		assert.strictEqual(message.deleted_at, null);

		const listed = expect_output(
			await call(fixture, fixture, 'cord_chat_message_list', {
				cord_id: cord.id,
				space_id: table
			}),
			CordChatMessageListOutput
		);
		assert.deepEqual(listed, { messages: [message], has_more: false });

		// a blank body without a file is refused with its reason once the other
		// fields pass, and takes no number
		const blank = await call(fixture, ada, 'cord_chat_message_create', {
			cord_id: cord.id,
			space_id: table,
			body: ` ${String.fromCodePoint(0x200b)} `,
			nonce: crypto.randomUUID()
		});
		assert_refused(blank, ERROR_CORD_CHAT_MESSAGE_BODY_INVALID, JSONRPC_ERROR_CODES.invalid_params);
		assert.strictEqual((await send(fixture, fixture, cord.id, table, 'welcome')).seq, 2);
	});

	test('a list pages newest first, and catches up oldest first', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const ledger = await create_space(fixture, cord.id, 'chat', 'the ledger');
		for (let i = 1; i <= 5; i++) {
			await send(fixture, fixture, cord.id, ledger, `entry ${i}`);
		}
		const page = async (params: Record<string, number>): Promise<[Array<number>, boolean]> => {
			const listed = expect_output(
				await call(fixture, fixture, 'cord_chat_message_list', {
					cord_id: cord.id,
					space_id: ledger,
					...params
				}),
				CordChatMessageListOutput
			);
			return [listed.messages.map((m) => m.seq), listed.has_more];
		};
		assert.deepEqual(await page({ limit: 2 }), [[5, 4], true]);
		assert.deepEqual(await page({ before_seq: 4, limit: 2 }), [[3, 2], true]);
		assert.deepEqual(await page({ before_seq: 2 }), [[1], false]);
		assert.deepEqual(await page({ after_seq: 3 }), [[4, 5], false]);
		assert.deepEqual(await page({ after_seq: 1, before_seq: 5, limit: 2 }), [[2, 3], true]);
	});

	test('a session socket carries chat writes and reads', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const socket = await open_session_ws(target_ws, fixture, { admitted: false });
		try {
			const { message } = parse_or_throw(
				CordChatMessageCreateOutput,
				await socket.request('send', 'cord_chat_message_create', {
					cord_id: cord.id,
					space_id: table,
					body: 'over the socket',
					nonce: crypto.randomUUID()
				})
			);
			assert.strictEqual(message.body, 'over the socket');
			const listed = parse_or_throw(
				CordChatMessageListOutput,
				await socket.request('list', 'cord_chat_message_list', {
					cord_id: cord.id,
					space_id: table
				})
			);
			assert.deepEqual(listed, { messages: [message], has_more: false });
		} finally {
			await socket.close();
		}
	});

	test("a member's API token reads but can't write", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, cord.id, ada);
		const bearer = (method: string, params: unknown) =>
			cross_rpc_call(
				fixture.fresh_transport({ origin: null }),
				rpc_path,
				method,
				params,
				ada.create_bearer_headers()
			);

		assert_refused(
			await bearer('cord_chat_message_create', {
				cord_id: cord.id,
				space_id: table,
				body: 'in my name?',
				nonce: crypto.randomUUID()
			}),
			ERROR_CREDENTIAL_TYPE_REQUIRED
		);
		const listed = expect_output(
			await bearer('cord_chat_message_list', { cord_id: cord.id, space_id: table }),
			CordChatMessageListOutput
		);
		assert.deepEqual(listed.messages, [], 'nothing was written');
	});

	test("an author edits and deletes their message, and an owner deletes a member's", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		const message = await send(fixture, ada, cord.id, table, 'a first try');
		const target = { cord_id: cord.id, space_id: table, message_id: message.id };

		const { message: edited } = expect_output(
			await call(fixture, ada, 'cord_chat_message_update', { ...target, body: ' a second try ' }),
			CordChatMessageUpdateOutput
		);
		assert.strictEqual(edited.body, 'a second try');
		assert.strictEqual(edited.revision, 1);
		assert.isString(edited.edited_at);
		assert.strictEqual(edited.seq, message.seq);
		// the body it has is no change
		assert.deepEqual(
			expect_output(
				await call(fixture, ada, 'cord_chat_message_update', { ...target, body: 'a second try' }),
				CordChatMessageUpdateOutput
			).message,
			edited
		);
		// nobody else edits it, and a member deletes no one else's
		assert_refused(
			await call(fixture, fixture, 'cord_chat_message_update', { ...target, body: 'not yours' }),
			ERROR_CORD_CHAT_MESSAGE_FORBIDDEN,
			JSONRPC_ERROR_CODES.forbidden
		);
		assert_refused(
			await call(fixture, bea, 'cord_chat_message_delete', target),
			ERROR_CORD_CHAT_MESSAGE_FORBIDDEN,
			JSONRPC_ERROR_CODES.forbidden
		);
		assert_refused(
			await call(fixture, ada, 'cord_chat_message_update', { ...target, body: ' ' }),
			ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
			JSONRPC_ERROR_CODES.invalid_params
		);

		// the owner takes down ada's message: a tombstone in its place
		const { message: tombstone } = expect_output(
			await call(fixture, fixture, 'cord_chat_message_delete', target),
			CordChatMessageDeleteOutput
		);
		assert.strictEqual(tombstone.body, '');
		assert.strictEqual(tombstone.revision, 2);
		assert.strictEqual(tombstone.deleted_by_author, false);
		assert.isString(tombstone.deleted_at);
		assert.deepEqual(
			expect_output(
				await call(fixture, ada, 'cord_chat_message_list', { cord_id: cord.id, space_id: table }),
				CordChatMessageListOutput
			).messages,
			[tombstone]
		);
		assert_refused(
			await call(fixture, ada, 'cord_chat_message_update', { ...target, body: 'back' }),
			ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
			JSONRPC_ERROR_CODES.not_found
		);

		// bea deletes her own, over the socket
		const socket = await open_session_ws(target_ws, bea, { admitted: false });
		try {
			const own = await send(fixture, bea, cord.id, table, 'never mind');
			const { message: gone } = parse_or_throw(
				CordChatMessageDeleteOutput,
				await socket.request('delete', 'cord_chat_message_delete', {
					cord_id: cord.id,
					space_id: table,
					message_id: own.id
				})
			);
			assert.strictEqual(gone.deleted_by_author, true);
			assert.strictEqual(gone.body, '');
		} finally {
			await socket.close();
		}
	});

	test("a member's API token neither edits nor deletes", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, cord.id, ada);
		const message = await send(fixture, ada, cord.id, table, 'mine');
		const target = { cord_id: cord.id, space_id: table, message_id: message.id };
		const bearer = (method: string, params: unknown) =>
			cross_rpc_call(
				fixture.fresh_transport({ origin: null }),
				rpc_path,
				method,
				params,
				ada.create_bearer_headers()
			);
		assert_refused(
			await bearer('cord_chat_message_update', { ...target, body: 'in my name?' }),
			ERROR_CREDENTIAL_TYPE_REQUIRED
		);
		assert_refused(
			await bearer('cord_chat_message_delete', target),
			ERROR_CREDENTIAL_TYPE_REQUIRED
		);
		const listed = expect_output(
			await bearer('cord_chat_message_list', { cord_id: cord.id, space_id: table }),
			CordChatMessageListOutput
		);
		assert.deepEqual(listed.messages, [message], 'nothing changed');
	});

	test('members react to a message, over HTTP and over /api/ws, and a token does neither', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		const message = await send(fixture, ada, cord.id, table, 'who is coming?');
		assert.deepEqual(message.reactions, []);
		assert.strictEqual(message.reaction_revision, 0);
		const target = { cord_id: cord.id, space_id: table, message_id: message.id };
		const [thumbs_up, heart, , , , , eyes] = CORD_CHAT_REACTION_EMOJIS;

		// bea reacts over the socket, ada over HTTP
		const socket = await open_session_ws(target_ws, bea, { admitted: false });
		try {
			const answered = parse_or_throw(
				CordChatReactionOutput,
				await socket.request('react', 'cord_chat_reaction_add', { ...target, emoji: eyes })
			);
			assert.deepEqual(answered, {
				message_id: message.id,
				seq: message.seq,
				reaction_revision: 1,
				reactions: [{ emoji: eyes, actor_ids: [bea.actor.id] }]
			});
		} finally {
			await socket.close();
		}
		expect_output(
			await call(fixture, ada, 'cord_chat_reaction_add', { ...target, emoji: eyes }),
			CordChatReactionOutput
		);
		const added = expect_output(
			await call(fixture, ada, 'cord_chat_reaction_add', { ...target, emoji: heart }),
			CordChatReactionOutput
		);
		// the palette's order, each emoji's actors in the order they reacted
		const expected = [
			{ emoji: heart, actor_ids: [ada.actor.id] },
			{ emoji: eyes, actor_ids: [bea.actor.id, ada.actor.id] }
		];
		assert.deepEqual(added.reactions, expected);
		assert.strictEqual(added.reaction_revision, 3);
		const [listed] = expect_output(
			await call(fixture, bea, 'cord_chat_message_list', { cord_id: cord.id, space_id: table }),
			CordChatMessageListOutput
		).messages;
		assert.deepEqual(listed?.reactions, expected);
		assert.strictEqual(listed?.reaction_revision, 3);
		assert.strictEqual(listed?.revision, 0);

		// a repeat changes nothing; a removal takes one back
		assert.deepEqual(
			expect_output(
				await call(fixture, ada, 'cord_chat_reaction_add', { ...target, emoji: heart }),
				CordChatReactionOutput
			),
			added
		);
		const removed = expect_output(
			await call(fixture, ada, 'cord_chat_reaction_remove', { ...target, emoji: heart }),
			CordChatReactionOutput
		);
		assert.strictEqual(removed.reaction_revision, 4);
		assert.deepEqual(removed.reactions, expected.slice(1));

		// only the palette, exactly, and only a cookie session
		for (const emoji of ['\u2764', '+1', ` ${thumbs_up}`]) {
			assert_invalid_params(
				await call(fixture, ada, 'cord_chat_reaction_add', { ...target, emoji }),
				JSON.stringify(emoji)
			);
		}
		const bearer = (method: string, params: unknown) =>
			cross_rpc_call(
				fixture.fresh_transport({ origin: null }),
				rpc_path,
				method,
				params,
				ada.create_bearer_headers()
			);
		for (const method of ['cord_chat_reaction_add', 'cord_chat_reaction_remove']) {
			assert_refused(
				await bearer(method, { ...target, emoji: thumbs_up }),
				ERROR_CREDENTIAL_TYPE_REQUIRED
			);
		}

		// a delete drops them, its reaction revision up, and takes no more
		const { message: tombstone } = expect_output(
			await call(fixture, ada, 'cord_chat_message_delete', target),
			CordChatMessageDeleteOutput
		);
		assert.deepEqual(tombstone.reactions, []);
		assert.strictEqual(tombstone.reaction_revision, 5);
		for (const method of ['cord_chat_reaction_add', 'cord_chat_reaction_remove']) {
			assert_refused(
				await call(fixture, bea, method, { ...target, emoji: eyes }),
				ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
				JSONRPC_ERROR_CODES.not_found
			);
		}
	});

	test("each member keeps their own place, and what's unread is what others wrote past it", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		await create_space(fixture, cord.id, 'line', 'the den');
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, cord.id, ada);
		for (let i = 1; i <= 3; i++) {
			await send(fixture, fixture, cord.id, table, `note ${i}`);
		}
		await send(fixture, ada, cord.id, table, 'mine');

		const unread = async (caller: Caller): Promise<CordChatUnreadListOutput['spaces']> =>
			expect_output(
				await call(fixture, caller, 'cord_chat_unread_list', { cord_id: cord.id }),
				CordChatUnreadListOutput
			).spaces;
		const read_set = async (caller: Caller, seq: number): Promise<number> =>
			expect_output(
				await call(fixture, caller, 'cord_chat_read_set', {
					cord_id: cord.id,
					space_id: table,
					seq
				}),
				CordChatReadSetOutput
			).read_seq;

		// no mark yet: everything others wrote, the line left out
		assert.deepEqual(await unread(ada), [
			{ space_id: table, last_seq: 4, read_seq: 0, unread: 3, mentions: 0 }
		]);
		assert.deepEqual(await unread(fixture), [
			{ space_id: table, last_seq: 4, read_seq: 0, unread: 1, mentions: 0 }
		]);
		assert.strictEqual(await read_set(ada, 2), 2);
		// backward keeps it; past the newest is the newest
		assert.strictEqual(await read_set(ada, 1), 2);
		assert.deepEqual(await unread(ada), [
			{ space_id: table, last_seq: 4, read_seq: 2, unread: 1, mentions: 0 }
		]);
		assert.strictEqual(await read_set(ada, 99), 4);
		assert.deepEqual(await unread(ada), [
			{ space_id: table, last_seq: 4, read_seq: 4, unread: 0, mentions: 0 }
		]);
		// ada's mark is hers alone
		assert.deepEqual(await unread(fixture), [
			{ space_id: table, last_seq: 4, read_seq: 0, unread: 1, mentions: 0 }
		]);

		// a token reads and sets, since a mark confers nothing
		const bearer = (method: string, params: unknown) =>
			cross_rpc_call(
				fixture.fresh_transport({ origin: null }),
				rpc_path,
				method,
				params,
				ada.create_bearer_headers()
			);
		await send(fixture, fixture, cord.id, table, 'one more');
		assert.strictEqual(
			expect_output(
				await bearer('cord_chat_read_set', { cord_id: cord.id, space_id: table, seq: 5 }),
				CordChatReadSetOutput
			).read_seq,
			5
		);
		assert.deepEqual(
			expect_output(
				await bearer('cord_chat_unread_list', { cord_id: cord.id }),
				CordChatUnreadListOutput
			).spaces,
			[{ space_id: table, last_seq: 5, read_seq: 5, unread: 0, mentions: 0 }]
		);
	});

	test('a message mentions the members its @usernames name, and each reader counts theirs', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);
		await send(fixture, ada, cord.id, table, 'hi');
		const bea_id = (await send(fixture, bea, cord.id, table, 'hi')).author_id!;

		const sent = await send(
			fixture,
			ada,
			cord.id,
			table,
			'@Bea and @ada, not @nobody, nor mail ada@example.com'
		);
		// the author's own name mentions no one, nor a name no member has
		assert.deepEqual(sent.mentions, [bea_id]);
		const listed = expect_output(
			await call(fixture, bea, 'cord_chat_message_list', { cord_id: cord.id, space_id: table }),
			CordChatMessageListOutput
		);
		assert.deepEqual(listed.messages[0], sent);
		const unread = async (caller: Caller): Promise<CordChatUnreadListOutput['spaces']> =>
			expect_output(
				await call(fixture, caller, 'cord_chat_unread_list', { cord_id: cord.id }),
				CordChatUnreadListOutput
			).spaces;
		assert.deepEqual(await unread(bea), [
			{ space_id: table, last_seq: 3, read_seq: 0, unread: 2, mentions: 1 }
		]);
		assert.deepEqual(await unread(ada), [
			{ space_id: table, last_seq: 3, read_seq: 0, unread: 1, mentions: 0 }
		]);

		// an edit reads its mentions afresh
		const { message: edited } = expect_output(
			await call(fixture, ada, 'cord_chat_message_update', {
				cord_id: cord.id,
				space_id: table,
				message_id: sent.id,
				body: 'only @ADA now'
			}),
			CordChatMessageUpdateOutput
		);
		assert.deepEqual(edited.mentions, []);
		assert.strictEqual(edited.revision, 1);
		assert.deepEqual(await unread(bea), [
			{ space_id: table, last_seq: 3, read_seq: 0, unread: 2, mentions: 0 }
		]);
	});

	test('a member who joins starts at the newest message', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const shelf = await create_space(fixture, cord.id, 'chat', 'the shelf');
		for (let i = 1; i <= 3; i++) {
			await send(fixture, fixture, cord.id, table, `before ${i}`);
		}
		const bea = await fixture.create_account({ username: 'bea' });
		await join(fixture, cord.id, bea);
		const unread = async (): Promise<CordChatUnreadListOutput['spaces']> =>
			expect_output(
				await call(fixture, bea, 'cord_chat_unread_list', { cord_id: cord.id }),
				CordChatUnreadListOutput
			).spaces;

		// the history is read, an empty space has nothing to read
		assert.deepEqual(await unread(), [
			{ space_id: table, last_seq: 3, read_seq: 3, unread: 0, mentions: 0 },
			{ space_id: shelf, last_seq: 0, read_seq: 0, unread: 0, mentions: 0 }
		]);
		// what's written after is unread
		await send(fixture, fixture, cord.id, table, 'after');
		assert.deepEqual(await unread(), [
			{ space_id: table, last_seq: 4, read_seq: 3, unread: 1, mentions: 0 },
			{ space_id: shelf, last_seq: 0, read_seq: 0, unread: 0, mentions: 0 }
		]);
	});

	test('outside the cord the cord is masked; inside, a space that is no chat space of it is', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const den = await create_space(fixture, cord.id, 'line', 'the den');
		const elsewhere = await create_cord(fixture, 'elsewhere');
		const foreign = await create_space(fixture, elsewhere.id, 'chat', 'their table');
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, cord.id, ada);
		const stranger = await fixture.create_account({ username: 'stranger' });

		const both = (space_id: string): Array<[string, Record<string, string | number>]> => [
			['cord_chat_message_create', { cord_id: cord.id, space_id, body: 'hi', nonce: 'mask' }],
			['cord_chat_message_list', { cord_id: cord.id, space_id }],
			['cord_chat_read_set', { cord_id: cord.id, space_id, seq: 1 }]
		];
		for (const space_id of [table, den, foreign]) {
			for (const [method, params] of both(space_id)) {
				assert_refused(
					await call(fixture, stranger, method, params),
					ERROR_CORD_NOT_FOUND,
					JSONRPC_ERROR_CODES.not_found
				);
			}
		}
		assert_refused(
			await call(fixture, stranger, 'cord_chat_unread_list', { cord_id: cord.id }),
			ERROR_CORD_NOT_FOUND,
			JSONRPC_ERROR_CODES.not_found
		);
		for (const space_id of [den, foreign]) {
			for (const [method, params] of both(space_id)) {
				assert_refused(
					await call(fixture, ada, method, params),
					ERROR_CORD_SPACE_NOT_FOUND,
					JSONRPC_ERROR_CODES.not_found
				);
			}
		}

		// a message's edit and delete: the same masks, then the message's own
		const shelf = await create_space(fixture, cord.id, 'chat', 'the shelf');
		const shelved = await send(fixture, ada, cord.id, shelf, 'on the shelf');
		const theirs = await send(fixture, fixture, elsewhere.id, foreign, 'over there');
		const changes = (
			space_id: string,
			message_id: string
		): Array<[string, Record<string, string>]> => [
			['cord_chat_message_update', { cord_id: cord.id, space_id, message_id, body: 'changed' }],
			['cord_chat_message_delete', { cord_id: cord.id, space_id, message_id }]
		];
		for (const [method, params] of changes(table, shelved.id)) {
			assert_refused(
				await call(fixture, stranger, method, params),
				ERROR_CORD_NOT_FOUND,
				JSONRPC_ERROR_CODES.not_found
			);
		}
		for (const [method, params] of changes(foreign, theirs.id)) {
			assert_refused(
				await call(fixture, ada, method, params),
				ERROR_CORD_SPACE_NOT_FOUND,
				JSONRPC_ERROR_CODES.not_found
			);
		}
		for (const message_id of [shelved.id, theirs.id, '00000000-0000-0000-0000-000000000000']) {
			for (const [method, params] of changes(table, message_id)) {
				assert_refused(
					await call(fixture, ada, method, params),
					ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
					JSONRPC_ERROR_CODES.not_found
				);
			}
		}
	});
});
