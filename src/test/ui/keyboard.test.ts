import { assert, describe, test } from 'vitest';

import {
	is_key_composing,
	is_key_next_field,
	is_key_send,
	type CordEnterKey
} from '#lib/ui/keyboard.ts';

/** A key event with no modifier held and no input method, overridden by `keys`. */
const key = (keys: Partial<CordEnterKey> = {}): CordEnterKey => ({
	key: 'Enter',
	shiftKey: false,
	ctrlKey: false,
	metaKey: false,
	isComposing: false,
	...keys
});

describe('is_key_composing', () => {
	test('an input method holds the key by any of its signs', () => {
		assert.isTrue(is_key_composing(key({ isComposing: true })));
		assert.isTrue(is_key_composing(key({ key: 'Process' })));
		assert.isTrue(is_key_composing(key({ keyCode: 229 })));
		assert.isFalse(is_key_composing(key({ keyCode: 13 })));
	});
});

describe('is_key_send', () => {
	const cases: Array<[label: string, keys: Partial<CordEnterKey>, enter: boolean, forum: boolean]> =
		[
			['Enter', {}, true, false],
			['Shift+Enter', { shiftKey: true }, false, false],
			['Ctrl+Enter', { ctrlKey: true }, true, true],
			['Cmd+Enter', { metaKey: true }, true, true],
			['Ctrl+Shift+Enter', { ctrlKey: true, shiftKey: true }, false, false],
			['Ctrl+Enter while composing', { ctrlKey: true, isComposing: true }, false, false],
			['Enter while composing', { isComposing: true }, false, false],
			['Enter by key code 229', { keyCode: 229 }, false, false],
			['Ctrl+Enter by key code 229', { ctrlKey: true, keyCode: 229 }, false, false],
			['another key', { key: 'a', ctrlKey: true }, false, false]
		];
	test.each(cases)('%s', (_label, keys, enter_sends, forum) => {
		assert.strictEqual(is_key_send(key(keys), true), enter_sends, 'with enter_sends');
		assert.strictEqual(is_key_send(key(keys), false), forum, 'without enter_sends');
	});
});

describe('is_key_next_field', () => {
	const cases: Array<[label: string, keys: Partial<CordEnterKey>, next: boolean]> = [
		['Enter', {}, true],
		['Shift+Enter', { shiftKey: true }, true],
		['Ctrl+Shift+Enter', { ctrlKey: true, shiftKey: true }, true],
		['Cmd+Shift+Enter', { metaKey: true, shiftKey: true }, true],
		['Ctrl+Enter, which sends', { ctrlKey: true }, false],
		['Cmd+Enter, which sends', { metaKey: true }, false],
		['Enter while composing', { isComposing: true }, false],
		['Shift+Enter while composing', { shiftKey: true, isComposing: true }, false],
		['Enter by key code 229', { keyCode: 229 }, false],
		['another key', { key: 'a' }, false]
	];
	test.each(cases)('%s', (_label, keys, next) => {
		assert.strictEqual(is_key_next_field(key(keys)), next);
	});
});
