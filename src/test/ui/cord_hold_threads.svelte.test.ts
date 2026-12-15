import { assert, describe, test } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import { ERROR_CORD_FORUM_THREAD_NOT_FOUND } from '#lib/cord_action_specs.ts';
import { CordHoldThreads } from '#lib/ui/cord_hold_threads.svelte.ts';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';

import { create_forum_thread, to_row_id as id } from './cord_fixtures.ts';

type Api = ThrowingApi<FrontendActionsApi>;

const CORD = '11111111-1111-4111-8111-111111111111' as Uuid;
const SPACE = '22222222-2222-4222-8222-222222222222' as Uuid;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('CordHoldThreads', () => {
	test('reads a thread once for its title, and a missing one reads as none', async () => {
		const asked: Array<{ thread_id: string; limit?: number }> = [];
		let fail_once = true;
		const threads = new CordHoldThreads({
			cord_id: CORD,
			api: create_stub_api<Api>({
				cord_forum_post_list: (input: { thread_id: string; limit?: number }) => {
					asked.push(input);
					if (input.thread_id === id(2)) {
						return Promise.reject(rpc_error(ERROR_CORD_FORUM_THREAD_NOT_FOUND));
					}
					if (input.thread_id === id(3) && fail_once) {
						fail_once = false;
						return Promise.reject(new Error('down'));
					}
					return Promise.resolve({
						thread: create_forum_thread(1, { id: input.thread_id as Uuid, title: 'the porch' }),
						posts: [],
						has_more: false,
						unread: [],
						last_change: 1
					});
				}
			})
		});
		assert.isUndefined(threads.title(id(1)));
		threads.ensure(SPACE, id(1));
		threads.ensure(SPACE, id(1));
		threads.ensure(SPACE, id(2));
		threads.ensure(SPACE, id(3));
		await settle();
		assert.strictEqual(threads.title(id(1)), 'the porch');
		assert.isNull(threads.title(id(2)));
		assert.isUndefined(threads.title(id(3)));
		assert.isTrue(threads.read.failed(id(3)));
		// read once, one post; a failed read is read again when asked
		threads.ensure(SPACE, id(1));
		threads.ensure(SPACE, id(3));
		await settle();
		assert.strictEqual(threads.title(id(3)), 'the porch');
		assert.deepEqual(
			asked.map((a) => [a.thread_id, a.limit]),
			[
				[id(1), 1],
				[id(2), 1],
				[id(3), 1],
				[id(3), 1]
			]
		);
	});
});
