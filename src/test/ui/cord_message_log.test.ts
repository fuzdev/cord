import { assert, describe, test } from 'vitest';

import {
	cord_message_log_prepended,
	to_cord_message_log_kept_key
} from '#lib/ui/cord_message_log.ts';
import type { CordMessageLogEntry } from '#lib/ui/CordMessageLog.svelte';

const message = (key: string): CordMessageLogEntry => ({
	kind: 'message',
	key,
	name: 'bea',
	body: key,
	status: 'sent',
	error: null
});
const divider: CordMessageLogEntry = { kind: 'divider', key: 'divider', text: 'new messages' };
const note = (key: string): CordMessageLogEntry => ({ kind: 'note', key, text: 'missing' });

describe('to_cord_message_log_kept_key', () => {
	test('the first entry that isn’t the divider', () => {
		assert.strictEqual(to_cord_message_log_kept_key([message('a'), message('b')]), 'a');
		assert.strictEqual(to_cord_message_log_kept_key([divider, message('a')]), 'a');
		assert.strictEqual(to_cord_message_log_kept_key([note('g'), message('a')]), 'g');
		assert.strictEqual(to_cord_message_log_kept_key([divider]), undefined);
		assert.strictEqual(to_cord_message_log_kept_key([]), undefined);
	});
});

describe('cord_message_log_prepended', () => {
	test('a page loaded above the kept entry', () => {
		assert.isTrue(cord_message_log_prepended('c', [message('a'), message('b'), message('c')]));
	});

	test('a page loaded above a divider at the top: the divider moved up with it', () => {
		const before = [divider, message('c'), message('d')];
		const kept = to_cord_message_log_kept_key(before);
		assert.strictEqual(kept, 'c');
		assert.isTrue(
			cord_message_log_prepended(kept, [divider, message('a'), message('b'), message('c')])
		);
	});

	test('a push below while scrolled up adds nothing above', () => {
		assert.isFalse(cord_message_log_prepended('a', [message('a'), message('b'), message('c')]));
		assert.isFalse(
			cord_message_log_prepended('c', [divider, message('c'), message('d'), message('e')]),
			'the divider above the kept entry isn’t a page'
		);
	});

	test('nothing kept before, or the kept entry gone, holds nothing', () => {
		assert.isFalse(cord_message_log_prepended(undefined, [message('a')]));
		assert.isFalse(cord_message_log_prepended('z', [message('a'), message('b')]));
	});
});
