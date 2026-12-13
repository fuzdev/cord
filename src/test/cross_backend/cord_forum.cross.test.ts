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
	CordForumPostCreateOutput,
	CordForumPostListOutput,
	CordForumThreadCreateOutput,
	CordForumThreadListOutput,
	CordInviteAcceptOutput,
	CordSpaceCreateOutput,
	CordSpaceListOutput,
	ERROR_CORD_FORUM_POST_BODY_INVALID,
	ERROR_CORD_FORUM_POST_NOT_FOUND,
	ERROR_CORD_FORUM_THREAD_NOT_FOUND,
	ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
	ERROR_CORD_NOT_FOUND,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordSpaceKind
} from '#lib/cord_action_specs.ts';

/**
 * A cord's forum spaces end to end against a spawned `testing_cordd`: a
 * member starts a thread and replies to it, over HTTP and over `/api/ws`,
 * the tree coming back oldest first with each reply one deeper than its
 * parent and the thread's activity and count moved; threads list by
 * activity and newest first, paging; a nonce's repeat answers what it first
 * wrote, and one used for the other shape is refused with no reason; the
 * title and body refusals carry their reasons; a member's token reads but
 * can't write; anyone outside the cord gets `cord_not_found`, a member
 * naming a space that isn't a forum space of the cord `cord_space_not_found`,
 * and a thread or post the space doesn't hold its own not-found; and a
 * forum space lists among the cord's spaces. Each test starts from a fresh
 * keeper and no cords (`_testing_reset`).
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

/** Start a thread titled `title` in `space_id` as `caller`. */
const start = async (
	fixture: Fixture,
	caller: Caller,
	cord_id: string,
	space_id: string,
	title: string
): Promise<CordForumThreadCreateOutput> =>
	expect_output(
		await call(fixture, caller, 'cord_forum_thread_create', {
			cord_id,
			space_id,
			title,
			body: `about ${title}`,
			nonce: crypto.randomUUID()
		}),
		CordForumThreadCreateOutput
	);

/** Reply to `parent_id` in `space_id` as `caller`. */
const reply = async (
	fixture: Fixture,
	caller: Caller,
	cord_id: string,
	space_id: string,
	parent_id: string
): Promise<CordForumPostCreateOutput['post']> =>
	expect_output(
		await call(fixture, caller, 'cord_forum_post_create', {
			cord_id,
			space_id,
			parent_id,
			body: 'a reply',
			nonce: crypto.randomUUID()
		}),
		CordForumPostCreateOutput
	).post;

