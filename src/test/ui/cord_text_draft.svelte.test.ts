import { assert, describe, test } from 'vitest';

import {
	CordTextDraft,
	type CordTextSent,
	type CordTextSettled
} from '#lib/ui/cord_text_draft.svelte.ts';

/** A send that takes every text, each settling when the test says. */
const create_send = () => {
	const sent: Array<{ text: string; settle: (settled: CordTextSettled) => void }> = [];
	const send = (text: string): CordTextSent => {
		let settle!: (settled: CordTextSettled) => void;
		const settled = new Promise<CordTextSettled>((resolve) => (settle = resolve));
		sent.push({ text, settle });
		return { ok: true, settled };
	};
	return { sent, send };
};

/** Let a settle's `then` run. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('CordTextDraft', () => {
	test('a taken text clears the draft at once, so the next Enter starts the next one', () => {
		const draft = new CordTextDraft();
		const { sent, send } = create_send();
		draft.text = 'one';
		assert.isTrue(draft.submit(send));
		assert.strictEqual(draft.text, '', 'cleared before the server answers');
		draft.text = 'two';
		assert.isTrue(draft.submit(send), 'not dropped while the first is on its way');
		assert.deepEqual(
			sent.map((s) => s.text),
			['one', 'two']
		);
	});

	test('a refusal that never reached the log keeps the draft, with its words', () => {
		const draft = new CordTextDraft();
		draft.text = 'too long';
		assert.isFalse(draft.submit(() => ({ ok: false, message: 'nope' })));
		assert.strictEqual(draft.text, 'too long');
		assert.strictEqual(draft.refusal, 'nope');
		draft.clear_refusal();
		assert.isNull(draft.refusal);
		draft.refusal = 'nope';
		draft.submit(create_send().send);
		assert.isNull(draft.refusal, 'a taken text clears a stale refusal');
	});

	test('a failed send comes back to an empty draft', async () => {
		const draft = new CordTextDraft();
		const { sent, send } = create_send();
		draft.text = 'one';
		draft.submit(send);
		sent[0]!.settle({ ok: false, status: 'failed', message: 'busy' });
		await flush();
		assert.strictEqual(draft.text, 'one');
		assert.isNull(draft.refusal, 'its words are in the log, not the form');
	});

	test('a failed send never overwrites what you typed since', async () => {
		const draft = new CordTextDraft();
		const { sent, send } = create_send();
		draft.text = 'one';
		draft.submit(send);
		draft.text = 'and another thing';
		sent[0]!.settle({ ok: false, status: 'failed', message: 'busy' });
		await flush();
		assert.strictEqual(draft.text, 'and another thing');
	});

	test('a sent text, and one whose outcome is unknown, stay gone', async () => {
		const draft = new CordTextDraft();
		const { sent, send } = create_send();
		draft.text = 'one';
		draft.submit(send);
		draft.text = 'two';
		draft.submit(send);
		sent[0]!.settle({ ok: true });
		sent[1]!.settle({ ok: false, status: 'unknown', message: 'maybe' });
		await flush();
		assert.strictEqual(draft.text, '');
	});

	test('a kept draft keeps its text while it settles, pending, and refuses another submit', async () => {
		const draft = new CordTextDraft({ keep: true, text: 'first' });
		const { sent, send } = create_send();
		assert.strictEqual(draft.text, 'first', 'prefilled');
		draft.text = 'second';
		assert.isTrue(draft.submit(send));
		assert.strictEqual(draft.text, 'second', 'kept, not cleared');
		assert.isTrue(draft.pending);
		assert.isFalse(draft.submit(send), 'one at a time');
		assert.strictEqual(sent.length, 1);
		sent[0]!.settle({ ok: true });
		await flush();
		assert.isFalse(draft.pending);
		assert.isNull(draft.refusal);
	});

	test("a kept draft's failure, unknown included, shows as its refusal, the text still there", async () => {
		for (const status of ['failed', 'unknown'] as const) {
			const draft = new CordTextDraft({ keep: true, text: 'edit' });
			const { sent, send } = create_send();
			draft.submit(send);
			sent[0]!.settle({ ok: false, status, message: `${status} words` });
			await flush();
			assert.isFalse(draft.pending, status);
			assert.strictEqual(draft.refusal, `${status} words`);
			assert.strictEqual(draft.text, 'edit');
		}
	});

	test('a draft that clears is never pending', () => {
		const draft = new CordTextDraft();
		const { send } = create_send();
		draft.text = 'one';
		draft.submit(send);
		assert.isFalse(draft.pending);
	});

	test('a send that asks to keep the draft keeps it until it lands, then clears it', async () => {
		const draft = new CordTextDraft();
		const { sent, send } = create_send();
		const keep = (text: string): CordTextSent => {
			const taken = send(text);
			return taken.ok ? { ...taken, keep: true } : taken;
		};
		draft.text = 'with files';
		assert.isTrue(draft.submit(keep));
		assert.strictEqual(draft.text, 'with files');
		assert.isTrue(draft.pending);
		assert.isFalse(draft.submit(keep), 'no second submit while it sends');
		sent[0]!.settle({ ok: false, status: 'failed', message: 'not yet' });
		await flush();
		assert.isFalse(draft.pending);
		assert.strictEqual(draft.text, 'with files', 'kept through a failure');
		assert.strictEqual(draft.refusal, 'not yet');

		draft.submit(keep);
		sent[1]!.settle({ ok: true });
		await flush();
		assert.strictEqual(draft.text, '', 'cleared once it lands');

		// changed while it sent: what was typed since stays
		draft.text = 'again';
		draft.submit(keep);
		draft.text = 'again, and more';
		sent[2]!.settle({ ok: true });
		await flush();
		assert.strictEqual(draft.text, 'again, and more');
	});
	test('a send that asks to keep the draft keeps it through an unknown outcome, for the retry', async () => {
		const draft = new CordTextDraft();
		const { sent, send } = create_send();
		const keep = (text: string): CordTextSent => {
			const taken = send(text);
			return taken.ok ? { ...taken, keep: true } : taken;
		};
		draft.text = 'a reply';
		draft.submit(keep);
		sent[0]!.settle({ ok: false, status: 'unknown', message: 'may have gone' });
		await flush();
		assert.isFalse(draft.pending);
		assert.strictEqual(draft.text, 'a reply');
		assert.strictEqual(draft.refusal, 'may have gone');
		// the retry sends the same text
		draft.submit(keep);
		assert.strictEqual(sent[1]!.text, 'a reply');
	});
});
