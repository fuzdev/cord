import { assert, describe, test } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import { expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import {
	is_notification,
	is_notification_with
} from '@fuzdev/fuz_app/testing/transports/ws_client.ts';
import type { WsTransportClient } from '@fuzdev/fuz_app/testing/transports/ws_transport.ts';
import { PresenceWatchOutput } from '@fuzdev/fuz_app/actions/presence_action_specs.ts';

import {
	assert_refused,
	audit_events,
	call,
	close_all,
	create_cord_approving,
	create_space,
	join_cord,
	open_socket,
	setup_test,
	WAIT_MS,
	type Caller,
	type Fixture
} from './cord_cross_helpers.ts';
import {
	CordApprovalSetOutput,
	CordChatEventParams,
	CordChatMessageCreateOutput,
	CordChatMessageDeleteOutput,
	CordChatMessageListOutput,
	CordChatMessageUpdateOutput,
	CordForumEventParams,
	CordForumPostCreateOutput,
	CordForumPostListOutput,
	CordForumPostUpdateOutput,
	CordForumThreadCreateOutput,
	CordForumThreadListOutput,
	CordHoldContextListOutput,
	CordHoldEventParams,
	CordHoldListOutput,
	CordHoldOutput,
	CordSpaceListOutput,
	ERROR_CORD_HOLD_CHANGED,
	ERROR_CORD_NOT_FOUND,
	ERROR_CORD_HOLD_NOT_FOUND,
	ERROR_CORD_POST_NOT_APPROVED,
	ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
	type CordChatSentOutput,
	type CordHoldJson
} from '#lib/cord_action_specs.ts';
import { CORD_MEMBER, CORD_OWNER, CORD_STEWARD } from '#lib/cord_roles.ts';

/**
 * Approval end to end against a spawned `testing_cordd`: a new cord's switch
 * is on, so a member's chat message waits (`waiting`, its hold), while the
 * owner's is written; the author and the deciders list it, another member
 * doesn't; a steward approves it at the revision read, writing it as its
 * author under its nonce, pushed as any message is, and a repeat of the nonce
 * then answers the written message; a refused one keeps its words for its
 * author, marked, until dismissed, and it and a withdrawn one leave the nonce
 * answering `cord_post_not_approved`; an edit written over a held one, or a
 * delete of the message, drops it, pushed as withdrawn to the author and
 * deciders; and in a restricted space a held post's `cord_hold_event` reaches
 * its author and the cord's owners and stewards alone, never another viewer
 * of the space, while the approved message's `cord_chat_event` reaches every
 * viewer. In a forum the same: a member's thread waits and, approved, is
 * pushed as `cord_forum_event` and listed; a reply refused is reopened by its
 * author's change, then approved; an opening post's edit waits beside it,
 * retitled by its author, and approved writes both. What a hold is about
 * (`cord_hold_context_list`): a decider and the author read a held edit's
 * words as they stand and a held reply's parent, another member nothing, and
 * someone outside the cord is masked. Each test starts from a fresh keeper
 * and no cords (`_testing_reset`).
 */

/** Send `body` to `space_id` as `caller` under `nonce`, answering the outcome. */
const send = async (
	fixture: Fixture,
	caller: Caller,
	cord_id: string,
	space_id: string,
	body: string,
	nonce: string = crypto.randomUUID()
): Promise<CordChatSentOutput> =>
	expect_output(
		await call(fixture, caller, 'cord_chat_message_create', { cord_id, space_id, body, nonce }),
		CordChatMessageCreateOutput
	);

/** Send as `caller`, expecting it to wait, and answer the hold. */
const hold = async (
	fixture: Fixture,
	caller: Caller,
	cord_id: string,
	space_id: string,
	body: string,
	nonce?: string
): Promise<CordHoldJson> => {
	const sent = await send(fixture, caller, cord_id, space_id, body, nonce);
	if (sent.outcome !== 'waiting') assert.fail(`expected waiting, got ${JSON.stringify(sent)}`);
	return sent.hold;
};

/** The ids of the holds `caller` lists in `cord_id`. */
const listed = async (fixture: Fixture, caller: Caller, cord_id: string): Promise<Array<string>> =>
	expect_output(
		await call(fixture, caller, 'cord_hold_list', { cord_id }),
		CordHoldListOutput
	).holds.map((h) => h.id);

const hold_params = (h: CordHoldJson) => ({
	cord_id: h.cord_id,
	space_id: h.space_id,
	hold_id: h.id
});

/**
 * A round trip on `socket`, so every frame queued for it before is in its
 * `messages` when this returns.
 */
const settle = async (socket: WsTransportClient): Promise<void> => {
	await socket.request(
		'presence_unwatch',
		{ set_ids: [crypto.randomUUID()] },
		{ timeout_ms: WAIT_MS }
	);
};

const subscribe = async (socket: WsTransportClient, cord_id: string): Promise<void> => {
	parse_or_throw(
		PresenceWatchOutput,
		await socket.request('presence_watch', { set_ids: [cord_id] }, { timeout_ms: WAIT_MS })
	);
};

/** The `cord_hold_event` params `socket` has heard so far. */
const hold_events = (socket: WsTransportClient): Array<CordHoldEventParams> =>
	socket.messages
		.filter(is_notification('cord_hold_event'))
		.map((frame) => parse_or_throw(CordHoldEventParams, (frame as { params: unknown }).params));

describe('approval', () => {
	test('a member’s message waits, is read by its author and deciders, and is written once approved', async () => {
		const fixture = await setup_test();
		const cord = await create_cord_approving(fixture);
		assert.isTrue(cord.approval_required);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		const cyd = await fixture.create_account({ username: 'cyd' });
		await join_cord(fixture, cord.id, ada);
		await join_cord(fixture, cord.id, bea);
		await join_cord(fixture, cord.id, cyd, CORD_STEWARD);

		// the space says whose posts wait
		const spaces = async (caller: Caller) =>
			expect_output(
				await call(fixture, caller, 'cord_space_list', { cord_id: cord.id }),
				CordSpaceListOutput
			).spaces[0]!;
		assert.include(await spaces(ada), { approval: 'cord', posts_wait: true });
		assert.include(await spaces(cyd), { approval: 'cord', posts_wait: false });
		// the owner's is written
		assert.strictEqual(
			(await send(fixture, fixture, cord.id, table, 'welcome')).outcome,
			'written'
		);

		const nonce = crypto.randomUUID();
		const held = await hold(fixture, ada, cord.id, table, 'hello all', nonce);
		assert.include(held, {
			act: 'create',
			state: 'waiting',
			revision: 0,
			nonce,
			body: 'hello all'
		});
		// the repeat answers the same hold
		assert.deepEqual(await hold(fixture, ada, cord.id, table, 'hello all', nonce), held);
		assert.deepEqual(await listed(fixture, ada, cord.id), [held.id]);
		assert.deepEqual(await listed(fixture, cyd, cord.id), [held.id]);
		assert.deepEqual(await listed(fixture, fixture, cord.id), [held.id]);
		assert.deepEqual(await listed(fixture, bea, cord.id), []);
		assert_refused(
			await call(fixture, bea, 'cord_hold_approve', { ...hold_params(held), revision: 0 }),
			ERROR_CORD_HOLD_NOT_FOUND,
			JSONRPC_ERROR_CODES.not_found
		);
		const bodies = async () =>
			expect_output(
				await call(fixture, bea, 'cord_chat_message_list', { cord_id: cord.id, space_id: table }),
				CordChatMessageListOutput
			).messages
				.toSorted((a, b) => a.seq - b.seq)
				.map((m) => m.body);
		assert.deepEqual(await bodies(), ['welcome']);

		const approved = expect_output(
			await call(fixture, cyd, 'cord_hold_approve', { ...hold_params(held), revision: 0 }),
			CordHoldOutput
		);
		assert.strictEqual(approved.hold.state, 'approved');
		assert.deepEqual(await bodies(), ['welcome', 'hello all']);
		const repeat = await send(fixture, ada, cord.id, table, 'hello all', nonce);
		if (repeat.outcome !== 'written') assert.fail('the repeat answers the written message');
		assert.include(repeat.message, { author_id: ada.actor.id, nonce, body: 'hello all' });
		assert.deepEqual(await listed(fixture, cyd, cord.id), []);
		const audited = await audit_events(fixture, 'cord_hold_approve');
		assert.strictEqual(audited.length, 1);
	});

	test('a refused message keeps its words for its author, and stays unapproved under its nonce', async () => {
		const fixture = await setup_test();
		const cord = await create_cord_approving(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);

		const refused_nonce = crypto.randomUUID();
		const refused = await hold(fixture, ada, cord.id, table, 'not this', refused_nonce);
		const closed = expect_output(
			await call(fixture, fixture, 'cord_hold_refuse', { ...hold_params(refused), revision: 0 }),
			CordHoldOutput
		);
		assert.include(closed.hold, { state: 'refused', body: 'not this', revision: 1 });
		const kept = expect_output(
			await call(fixture, ada, 'cord_hold_list', { cord_id: cord.id }),
			CordHoldListOutput
		).holds;
		assert.deepEqual(kept, [closed.hold], 'its author reads it, marked refused');
		assert_refused(
			await call(fixture, ada, 'cord_chat_message_create', {
				cord_id: cord.id,
				space_id: table,
				body: 'not this',
				nonce: refused_nonce
			}),
			ERROR_CORD_POST_NOT_APPROVED,
			JSONRPC_ERROR_CODES.conflict
		);
		const audited = await audit_events(fixture, 'cord_hold_refuse');
		assert.strictEqual(audited.length, 1);
		assert.notInclude(JSON.stringify(audited), 'not this');

		const withdrawn_nonce = crypto.randomUUID();
		const withdrawn = await hold(fixture, ada, cord.id, table, 'never mind', withdrawn_nonce);
		assert_refused(
			await call(fixture, fixture, 'cord_hold_withdraw', hold_params(withdrawn)),
			ERROR_CORD_HOLD_NOT_FOUND,
			JSONRPC_ERROR_CODES.not_found
		);
		const gone = expect_output(
			await call(fixture, ada, 'cord_hold_withdraw', hold_params(withdrawn)),
			CordHoldOutput
		);
		assert.strictEqual(gone.hold.state, 'withdrawn');
		assert_refused(
			await call(fixture, ada, 'cord_chat_message_create', {
				cord_id: cord.id,
				space_id: table,
				body: 'never mind',
				nonce: withdrawn_nonce
			}),
			ERROR_CORD_POST_NOT_APPROVED,
			JSONRPC_ERROR_CODES.conflict
		);
		assert.deepEqual(await listed(fixture, ada, cord.id), [refused.id]);
		// dismissed, its words are gone
		const dismissed = expect_output(
			await call(fixture, ada, 'cord_hold_withdraw', hold_params(refused)),
			CordHoldOutput
		);
		assert.include(dismissed.hold, { state: 'withdrawn', body: '' });
		assert.deepEqual(await listed(fixture, ada, cord.id), []);

		// the owner turns it off: a member's message is written at once
		expect_output(
			await call(fixture, fixture, 'cord_approval_set', {
				cord_id: cord.id,
				approval_required: false
			}),
			CordApprovalSetOutput
		);
		assert.strictEqual((await send(fixture, ada, cord.id, table, 'now')).outcome, 'written');
	});

	test('in a restricted space, what waits reaches its author and the deciders alone', async () => {
		const fixture = await setup_test();
		const cord = await create_cord_approving(fixture);
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		const cyd = await fixture.create_account({ username: 'cyd' });
		const dov = await fixture.create_account({ username: 'dov' });
		await join_cord(fixture, cord.id, ada);
		await join_cord(fixture, cord.id, bea);
		await join_cord(fixture, cord.id, cyd, CORD_STEWARD);
		await join_cord(fixture, cord.id, dov);
		// ada and bea see it, dov doesn't; the owner and cyd see every space
		const nook = await create_space(fixture, cord.id, 'chat', 'the nook', {
			restricted: true,
			actor_ids: [ada.actor.id, bea.actor.id]
		});
		const sockets = [
			await open_socket(fixture),
			await open_socket(ada),
			await open_socket(bea),
			await open_socket(cyd),
			await open_socket(dov)
		];
		const [owner_socket, ada_socket, bea_socket, cyd_socket, dov_socket] = sockets as [
			WsTransportClient,
			WsTransportClient,
			WsTransportClient,
			WsTransportClient,
			WsTransportClient
		];
		try {
			for (const socket of sockets) await subscribe(socket, cord.id);
			const held = await hold(fixture, ada, cord.id, nook, 'just us');
			for (const socket of [owner_socket, ada_socket, cyd_socket]) {
				await socket.wait_for(
					is_notification_with<CordHoldEventParams>(
						'cord_hold_event',
						(p) => p.hold.id === held.id && p.hold.state === 'waiting'
					),
					WAIT_MS
				);
			}
			for (const socket of [bea_socket, dov_socket]) {
				await settle(socket);
				assert.deepEqual(hold_events(socket), [], 'nobody else hears what waits');
			}

			expect_output(
				await call(fixture, cyd, 'cord_hold_approve', { ...hold_params(held), revision: 0 }),
				CordHoldOutput
			);
			// the written message reaches the space's viewers, as any does
			for (const socket of [owner_socket, ada_socket, bea_socket, cyd_socket]) {
				await socket.wait_for(
					is_notification_with<CordChatEventParams>(
						'cord_chat_event',
						(p) => p.message.nonce === held.nonce
					),
					WAIT_MS
				);
			}
			await ada_socket.wait_for(
				is_notification_with<CordHoldEventParams>(
					'cord_hold_event',
					(p) => p.hold.id === held.id && p.hold.state === 'approved'
				),
				WAIT_MS
			);
			for (const socket of [bea_socket, dov_socket]) {
				await settle(socket);
				assert.deepEqual(hold_events(socket), []);
			}
			await settle(dov_socket);
			assert.isFalse(
				dov_socket.messages.some(is_notification('cord_chat_event')),
				'the nook is closed to dov'
			);
		} finally {
			await close_all(sockets);
		}
	});

	test('an edit written over a held one, or a delete, drops it, pushed as withdrawn', async () => {
		const fixture = await setup_test();
		const cord = await create_cord_approving(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const approval = async (approval_required: boolean) =>
			expect_output(
				await call(fixture, fixture, 'cord_approval_set', {
					cord_id: cord.id,
					approval_required
				}),
				CordApprovalSetOutput
			);
		await approval(false);
		const sent = await send(fixture, ada, cord.id, table, 'v0');
		if (sent.outcome !== 'written') assert.fail('written while approval is off');
		const edit = (body: string) =>
			call(fixture, ada, 'cord_chat_message_update', {
				cord_id: cord.id,
				space_id: table,
				message_id: sent.message.id,
				body
			});
		await approval(true);
		const held = expect_output(await edit('v1'), CordChatMessageUpdateOutput);
		if (held.outcome !== 'waiting') assert.fail('the edit waits');
		const sockets = [await open_socket(fixture), await open_socket(ada)];
		try {
			for (const socket of sockets) await subscribe(socket, cord.id);
			await approval(false);
			const written = expect_output(await edit('v2'), CordChatMessageUpdateOutput);
			assert.strictEqual(written.outcome, 'written');
			for (const socket of sockets) {
				await socket.wait_for(
					is_notification_with<CordHoldEventParams>(
						'cord_hold_event',
						// the drop is a change: one revision past the copy held
						(p) =>
							p.hold.id === held.hold.id &&
							p.hold.state === 'withdrawn' &&
							p.hold.body === '' &&
							p.hold.revision === held.hold.revision + 1
					),
					WAIT_MS
				);
			}
			assert_refused(
				await call(fixture, fixture, 'cord_hold_approve', {
					...hold_params(held.hold),
					revision: held.hold.revision
				}),
				ERROR_CORD_HOLD_NOT_FOUND,
				JSONRPC_ERROR_CODES.not_found
			);
			const messages = expect_output(
				await call(fixture, ada, 'cord_chat_message_list', { cord_id: cord.id, space_id: table }),
				CordChatMessageListOutput
			).messages;
			assert.deepEqual(
				messages.map((m) => m.body),
				['v2']
			);

			// a delete drops the edit held on the message, pushed the same way
			await approval(true);
			const held_again = expect_output(await edit('v3'), CordChatMessageUpdateOutput);
			if (held_again.outcome !== 'waiting') assert.fail('the edit waits');
			expect_output(
				await call(fixture, ada, 'cord_chat_message_delete', {
					cord_id: cord.id,
					space_id: table,
					message_id: sent.message.id
				}),
				CordChatMessageDeleteOutput
			);
			for (const socket of sockets) {
				await socket.wait_for(
					is_notification_with<CordHoldEventParams>(
						'cord_hold_event',
						(p) =>
							p.hold.id === held_again.hold.id &&
							p.hold.state === 'withdrawn' &&
							p.hold.body === '' &&
							p.hold.revision === held_again.hold.revision + 1
					),
					WAIT_MS
				);
			}
			assert.deepEqual(await listed(fixture, fixture, cord.id), []);
		} finally {
			await close_all(sockets);
		}
	});

	test('an edit back to the written words withdraws the held one, by either path, pushed', async () => {
		const fixture = await setup_test();
		const cord = await create_cord_approving(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const approval = async (approval_required: boolean) =>
			expect_output(
				await call(fixture, fixture, 'cord_approval_set', {
					cord_id: cord.id,
					approval_required
				}),
				CordApprovalSetOutput
			);
		await approval(false);
		const sent = await send(fixture, ada, cord.id, table, 'as written');
		if (sent.outcome !== 'written') assert.fail('written while approval is off');
		await approval(true);
		const edit = async (body: string) =>
			expect_output(
				await call(fixture, ada, 'cord_chat_message_update', {
					cord_id: cord.id,
					space_id: table,
					message_id: sent.message.id,
					body
				}),
				CordChatMessageUpdateOutput
			);
		const sockets = [await open_socket(fixture), await open_socket(ada)];
		const withdrawn = async (hold_id: string) => {
			for (const socket of sockets) {
				await socket.wait_for(
					is_notification_with<CordHoldEventParams>(
						'cord_hold_event',
						(p) => p.hold.id === hold_id && p.hold.state === 'withdrawn' && p.hold.body === ''
					),
					WAIT_MS
				);
			}
		};
		try {
			for (const socket of sockets) await subscribe(socket, cord.id);
			// the kind's edit answers the message as it stands
			const held = await edit('changed');
			if (held.outcome !== 'waiting') assert.fail('the edit waits');
			const back = await edit('as written');
			if (back.outcome !== 'written') assert.fail('back to the written words, written');
			assert.strictEqual(back.message.revision, sent.message.revision);
			await withdrawn(held.hold.id);
			// the hold's own change answers it withdrawn
			const held_again = await edit('changed');
			if (held_again.outcome !== 'waiting') assert.fail('the edit waits');
			const changed_back = expect_output(
				await call(fixture, ada, 'cord_hold_update', {
					...hold_params(held_again.hold),
					body: 'as written'
				}),
				CordHoldOutput
			).hold;
			assert.include(changed_back, { id: held_again.hold.id, state: 'withdrawn', body: '' });
			await withdrawn(held_again.hold.id);
			assert.deepEqual(await listed(fixture, fixture, cord.id), []);
		} finally {
			await close_all(sockets);
		}
	});
});

describe('approval in a forum', () => {
	/** The hold a forum write's answer carries, failing unless it waits. */
	const to_hold = (sent: { outcome: string; hold?: CordHoldJson }): CordHoldJson => {
		if (sent.outcome !== 'waiting' || !sent.hold) {
			assert.fail(`expected waiting, got ${JSON.stringify(sent)}`);
		}
		return sent.hold;
	};

	test('a member’s thread waits, is listed by its author, and once approved is pushed and listed', async () => {
		const fixture = await setup_test();
		const cord = await create_cord_approving(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const ada = await fixture.create_account({ username: 'ada' });
		const cyd = await fixture.create_account({ username: 'cyd' });
		await join_cord(fixture, cord.id, ada);
		await join_cord(fixture, cord.id, cyd, CORD_STEWARD);
		const spaces = async (caller: Caller) =>
			expect_output(
				await call(fixture, caller, 'cord_space_list', { cord_id: cord.id }),
				CordSpaceListOutput
			).spaces[0]!;
		assert.include(await spaces(ada), { posts_wait: true });
		assert.include(await spaces(cyd), { posts_wait: false });
		const sockets = [await open_socket(fixture), await open_socket(ada)];
		const [owner_socket, ada_socket] = sockets as [WsTransportClient, WsTransportClient];
		try {
			for (const socket of sockets) await subscribe(socket, cord.id);
			const nonce = crypto.randomUUID();
			const held = to_hold(
				expect_output(
					await call(fixture, ada, 'cord_forum_thread_create', {
						cord_id: cord.id,
						space_id: board,
						title: ' the picnic ',
						body: 'who brings what?',
						nonce
					}),
					CordForumThreadCreateOutput
				)
			);
			assert.include(held, {
				act: 'create',
				title: 'the picnic',
				body: 'who brings what?',
				parent_id: null,
				thread_id: null,
				nonce
			});
			assert.deepEqual(await listed(fixture, ada, cord.id), [held.id]);
			const titles = async () =>
				expect_output(
					await call(fixture, ada, 'cord_forum_thread_list', {
						cord_id: cord.id,
						space_id: board,
						order: 'new'
					}),
					CordForumThreadListOutput
				).threads.map((t) => t.title);
			assert.deepEqual(await titles(), []);

			expect_output(
				await call(fixture, cyd, 'cord_hold_approve', { ...hold_params(held), revision: 0 }),
				CordHoldOutput
			);
			for (const socket of sockets) {
				await socket.wait_for(
					is_notification_with<CordForumEventParams>(
						'cord_forum_event',
						(p) => p.post?.nonce === nonce && p.thread.author_id === ada.actor.id
					),
					WAIT_MS
				);
			}
			await ada_socket.wait_for(
				is_notification_with<CordHoldEventParams>(
					'cord_hold_event',
					(p) => p.hold.id === held.id && p.hold.state === 'approved'
				),
				WAIT_MS
			);
			await settle(owner_socket);
			assert.deepEqual(await titles(), ['the picnic']);
			assert.deepEqual(await listed(fixture, ada, cord.id), []);
		} finally {
			await close_all(sockets);
		}
	});

	test('a reply refused is reopened by its author, then approved below its parent', async () => {
		const fixture = await setup_test();
		const cord = await create_cord_approving(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const opened = expect_output(
			await call(fixture, fixture, 'cord_forum_thread_create', {
				cord_id: cord.id,
				space_id: board,
				title: 'the rota',
				body: 'who waters?',
				nonce: crypto.randomUUID()
			}),
			CordForumThreadCreateOutput
		);
		if (opened.outcome !== 'written') assert.fail("the owner's thread is written");
		const nonce = crypto.randomUUID();
		const reply = () =>
			call(fixture, ada, 'cord_forum_post_create', {
				cord_id: cord.id,
				space_id: board,
				parent_id: opened.post.id,
				body: 'not me',
				nonce
			});
		const held = to_hold(expect_output(await reply(), CordForumPostCreateOutput));
		assert.include(held, { parent_id: opened.post.id, thread_id: opened.thread.id });
		expect_output(
			await call(fixture, fixture, 'cord_hold_refuse', { ...hold_params(held), revision: 0 }),
			CordHoldOutput
		);
		assert_refused(await reply(), ERROR_CORD_POST_NOT_APPROVED, JSONRPC_ERROR_CODES.conflict);
		// a title is no reply's
		assert_refused(
			await call(fixture, ada, 'cord_hold_update', {
				...hold_params(held),
				body: 'me, on mondays',
				title: 'a title'
			}),
			ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
			JSONRPC_ERROR_CODES.invalid_params
		);
		const reopened = expect_output(
			await call(fixture, ada, 'cord_hold_update', {
				...hold_params(held),
				body: 'me, on mondays'
			}),
			CordHoldOutput
		).hold;
		// held, refused, sent again: each a change
		assert.include(reopened, { state: 'waiting', body: 'me, on mondays', revision: 2 });
		expect_output(
			await call(fixture, fixture, 'cord_hold_approve', { ...hold_params(reopened), revision: 2 }),
			CordHoldOutput
		);
		const posts = expect_output(
			await call(fixture, ada, 'cord_forum_post_list', {
				cord_id: cord.id,
				space_id: board,
				thread_id: opened.thread.id
			}),
			CordForumPostListOutput
		).posts;
		assert.deepEqual(
			posts.map((p) => [p.parent_id, p.author_id, p.body, p.nonce]),
			[
				[null, fixture.actor.id, 'who waters?', opened.post.nonce],
				[opened.post.id, ada.actor.id, 'me, on mondays', nonce]
			]
		);
	});

	test('an opening post’s edit waits beside it, is retitled, and approved writes both', async () => {
		const fixture = await setup_test();
		const cord = await create_cord_approving(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const started = to_hold(
			expect_output(
				await call(fixture, ada, 'cord_forum_thread_create', {
					cord_id: cord.id,
					space_id: board,
					title: 'seeds',
					body: 'which ones?',
					nonce: crypto.randomUUID()
				}),
				CordForumThreadCreateOutput
			)
		);
		expect_output(
			await call(fixture, fixture, 'cord_hold_approve', { ...hold_params(started), revision: 0 }),
			CordHoldOutput
		);
		const thread = expect_output(
			await call(fixture, ada, 'cord_forum_thread_list', {
				cord_id: cord.id,
				space_id: board,
				order: 'new'
			}),
			CordForumThreadListOutput
		).threads[0]!;
		const opening = expect_output(
			await call(fixture, ada, 'cord_forum_post_list', {
				cord_id: cord.id,
				space_id: board,
				thread_id: thread.id
			}),
			CordForumPostListOutput
		).posts[0]!;
		const edit = to_hold(
			expect_output(
				await call(fixture, ada, 'cord_forum_post_update', {
					cord_id: cord.id,
					space_id: board,
					post_id: opening.id,
					body: 'which ones, and when?'
				}),
				CordForumPostUpdateOutput
			)
		);
		assert.include(edit, {
			act: 'edit',
			edits_id: opening.id,
			edits_revision: opening.revision,
			thread_id: thread.id,
			title: null
		});
		const retitled = expect_output(
			await call(fixture, ada, 'cord_hold_update', {
				...hold_params(edit),
				body: 'which ones, and when?',
				title: 'seeds for spring'
			}),
			CordHoldOutput
		).hold;
		assert.include(retitled, {
			title: 'seeds for spring',
			revision: 1,
			edits_revision: opening.revision
		});
		const sockets = [await open_socket(ada)];
		try {
			for (const socket of sockets) await subscribe(socket, cord.id);
			expect_output(
				await call(fixture, fixture, 'cord_hold_approve', {
					...hold_params(retitled),
					revision: 1
				}),
				CordHoldOutput
			);
			// past the revision the edit was held over, which is how a client
			// knows the written post answers the held edit (`cord_hold_is_written_by`)
			await sockets[0]!.wait_for(
				is_notification_with<CordForumEventParams>(
					'cord_forum_event',
					(p) =>
						p.post?.id === opening.id &&
						p.post.body === 'which ones, and when?' &&
						p.thread.title === 'seeds for spring' &&
						p.post.revision > (retitled.edits_revision ?? Number.MAX_SAFE_INTEGER)
				),
				WAIT_MS
			);
		} finally {
			await close_all(sockets);
		}
	});
	test('a decision names the revision read: one changed since is refused, and nothing moves', async () => {
		const fixture = await setup_test();
		const cord = await create_cord_approving(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		const cyd = await fixture.create_account({ username: 'cyd' });
		await join_cord(fixture, cord.id, ada);
		await join_cord(fixture, cord.id, cyd, CORD_STEWARD);
		const sockets = [await open_socket(fixture), await open_socket(ada)];
		const [owner_socket, ada_socket] = sockets as [WsTransportClient, WsTransportClient];
		try {
			for (const socket of sockets) await subscribe(socket, cord.id);
			const read = await hold(fixture, ada, cord.id, table, 'the first words');
			const changed = expect_output(
				await call(fixture, ada, 'cord_hold_update', {
					...hold_params(read),
					body: 'the second words'
				}),
				CordHoldOutput
			).hold;
			assert.strictEqual(changed.revision, 1);
			// the owner read the first words: refused as changed, nothing audited or pushed
			assert_refused(
				await call(fixture, fixture, 'cord_hold_refuse', { ...hold_params(read), revision: 0 }),
				ERROR_CORD_HOLD_CHANGED,
				JSONRPC_ERROR_CODES.conflict
			);
			assert.deepEqual(await audit_events(fixture, 'cord_hold_refuse'), []);
			for (const socket of sockets) {
				await socket.wait_for(
					is_notification_with<CordHoldEventParams>(
						'cord_hold_event',
						(p) => p.hold.id === read.id && p.hold.revision === 1
					),
					WAIT_MS
				);
				await settle(socket);
				assert.deepEqual(
					hold_events(socket).map((p) => [p.hold.state, p.hold.revision]),
					[
						['waiting', 0],
						['waiting', 1]
					]
				);
			}

			// a steward refuses what they read; the owner's approval of the copy
			// before it, or a second refusal of it, learns it changed
			const refused = expect_output(
				await call(fixture, cyd, 'cord_hold_refuse', { ...hold_params(changed), revision: 1 }),
				CordHoldOutput
			).hold;
			assert.include(refused, { state: 'refused', revision: 2, body: 'the second words' });
			for (const method of ['cord_hold_approve', 'cord_hold_refuse'] as const) {
				assert_refused(
					await call(fixture, fixture, method, { ...hold_params(changed), revision: 1 }),
					ERROR_CORD_HOLD_CHANGED,
					JSONRPC_ERROR_CODES.conflict
				);
			}
			// refused already, at the revision named: no hold to refuse
			assert_refused(
				await call(fixture, fixture, 'cord_hold_refuse', { ...hold_params(refused), revision: 2 }),
				ERROR_CORD_HOLD_NOT_FOUND,
				JSONRPC_ERROR_CODES.not_found
			);
			// undone by approving it at the refusal's revision, pushed one on
			const approved = expect_output(
				await call(fixture, fixture, 'cord_hold_approve', { ...hold_params(refused), revision: 2 }),
				CordHoldOutput
			).hold;
			assert.include(approved, { state: 'approved', revision: 3 });
			await ada_socket.wait_for(
				is_notification_with<CordHoldEventParams>(
					'cord_hold_event',
					(p) => p.hold.id === read.id && p.hold.state === 'approved' && p.hold.revision === 3
				),
				WAIT_MS
			);
			await settle(owner_socket);
			assert.deepEqual(
				hold_events(owner_socket).map((p) => [p.hold.state, p.hold.revision]),
				[
					['waiting', 0],
					['waiting', 1],
					['refused', 2],
					['approved', 3]
				]
			);
		} finally {
			await close_all(sockets);
		}
	});

	test('a switch flipped, or a role changed, reaches a member’s posts_wait', async () => {
		const fixture = await setup_test();
		const cord = await create_cord_approving(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join_cord(fixture, cord.id, ada);
		await join_cord(fixture, cord.id, bea);
		const sockets = [await open_socket(ada), await open_socket(bea)];
		const [ada_socket, bea_socket] = sockets as [WsTransportClient, WsTransportClient];
		const told = (socket: WsTransportClient) =>
			socket.messages.filter(is_notification('cord_spaces_changed')).length;
		const posts_wait = async (caller: Caller) =>
			expect_output(
				await call(fixture, caller, 'cord_space_list', { cord_id: cord.id }),
				CordSpaceListOutput
			).spaces.find((space) => space.id === table)?.posts_wait;
		/** Run `step`, then wait until each socket has heard one more `cord_spaces_changed`. */
		const each_told = async (step: () => Promise<unknown>) => {
			const before = sockets.map(told);
			await step();
			for (const [i, socket] of sockets.entries()) {
				// the received frames are matched first, in order, then new ones
				let heard = 0;
				await socket.wait_for(
					(frame) => is_notification('cord_spaces_changed')(frame) && ++heard > before[i]!,
					WAIT_MS
				);
			}
		};
		try {
			for (const socket of sockets) await subscribe(socket, cord.id);
			assert.isTrue(await posts_wait(ada));

			// the cord's switch off: ada's posts no longer wait
			await each_told(() =>
				call(fixture, fixture, 'cord_approval_set', {
					cord_id: cord.id,
					approval_required: false
				})
			);
			assert.isFalse(await posts_wait(ada));
			// the space always asks: they wait again
			await each_told(() =>
				call(fixture, fixture, 'cord_space_approval_set', {
					cord_id: cord.id,
					space_id: table,
					approval: 'always'
				})
			);
			assert.isTrue(await posts_wait(ada));

			// no restricted space here, and still a promotion tells the cord,
			// and a demotion
			await each_told(() =>
				call(fixture, fixture, 'cord_member_role_set', {
					cord_id: cord.id,
					actor_id: ada.actor.id,
					role: CORD_STEWARD
				})
			);
			assert.isFalse(await posts_wait(ada));
			// steward to owner and back tells the cord too: what ada may
			// change follows it
			for (const role of [CORD_OWNER, CORD_STEWARD]) {
				await each_told(() =>
					call(fixture, fixture, 'cord_member_role_set', {
						cord_id: cord.id,
						actor_id: ada.actor.id,
						role
					})
				);
				assert.isFalse(await posts_wait(ada));
			}
			await each_told(() =>
				call(fixture, fixture, 'cord_member_role_set', {
					cord_id: cord.id,
					actor_id: ada.actor.id,
					role: CORD_MEMBER
				})
			);
			assert.isTrue(await posts_wait(ada));
			assert.isTrue(await posts_wait(bea));
			for (const socket of [ada_socket, bea_socket]) assert.strictEqual(told(socket), 6);
		} finally {
			await close_all(sockets);
		}
	});
});

describe('what a hold is about', () => {
	test('a decider reads what a held edit and a held reply are about, another member nothing', async () => {
		const fixture = await setup_test();
		const cord = await create_cord_approving(fixture);
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		const cyd = await fixture.create_account({ username: 'cyd' });
		const dov = await fixture.create_account({ username: 'dov' });
		await join_cord(fixture, cord.id, ada);
		await join_cord(fixture, cord.id, bea);
		await join_cord(fixture, cord.id, cyd, CORD_STEWARD);
		const approval = async (approval_required: boolean) =>
			expect_output(
				await call(fixture, fixture, 'cord_approval_set', { cord_id: cord.id, approval_required }),
				CordApprovalSetOutput
			);
		await approval(false);
		const sent = await send(fixture, ada, cord.id, table, 'as written');
		if (sent.outcome !== 'written') assert.fail('written while approval is off');
		await approval(true);
		const edited = expect_output(
			await call(fixture, ada, 'cord_chat_message_update', {
				cord_id: cord.id,
				space_id: table,
				message_id: sent.message.id,
				body: 'as it would be'
			}),
			CordChatMessageUpdateOutput
		);
		if (edited.outcome !== 'waiting') assert.fail('the edit waits');
		const thread = expect_output(
			await call(fixture, fixture, 'cord_forum_thread_create', {
				cord_id: cord.id,
				space_id: board,
				title: 'the question',
				body: 'what do we bring?',
				nonce: crypto.randomUUID()
			}),
			CordForumThreadCreateOutput
		);
		if (thread.outcome !== 'written') assert.fail("the owner's thread is written");
		const replied = expect_output(
			await call(fixture, ada, 'cord_forum_post_create', {
				cord_id: cord.id,
				space_id: board,
				parent_id: thread.post.id,
				body: 'bread',
				nonce: crypto.randomUUID()
			}),
			CordForumPostCreateOutput
		);
		if (replied.outcome !== 'waiting') assert.fail('the reply waits');
		const message = await hold(fixture, ada, cord.id, table, 'a new message');

		const read = async (caller: Caller) =>
			expect_output(
				await call(fixture, caller, 'cord_hold_context_list', {
					cord_id: cord.id,
					hold_ids: [edited.hold.id, replied.hold.id, message.id]
				}),
				CordHoldContextListOutput
			).contexts.toSorted((a, b) => a.hold_id.localeCompare(b.hold_id));
		const expected = [
			{
				hold_id: edited.hold.id,
				thread_title: null,
				replaces: { title: null, body: 'as written', attachment_count: 0 },
				answers: null
			},
			{
				hold_id: replied.hold.id,
				thread_title: 'the question',
				replaces: null,
				answers: {
					post_id: thread.post.id,
					author_id: fixture.actor.id,
					body: 'what do we bring?',
					deleted: false
				}
			}
		].toSorted((a, b) => a.hold_id.localeCompare(b.hold_id));
		// a new message is about nothing written, and is left out
		assert.deepEqual(await read(cyd), expected, 'a steward reads the words an edit replaces');
		assert.deepEqual(await read(ada), expected, 'its author reads them too');
		assert.deepEqual(await read(bea), [], "another member reads nothing of someone else's");
		assert_refused(
			await call(fixture, dov, 'cord_hold_context_list', {
				cord_id: cord.id,
				hold_ids: [edited.hold.id]
			}),
			ERROR_CORD_NOT_FOUND,
			JSONRPC_ERROR_CODES.not_found
		);
	});
});