describe('cord forum', () => {
	test('a member starts a thread, replies make a tree, and the cord reads it back', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, cord.id, ada);

		const { thread, post } = expect_output(
			await call(fixture, ada, 'cord_forum_thread_create', {
				cord_id: cord.id,
				space_id: board,
				title: '  the picnic ',
				body: ' who brings what?\n',
				nonce: 'the-picnic'
			}),
			CordForumThreadCreateOutput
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
			await call(fixture, fixture, 'cord_forum_post_list', {
				cord_id: cord.id,
				space_id: board,
				thread_id: thread.id
			}),
			CordForumPostListOutput
		);
		assert.deepEqual(listed.posts, [post, first, second]);
		assert.isFalse(listed.has_more);
		assert.strictEqual(listed.thread.reply_count, 2);
		assert.strictEqual(listed.thread.activity_seq, second.seq);

		// a page after a cursor
		const page = expect_output(
			await call(fixture, ada, 'cord_forum_post_list', {
				cord_id: cord.id,
				space_id: board,
				thread_id: thread.id,
				after_seq: post.seq,
				limit: 1
			}),
			CordForumPostListOutput
		);
		assert.deepEqual(page.posts, [first]);
		assert.isTrue(page.has_more);

		// the forum space lists among the cord's spaces
		const { spaces } = expect_output(
			await call(fixture, ada, 'cord_space_list', { cord_id: cord.id }),
			CordSpaceListOutput
		);
		assert.deepEqual(
			spaces.map((s) => [s.id, s.kind]),
			[[board, 'forum']]
		);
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
				await call(fixture, fixture, 'cord_forum_thread_list', {
					cord_id: cord.id,
					space_id: board,
					...params
				}),
				CordForumThreadListOutput
			);
			return [listed.threads.map((t) => t.title), listed.has_more];
		};
		assert.deepEqual(await list({ order: 'activity' }), [['a', 'c', 'b'], false]);
		assert.deepEqual(await list({ order: 'activity', limit: 2 }), [['a', 'c'], true]);
		const [, c] = expect_output(
			await call(fixture, fixture, 'cord_forum_thread_list', {
				cord_id: cord.id,
				space_id: board,
				order: 'activity',
				limit: 2
			}),
			CordForumThreadListOutput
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
			await call(fixture, fixture, 'cord_forum_thread_list', {
				cord_id: cord.id,
				space_id: board,
				order: 'new',
				before_activity_seq: 3
			}),
			"the activity order's cursor on the new order"
		);
	});

	test('a session socket carries forum writes and reads', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const socket = await open_session_ws(target_ws, fixture, { admitted: false });
		try {
			const { thread, post } = parse_or_throw(
				CordForumThreadCreateOutput,
				await socket.request('cord_forum_thread_create', {
					cord_id: cord.id,
					space_id: board,
					title: 'over the socket',
					body: 'hello',
					nonce: crypto.randomUUID()
				})
			);
			const { post: answer } = parse_or_throw(
				CordForumPostCreateOutput,
				await socket.request('cord_forum_post_create', {
					cord_id: cord.id,
					space_id: board,
					parent_id: post.id,
					body: 'hello back',
					nonce: crypto.randomUUID()
				})
			);
			const listed = parse_or_throw(
				CordForumThreadListOutput,
				await socket.request('cord_forum_thread_list', {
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
				CordForumPostListOutput,
				await socket.request('cord_forum_post_list', {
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
		const first = expect_output(await thread_create('first', 't-1'), CordForumThreadCreateOutput);
		assert.deepEqual(
			expect_output(await thread_create('again', 't-1'), CordForumThreadCreateOutput),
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
			CordForumPostCreateOutput
		);
		assert.deepEqual(
			expect_output(await reply_create(answered.post.id, 'r-1'), CordForumPostCreateOutput),
			answered
		);
		assert_invalid_params(await reply_create(first.post.id, 't-1'), "a thread's nonce on a reply");
		assert_invalid_params(await thread_create('third', 'r-1'), "a reply's nonce on a thread");
		// nothing more was numbered
		assert.strictEqual(
			expect_output(await thread_create('fourth', 't-4'), CordForumThreadCreateOutput).thread.seq,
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

	test("a member's API token reads but can't write", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, cord.id, ada);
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
		const threads = expect_output(
			await bearer('cord_forum_thread_list', {
				cord_id: cord.id,
				space_id: board,
				order: 'activity'
			}),
			CordForumThreadListOutput
		);
		assert.deepEqual(
			threads.threads.map((t) => t.id),
			[thread.id]
		);
		const posts = expect_output(
			await bearer('cord_forum_post_list', {
				cord_id: cord.id,
				space_id: board,
				thread_id: thread.id
			}),
			CordForumPostListOutput
		);
		assert.deepEqual(posts.posts, [post], 'nothing was written');
	});

	test('the masks: the cord, then the space, then the thread or post', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const sibling = await create_space(fixture, cord.id, 'forum', 'the sibling');
		const table = await create_space(fixture, cord.id, 'chat', 'the table');
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, cord.id, ada);
		const outsider = await fixture.create_account({ username: 'bea' });
		const ours = await start(fixture, fixture, cord.id, board, 'ours');
		const theirs = await start(fixture, fixture, cord.id, sibling, 'theirs');
		const every = (space_id: string, thread_id: string, parent_id: string) =>
			[
				[
					'cord_forum_thread_create',
					{ cord_id: cord.id, space_id, title: 't', body: 'b', nonce: crypto.randomUUID() }
				],
				['cord_forum_thread_list', { cord_id: cord.id, space_id, order: 'new' }],
				[
					'cord_forum_post_create',
					{ cord_id: cord.id, space_id, parent_id, body: 'b', nonce: crypto.randomUUID() }
				],
				['cord_forum_post_list', { cord_id: cord.id, space_id, thread_id }]
			] as const;
		for (const [method, params] of every(board, ours.thread.id, ours.post.id)) {
			assert_refused(await call(fixture, outsider, method, params), ERROR_CORD_NOT_FOUND);
		}
		for (const space of [table, crypto.randomUUID()]) {
			for (const [method, params] of every(space, ours.thread.id, ours.post.id)) {
				assert_refused(await call(fixture, ada, method, params), ERROR_CORD_SPACE_NOT_FOUND);
			}
		}
		for (const [thread_id, post_id] of [
			[theirs.thread.id, theirs.post.id],
			[crypto.randomUUID(), crypto.randomUUID()]
		]) {
			const [, , [post_method, post_params], [list_method, list_params]] = every(
				board,
				thread_id!,
				post_id!
			);
			assert_refused(
				await call(fixture, ada, post_method, post_params),
				ERROR_CORD_FORUM_POST_NOT_FOUND
			);
			assert_refused(
				await call(fixture, ada, list_method, list_params),
				ERROR_CORD_FORUM_THREAD_NOT_FOUND
			);
		}
	});
});
