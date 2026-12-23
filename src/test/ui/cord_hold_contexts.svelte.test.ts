import { assert, describe, test } from 'vitest';
import { create_stub_api } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { wait } from '@fuzdev/fuz_util/async.ts';

import { CORD_HOLD_CONTEXT_IDS_MAX, type CordHoldContextJson } from '#lib/cord_action_specs.ts';
import { CordHoldContexts } from '#lib/ui/cord_hold_contexts.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { create_chat_hold, create_forum_hold, to_row_id as id } from './cord_fixtures.ts';

type Api = ThrowingApi<FrontendActionsApi>;

const CORD = '11111111-1111-4111-8111-111111111111' as Uuid;
const THREAD = '33333333-3333-4333-8333-333333333333' as Uuid;

/** A reply's context: its thread's title and its parent. */
const reply_context = (
	hold_id: Uuid,
	parent_id: Uuid,
	body = 'the parent'
): CordHoldContextJson => ({
	hold_id,
	thread_title: 'the porch',
	replaces: null,
	answers: { post_id: parent_id, author_id: null, body, deleted: false }
});

/** A read's input, as the stub sees it. */
interface ContextListInput {
	cord_id: string;
	hold_ids: Array<string>;
}

/** Contexts answered by `answer`, every read's input kept in `asked`. */
const create_contexts = (
	answer: (input: ContextListInput) => Promise<{ contexts: Array<CordHoldContextJson> }>
) => {
	const asked: Array<Array<Uuid>> = [];
	const contexts = new CordHoldContexts({
		cord_id: CORD,
		api: create_stub_api<Api>({
			cord_hold_context_list: (input: ContextListInput) => {
				asked.push([...input.hold_ids] as Array<Uuid>);
				return answer(input);
			}
		})
	});
	return { contexts, asked };
};

