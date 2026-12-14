import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	CORD_FORUM_READ_SEQS_MAX,
	ERROR_CORD_FORUM_THREAD_NOT_FOUND,
	ERROR_CORD_SPACE_NOT_FOUND
} from '#lib/cord_action_specs.ts';
import { CORD_CATCH_UP_RETRY_DELAY } from '#lib/ui/cord_catch_up.svelte.ts';
import {
	CORD_FORUM_MARK_INTERVAL,
	CordForumMarkSender,
	type CordForumThreadPath
} from '#lib/ui/cord_forum_mark_sender.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { to_row_id } from './cord_fixtures.ts';
import { FakeTimers } from './fake_timers.ts';

type Api = ThrowingApi<FrontendActionsApi>;
type SetInput = Parameters<Api['cord_forum_read_set']>[0];

const CORD = 'c0000000-0000-4000-8000-000000000001' as Uuid;
const path = (thread: number, space = 1): CordForumThreadPath => ({
	cord_id: CORD,
	space_id: to_row_id(space),
	thread_id: to_row_id(100 + thread)
});

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const create = () => {
	const timers = new FakeTimers();
	const calls: Array<{ input: SetInput; answer: () => void; fail: (e: unknown) => void }> = [];
	const sent: Array<Uuid> = [];
	const sender = new CordForumMarkSender({
		api: create_stub_api<Api>({
			cord_forum_read_set: (input: SetInput) =>
				new Promise<{ ok: true }>((resolve, reject) => {
					calls.push({ input, answer: () => resolve({ ok: true }), fail: reject });
				})
		}),
		on_sent: (p) => sent.push(p.thread_id),
		timers
	});
	return { timers, calls, sent, sender };
};

describe('CordForumMarkSender', () => {
	test('what is added within the interval goes together, each once', () => {
		const { timers, calls, sender } = create();
		sender.add(path(1), [3]);
		timers.advance(CORD_FORUM_MARK_INTERVAL - 1);
		sender.add(path(1), [4, 3]);
		assert.strictEqual(calls.length, 0);
		timers.advance(1);
		assert.deepEqual(
			calls.map((c) => c.input),
			[{ ...path(1), seqs: [3, 4] }]
		);
		assert.strictEqual(timers.pending_count, 0);
	});

	test('one on its way, and the next an interval after its answer', async () => {
		const { timers, calls, sent, sender } = create();
		sender.add(path(1), [3]);
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		sender.add(path(1), [4]);
		sender.add(path(2), [5]);
		timers.advance(CORD_FORUM_MARK_INTERVAL * 5);
		assert.strictEqual(calls.length, 1);
		calls[0]!.answer();
		await settle();
		assert.deepEqual(sent, [path(1).thread_id]);
		timers.advance(CORD_FORUM_MARK_INTERVAL - 1);
		assert.strictEqual(calls.length, 1);
		timers.advance(1);
		assert.deepEqual(calls[1]!.input, { ...path(1), seqs: [4] });
		calls[1]!.answer();
		await settle();
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		assert.deepEqual(calls[2]!.input, { ...path(2), seqs: [5] });
	});

	test('a call takes no more than the server does, the rest going next', async () => {
		const { timers, calls, sender } = create();
		const seqs = Array.from({ length: CORD_FORUM_READ_SEQS_MAX + 1 }, (_, i) => i + 1);
		sender.add(path(1), seqs);
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		assert.strictEqual(calls[0]!.input.seqs.length, CORD_FORUM_READ_SEQS_MAX);
		calls[0]!.answer();
		await settle();
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		assert.deepEqual(calls[1]!.input.seqs, [CORD_FORUM_READ_SEQS_MAX + 1]);
	});

	test('a flush sends all that waits at once, and nothing twice', async () => {
		const { timers, calls, sender } = create();
		sender.add(path(1), [3]);
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		sender.add(path(1), [4]);
		sender.add(path(2), [5]);
		sender.flush();
		sender.flush();
		assert.deepEqual(
			calls.map((c) => c.input.seqs),
			[[3], [4], [5]]
		);
		for (const call of calls) call.answer();
		await settle();
		assert.strictEqual(timers.pending_count, 0);
	});

	test('a failure is sent again after a wait, with what was added since', async () => {
		const { timers, calls, sent, sender } = create();
		sender.add(path(1), [3]);
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		calls[0]!.fail(new Error('lost'));
		await settle();
		sender.add(path(1), [4]);
		timers.advance(CORD_CATCH_UP_RETRY_DELAY - 1);
		assert.strictEqual(calls.length, 1);
		timers.advance(1);
		assert.deepEqual(new Set(calls[1]!.input.seqs), new Set([3, 4]));
		assert.deepEqual(sent, []);
		calls[1]!.fail(new Error('lost'));
		await settle();
		timers.advance(CORD_CATCH_UP_RETRY_DELAY);
		assert.strictEqual(calls.length, 2, 'each wait is longer');
		sender.flush();
		assert.strictEqual(calls.length, 3, "a flush doesn't wait");
	});

	test('a thread or a space that is gone takes its own marks with it', async () => {
		const { timers, calls, sender } = create();
		sender.add(path(1), [3]);
		sender.add(path(2), [4]);
		sender.add(path(3, 2), [5]);
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		sender.add(path(1), [6]);
		calls[0]!.fail(rpc_error(ERROR_CORD_FORUM_THREAD_NOT_FOUND));
		await settle();
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		assert.deepEqual(calls[1]!.input, { ...path(2), seqs: [4] });
		sender.add(path(1), [7]);
		calls[1]!.fail(rpc_error(ERROR_CORD_SPACE_NOT_FOUND));
		await settle();
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		assert.deepEqual(calls[2]!.input, { ...path(3, 2), seqs: [5] });
		calls[2]!.answer();
		await settle();
		assert.strictEqual(timers.pending_count, 0);
	});

	test('what is dropped is not sent', () => {
		const { timers, calls, sender } = create();
		sender.add(path(1), [3, 9]);
		sender.add(path(2), [4]);
		sender.drop((p, seq) => p.thread_id === path(2).thread_id || seq <= 5);
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		assert.deepEqual(
			calls.map((c) => c.input.seqs),
			[[9]]
		);
	});

	test('a reset forgets what waits, and an earlier answer changes nothing', async () => {
		const { timers, calls, sent, sender } = create();
		sender.add(path(1), [3]);
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		sender.add(path(1), [4]);
		sender.reset();
		sender.add(path(2), [5]);
		calls[0]!.fail(new Error('lost'));
		await settle();
		timers.advance(CORD_FORUM_MARK_INTERVAL);
		assert.deepEqual(calls[1]!.input, { ...path(2), seqs: [5] });
		calls[1]!.answer();
		await settle();
		assert.deepEqual(sent, [path(2).thread_id]);
		assert.strictEqual(timers.pending_count, 0);
	});
});
