import { assert, describe, test } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import type { TestAccount } from '@fuzdev/fuz_app/testing/test_app.ts';
import { cross_rpc_call, expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '@fuzdev/fuz_app/http/error_schemas.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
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
	call,
	create_cord,
	mint,
	request_rpc,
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
	CordSpaceUpdateOutput,
	ERROR_CORD_FORUM_POST_BODY_INVALID,
	ERROR_CORD_FORUM_POST_NOT_FOUND,
	ERROR_CORD_FORUM_THREAD_NOT_FOUND,
	ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
	ERROR_CORD_NOT_FOUND,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordSpaceKind
} from '#lib/cord_action_specs.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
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
 * title and body refusals carry their reasons; a member's token reads but
 * can't write; anyone outside the cord gets `cord_not_found`, a member
 * naming a space that isn't a forum space of the cord `cord_space_not_found`,
 * and a thread or post the space doesn't hold its own not-found; and a
 * forum space lists among the cord's spaces. The client's own states over a
 * socket (`CordForumThreadsState`, `CordForumThreadState`) list threads in
 * both orders and page, start a thread, load every page of a thread longer
 * than one, reply at depth, and catch up past the tail on another member's
 * reply; a send whose outcome was unknown, sent again, answers what it first
 * wrote; a space closed to the reader reads as gone to each state; every
 * send settles promptly, never left pending; and hearing the cord through
 * `CordSubscriptionsState`, both hold what another member writes until it's
 * asked for, show their own at once, and catch up on what was written while
 * the connection was down. Each test starts from a fresh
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
	cord_forum_thread_list: (input: unknown) => Promise<unknown>;
	cord_forum_thread_create: (input: unknown) => Promise<unknown>;
	cord_forum_post_list: (input: unknown) => Promise<unknown>;
	cord_forum_post_create: (input: unknown) => Promise<unknown>;
}

const socket_forum_api = (socket: WsTransportClient): ForumSocketApi => ({
	cord_forum_thread_list: (input) => request_rpc(socket, 'cord_forum_thread_list', input),
	cord_forum_thread_create: (input) => request_rpc(socket, 'cord_forum_thread_create', input),
	cord_forum_post_list: (input) => request_rpc(socket, 'cord_forum_post_list', input),
	cord_forum_post_create: (input) => request_rpc(socket, 'cord_forum_post_create', input)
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
		await join(fixture, cord.id, ada);
		const started = [];
		for (const title of ['a', 'b', 'c']) {
			started.push(await start(fixture, fixture, cord.id, board, title));
		}
		// a reply moves "a" up
		await reply(fixture, fixture, cord.id, board, started[0]!.post.id);
		const socket = await open_session_ws(target_ws, ada, { admitted: true });
		try {
			const api = socket_forum_api(socket);
			// the state asks for the server's default page; two a page makes it page here
			const threads = new CordForumThreadsState({
				api: as_api({
					...api,
					cord_forum_thread_list: (input) =>
						api.cord_forum_thread_list({ ...(input as object), limit: 2 })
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
			assert.ok(settled.ok);
			assert.strictEqual(settled.thread.author_id, ada.actor.id);
			assert.deepEqual(titles(), ['the picnic', 'a', 'c', 'b']);

			await threads.fetch('new');
			assert.deepEqual(titles(), ['the picnic', 'c']);
			await threads.load_more();
			assert.deepEqual(titles(), ['the picnic', 'c', 'b', 'a']);
			assert.isFalse(threads.has_more);
			assert.isNull(threads.list.error);
			assert.isNull(threads.more.error);
		} finally {
			await socket.close();
		}
	});

	test('a thread loads every page, replies at depth, and catches up past its tail', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = (await create_space(fixture, cord.id, 'forum', 'the board')) as Uuid;
		const ada = await fixture.create_account({ username: 'ada' });
		await join(fixture, cord.id, ada);
		const { thread, post: opening } = await start(fixture, fixture, cord.id, board, 'the rota');
		// a chain four deep under the opening post
		let parent = opening.id;
		for (let i = 0; i < 4; i++) parent = (await reply(fixture, fixture, cord.id, board, parent)).id;
		const socket = await open_session_ws(target_ws, ada, { admitted: true });
		try {
			const api = socket_forum_api(socket);
			const pages: Array<unknown> = [];
			const state = new CordForumThreadState({
				api: as_api({
					...api,
					cord_forum_post_list: (input) => {
						pages.push((input as { after_seq: number }).after_seq);
						return api.cord_forum_post_list(input);
					}
				}),
				cord_id: cord.id,
				space_id: board,
				thread_id: thread.id,
				page_size: 2
			});
			await state.fetch();
			assert.isTrue(state.loaded);
			assert.isNull(state.list.error);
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
			assert.ok(settled.ok);
			assert.strictEqual(settled.post.depth, 5);
			assert.strictEqual(settled.post.author_id, ada.actor.id);
			assert.isTrue(state.tree.posts.has(settled.post.id), 'the reply joins the tree');
			assert.isFalse(state.tree.posts.has(theirs.id), 'not yet read');
			assert.strictEqual(state.tree.loaded_through_seq, through, 'the cursor stays');

			// the catch-up reads past the tail: theirs, and the own reply once
			pages.length = 0;
			await state.catch_up();
			assert.isNull(state.catching_up.error);
			assert.isFalse(state.tree.posts.has(theirs.id), 'theirs waits');
			assert.deepEqual(state.show_waiting(), [theirs.id]);
			assert.strictEqual(state.tree.posts.size, 7);
			assert.deepEqual(depths(), [0, 1, 2, 3, 4, 1, 5]);
			assert.strictEqual(state.thread?.reply_count, 6);
			assert.strictEqual(state.tree.loaded_through_seq, settled.post.seq);
			assert.deepEqual(pages, [through]);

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
		const socket = await open_session_ws(target_ws, fixture, { admitted: true });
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
			assert.ok(again.ok);
			const listed = expect_output(
				await call(fixture, fixture, 'cord_forum_thread_list', {
					cord_id: cord.id,
					space_id: board,
					order: 'new'
				}),
				CordForumThreadListOutput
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
			assert.ok(reply_again.ok);
			const posts = expect_output(
				await call(fixture, fixture, 'cord_forum_post_list', {
					cord_id: cord.id,
					space_id: board,
					thread_id: again.thread.id
				}),
				CordForumPostListOutput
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
		await join(fixture, cord.id, bea);
		const { thread, post: opening } = await start(fixture, fixture, cord.id, board, 'the rota');
		const socket = await open_session_ws(target_ws, bea, { admitted: true });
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
			assert.strictEqual(rpc_error_reason(threads.list.error_data), ERROR_CORD_SPACE_NOT_FOUND);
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
		await join(fixture, cord.id, ada);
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
			cord_forum_thread_list: (input: unknown) => tab.request('cord_forum_thread_list', input),
			cord_forum_thread_create: (input: unknown) => tab.request('cord_forum_thread_create', input),
			cord_forum_post_list: (input: unknown) => tab.request('cord_forum_post_list', input),
			cord_forum_post_create: (input: unknown) => tab.request('cord_forum_post_create', input)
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

		const sockets = [await open_session_ws(target_ws, ada, { admitted: true })];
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
			assert.ok(own.ok);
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
			sockets.push(await open_session_ws(target_ws, ada, { admitted: true }));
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
		} finally {
			threads.dispose();
			state.dispose();
			await Promise.all(sockets.map((socket) => socket.close()));
		}
	});
});
