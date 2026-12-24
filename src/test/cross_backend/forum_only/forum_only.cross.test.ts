import { assert, describe, test } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import type { RequestResponseActionSpec } from '@fuzdev/fuz_app/actions/action_spec.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { create_db } from '@fuzdev/fuz_app/db/create_db.ts';
import { expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import { open_session_ws } from '@fuzdev/fuz_app/testing/cross_backend/ws_endpoint.ts';
import { is_notification_with } from '@fuzdev/fuz_app/testing/transports/ws_client.ts';
import { PresenceWatchOutput } from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import { assert_frontend_specs_registered } from '@fuzdev/fuz_app/testing/cross_backend/action_manifest_parity.ts';

import { cord_kind_action_specs, to_cord_action_specs } from '#lib/action_specs.ts';
import {
	CordForumEventParams,
	CordForumPostCreateOutput,
	CordHoldContextFindOutput,
	CordForumPostCreateWritten,
	CordForumPostFindOutput,
	CordForumReadSetOutput,
	CordForumThreadCreateWritten,
	CordForumThreadFindOutput,
	CordForumUnreadFindOutput,
	CordSpaceKind,
	CordSpaceFindOutput,
	type CordKindMounts
} from '#lib/cord_action_specs.ts';

import {
	ABSENT_METHOD,
	answers_by_transport,
	call,
	create_cord,
	create_cord_approving,
	create_space,
	join_cord,
	setup_test,
	ws_target
} from '../cord_cross_helpers.ts';

/**
 * A forum-only build, end to end: `testing_cordd` with the forum alone
 * mounted (`CORD_TESTING_KINDS`), as a forum site's binary would mount it.
 * The forum's verbs work, a thread and its replies at depth read back in
 * both orders; a member who joins starts read through it, with no chat to
 * read through, and reads what comes after, a reply naming them a mention; a line's and chat's verbs answer exactly as a method no
 * server mounts does, over HTTP and over `/api/ws`; chat's file routes
 * aren't there, answering as an unrouted path; space create refuses a line
 * and a chat as kinds it doesn't know, and makes a forum; a subscription to
 * a cord and its roster work, and it hears a thread and a reply as they're
 * written (`cord_forum_event`); a held reply's context reads, its thread's
 * title and its parent, with no chat to read; the registry is the
 * frontend's specs for the forum alone (`to_cord_action_specs`); and
 * `/ready` passes with the forum's tables and none of chat's in the
 * database.
 */

const handle = inject_backend_handle();

/** What this backend mounts (`CORD_FORUM_ONLY_TESTING_KINDS`), as the frontend names it. */
const MOUNTS: CordKindMounts = { line: false, chat: false, forum: true };

/** The kinds this server leaves out. */
const unmounted_kinds = CordSpaceKind.def.filter((kind) => !MOUNTS[kind]);

/** The left-out kinds' own requests. */
const unmounted_methods = unmounted_kinds.flatMap((kind) =>
	cord_kind_action_specs[kind]
		.filter((spec): spec is RequestResponseActionSpec => spec.kind === 'request_response')
		.map((spec) => spec.method)
);

describe('a forum-only build', () => {
	test('a thread and its replies at depth read back, in both orders', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const start = async (title: string): Promise<CordForumThreadCreateWritten> =>
			expect_output(
				await call(fixture, fixture, 'cord_forum_thread_create', {
					cord_id: cord.id,
					space_id: board,
					title,
					body: `about ${title}`,
					nonce: crypto.randomUUID()
				}),
				CordForumThreadCreateWritten
			);
		const reply = async (parent_id: string): Promise<CordForumPostCreateWritten['post']> =>
			expect_output(
				await call(fixture, fixture, 'cord_forum_post_create', {
					cord_id: cord.id,
					space_id: board,
					parent_id,
					body: 'a reply',
					nonce: crypto.randomUUID()
				}),
				CordForumPostCreateWritten
			).post;
		const picnic = await start('the picnic');
		await start('the rota');
		const first = await reply(picnic.post.id);
		const second = await reply(first.id);
		assert.deepEqual([first.depth, second.depth], [1, 2]);

		const titles = async (order: string): Promise<Array<string>> =>
			expect_output(
				await call(fixture, fixture, 'cord_forum_thread_find', {
					cord_id: cord.id,
					space_id: board,
					order
				}),
				CordForumThreadFindOutput
			).threads.map((t) => t.title);
		assert.deepEqual(await titles('activity'), ['the picnic', 'the rota']);
		assert.deepEqual(await titles('new'), ['the rota', 'the picnic']);

		const { posts } = expect_output(
			await call(fixture, fixture, 'cord_forum_post_find', {
				cord_id: cord.id,
				space_id: board,
				thread_id: picnic.thread.id
			}),
			CordForumPostFindOutput
		);
		assert.deepEqual(posts, [picnic.post, first, second]);
	});

	test('a member who joins has nothing unread, then reads what comes after', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = (await create_space(fixture, cord.id, 'forum', 'the board')) as Uuid;
		const where = { cord_id: cord.id, space_id: board };
		const start = async (title: string): Promise<CordForumThreadCreateWritten> =>
			expect_output(
				await call(fixture, fixture, 'cord_forum_thread_create', {
					...where,
					title,
					body: title,
					nonce: crypto.randomUUID()
				}),
				CordForumThreadCreateWritten
			);
		await start('before');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const unread = async (): Promise<CordForumUnreadFindOutput['spaces']> =>
			expect_output(
				await call(fixture, ada, 'cord_forum_unread_find', { cord_id: cord.id }),
				CordForumUnreadFindOutput
			).spaces;
		assert.deepEqual(await unread(), [
			{ space_id: board, last_seq: 1, threads: [], has_more: false }
		]);
		const { thread, post } = await start('after');
		assert.deepEqual((await unread())[0]!.threads, [
			{ thread_id: thread.id, seqs: [post.seq], has_more: false, mentions: [] }
		]);
		// a reply naming her mentions her, stored in the forum's own table
		const { post: named } = expect_output(
			await call(fixture, fixture, 'cord_forum_post_create', {
				...where,
				parent_id: post.id,
				body: '@ada, this one',
				nonce: crypto.randomUUID()
			}),
			CordForumPostCreateWritten
		);
		assert.deepEqual(named.mentions, [ada.actor.id]);
		assert.deepEqual((await unread())[0]!.threads, [
			{
				thread_id: thread.id,
				seqs: [post.seq, named.seq],
				has_more: false,
				mentions: [named.seq]
			}
		]);
		expect_output(
			await call(fixture, ada, 'cord_forum_read_set', {
				...where,
				thread_id: thread.id,
				seqs: [post.seq, named.seq]
			}),
			CordForumReadSetOutput
		);
		assert.deepEqual((await unread())[0]!.threads, []);
	});

	test("a held reply reads what it's about, with no chat mounted", async () => {
		const fixture = await setup_test();
		const cord = await create_cord_approving(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const ada = await fixture.create_account({ username: 'ada' });
		await join_cord(fixture, cord.id, ada);
		const thread = expect_output(
			await call(fixture, fixture, 'cord_forum_thread_create', {
				cord_id: cord.id,
				space_id: board,
				title: 'the picnic',
				body: 'who brings what?',
				nonce: crypto.randomUUID()
			}),
			CordForumThreadCreateWritten
		);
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
		const { contexts } = expect_output(
			await call(fixture, fixture, 'cord_hold_context_find', {
				cord_id: cord.id,
				hold_ids: [replied.hold.id]
			}),
			CordHoldContextFindOutput
		);
		assert.deepEqual(contexts, [
			{
				hold_id: replied.hold.id,
				thread_title: 'the picnic',
				replaces: null,
				answers: {
					post_id: thread.post.id,
					author_id: thread.post.author_id,
					body: 'who brings what?',
					deleted: false
				}
			}
		]);
	});

	test("a line's and chat's verbs answer as a method no server mounts", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const params = { cord_id: cord.id, space_id: cord.id };
		assert.isNotEmpty(unmounted_methods, 'the kinds have verbs to leave out');
		const control = await answers_by_transport(fixture, ABSENT_METHOD, params);
		for (const [label, answer] of Object.entries(control)) {
			assert.match(answer, /method not found/i, label);
		}
		for (const method of unmounted_methods) {
			assert.deepEqual(await answers_by_transport(fixture, method, params), control, method);
		}
	});

	test("chat's file routes aren't there, answering as an unrouted path", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const space_id = crypto.randomUUID();
		/** `path` as the keeper's session, posting `bytes` when given, else a read. */
		const answer = async (
			path: string,
			bytes?: Uint8Array<ArrayBuffer>
		): Promise<{ status: number; body: string }> => {
			const res = await fixture.fresh_transport()(
				path,
				bytes
					? {
							method: 'POST',
							headers: {
								...fixture.create_session_headers(),
								'content-type': 'application/octet-stream'
							},
							body: bytes
						}
					: { method: 'GET', headers: fixture.create_session_headers() }
			);
			return { status: res.status, body: await res.text() };
		};
		const bytes = new Uint8Array([1, 2, 3]);
		const query = `cord_id=${cord.id}&space_id=${space_id}&name=a.txt&content_type=text/plain`;
		const unrouted_upload = await answer(`/api/attachments_absent_probe?${query}`, bytes);
		assert.strictEqual(unrouted_upload.status, 404);
		assert.deepEqual(await answer(`/api/attachments?${query}`, bytes), unrouted_upload, 'upload');

		const read = `${cord.id}/${space_id}/${crypto.randomUUID()}/0`;
		const unrouted_read = await answer(`/api/attachments_absent_probe/${read}`);
		assert.strictEqual(unrouted_read.status, 404);
		assert.deepEqual(await answer(`/api/attachments/${read}`), unrouted_read, 'read');
	});

	test('space create refuses a line and a chat as kinds it does not know, and makes a forum', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const create = async (kind: string): Promise<string> => {
			const { status, ok, result, error } = await call(fixture, fixture, 'cord_space_create', {
				cord_id: cord.id,
				kind,
				name: 'the room'
			});
			assert.ok(!ok, `${kind}: refused`);
			return JSON.stringify({ status, result, error }).replaceAll(`"${kind}"`, '"<kind>"');
		};
		const unknown = await create('lounge');
		assert.isNotEmpty(unmounted_kinds);
		for (const kind of unmounted_kinds) {
			assert.strictEqual(await create(kind), unknown, kind);
		}
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const { spaces } = expect_output(
			await call(fixture, fixture, 'cord_space_find', { cord_id: cord.id }),
			CordSpaceFindOutput
		);
		assert.deepEqual(
			spaces.map((s) => [s.id, s.kind]),
			[[board, 'forum']]
		);
	});

	test('a subscription to a cord and its roster work, the forum pushes to it, and the frontend expects no chat or line push', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const board = await create_space(fixture, cord.id, 'forum', 'the board');
		const socket = await open_session_ws(ws_target, fixture, { admitted: true });
		/** The push of the post `post_id`, once it comes. */
		const pushed = async (post_id: string): Promise<CordForumEventParams> => {
			const frame = await socket.wait_for(
				is_notification_with<CordForumEventParams>(
					'cord_forum_event',
					(p) => p.post?.id === post_id
				),
				5000
			);
			return parse_or_throw(CordForumEventParams, frame.params);
		};
		try {
			const answered = await socket.request('presence_watch', {
				set_ids: [cord.id, crypto.randomUUID()]
			});
			const { snapshots } = parse_or_throw(PresenceWatchOutput, answered);
			assert.deepEqual(
				snapshots.map((snapshot) => [snapshot.set_id, snapshot.members]),
				[[cord.id, []]]
			);
			await socket.request('cord_presence_set', { visible: true });
			const held = await socket.request('presence_hold', { set_ids: [cord.id] });
			assert.deepEqual(held, { set_ids: [cord.id] });

			const where = { cord_id: cord.id, space_id: board as Uuid };
			const { thread, post: opening } = expect_output(
				await call(fixture, fixture, 'cord_forum_thread_create', {
					...where,
					title: 'the picnic',
					body: 'who brings what?',
					nonce: crypto.randomUUID()
				}),
				CordForumThreadCreateWritten
			);
			assert.deepEqual(await pushed(opening.id), { ...where, thread, post: opening });
			const { post } = expect_output(
				await call(fixture, fixture, 'cord_forum_post_create', {
					...where,
					parent_id: opening.id,
					body: 'plates',
					nonce: crypto.randomUUID()
				}),
				CordForumPostCreateWritten
			);
			const replied = await pushed(post.id);
			assert.deepEqual(replied.post, post);
			assert.strictEqual(replied.thread.id, thread.id);
			assert.strictEqual(replied.thread.reply_count, 1);
			assert.strictEqual(replied.thread.activity_seq, post.seq);
		} finally {
			await socket.close();
		}
		const methods = to_cord_action_specs(MOUNTS).map((spec) => spec.method);
		for (const method of ['cord_chat_event', 'cord_chat_reaction_event', 'room_watch_ended']) {
			assert.notInclude(methods, method);
		}
		for (const method of [
			'presence_joined',
			'presence_left',
			'cord_spaces_changed',
			'cord_forum_event'
		]) {
			assert.include(methods, method);
		}
		assert.include(methods, 'cord_forum_thread_create');
	});

	test("registers the frontend's specs for the forum alone", async () => {
		await assert_frontend_specs_registered(handle, to_cord_action_specs(MOUNTS));
	});

	test("is ready with the forum's tables and none of chat's", async () => {
		const fixture = await setup_test();
		const res = await fixture.fresh_transport({ origin: null })('/ready', { method: 'GET' });
		assert.strictEqual(res.status, 200);
		assert.deepEqual(await res.json(), { ready: true });

		const database_url = handle.config.env.DATABASE_URL;
		assert.ok(database_url, 'the backend names its database');
		const { db, close } = await create_db(database_url);
		try {
			const tables = (
				await db.query<{ table_name: string }>(
					`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
				)
			).map((row) => row.table_name);
			assert.include(tables, 'cord_ban', 'the base chain migrated');
			for (const table of [
				'cord_forum_space',
				'cord_forum_thread',
				'cord_forum_post',
				'cord_forum_thread_read',
				'cord_forum_post_read'
			]) {
				assert.include(tables, table, 'the cord_forum namespace migrated');
			}
			assert.deepEqual(
				tables.filter((table) => table.startsWith('cord_chat')),
				[],
				"the cord_chat namespace didn't migrate"
			);
		} finally {
			await close();
		}
	});
});
