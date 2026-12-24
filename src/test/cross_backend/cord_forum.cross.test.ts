import { assert, describe, test } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import { cross_rpc_call, expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '@fuzdev/fuz_app/http/error_schemas.ts';
import { open_session_ws } from '@fuzdev/fuz_app/testing/cross_backend/ws_endpoint.ts';
import type { WsTransportClient } from '@fuzdev/fuz_app/testing/transports/ws_transport.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import { create_presence_rpc } from '@fuzdev/fuz_app/actions/presence_rpc.ts';
import { SocketTab } from '@fuzdev/fuz_app/testing/cross_backend/socket_tab.ts';

import {
	assert_invalid_params,
	assert_refused,
	audit_events,
	call,
	close_all,
	create_cord,
	create_space,
	join_cord,
	open_socket,
	request_rpc,
	rpc_path,
	setup_test,
	ws_target,
	type Caller,
	type Fixture
} from './cord_cross_helpers.ts';
import {
	CordForumPostChangeFindOutput,
	CordForumPostCreateWritten,
	CordForumPostDeleteOutput,
	CordForumPostFindOutput,
	CordForumPostUpdateWritten,
	CordForumReadThroughOutput,
	CordForumReadSetOutput,
	CordForumThreadChangeFindOutput,
	CordForumThreadCreateWritten,
	CordForumThreadFindOutput,
	CordForumThreadReadThroughOutput,
	CordForumThreadUpdateOutput,
	CordForumUnreadFindOutput,
	CordSpaceFindOutput,
	CordSpaceUpdateOutput,
	ERROR_CORD_FORUM_POST_BODY_INVALID,
	ERROR_CORD_FORUM_POST_FORBIDDEN,
	ERROR_CORD_FORUM_POST_NOT_FOUND,
	ERROR_CORD_FORUM_THREAD_FORBIDDEN,
	ERROR_CORD_FORUM_THREAD_LOCKED,
	ERROR_CORD_FORUM_THREAD_NOT_FOUND,
	ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
	ERROR_CORD_NOT_FOUND,
	ERROR_CORD_SPACE_NOT_FOUND
} from '#lib/cord_action_specs.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
import { CordForumReadState } from '#lib/ui/cord_forum_read_state.svelte.ts';
import { CordForumThreadsState } from '#lib/ui/cord_forum_threads_state.svelte.ts';
import { CordForumThreadState } from '#lib/ui/cord_forum_thread_state.svelte.ts';
import { CORD_SOCKET_LOST_REASON, rpc_error_reason } from '#lib/ui/cord_errors.ts';
import {
	CordSubscriptionsState,
	create_cord_subscription_handlers
} from '#lib/ui/cord_subscriptions_state.svelte.ts';

/**
 * A cord's forum spaces end to end against a spawned `testing_cordd`: a
 * member starts a thread and replies to it, over HTTP and over `/api/ws`,
 * the tree coming back oldest first with each reply one deeper than its
 * parent and the thread's activity and count moved; threads list by
 * activity and newest first, paging; a nonce's repeat answers what it first
 * wrote, and one used for the other shape is refused with no reason; the
 * title and body refusals carry their reasons; a post's body mentions the
 * members it names, an edit reads them afresh, a delete takes them, and each
 * reader's unread names the posts that mention them; a member's token reads, and
 * marks what's read, but can't write; what one of a reader's tabs reads, the
 * other finds read, and marking everything leaves what's posted since; a
 * member who joins starts with nothing unread; anyone outside the cord gets `cord_not_found`, a member
 * naming a space that isn't a forum space of the cord `cord_space_not_found`,
 * and a thread or post the space doesn't hold its own not-found; an author
 * edits their post and title and deletes it, an owner deletes another's,
 * audited, and pins and locks a thread, where a member then writes nothing;
 * the change lists read on from the number a list answered, a thread with
 * every post deleted among them and out of every other read; and a
 * forum space lists among the cord's spaces. The client's own states over a
 * socket (`CordForumThreadsState`, `CordForumThreadState`) list threads in
 * both orders and page, start a thread, load every page of a thread longer
 * than one, reply at depth, and catch up past the tail on another member's
 * reply; a send whose outcome was unknown, sent again, answers what it first
 * wrote; a space closed to the reader reads as gone to each state; every
 * send settles promptly, never left pending; and hearing the cord through
 * `CordSubscriptionsState`, both hold what another member writes until it's
 * asked for, show their own at once, catch up on what was written while the
 * connection was down, and take an edit, a pin, and a thread's last delete as
 * they come, as the reader's `CordForumReadState` counts it
 * unread, marks it, and finds what another of its tabs read, and counts what
 * mentions the reader as edits turn it either way, a drop between corrected by
 * the load after it. Each test starts from a fresh
 * keeper and no cords (`_testing_reset`).
 */

/** Start a thread titled `title` in `space_id` as `caller`. */
const start = async (
	fixture: Fixture,
	caller: Caller,
	cord_id: string,
	space_id: string,
	title: string
): Promise<CordForumThreadCreateWritten> =>
	expect_output(
		await call(fixture, caller, 'cord_forum_thread_create', {
			cord_id,
			space_id,
			title,
			body: `about ${title}`,
			nonce: crypto.randomUUID()
		}),
		CordForumThreadCreateWritten
	);

/** Reply to `parent_id` in `space_id` as `caller`. */
const reply = async (
	fixture: Fixture,
	caller: Caller,
	cord_id: string,
	space_id: string,
	parent_id: string
): Promise<CordForumPostCreateWritten['post']> =>
	expect_output(
		await call(fixture, caller, 'cord_forum_post_create', {
			cord_id,
			space_id,
			parent_id,
			body: 'a reply',
			nonce: crypto.randomUUID()
		}),
		CordForumPostCreateWritten
	).post;

describe('cord forum', () => {
	test('a member starts a thread, replies make a tree, and the cord reads it back', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);

		const { thread, post } = expect_output(
			await call(fixture, ada, 'cord_forum_thread_create', {
				cord_id: cord.id,
				space_id: board,
				title: '  the picnic ',
				body: ' who brings what?\n',
				nonce: 'the-picnic'
			}),
			CordForumThreadCreateWritten
		);
		assert.strictEqual(thread.title, 'the picnic');
		assert.strictEqual(thread.seq, 1);
		assert.strictEqual(thread.author_id, ada.actor.id);
		assert.strictEqual(thread.reply_count, 0);
		assert.strictEqual(post.body, 'who brings what?');
		assert.strictEqual(post.seq, thread.seq);
		assert.strictEqual(post.thread_id, thread.id);
		assert.strictEqual(post.parent_id, null);
		assert.strictEqual(post.depth, 0);

		const first = await reply(fixture, fixture, cord.id, board, post.id);
		const second = await reply(fixture, ada, cord.id, board, first.id);
		assert.deepEqual([first.depth, second.depth], [1, 2]);
		assert.strictEqual(second.parent_id, first.id);

		const listed = expect_output(
			await call(fixture, fixture, 'cord_forum_post_find', {
				cord_id: cord.id,
				space_id: board,
				thread_id: thread.id
			}),
			CordForumPostFindOutput
		);
		assert.deepEqual(listed.posts, [post, first, second]);
		assert.isFalse(listed.has_more);
		assert.strictEqual(listed.thread.reply_count, 2);
		assert.strictEqual(listed.thread.activity_seq, second.seq);

		// a page after a cursor
		const page = expect_output(
			await call(fixture, ada, 'cord_forum_post_find', {
				cord_id: cord.id,
				space_id: board,
				thread_id: thread.id,
				after_seq: post.seq,
				limit: 1
			}),
			CordForumPostFindOutput
		);
		assert.deepEqual(page.posts, [first]);
		assert.isTrue(page.has_more);

		// the forum space lists among the cord's spaces
		const { spaces } = expect_output(
			await call(fixture, ada, 'cord_space_find', { cord_id: cord.id }),
			CordSpaceFindOutput
		);
		assert.deepEqual(
			spaces.map((s) => [s.id, s.kind]),
			[[board, 'forum']]
		);
	});

	test("a post mentions the members its body's @usernames name, and each reader's unread names theirs", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const where = { cord_id: cord.id, space_id: board };
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join_cord(fixture, cord.id, ada);
		await join_cord(fixture, cord.id, bea);

		// the title never mentions, nor the author's own name, nor a name no
		// member has
		const { thread, post } = expect_output(
			await call(fixture, ada, 'cord_forum_thread_create', {
				...where,
				title: 'for @bea',
				body: '@Bea and @ada, not @nobody, nor mail bea@example.com',
				nonce: 'named'
			}),
			CordForumThreadCreateWritten
		);
		assert.deepEqual(post.mentions, [bea.actor.id]);
		const plain = await reply(fixture, ada, cord.id, board, post.id);
		assert.deepEqual(plain.mentions, []);
		const listed = expect_output(
			await call(fixture, bea, 'cord_forum_post_find', { ...where, thread_id: thread.id }),
			CordForumPostFindOutput
		);
		assert.deepEqual(listed.posts, [post, plain]);
		const unread = async (caller: Caller) => {
			const { spaces } = expect_output(
				await call(fixture, caller, 'cord_forum_unread_find', { cord_id: cord.id }),
				CordForumUnreadFindOutput
			);
			const { unread: in_list } = expect_output(
				await call(fixture, caller, 'cord_forum_thread_find', { ...where, order: 'activity' }),
				CordForumThreadFindOutput
			);
			assert.deepEqual(in_list, spaces[0]!.threads);
			return in_list;
		};
		assert.deepEqual(await unread(bea), [
			{ thread_id: thread.id, seqs: [post.seq, plain.seq], has_more: false, mentions: [post.seq] }
		]);

		// an edit reads its mentions afresh, and a delete takes them
		const edited = expect_output(
			await call(fixture, ada, 'cord_forum_post_update', {
				...where,
				post_id: plain.id,
				body: 'and @BEA here'
			}),
			CordForumPostUpdateWritten
		).post;
		assert.deepEqual(edited.mentions, [bea.actor.id]);
		const deleted = expect_output(
			await call(fixture, ada, 'cord_forum_post_delete', { ...where, post_id: post.id }),
			CordForumPostDeleteOutput
		).post;
		assert.deepEqual(deleted.mentions, []);
		assert.deepEqual(await unread(bea), [
			{ thread_id: thread.id, seqs: [plain.seq], has_more: false, mentions: [plain.seq] }
		]);
		assert.deepEqual(await unread(ada), []);
	});

	test('threads list by activity, pins first, and newest first, each paging', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the notices');
		const threads = [];
		for (const title of ['a', 'b', 'c']) {
			threads.push(await start(fixture, fixture, cord.id, board, title));
		}
		// a reply moves "a" up
		await reply(fixture, fixture, cord.id, board, threads[0]!.post.id);
		const list = async (params: Record<string, unknown>): Promise<[Array<string>, boolean]> => {
			const listed = expect_output(
				await call(fixture, fixture, 'cord_forum_thread_find', {
					cord_id: cord.id,
					space_id: board,
					...params
				}),
				CordForumThreadFindOutput
			);
			return [listed.threads.map((t) => t.title), listed.has_more];
		};
		assert.deepEqual(await list({ order: 'activity' }), [['a', 'c', 'b'], false]);
		assert.deepEqual(await list({ order: 'activity', limit: 2 }), [['a', 'c'], true]);
		const [, c] = expect_output(
			await call(fixture, fixture, 'cord_forum_thread_find', {
				cord_id: cord.id,
				space_id: board,
				order: 'activity',
				limit: 2
			}),
			CordForumThreadFindOutput
		).threads;
		assert.deepEqual(
			await list({
				order: 'activity',
				before_pinned: c!.pinned,
				before_activity_seq: c!.activity_seq
			}),
			[['b'], false]
		);
		assert.deepEqual(await list({ order: 'new', limit: 2 }), [['c', 'b'], true]);
		assert.deepEqual(await list({ order: 'new', before_seq: threads[1]!.thread.seq }), [
			['a'],
			false
		]);
		// each order takes its own cursor
		assert_invalid_params(
			await call(fixture, fixture, 'cord_forum_thread_find', {
				cord_id: cord.id,
				space_id: board,
				order: 'new',
				before_activity_seq: 3
			}),
			"the activity order's cursor on the new order"
		);
		// past every pinned thread, the most active unpinned one, which a list
		// whose first page is all pins reads for what was there
		await call(fixture, fixture, 'cord_forum_thread_update', {
			cord_id: cord.id,
			space_id: board,
			thread_id: threads[1]!.thread.id,
			pinned: true
		});
		assert.deepEqual(await list({ order: 'activity' }), [['b', 'a', 'c'], false]);
		assert.deepEqual(
			await list({ order: 'activity', before_pinned: true, before_activity_seq: 0, limit: 1 }),
			[['a'], true]
		);
	});

	test('a session socket carries forum writes and reads', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const socket = await open_session_ws(ws_target, fixture, { admitted: false });
		try {
			const { thread, post } = parse_or_throw(
				CordForumThreadCreateWritten,
				await socket.request('cord_forum_thread_create', {
					cord_id: cord.id,
					space_id: board,
					title: 'over the socket',
					body: 'hello',
					nonce: crypto.randomUUID()
				})
			);
			const { post: answer } = parse_or_throw(
				CordForumPostCreateWritten,
				await socket.request('cord_forum_post_create', {
					cord_id: cord.id,
					space_id: board,
					parent_id: post.id,
					body: 'hello back',
					nonce: crypto.randomUUID()
				})
			);
			const listed = parse_or_throw(
				CordForumThreadFindOutput,
				await socket.request('cord_forum_thread_find', {
					cord_id: cord.id,
					space_id: board,
					order: 'new'
				})
			);
			assert.deepEqual(
				listed.threads.map((t) => [t.id, t.reply_count]),
				[[thread.id, 1]]
			);
			const posts = parse_or_throw(
				CordForumPostFindOutput,
				await socket.request('cord_forum_post_find', {
					cord_id: cord.id,
					space_id: board,
					thread_id: thread.id
				})
			);
			assert.deepEqual(posts.posts, [post, answer]);
		} finally {
			await socket.close();
		}
	});

	test('a nonce repeat answers what it first wrote; the other shape is refused', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the retries');
		const thread_create = (title: string, nonce: string) =>
			call(fixture, fixture, 'cord_forum_thread_create', {
				cord_id: cord.id,
				space_id: board,
				title,
				body: title,
				nonce
			});
		const first = expect_output(await thread_create('first', 't-1'), CordForumThreadCreateWritten);
		assert.deepEqual(
			expect_output(await thread_create('again', 't-1'), CordForumThreadCreateWritten),
			first
		);
		const reply_create = (parent_id: string, nonce: string) =>
			call(fixture, fixture, 'cord_forum_post_create', {
				cord_id: cord.id,
				space_id: board,
				parent_id,
				body: 'r',
				nonce
			});
		const answered = expect_output(
			await reply_create(first.post.id, 'r-1'),
			CordForumPostCreateWritten
		);
		assert.deepEqual(
			expect_output(await reply_create(answered.post.id, 'r-1'), CordForumPostCreateWritten),
			answered
		);
		assert_invalid_params(await reply_create(first.post.id, 't-1'), "a thread's nonce on a reply");
		assert_invalid_params(await thread_create('third', 'r-1'), "a reply's nonce on a thread");
		// nothing more was numbered
		assert.strictEqual(
			expect_output(await thread_create('fourth', 't-4'), CordForumThreadCreateWritten).thread.seq,
			3
		);
	});

	test('a bad title or body is refused with its reason', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the rules');
		const { post } = await start(fixture, fixture, cord.id, board, 'ok');
		assert_refused(
			await call(fixture, fixture, 'cord_forum_thread_create', {
				cord_id: cord.id,
				space_id: board,
				title: ' ',
				body: 'x',
				nonce: crypto.randomUUID()
			}),
			ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
			JSONRPC_ERROR_CODES.invalid_params
		);
		for (const [method, params] of [
			['cord_forum_thread_create', { title: 't' }],
			['cord_forum_post_create', { parent_id: post.id }]
		] as const) {
			assert_refused(
				await call(fixture, fixture, method, {
					cord_id: cord.id,
					space_id: board,
					body: ` ${String.fromCodePoint(0x200b)} `,
					nonce: crypto.randomUUID(),
					...params
				}),
				ERROR_CORD_FORUM_POST_BODY_INVALID,
				JSONRPC_ERROR_CODES.invalid_params
			);
		}
	});

	test("what one tab reads, a reader's other tab finds read", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = (await create_space(fixture, cord.id, 'forum', 'the board')) as Uuid;
		const where = { cord_id: cord.id, space_id: board };
		const before = await start(fixture, fixture, cord.id, board, 'before');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const tab = await open_socket(ada);
		const other = await open_socket(ada);
		try {
			const unread = async (
				socket: WsTransportClient
			): Promise<CordForumUnreadFindOutput['spaces']> =>
				parse_or_throw(
					CordForumUnreadFindOutput,
					await socket.request('cord_forum_unread_find', { cord_id: cord.id })
				).spaces;
			// what was written before they joined is read
			assert.deepEqual(await unread(tab), [
				{ space_id: board, last_seq: 1, threads: [], has_more: false }
			]);
			const { thread, post } = await start(fixture, fixture, cord.id, board, 'the picnic');
			const first = await reply(fixture, fixture, cord.id, board, post.id);
			const second = await reply(fixture, fixture, cord.id, board, first.id);
			// their own is never unread
			const own = await reply(fixture, ada, cord.id, board, second.id);
			const entry = (seqs: Array<number>) => ({
				thread_id: thread.id,
				seqs,
				has_more: false,
				mentions: []
			});
			for (const socket of [tab, other]) {
				assert.deepEqual(await unread(socket), [
					{
						space_id: board,
						last_seq: own.seq,
						threads: [entry([post.seq, first.seq, second.seq])],
						has_more: false
					}
				]);
			}

			// read out of order, with numbers of no post of the thread's
			parse_or_throw(
				CordForumReadSetOutput,
				await tab.request('cord_forum_read_set', {
					...where,
					thread_id: thread.id,
					seqs: [second.seq, before.post.seq, post.seq, 999]
				})
			);
			assert.deepEqual((await unread(other))[0]!.threads, [entry([first.seq])]);
			const threads = parse_or_throw(
				CordForumThreadFindOutput,
				await other.request('cord_forum_thread_find', { ...where, order: 'activity' })
			);
			assert.deepEqual(threads.unread, [entry([first.seq])]);
			const posts = parse_or_throw(
				CordForumPostFindOutput,
				await other.request('cord_forum_post_find', { ...where, thread_id: thread.id })
			);
			assert.deepEqual(posts.unread, [first.seq]);

			// each tab marks everything it knew of; what came since stays unread
			const late = await reply(fixture, fixture, cord.id, board, post.id);
			const { read_seq } = parse_or_throw(
				CordForumThreadReadThroughOutput,
				await other.request('cord_forum_thread_read_through', {
					...where,
					thread_id: thread.id,
					seq: second.seq
				})
			);
			assert.strictEqual(read_seq, late.seq - 1, 'past their own reply, up to the late one');
			assert.deepEqual((await unread(tab))[0]!.threads, [entry([late.seq])]);
			assert.deepEqual(
				parse_or_throw(
					CordForumReadThroughOutput,
					await tab.request('cord_forum_read_through', { ...where, seq: late.seq + 5 })
				),
				{ read_seq: late.seq }
			);
			assert.deepEqual((await unread(other))[0]!.threads, []);

			// ada's reading is ada's
			const keeper = expect_output(
				await call(fixture, fixture, 'cord_forum_unread_find', { cord_id: cord.id }),
				CordForumUnreadFindOutput
			);
			assert.deepEqual(keeper.spaces[0]!.threads, [entry([own.seq])]);
		} finally {
			await close_all([tab, other]);
		}
	});

	test("a member's API token reads, and marks what's read, but can't write", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const { thread, post } = await start(fixture, fixture, cord.id, board, 'hello');
		const bearer = (method: string, params: unknown) =>
			cross_rpc_call(
				fixture.fresh_transport({ origin: null }),
				rpc_path,
				method,
				params,
				ada.create_bearer_headers()
			);
		assert_refused(
			await bearer('cord_forum_thread_create', {
				cord_id: cord.id,
				space_id: board,
				title: 'in my name?',
				body: 'x',
				nonce: crypto.randomUUID()
			}),
			ERROR_CREDENTIAL_TYPE_REQUIRED
		);
		assert_refused(
			await bearer('cord_forum_post_create', {
				cord_id: cord.id,
				space_id: board,
				parent_id: post.id,
				body: 'in my name?',
				nonce: crypto.randomUUID()
			}),
			ERROR_CREDENTIAL_TYPE_REQUIRED
		);
		const in_board = { cord_id: cord.id, space_id: board };
		for (const [method, params] of [
			['cord_forum_post_update', { post_id: post.id, body: 'in my name?' }],
			['cord_forum_post_delete', { post_id: post.id }],
			['cord_forum_thread_update', { thread_id: thread.id, pinned: true }]
		] as const) {
			assert_refused(
				await bearer(method, { ...in_board, ...params }),
				ERROR_CREDENTIAL_TYPE_REQUIRED
			);
		}
		assert.deepEqual(
			expect_output(
				await bearer('cord_forum_thread_change_find', { ...in_board, after_changed_seq: 0 }),
				CordForumThreadChangeFindOutput
			).threads,
			[thread]
		);
		assert.deepEqual(
			expect_output(
				await bearer('cord_forum_post_change_find', {
					...in_board,
					thread_id: thread.id,
					after_changed_seq: 0
				}),
				CordForumPostChangeFindOutput
			).posts,
			[post]
		);
		const threads = expect_output(
			await bearer('cord_forum_thread_find', {
				cord_id: cord.id,
				space_id: board,
				order: 'activity'
			}),
			CordForumThreadFindOutput
		);
		assert.deepEqual(
			threads.threads.map((t) => t.id),
			[thread.id]
		);
		const posts = expect_output(
			await bearer('cord_forum_post_find', {
				cord_id: cord.id,
				space_id: board,
				thread_id: thread.id
			}),
			CordForumPostFindOutput
		);
		assert.deepEqual(posts.posts, [post], 'nothing was written');
		const where = { cord_id: cord.id, space_id: board };
		assert.deepEqual(posts.unread, [post.seq]);
		expect_output(
			await bearer('cord_forum_read_set', { ...where, thread_id: thread.id, seqs: [post.seq] }),
			CordForumReadSetOutput
		);
		const { spaces } = expect_output(
			await bearer('cord_forum_unread_find', { cord_id: cord.id }),
			CordForumUnreadFindOutput
		);
		assert.deepEqual(spaces[0]!.threads, []);
		expect_output(
			await bearer('cord_forum_thread_read_through', { ...where, thread_id: thread.id, seq: 1 }),
			CordForumThreadReadThroughOutput
		);
		expect_output(
			await bearer('cord_forum_read_through', { ...where, seq: 1 }),
			CordForumReadThroughOutput
		);
	});

	test('the masks: the cord, then the space, then the thread or post', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const sibling = await create_space(fixture, cord.id, 'forum', 'the sibling');
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const outsider = await fixture.create_account({ username: 'bea' });
		const ours = await start(fixture, fixture, cord.id, board, 'ours');
		const theirs = await start(fixture, fixture, cord.id, sibling, 'theirs');
		const every = (space_id: string, thread_id: string, parent_id: string) =>
			[
				[
					'cord_forum_thread_create',
					{ cord_id: cord.id, space_id, title: 't', body: 'b', nonce: crypto.randomUUID() }
				],
				['cord_forum_thread_find', { cord_id: cord.id, space_id, order: 'new' }],
				[
					'cord_forum_post_create',
					{ cord_id: cord.id, space_id, parent_id, body: 'b', nonce: crypto.randomUUID() }
				],
				['cord_forum_post_find', { cord_id: cord.id, space_id, thread_id }],
				['cord_forum_post_update', { cord_id: cord.id, space_id, post_id: parent_id, body: 'b' }],
				['cord_forum_post_delete', { cord_id: cord.id, space_id, post_id: parent_id }],
				['cord_forum_thread_update', { cord_id: cord.id, space_id, thread_id, locked: true }],
				['cord_forum_thread_change_find', { cord_id: cord.id, space_id, after_changed_seq: 0 }],
				[
					'cord_forum_post_change_find',
					{ cord_id: cord.id, space_id, thread_id, after_changed_seq: 0 }
				],
				['cord_forum_read_set', { cord_id: cord.id, space_id, thread_id, seqs: [1] }],
				['cord_forum_thread_read_through', { cord_id: cord.id, space_id, thread_id, seq: 1 }],
				['cord_forum_read_through', { cord_id: cord.id, space_id, seq: 1 }]
			] as const;
		for (const [method, params] of every(board, ours.thread.id, ours.post.id)) {
			assert_refused(await call(fixture, outsider, method, params), ERROR_CORD_NOT_FOUND);
		}
		assert_refused(
			await call(fixture, outsider, 'cord_forum_unread_find', { cord_id: cord.id }),
			ERROR_CORD_NOT_FOUND
		);
		for (const space of [table, crypto.randomUUID()]) {
			for (const [method, params] of every(space, ours.thread.id, ours.post.id)) {
				assert_refused(await call(fixture, ada, method, params), ERROR_CORD_SPACE_NOT_FOUND);
			}
		}
		for (const [thread_id, post_id] of [
			[theirs.thread.id, theirs.post.id],
			[crypto.randomUUID(), crypto.randomUUID()]
		]) {
			for (const [method, params] of every(board, thread_id!, post_id!)) {
				// the ones that name neither answer
				const reason =
					'thread_id' in params
						? ERROR_CORD_FORUM_THREAD_NOT_FOUND
						: 'post_id' in params || 'parent_id' in params
							? ERROR_CORD_FORUM_POST_NOT_FOUND
							: null;
				if (reason) assert_refused(await call(fixture, ada, method, params), reason);
			}
		}
	});

	test('an author edits and deletes their posts, and an owner deletes another’s, audited', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		await join_cord(fixture, cord.id, ada);
		await join_cord(fixture, cord.id, bea);
		const { thread, post } = await start(fixture, ada, cord.id, board, 'the picnic');
		const answer = await reply(fixture, bea, cord.id, board, post.id);
		const where = { cord_id: cord.id, space_id: board };
		const edit = (caller: Caller, post_id: string, words: Record<string, unknown>) =>
			call(fixture, caller, 'cord_forum_post_update', { ...where, post_id, ...words });
		const erase = (caller: Caller, post_id: string) =>
			call(fixture, caller, 'cord_forum_post_delete', { ...where, post_id });

		const edited = expect_output(
			await edit(ada, post.id, { body: ' who comes? ', title: ' the big picnic ' }),
			CordForumPostUpdateWritten
		);
		assert.strictEqual(edited.thread.title, 'the big picnic');
		assert.deepEqual([edited.post.body, edited.post.revision], ['who comes?', 1]);
		assert.strictEqual(edited.post.changed_seq, edited.thread.changed_seq);
		assert.isAbove(edited.thread.changed_seq, answer.changed_seq);
		assert.strictEqual(edited.thread.activity_seq, answer.seq, 'an edit is no activity');
		for (const caller of [fixture, bea]) {
			assert_refused(await edit(caller, post.id, { body: 'x' }), ERROR_CORD_FORUM_POST_FORBIDDEN);
		}
		// a reply has no title
		assert_refused(
			await edit(bea, answer.id, { body: 'x', title: 't' }),
			ERROR_CORD_FORUM_THREAD_TITLE_INVALID
		);

		// a plain member deletes their own alone
		assert_refused(await erase(bea, post.id), ERROR_CORD_FORUM_POST_FORBIDDEN);
		const own = expect_output(await erase(ada, post.id), CordForumPostDeleteOutput);
		assert.deepEqual([own.post.body, own.post.deleted_by_author], ['', true]);
		assert.deepEqual([own.thread.title, own.thread.live_count], ['', 1]);
		assert_refused(await edit(ada, post.id, { body: 'x' }), ERROR_CORD_FORUM_POST_NOT_FOUND);
		const listed = expect_output(
			await call(fixture, bea, 'cord_forum_post_find', { ...where, thread_id: thread.id }),
			CordForumPostFindOutput
		);
		assert.deepEqual(listed.posts, [own.post, answer], 'the reply stays below it');

		// the last one gone, so is the thread, but to a reader of its changes
		const last = expect_output(await erase(fixture, answer.id), CordForumPostDeleteOutput);
		assert.strictEqual(last.post.deleted_by_author, false);
		assert.strictEqual(last.thread.live_count, 0);
		const threads = expect_output(
			await call(fixture, bea, 'cord_forum_thread_find', { ...where, order: 'activity' }),
			CordForumThreadFindOutput
		);
		assert.deepEqual(threads.threads, []);
		assert.strictEqual(threads.last_change, last.thread.changed_seq);
		for (const [method, params] of [
			['cord_forum_post_find', { thread_id: thread.id }],
			['cord_forum_post_change_find', { thread_id: thread.id, after_changed_seq: 0 }],
			['cord_forum_thread_update', { thread_id: thread.id, pinned: true }],
			['cord_forum_post_create', { parent_id: answer.id, body: 'late', nonce: crypto.randomUUID() }]
		] as const) {
			assert_refused(
				await call(fixture, fixture, method, { ...where, ...params }),
				ERROR_CORD_FORUM_THREAD_NOT_FOUND
			);
		}
		const changed = expect_output(
			await call(fixture, bea, 'cord_forum_thread_change_find', {
				...where,
				after_changed_seq: edited.thread.changed_seq
			}),
			CordForumThreadChangeFindOutput
		);
		assert.deepEqual(changed.threads, [last.thread]);

		const events = await audit_events(fixture, 'cord_forum_post_delete');
		assert.deepEqual(
			events.map((e) => e.metadata),
			[
				{
					...where,
					thread_id: thread.id,
					post_id: answer.id,
					seq: answer.seq,
					author_id: bea.actor.id
				}
			]
		);
	});

	test('an owner pins and locks a thread, where a member then only deletes', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const { thread, post } = await start(fixture, ada, cord.id, board, 'settled');
		await start(fixture, ada, cord.id, board, 'newer');
		const where = { cord_id: cord.id, space_id: board };
		const flag = (caller: Caller, flags: Record<string, boolean>) =>
			call(fixture, caller, 'cord_forum_thread_update', {
				...where,
				thread_id: thread.id,
				...flags
			});
		assert_refused(await flag(ada, { pinned: true }), ERROR_CORD_FORUM_THREAD_FORBIDDEN);
		assert_invalid_params(await flag(fixture, {}), 'no flag');
		const { thread: flagged } = expect_output(
			await flag(fixture, { pinned: true, locked: true }),
			CordForumThreadUpdateOutput
		);
		assert.deepEqual([flagged.pinned, flagged.locked], [true, true]);
		// pinned, it lists first; asked again, nothing changes
		const { threads, last_change } = expect_output(
			await call(fixture, ada, 'cord_forum_thread_find', { ...where, order: 'activity' }),
			CordForumThreadFindOutput
		);
		assert.deepEqual(threads[0], flagged);
		expect_output(await flag(fixture, { pinned: true }), CordForumThreadUpdateOutput);

		for (const [method, params] of [
			['cord_forum_post_create', { parent_id: post.id, body: 'b', nonce: crypto.randomUUID() }],
			['cord_forum_post_update', { post_id: post.id, body: 'b' }]
		] as const) {
			assert_refused(
				await call(fixture, ada, method, { ...where, ...params }),
				ERROR_CORD_FORUM_THREAD_LOCKED
			);
		}
		const closing = await reply(fixture, fixture, cord.id, board, post.id);
		expect_output(
			await call(fixture, ada, 'cord_forum_post_delete', { ...where, post_id: post.id }),
			CordForumPostDeleteOutput
		);
		// one read on from the list holds it all, in the order it happened
		const changes = expect_output(
			await call(fixture, ada, 'cord_forum_post_change_find', {
				...where,
				thread_id: thread.id,
				after_changed_seq: last_change
			}),
			CordForumPostChangeFindOutput
		);
		assert.deepEqual(
			changes.posts.map((p) => p.id),
			[closing.id, post.id]
		);
		assert.isFalse(changes.has_more);
		assert.strictEqual(changes.last_change, last_change + 2);
		const events = await audit_events(fixture, 'cord_forum_thread_update');
		assert.deepEqual(
			events.map((e) => e.metadata),
			[{ ...where, thread_id: thread.id, seq: thread.seq, pinned: true, locked: true }]
		);
	});
});