describe('CordHoldContexts', () => {
	test('reads what is shown once, in one batch, and nothing written reads as none', async () => {
		const parent = id(90);
		const reply = create_forum_hold(1, parent, THREAD);
		const edit = create_chat_hold(2, { act: 'edit', edits_id: id(91) });
		const { contexts, asked } = create_contexts(() =>
			Promise.resolve({ contexts: [reply_context(reply.id, parent)] })
		);
		assert.isUndefined(contexts.context(reply.id));
		contexts.ensure([reply, edit]);
		contexts.ensure([reply, edit]);
		await wait();
		assert.deepEqual(contexts.context(reply.id), reply_context(reply.id, parent));
		assert.isNull(contexts.context(edit.id), 'one the server leaves out is about nothing written');
		// a hold first heard of later is read alone
		const later = create_forum_hold(3, parent, THREAD);
		contexts.ensure([reply, edit, later]);
		await wait();
		assert.deepEqual(asked, [[reply.id, edit.id], [later.id]]);
	});

	test('a hold that names no post is never read, and is about nothing', async () => {
		const message = create_chat_hold(1);
		const thread = create_chat_hold(2, { title: 'a new thread' });
		const { contexts, asked } = create_contexts(() => Promise.reject(new Error('down')));
		contexts.set_subscribed(1);
		contexts.ensure([message, thread]);
		contexts.set_subscribed(2);
		contexts.retry();
		await wait();
		assert.deepEqual(asked, [], 'neither is read, nor read again');
		for (const hold of [message, thread]) {
			assert.isNull(contexts.context(hold.id));
			assert.isFalse(contexts.failed(hold.id), 'nothing says its context failed');
		}
	});

	test('reads past the cap in batches', async () => {
		const holds = Array.from({ length: CORD_HOLD_CONTEXT_IDS_MAX + 1 }, (_, i) =>
			create_forum_hold(i + 1, id(90), THREAD)
		);
		const { contexts, asked } = create_contexts(() => Promise.resolve({ contexts: [] }));
		contexts.ensure(holds);
		await wait();
		assert.deepEqual(
			asked.map((ids) => ids.length),
			[CORD_HOLD_CONTEXT_IDS_MAX, 1]
		);
		assert.isNull(contexts.context(holds.at(-1)!.id));
	});

	test('a failed read leaves the holds failed until a retry reads them again', async () => {
		const parent = id(90);
		const reply = create_forum_hold(1, parent, THREAD);
		let fail = true;
		const { contexts, asked } = create_contexts(() =>
			fail
				? Promise.reject(new Error('down'))
				: Promise.resolve({ contexts: [reply_context(reply.id, parent)] })
		);
		contexts.ensure([reply]);
		await wait();
		assert.isTrue(contexts.failed(reply.id));
		assert.isUndefined(contexts.context(reply.id));
		// shown again, a failed one isn't read on its own
		contexts.ensure([reply]);
		await wait();
		assert.strictEqual(asked.length, 1);
		fail = false;
		contexts.retry();
		await wait();
		assert.isFalse(contexts.failed(reply.id));
		assert.deepEqual(contexts.context(reply.id), reply_context(reply.id, parent));
	});

	test('a new subscription after the first reads every context shown again', async () => {
		const parent = id(90);
		const reply = create_forum_hold(1, parent, THREAD);
		let body = 'first';
		const { contexts, asked } = create_contexts(() =>
			Promise.resolve({ contexts: [reply_context(reply.id, parent, body)] })
		);
		contexts.set_subscribed(1);
		contexts.ensure([reply]);
		await wait();
		contexts.set_subscribed(1);
		contexts.set_subscribed(null);
		assert.strictEqual(asked.length, 1, 'the same subscription, or none, reads nothing');
		body = 'second';
		contexts.set_subscribed(2);
		await wait();
		assert.strictEqual(asked.length, 2);
		assert.strictEqual(contexts.context(reply.id)?.answers?.body, 'second');
	});

	test('a new subscription reads the failed ones again too', async () => {
		const parent = id(90);
		const reply = create_forum_hold(1, parent, THREAD);
		let fail = true;
		const { contexts, asked } = create_contexts(() =>
			fail
				? Promise.reject(new Error('dropped'))
				: Promise.resolve({ contexts: [reply_context(reply.id, parent)] })
		);
		contexts.set_subscribed(1);
		contexts.ensure([reply]);
		await wait();
		assert.isTrue(contexts.failed(reply.id));
		fail = false;
		contexts.set_subscribed(2);
		await wait();
		assert.deepEqual(asked, [[reply.id], [reply.id]]);
		assert.isFalse(contexts.failed(reply.id));
		assert.deepEqual(contexts.context(reply.id), reply_context(reply.id, parent));
	});

	test('a new subscription during the first read of a context reads it again', async () => {
		const parent = id(90);
		const reply = create_forum_hold(1, parent, THREAD);
		const resolvers: Array<(body: string) => void> = [];
		const { contexts, asked } = create_contexts(
			() =>
				new Promise((resolve) =>
					resolvers.push((body) => resolve({ contexts: [reply_context(reply.id, parent, body)] }))
				)
		);
		contexts.set_subscribed(1);
		contexts.ensure([reply]);
		contexts.set_subscribed(2);
		assert.deepEqual(asked, [[reply.id], [reply.id]]);
		resolvers[0]!('before the subscription');
		await wait();
		assert.isUndefined(contexts.context(reply.id), 'the older answer is dropped');
		resolvers[1]!('after it');
		await wait();
		assert.strictEqual(contexts.context(reply.id)?.answers?.body, 'after it');
	});

	test('a push about a post or a thread title some context shows reads that one again', async () => {
		const parent = id(90);
		const reply = create_forum_hold(1, parent, THREAD);
		const edit = create_forum_hold(2, id(91), THREAD, {
			act: 'edit',
			parent_id: null,
			edits_id: id(91)
		});
		const message = create_chat_hold(3);
		const edit_context: CordHoldContextJson = {
			hold_id: edit.id,
			thread_title: 'the porch',
			replaces: { title: null, body: 'as written', attachment_count: 0 },
			answers: null
		};
		const { contexts, asked } = create_contexts((input) =>
			Promise.resolve({
				contexts: [reply_context(reply.id, parent), edit_context].filter((c) =>
					input.hold_ids.includes(c.hold_id)
				)
			})
		);
		contexts.ensure([reply, edit, message]);
		await wait();
		asked.length = 0;
		contexts.note_post(id(99));
		contexts.note_post(null, { id: THREAD, title: 'the porch' });
		assert.deepEqual(asked, [], 'an unrelated post, or a title as read, reads nothing');
		contexts.note_post(parent);
		await wait();
		contexts.note_post(null, { id: THREAD, title: 'renamed' });
		await wait();
		assert.deepEqual(asked, [[reply.id], [reply.id, edit.id]]);
	});

	test('a push during the first read of a context reads it again, the older answer dropped', async () => {
		const parent = id(90);
		const reply = create_forum_hold(1, parent, THREAD);
		const resolvers: Array<(body: string) => void> = [];
		const { contexts, asked } = create_contexts(
			() =>
				new Promise((resolve) =>
					resolvers.push((body) => resolve({ contexts: [reply_context(reply.id, parent, body)] }))
				)
		);
		contexts.ensure([reply]);
		contexts.note_post(id(99));
		assert.deepEqual(asked, [[reply.id]], 'an unrelated post reads nothing');
		contexts.note_post(parent);
		assert.deepEqual(asked, [[reply.id], [reply.id]]);
		// a reply elsewhere in the thread, its title as it was
		contexts.note_post(id(99), { id: THREAD, title: 'the porch' });
		assert.strictEqual(asked.length, 2);
		resolvers[0]!('before the edit');
		await wait();
		assert.isUndefined(contexts.context(reply.id));
		resolvers[1]!('edited');
		await wait();
		assert.strictEqual(contexts.context(reply.id)?.answers?.body, 'edited');
		assert.strictEqual(asked.length, 2, 'the title is as pushed, so nothing more is read');
	});

	test('a title pushed during the first read of a context is read again', async () => {
		const parent = id(90);
		const reply = create_forum_hold(1, parent, THREAD);
		const resolvers: Array<(thread_title: string) => void> = [];
		const { contexts, asked } = create_contexts(
			() =>
				new Promise((resolve) =>
					resolvers.push((thread_title) =>
						resolve({ contexts: [{ ...reply_context(reply.id, parent), thread_title }] })
					)
				)
		);
		contexts.ensure([reply]);
		contexts.note_post(null, { id: THREAD, title: 'B' });
		assert.strictEqual(asked.length, 1);
		resolvers[0]!('A');
		await wait();
		assert.strictEqual(asked.length, 2);
		resolvers[1]!('B');
		await wait();
		assert.strictEqual(contexts.context(reply.id)?.thread_title, 'B');
	});

	test('a title renamed back while the first rename is being read is read again', async () => {
		const parent = id(90);
		const reply = create_forum_hold(1, parent, THREAD);
		const resolvers: Array<(thread_title: string) => void> = [];
		const { contexts, asked } = create_contexts(
			() =>
				new Promise((resolve) =>
					resolvers.push((thread_title) =>
						resolve({ contexts: [{ ...reply_context(reply.id, parent), thread_title }] })
					)
				)
		);
		contexts.ensure([reply]);
		resolvers[0]!('A');
		await wait();
		contexts.note_post(null, { id: THREAD, title: 'B' });
		assert.strictEqual(asked.length, 2);
		// the title shown, but not the one on its way
		contexts.note_post(null, { id: THREAD, title: 'A' });
		assert.strictEqual(asked.length, 2);
		resolvers[1]!('B');
		await wait();
		assert.strictEqual(asked.length, 3, 'the answer has another title than the one pushed');
		resolvers[2]!('A');
		await wait();
		assert.strictEqual(contexts.context(reply.id)?.thread_title, 'A');
		contexts.note_post(null, { id: THREAD, title: 'A' });
		assert.strictEqual(asked.length, 3, 'once settled, a title as read reads nothing');
	});

	test('a title pushed during a read that fails is read again', async () => {
		const parent = id(90);
		const reply = create_forum_hold(1, parent, THREAD);
		let title = 'A';
		let fail = false;
		const { contexts, asked } = create_contexts(() =>
			fail
				? Promise.reject(new Error('down'))
				: Promise.resolve({
						contexts: [{ ...reply_context(reply.id, parent), thread_title: title }]
					})
		);
		contexts.ensure([reply]);
		await wait();
		fail = true;
		contexts.note_post(parent);
		fail = false;
		title = 'B';
		contexts.note_post(null, { id: THREAD, title: 'B' });
		await wait();
		assert.strictEqual(asked.length, 3);
		assert.strictEqual(contexts.context(reply.id)?.thread_title, 'B');
		assert.isFalse(contexts.failed(reply.id));
	});

	test('an answer older than a read begun since is dropped, and nothing changes after dispose', async () => {
		const parent = id(90);
		const reply = create_forum_hold(1, parent, THREAD);
		const resolvers: Array<(body: string) => void> = [];
		const { contexts } = create_contexts(
			() =>
				new Promise((resolve) =>
					resolvers.push((body) => resolve({ contexts: [reply_context(reply.id, parent, body)] }))
				)
		);
		contexts.set_subscribed(1);
		contexts.ensure([reply]);
		resolvers[0]!('first');
		await wait();
		contexts.set_subscribed(2);
		contexts.set_subscribed(3);
		resolvers[2]!('newest');
		await wait();
		resolvers[1]!('older');
		await wait();
		assert.strictEqual(contexts.context(reply.id)?.answers?.body, 'newest');
		contexts.dispose();
		contexts.set_subscribed(4);
		assert.strictEqual(resolvers.length, 3);
	});

	test('an answer arriving after dispose changes nothing', async () => {
		const parent = id(90);
		const reply = create_forum_hold(1, parent, THREAD);
		const failing = create_forum_hold(2, parent, THREAD);
		const settlers: Array<() => void> = [];
		const { contexts } = create_contexts(
			(input) =>
				new Promise((resolve, reject) =>
					settlers.push(() =>
						input.hold_ids.includes(failing.id)
							? reject(new Error('down'))
							: resolve({ contexts: [reply_context(reply.id, parent)] })
					)
				)
		);
		contexts.ensure([reply]);
		contexts.ensure([reply, failing]);
		contexts.dispose();
		for (const settle_one of settlers) settle_one();
		await wait();
		assert.strictEqual(settlers.length, 2);
		assert.isUndefined(contexts.context(reply.id), 'an answer after dispose sets nothing');
		assert.isFalse(contexts.failed(failing.id), 'a failure after dispose marks nothing');
	});
});
