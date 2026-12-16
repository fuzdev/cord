import { assert, describe, test } from 'vitest';

import { CordHoldEditDrafts } from '#lib/ui/cord_hold_edit_drafts.svelte.ts';
import type { CordTextSettled } from '#lib/ui/cord_text_draft.svelte.ts';

import { to_row_id as id } from './cord_fixtures.ts';

const A = id(1);
const B = id(2);
const C = id(3);
const D = id(4);

/** Submit the entry's draft, its save settling when `settle` is called. */
const save = (drafts: CordHoldEditDrafts, hold_id: typeof A) => {
	let settle!: (settled: CordTextSettled) => void;
	const entry = drafts.get(hold_id)!;
	entry.draft.submit(() => ({
		ok: true,
		settled: new Promise<CordTextSettled>((resolve) => (settle = resolve))
	}));
	assert.isTrue(entry.draft.pending);
	return async (settled: CordTextSettled) => {
		settle(settled);
		await Promise.resolve();
		await Promise.resolve();
	};
};

describe('CordHoldEditDrafts', () => {
	test('an edit opened is kept by its hold, with its title, until it closes', () => {
		const drafts = new CordHoldEditDrafts();
		assert.isUndefined(drafts.get(A));
		const entry = drafts.open(A, 'as it waits', 'a title');
		entry.draft.text = 'typed since';
		entry.title = 'a new title';
		// a post mounted again finds the same entry
		assert.strictEqual(drafts.get(A), entry);
		assert.strictEqual(drafts.get(A)?.draft.text, 'typed since');
		assert.strictEqual(drafts.get(A)?.title, 'a new title');
		assert.isNull(entry.focus);
		drafts.close(A);
		assert.isUndefined(drafts.get(A));
		assert.deepEqual(drafts.unsent, [], 'closing keeps nothing to copy');
	});

	test('an edit whose hold is gone goes, what was typed kept to copy', () => {
		const drafts = new CordHoldEditDrafts();
		drafts.open(A, 'as it waits').draft.text = 'words typed';
		drafts.open(B, 'unchanged');
		drafts.open(C, 'emptied').draft.text = '  ';
		drafts.open(D, 'still shown').draft.text = 'still typing';
		drafts.keep_only(new Set([D]));
		for (const gone of [A, B, C]) assert.isUndefined(drafts.get(gone));
		assert.strictEqual(drafts.get(D)?.draft.text, 'still typing');
		assert.deepEqual(drafts.unsent, [{ title: null, body: 'words typed' }], 'only words changed');
		drafts.keep_only(new Set());
		assert.deepEqual(drafts.unsent, [
			{ title: null, body: 'words typed' },
			{ title: null, body: 'still typing' }
		]);
	});

	test('a title typed alone is kept to copy', () => {
		const drafts = new CordHoldEditDrafts();
		drafts.open(id(1), 'the words', 'the old title').title = 'a better title';
		drafts.keep_only(new Set());
		assert.strictEqual(drafts.unsent.length, 1, 'the title typed is kept');
		assert.strictEqual(drafts.unsent[0]!.title, 'a better title');
	});

	test('a title typed with changed words is kept beside them', () => {
		const drafts = new CordHoldEditDrafts();
		const entry = drafts.open(id(2), 'the words', 'the old title');
		entry.title = 'a better title';
		entry.draft.text = 'better words';
		drafts.keep_only(new Set());
		assert.strictEqual(drafts.unsent.length, 1);
		assert.strictEqual(drafts.unsent[0]!.title, 'a better title');
		assert.strictEqual(drafts.unsent[0]!.body, 'better words');
	});

	test('a title opened and left as it was keeps nothing, its words unchanged', () => {
		const drafts = new CordHoldEditDrafts();
		drafts.open(A, 'the words', 'the title');
		drafts.keep_only(new Set());
		assert.deepEqual(drafts.unsent, []);
	});

	describe('a save on its way as its hold goes', () => {
		test('is held until it settles, and goes once its words land', async () => {
			const drafts = new CordHoldEditDrafts();
			drafts.open(A, 'as it waits').draft.text = 'saving these';
			const settle = save(drafts, A);
			drafts.keep_only(new Set());
			assert.isDefined(drafts.get(A), 'held while its save is on its way');
			assert.deepEqual(drafts.unsent, []);
			await settle({ ok: true });
			drafts.settle(A, 'landed');
			assert.isUndefined(drafts.get(A));
			assert.deepEqual(drafts.unsent, [], 'its words landed');
		});

		for (const [outcome, settled] of [
			['refused', { ok: false, status: 'failed', message: 'no' }],
			['lost with the connection', { ok: false, status: 'unknown', message: 'lost' }]
		] as const) {
			test(`${outcome}, keeps what was typed to copy`, async () => {
				const drafts = new CordHoldEditDrafts();
				drafts.open(A, 'as it waits').draft.text = 'saving these';
				const settle = save(drafts, A);
				drafts.keep_only(new Set());
				await settle(settled);
				drafts.settle(A, 'failed');
				assert.isUndefined(drafts.get(A));
				assert.deepEqual(drafts.unsent, [{ title: null, body: 'saving these' }]);
			});
		}

		test('too late for its hold, keeps what was typed to copy', async () => {
			const drafts = new CordHoldEditDrafts();
			drafts.open(A, 'as it waits', 'a title').draft.text = 'saving these';
			const settle = save(drafts, A);
			// the save answers not found before the page hears the hold went
			await settle({ ok: true });
			drafts.settle(A, 'gone');
			assert.isUndefined(drafts.get(A));
			assert.deepEqual(drafts.unsent, [{ title: 'a title', body: 'saving these' }]);
			drafts.keep_only(new Set());
			assert.strictEqual(drafts.unsent.length, 1, 'kept once');
		});
	});

	describe('a save that settled before its hold went', () => {
		test('landed, the edit is closed and nothing is kept', async () => {
			const drafts = new CordHoldEditDrafts();
			drafts.open(A, 'as it waits').draft.text = 'saved';
			const settle = save(drafts, A);
			await settle({ ok: true });
			drafts.settle(A, 'landed');
			drafts.keep_only(new Set());
			assert.deepEqual(drafts.unsent, []);
		});

		for (const status of ['failed', 'unknown'] as const) {
			test(`${status}, the edit stays open, and its words are kept once its hold goes`, async () => {
				const drafts = new CordHoldEditDrafts();
				drafts.open(A, 'as it waits').draft.text = 'not saved';
				const settle = save(drafts, A);
				await settle({ ok: false, status, message: 'no' });
				drafts.settle(A, 'failed');
				assert.strictEqual(drafts.get(A)?.draft.text, 'not saved', 'still open to try again');
				drafts.keep_only(new Set());
				assert.deepEqual(drafts.unsent, [{ title: null, body: 'not saved' }]);
			});
		}
	});

	test('its author withdrawing it takes the edit quietly; one that fails leaves it', () => {
		const drafts = new CordHoldEditDrafts();
		const entry = drafts.open(A, 'as it waits');
		entry.draft.text = 'typed, then withdrawn';
		entry.withdrawing = true;
		// the withdrawal lands, and the hold goes before its answer is heard
		drafts.keep_only(new Set());
		assert.isUndefined(drafts.get(A));
		assert.deepEqual(drafts.unsent, [], 'erased as chosen, nothing kept');
		const failing = drafts.open(B, 'as it waits');
		failing.draft.text = 'kept on';
		failing.withdrawing = true;
		failing.withdrawing = false;
		drafts.keep_only(new Set([B]));
		assert.strictEqual(drafts.get(B)?.draft.text, 'kept on');
		// withdrawn elsewhere, its words are kept
		drafts.keep_only(new Set());
		assert.deepEqual(drafts.unsent, [{ title: null, body: 'kept on' }]);
	});
});