/** How long a send may take to settle before it reads as stuck. */
const SETTLE_MS = 10_000;

/** `settled`, failing if it hasn't settled within `SETTLE_MS`: a send left pending. */
const settled_soon = async <T>(settled: Promise<T>, what: string): Promise<T> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stuck = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`${what} still pending after ${SETTLE_MS}ms`)),
			SETTLE_MS
		);
	});
	try {
		return await Promise.race([settled, stuck]);
	} finally {
		clearTimeout(timer);
	}
};

/** The `settled` of a send the state took, failing on a refusal. */
const taken = <T>(sent: { ok: true; settled: Promise<T> } | { ok: false; message: string }) => {
	if (!sent.ok) assert.fail(`refused: ${sent.message}`);
	return sent.settled;
};

/** What the forum states call, over `socket`, refusals thrown as the RPC client throws them. */
interface ForumSocketApi {
	cord_forum_thread_find: (input: unknown) => Promise<unknown>;
	cord_forum_thread_create: (input: unknown) => Promise<unknown>;
	cord_forum_post_find: (input: unknown) => Promise<unknown>;
	cord_forum_post_create: (input: unknown) => Promise<unknown>;
	cord_forum_thread_change_find: (input: unknown) => Promise<unknown>;
	cord_forum_post_change_find: (input: unknown) => Promise<unknown>;
}

