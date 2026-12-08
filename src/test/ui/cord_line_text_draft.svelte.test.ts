import { assert, describe, test } from 'vitest';

import { CordLineTextDraft } from '#lib/ui/cord_line_text_draft.svelte.ts';
import type { CordLineTextSent, CordLineTextSettled } from '#lib/ui/cord_call_state.svelte.ts';

/** A `send_text` that takes every text, each settling when the test says. */
const create_send = () => {
	const sent: Array<{ text: string; settle: (settled: CordLineTextSettled) => void }> = [];
	const send = (text: string): CordLineTextSent => {
		let settle!: (settled: CordLineTextSettled) => void;
		const settled = new Promise<CordLineTextSettled>((resolve) => (settle = resolve));
		sent.push({ text, settle });
		return { ok: true, settled };
	};
	return { sent, send };
};

/** Let a settle's `then` run. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('CordLineTextDraft', () => {
	test('a taken text clears the draft at once, so the next Enter starts the next one', () => {
		const draft = new CordLineTextDraft();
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
		const draft = new CordLineTextDraft();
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
		const draft = new CordLineTextDraft();
		const { sent, send } = create_send();
		draft.text = 'one';
		draft.submit(send);
		sent[0]!.settle({ ok: false, status: 'failed', message: 'busy' });
		await flush();
		assert.strictEqual(draft.text, 'one');
		assert.isNull(draft.refusal, 'its words are in the log, not the form');
	});

	test('a failed send never overwrites what you typed since', async () => {
		const draft = new CordLineTextDraft();
		const { sent, send } = create_send();
		draft.text = 'one';
		draft.submit(send);
		draft.text = 'and another thing';
		sent[0]!.settle({ ok: false, status: 'failed', message: 'busy' });
		await flush();
		assert.strictEqual(draft.text, 'and another thing');
	});

	test('a sent text, and one whose outcome is unknown, stay gone', async () => {
		const draft = new CordLineTextDraft();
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
});