const socket_forum_api = (socket: WsTransportClient): ForumSocketApi => ({
	cord_forum_thread_find: (input) => request_rpc(socket, 'cord_forum_thread_find', input),
	cord_forum_thread_create: (input) => request_rpc(socket, 'cord_forum_thread_create', input),
	cord_forum_post_find: (input) => request_rpc(socket, 'cord_forum_post_find', input),
	cord_forum_post_create: (input) => request_rpc(socket, 'cord_forum_post_create', input),
	cord_forum_thread_change_find: (input) =>
		request_rpc(socket, 'cord_forum_thread_change_find', input),
	cord_forum_post_change_find: (input) => request_rpc(socket, 'cord_forum_post_change_find', input)
});

const as_api = (api: ForumSocketApi): ThrowingApi<FrontendActionsApi> =>
	api as unknown as ThrowingApi<FrontendActionsApi>;

/**
 * A send whose answer never came back: the server wrote it, and the client
 * throws as the socket does for a request on the wire at a drop.
 */
const lost_after = async (sent: Promise<unknown>): Promise<never> => {
	await sent;
	throw rpc_error(CORD_SOCKET_LOST_REASON, JSONRPC_ERROR_CODES.service_unavailable);
};

describe("the forum's client states over a socket", () => {
	test('the thread list starts a thread, lists in both orders, and pages', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = (await create_space(fixture, cord.id, 'forum', 'the board')) as Uuid;
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const started = [];
		for (const title of ['a', 'b', 'c']) {
			started.push(await start(fixture, fixture, cord.id, board, title));
		}
		// a reply moves "a" up
		await reply(fixture, fixture, cord.id, board, started[0]!.post.id);
		const socket = await open_session_ws(ws_target, ada, { admitted: true });
		try {
			const api = socket_forum_api(socket);
			// the state asks for the server's default page; two a page makes it page here
			const threads = new CordForumThreadsState({
				api: as_api({
					...api,
					cord_forum_thread_find: (input) =>
						api.cord_forum_thread_find({ ...(input as object), limit: 2 })
				}),
				cord_id: cord.id,
				space_id: board
			});
			const titles = (): Array<string> => threads.threads.map((t) => t.title);

			await threads.fetch('activity');
			assert.isTrue(threads.loaded);
			assert.deepEqual(titles(), ['a', 'c']);
			assert.isTrue(threads.has_more);
			await threads.load_more();
			assert.deepEqual(titles(), ['a', 'c', 'b']);
			assert.isFalse(threads.has_more);

			const settled = await settled_soon(
				taken(threads.start_thread('the picnic', 'who brings what?')),
				'the thread start'
			);
			assert.ok(settled.ok && settled.thread, 'written');
			assert.strictEqual(settled.thread.author_id, ada.actor.id);
			assert.deepEqual(titles(), ['the picnic', 'a', 'c', 'b']);

			await threads.fetch('new');
			assert.deepEqual(titles(), ['the picnic', 'c']);
			await threads.load_more();
			assert.deepEqual(titles(), ['the picnic', 'c', 'b', 'a']);
			assert.isFalse(threads.has_more);
			assert.isNull(threads.load.error);
			assert.isNull(threads.more.error);
		} finally {
			await socket.close();
		}
	});

	test('a thread loads every page, replies at depth, and catches up by change', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = (await create_space(fixture, cord.id, 'forum', 'the board')) as Uuid;
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const { thread, post: opening } = await start(fixture, fixture, cord.id, board, 'the rota');
		// a chain four deep under the opening post
		let parent = opening.id;
		for (let i = 0; i < 4; i++) parent = (await reply(fixture, fixture, cord.id, board, parent)).id;
		const socket = await open_session_ws(ws_target, ada, { admitted: true });
		try {
			const api = socket_forum_api(socket);
			const pages: Array<unknown> = [];
			const changes: Array<unknown> = [];
			const state = new CordForumThreadState({
				api: as_api({
					...api,
					cord_forum_post_find: (input) => {
						pages.push((input as { after_seq: number }).after_seq);
						return api.cord_forum_post_find(input);
					},
					cord_forum_post_change_find: (input) => {
						changes.push((input as { after_changed_seq: number }).after_changed_seq);
						return api.cord_forum_post_change_find(input);
					}
				}),
				cord_id: cord.id,
				space_id: board,
				thread_id: thread.id,
				page_size: 2
			});
			await state.fetch();
			assert.isTrue(state.loaded);
			assert.isNull(state.load.error);
			assert.strictEqual(pages.length, 3, 'two, two, then one');
			assert.strictEqual(state.tree.posts.size, 5);
			assert.strictEqual(state.opening?.id, opening.id);
			const depths = (): Array<number> =>
				[...state.tree.posts.values()].sort((x, y) => x.seq - y.seq).map((p) => p.depth);
			assert.deepEqual(depths(), [0, 1, 2, 3, 4]);

			// the keeper replies to the opening post, then ada to the deepest, from the state
			const theirs = await reply(fixture, fixture, cord.id, board, opening.id);
			const through = state.tree.loaded_through_seq;
			const settled = await settled_soon(taken(state.reply(parent, 'down here')), 'the reply');
			assert.ok(settled.ok && settled.post, 'written');
			assert.strictEqual(settled.post.depth, 5);
			assert.strictEqual(settled.post.author_id, ada.actor.id);
			assert.isTrue(state.tree.posts.has(settled.post.id), 'the reply joins the tree');
			assert.isFalse(state.tree.posts.has(theirs.id), 'not yet read');
			assert.strictEqual(state.tree.loaded_through_seq, through, 'the cursor stays');

			// the catch-up reads what changed since the first page: theirs, and
			// the own reply once
			pages.length = 0;
			await state.catch_up();
			assert.isNull(state.catching_up.error);
			assert.isFalse(state.tree.posts.has(theirs.id), 'theirs waits');
			assert.deepEqual(state.show_waiting(), [theirs.id]);
			assert.strictEqual(state.tree.posts.size, 7);
			assert.deepEqual(depths(), [0, 1, 2, 3, 4, 1, 5]);
			assert.strictEqual(state.thread?.reply_count, 6);
			assert.strictEqual(
				state.tree.loaded_through_seq,
				through,
				'a change list moves no page cursor'
			);
			assert.deepEqual(pages, []);
			assert.strictEqual(changes.length, 1, 'one page of changes');

			// a thread the space doesn't hold
			const missing = new CordForumThreadState({
				api: as_api(api),
				cord_id: cord.id,
				space_id: board,
				thread_id: crypto.randomUUID() as Uuid
			});
			await missing.fetch();
			assert.isTrue(missing.not_found);
			assert.isFalse(missing.loaded);
		} finally {
			await socket.close();
		}
	});

	test('a send whose outcome was unknown, sent again, answers what it first wrote', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = (await create_space(fixture, cord.id, 'forum', 'the board')) as Uuid;
		const socket = await open_session_ws(ws_target, fixture, { admitted: true });
		try {
			const api = socket_forum_api(socket);
			let drop = true;
			const flaky = as_api({
				...api,
				cord_forum_thread_create: (input) => {
					const sent = api.cord_forum_thread_create(input);
					return drop ? lost_after(sent) : sent;
				},
				cord_forum_post_create: (input) => {
					const sent = api.cord_forum_post_create(input);
					return drop ? lost_after(sent) : sent;
				}
			});
			const threads = new CordForumThreadsState({ api: flaky, cord_id: cord.id, space_id: board });
			await threads.fetch('new');

			const lost = await settled_soon(taken(threads.start_thread('t', 'b')), 'the lost start');
			assert.ok(!lost.ok);
			assert.strictEqual(lost.status, 'unknown');
			drop = false;
			const again = await settled_soon(taken(threads.start_thread('t', 'b')), 'the retry');
			assert.ok(again.ok && again.thread, 'written');
			const listed = expect_output(
				await call(fixture, fixture, 'cord_forum_thread_find', {
					cord_id: cord.id,
					space_id: board,
					order: 'new'
				}),
				CordForumThreadFindOutput
			);
			assert.deepEqual(
				listed.threads.map((t) => t.id),
				[again.thread.id],
				'one thread'
			);

			const state = new CordForumThreadState({
				api: flaky,
				cord_id: cord.id,
				space_id: board,
				thread_id: again.thread.id
			});
			await state.fetch();
			const opening = state.opening;
			assert.ok(opening);
			drop = true;
			const lost_reply = await settled_soon(taken(state.reply(opening.id, 'hi')), 'the lost reply');
			assert.ok(!lost_reply.ok);
			assert.strictEqual(lost_reply.status, 'unknown');
			drop = false;
			const reply_again = await settled_soon(taken(state.reply(opening.id, 'hi')), 'the retry');
			assert.ok(reply_again.ok && reply_again.post, 'written');
			const posts = expect_output(
				await call(fixture, fixture, 'cord_forum_post_find', {
					cord_id: cord.id,
					space_id: board,
					thread_id: again.thread.id
				}),
				CordForumPostFindOutput
			).posts;
			assert.deepEqual(
				posts.map((p) => p.id),
				[opening.id, reply_again.post.id],
				'one reply'
			);
		} finally {
			await socket.close();
		}
	});

	test('a space closed to the reader reads as gone, and a reply there fails', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = (await create_space(fixture, cord.id, 'forum', 'the board')) as Uuid;
		const bea = await fixture.create_account({ username: 'bea' });
		await join_cord(fixture, cord.id, bea);
		const { thread, post: opening } = await start(fixture, fixture, cord.id, board, 'the rota');
		const socket = await open_session_ws(ws_target, bea, { admitted: true });
		try {
			const api = as_api(socket_forum_api(socket));
			const gone: Array<string> = [];
			const options = {
				api,
				cord_id: cord.id,
				space_id: board,
				on_space_gone: () => void gone.push(board)
			};
			const threads = new CordForumThreadsState(options);
			const state = new CordForumThreadState({ ...options, thread_id: thread.id });
			await threads.fetch('activity');
			await state.fetch();
			assert.isTrue(threads.loaded);
			assert.isTrue(state.loaded);

			// the keeper restricts the board, listing no one
			expect_output(
				await call(fixture, fixture, 'cord_space_update', {
					cord_id: cord.id,
					space_id: board,
					restricted: true
				}),
				CordSpaceUpdateOutput
			);

			const refused = await settled_soon(
				taken(state.reply(opening.id, 'still here?')),
				'the reply'
			);
			assert.ok(!refused.ok);
			assert.strictEqual(refused.status, 'failed');
			assert.deepEqual(gone, [board], 'told once, by the reply');
			await state.catch_up();
			assert.strictEqual(state.catching_up.status, 'initial', 'nothing more is read');
			// a page that found the space still listed would resume, refused in turn
			state.resume();
			await state.catch_up();
			assert.strictEqual(
				rpc_error_reason(state.catching_up.error_data),
				ERROR_CORD_SPACE_NOT_FOUND
			);
			assert.deepEqual(gone.splice(0), [board, board], 'and told again');
			assert.isFalse(state.not_found, 'the space is gone, not the thread');

			const refused_start = await settled_soon(
				taken(threads.start_thread('too late', 'anyone?')),
				'the thread start'
			);
			assert.ok(!refused_start.ok);
			assert.strictEqual(refused_start.status, 'failed');
			assert.deepEqual(gone, [board], 'the list told once, by the start');

			await threads.fetch('activity');
			assert.strictEqual(rpc_error_reason(threads.load.error_data), ERROR_CORD_SPACE_NOT_FOUND);
			assert.deepEqual(gone, [board], 'each state tells once');

			const fresh = new CordForumThreadState({ ...options, thread_id: thread.id });
			await fresh.fetch();
			assert.isFalse(fresh.loaded);
			assert.deepEqual(gone, [board, board]);
		} finally {
			await socket.close();
		}
	});

	test('hearing the cord, both hold what others write, show their own, and catch up after a drop', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = (await create_space(fixture, cord.id, 'forum', 'the board')) as Uuid;
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const rota = await start(fixture, fixture, cord.id, board, 'the rota');
		const swap = await start(fixture, fixture, cord.id, board, 'the swap');

		let handlers: Record<string, { receive?: (event: unknown) => unknown } | undefined> = {};
		const tab = new SocketTab(
			{
				receive: (method, params) => void handlers[method]?.receive?.({ data: { input: params } }),
				sync_connection: () => follow_connection()
			},
			{ wait_ms: SETTLE_MS }
		);
		const subscriptions = new CordSubscriptionsState({
			rpc: create_presence_rpc(tab),
			get_cord_ids: () => [cord.id]
		});
		handlers = create_cord_subscription_handlers(subscriptions) as typeof handlers;
		const api = {
			cord_forum_thread_find: (input: unknown) => tab.request('cord_forum_thread_find', input),
			cord_forum_thread_create: (input: unknown) => tab.request('cord_forum_thread_create', input),
			cord_forum_post_find: (input: unknown) => tab.request('cord_forum_post_find', input),
			cord_forum_post_create: (input: unknown) => tab.request('cord_forum_post_create', input),
			cord_forum_thread_change_find: (input: unknown) =>
				tab.request('cord_forum_thread_change_find', input),
			cord_forum_post_change_find: (input: unknown) =>
				tab.request('cord_forum_post_change_find', input)
		} as unknown as ThrowingApi<FrontendActionsApi>;
		const get_self_actor_id = (): Uuid => ada.actor.id;
		const options = { api, cord_id: cord.id, space_id: board, get_self_actor_id };
		const threads = new CordForumThreadsState(options);
		const state = new CordForumThreadState({ ...options, thread_id: rota.thread.id });
		subscriptions.listen('cord_forum_event', board, (params) => threads.receive(params));
		subscriptions.listen('cord_forum_event', board, (params) => state.receive(params));
		// what the root's and the pages' effects do in a browser
		const follow_connection = (): void => subscriptions.client.sync_connection();
		const subscribed = async (): Promise<void> => {
			await tab.until(() => subscriptions.subscribed_since(cord.id) !== null, 'the subscription');
			threads.set_subscribed(subscriptions.subscribed_since(cord.id));
			state.set_subscribed(subscriptions.subscribed_since(cord.id));
		};

		const sockets = [await open_session_ws(ws_target, ada, { admitted: true })];
		try {
			tab.connect(sockets[0]!);
			subscriptions.sync();
			await subscribed();
			await threads.fetch('activity');
			await state.fetch();
			const titles = (): Array<string> => threads.threads.map((t) => t.title);
			const replies = (): ReadonlyArray<Uuid> => state.tree.replies.get(rota.post.id) ?? [];
			assert.deepEqual(titles(), ['the swap', 'the rota']);

			// another's reply waits on both
			const first = await reply(fixture, fixture, cord.id, board, rota.post.id);
			await tab.until(() => state.waiting_count === 1, 'the push');
			assert.deepEqual(replies(), []);
			assert.deepEqual(titles(), ['the swap', 'the rota']);
			assert.strictEqual(threads.threads[1]!.reply_count, 1, 'the row counts it');
			assert.deepEqual(threads.changed, [rota.thread.id]);
			assert.deepEqual(state.show_waiting(), [first.id]);
			assert.deepEqual(threads.apply_order(), [rota.thread.id]);
			assert.deepEqual(titles(), ['the rota', 'the swap']);

			// ada's own shows at once, once, and never waits
			const own = await settled_soon(taken(state.reply(first.id, 'mine')), 'the reply');
			assert.ok(own.ok && own.post, 'written');
			await tab.until(() => threads.threads[0]!.reply_count === 2, 'its push');
			assert.isTrue(state.tree.posts.has(own.post.id));
			assert.strictEqual(state.waiting_count, 0);
			const picnic = await settled_soon(
				taken(threads.start_thread('the picnic', 'who?')),
				'the start'
			);
			assert.ok(picnic.ok);
			await tab.until(() => state.catching_up.status !== 'pending', 'anything on its way');
			assert.deepEqual(titles(), ['the picnic', 'the rota', 'the swap']);
			assert.deepEqual(threads.changed, []);

			// written while the connection is down, heard by no push
			await tab.drop();
			const missed = await reply(fixture, fixture, cord.id, board, own.post.id);
			await reply(fixture, fixture, cord.id, board, swap.post.id);
			sockets.push(await open_session_ws(ws_target, ada, { admitted: true }));
			tab.connect(sockets[1]!);
			await subscribed();
			await tab.until(
				() => state.waiting_count === 1 && threads.changed.length === 2,
				'the catch-ups'
			);
			assert.isFalse(state.tree.posts.has(missed.id));
			assert.deepEqual(titles(), ['the picnic', 'the rota', 'the swap']);
			assert.deepEqual(state.show_waiting(), [missed.id]);
			threads.apply_order();
			assert.deepEqual(titles(), ['the swap', 'the rota', 'the picnic']);
			assert.isNull(state.catching_up.error);
			assert.isNull(threads.catching_up.error);

			// a change to what's shown lands where it stands, and waits for nothing
			const where = { cord_id: cord.id, space_id: board };
			expect_output(
				await call(fixture, fixture, 'cord_forum_post_update', {
					...where,
					post_id: rota.post.id,
					title: 'the new rota',
					body: 'for spring'
				}),
				CordForumPostUpdateWritten
			);
			await tab.until(() => state.thread?.title === 'the new rota', 'the edit');
			assert.strictEqual(state.opening?.body, 'for spring');
			assert.strictEqual(state.waiting_count, 0);
			assert.deepEqual(titles(), ['the swap', 'the new rota', 'the picnic']);
			assert.deepEqual(threads.changed, []);
			expect_output(
				await call(fixture, fixture, 'cord_forum_thread_update', {
					...where,
					thread_id: rota.thread.id,
					pinned: true
				}),
				CordForumThreadUpdateOutput
			);
			await tab.until(() => state.thread?.pinned === true, 'the pin');
			assert.deepEqual(titles(), ['the swap', 'the new rota', 'the picnic']);
			assert.deepEqual(threads.changed, [rota.thread.id]);
			// every post of it deleted, it leaves the list, and its page has none
			for (const post_id of [rota.post.id, first.id, own.post.id, missed.id]) {
				assert.isFalse(state.not_found);
				expect_output(
					await call(fixture, fixture, 'cord_forum_post_delete', { ...where, post_id }),
					CordForumPostDeleteOutput
				);
			}
			await tab.until(() => state.not_found, 'the last delete');
			assert.deepEqual(titles(), ['the swap', 'the picnic']);
			assert.deepEqual(threads.changed, []);
		} finally {
			threads.dispose();
			state.dispose();
			await close_all(sockets);
		}
	});

	test('a reader counts what others write, reads it, and finds it read after a drop and in another tab', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = (await create_space(fixture, cord.id, 'forum', 'the board')) as Uuid;
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);

		let handlers: Record<string, { receive?: (event: unknown) => unknown } | undefined> = {};
		const tab = new SocketTab(
			{
				receive: (method, params) => void handlers[method]?.receive?.({ data: { input: params } }),
				sync_connection: () => subscriptions.client.sync_connection()
			},
			{ wait_ms: SETTLE_MS }
		);
		const subscriptions: CordSubscriptionsState = new CordSubscriptionsState({
			rpc: create_presence_rpc(tab),
			get_cord_ids: () => [cord.id]
		});
		handlers = create_cord_subscription_handlers(subscriptions) as typeof handlers;
		/** The calls answered, by method. */
		const answered: Array<string> = [];
		const api = Object.fromEntries(
			[
				'cord_forum_unread_find',
				'cord_forum_read_set',
				'cord_forum_read_through',
				'cord_forum_thread_read_through'
			].map((method) => [
				method,
				async (input: unknown) => {
					const output = await tab.request(method, input);
					answered.push(method);
					return output;
				}
			])
		) as unknown as ThrowingApi<FrontendActionsApi>;
		const visibility = { visible: true };
		/** What a tab of ada's holds, following the one connection. */
		const create_read = (): CordForumReadState =>
			new CordForumReadState({
				api,
				get_cord_ids: () => [cord.id],
				get_subscribed: () => subscriptions.subscribed,
				visibility,
				get_self_actor_id: () => ada.actor.id
			});
		const read = create_read();
		subscriptions.listen_all_spaces('cord_forum_event', (params) =>
			read.receive_forum_event(params)
		);
		const threads_unread = (of = read): string => of.space_unread(board)?.count ?? '0';

		const sockets = [await open_session_ws(ws_target, ada, { admitted: true })];
		try {
			tab.connect(sockets[0]!);
			subscriptions.sync();
			await tab.until(() => subscriptions.subscribed_since(cord.id) !== null, 'the subscription');
			read.sync();
			const rota = await start(fixture, fixture, cord.id, board, 'the rota');
			const first = await reply(fixture, fixture, cord.id, board, rota.post.id);
			const swap = await start(fixture, fixture, cord.id, board, 'the swap');
			await tab.until(() => threads_unread() === '2', 'both threads');
			await tab.until(() => read.thread_unread(board, rota.thread.id) === '2', 'both posts');

			// ada's own is never unread, and reading one sends it as the page hides
			await reply(fixture, ada, cord.id, board, rota.post.id);
			read.mark_seen(board, rota.thread.id, [rota.post.seq]);
			visibility.visible = false;
			read.sync();
			assert.strictEqual(read.thread_unread(board, rota.thread.id), '1');
			await tab.until(() => answered.includes('cord_forum_read_set'), 'the mark');

			// another of her tabs finds it so
			visibility.visible = true;
			const other = create_read();
			other.sync();
			await tab.until(() => threads_unread(other) === '2', "the other tab's list");
			assert.deepEqual(other.thread(board, rota.thread.id)?.seqs, [first.seq]);
			await other.mark_thread_read(cord.id, board, rota.thread.id, first.seq);
			assert.strictEqual(threads_unread(other), '1');

			// written while the connection is down, heard by no push
			await tab.drop();
			const missed = await reply(fixture, fixture, cord.id, board, swap.post.id);
			sockets.push(await open_session_ws(ws_target, ada, { admitted: true }));
			tab.connect(sockets[1]!);
			await tab.until(() => subscriptions.subscribed_since(cord.id) !== null, 'the subscription');
			read.sync();
			await tab.until(() => read.thread_unread(board, swap.thread.id) === '2', 'the missed one');
			assert.strictEqual(threads_unread(), '1', 'the rota was read in the other tab');
			assert.deepEqual(read.thread(board, swap.thread.id)?.seqs, [swap.post.seq, missed.seq]);

			await read.mark_space_read(board);
			assert.isNull(read.marking_space.error(board));
			assert.strictEqual(threads_unread(), '0');
			const late = await reply(fixture, fixture, cord.id, board, swap.post.id);
			await tab.until(() => threads_unread() === '1', 'one posted since');
			assert.deepEqual(read.thread(board, swap.thread.id)?.seqs, [late.seq]);
		} finally {
			read.reset();
			await close_all(sockets);
		}
	});

	test('a reader counts the unread posts that mention them, as edits turn them, a drop between', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = (await create_space(fixture, cord.id, 'forum', 'the board')) as Uuid;
		const where = { cord_id: cord.id, space_id: board };
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);

		let handlers: Record<string, { receive?: (event: unknown) => unknown } | undefined> = {};
		const tab = new SocketTab(
			{
				receive: (method, params) => void handlers[method]?.receive?.({ data: { input: params } }),
				sync_connection: () => subscriptions.client.sync_connection()
			},
			{ wait_ms: SETTLE_MS }
		);
		const subscriptions: CordSubscriptionsState = new CordSubscriptionsState({
			rpc: create_presence_rpc(tab),
			get_cord_ids: () => [cord.id]
		});
		handlers = create_cord_subscription_handlers(subscriptions) as typeof handlers;
		const api = Object.fromEntries(
			[
				'cord_forum_unread_find',
				'cord_forum_read_set',
				'cord_forum_read_through',
				'cord_forum_thread_read_through'
			].map((method) => [method, (input: unknown) => tab.request(method, input)])
		) as unknown as ThrowingApi<FrontendActionsApi>;
		const read = new CordForumReadState({
			api,
			get_cord_ids: () => [cord.id],
			get_subscribed: () => subscriptions.subscribed,
			visibility: { visible: true },
			get_self_actor_id: () => ada.actor.id
		});
		subscriptions.listen_all_spaces('cord_forum_event', (params) =>
			read.receive_forum_event(params)
		);
		const mentioned = (): boolean => read.space_unread(board)?.mentions ?? false;
		/** The owner edits `post_id`'s body. */
		const edit = async (post_id: string, body: string): Promise<void> => {
			expect_output(
				await call(fixture, fixture, 'cord_forum_post_update', { ...where, post_id, body }),
				CordForumPostUpdateWritten
			);
		};

		const sockets = [await open_session_ws(ws_target, ada, { admitted: true })];
		try {
			tab.connect(sockets[0]!);
			subscriptions.sync();
			await tab.until(() => subscriptions.subscribed_since(cord.id) !== null, 'the subscription');
			read.sync();
			const { thread, post } = expect_output(
				await call(fixture, fixture, 'cord_forum_thread_create', {
					...where,
					title: 'the rota',
					body: 'who takes the watering?',
					nonce: crypto.randomUUID()
				}),
				CordForumThreadCreateWritten
			);
			const named = expect_output(
				await call(fixture, fixture, 'cord_forum_post_create', {
					...where,
					parent_id: post.id,
					body: '@ada could you?',
					nonce: crypto.randomUUID()
				}),
				CordForumPostCreateWritten
			).post;
			await tab.until(() => read.thread_unread(board, thread.id) === '2', 'both posts');
			await tab.until(mentioned, 'the mention');
			assert.strictEqual(read.space_unread(board)?.words, '1 unread thread, 1 mentioning you');
			assert.strictEqual(read.thread_mentions(board, thread.id), 1);

			// an edit drops the name, another adds it to the opening post
			await edit(named.id, 'could someone?');
			await tab.until(() => !mentioned(), 'the edit dropping it');
			await edit(post.id, 'who takes the watering, @ADA?');
			await tab.until(mentioned, 'the edit adding it');
			assert.isTrue(read.thread(board, thread.id)?.mentions_you(post.seq));

			// edited both ways while the connection is down, heard by no push
			await tab.drop();
			await edit(post.id, 'who takes the watering?');
			await edit(named.id, '@ada, could you after all?');
			sockets.push(await open_session_ws(ws_target, ada, { admitted: true }));
			tab.connect(sockets[1]!);
			await tab.until(() => subscriptions.subscribed_since(cord.id) !== null, 'the subscription');
			read.sync();
			await tab.until(
				() => read.thread(board, thread.id)?.mentions_you(named.seq) === true,
				'the reply naming her again'
			);
			assert.isFalse(read.thread(board, thread.id)?.mentions_you(post.seq));
			assert.strictEqual(read.thread_mentions(board, thread.id), 1);

			// read, it counts no more
			read.mark_seen(board, thread.id, [named.seq]);
			assert.isFalse(mentioned());
			assert.strictEqual(read.thread_unread(board, thread.id), '1');
		} finally {
			read.reset();
			await close_all(sockets);
		}
	});
});
