import { assert, describe, test } from 'vitest';

import { CORD_FORUM_POST_MAX } from '#lib/cord_action_specs.ts';
import {
	CordForumNonces,
	to_cord_forum_post_body,
	to_cord_forum_thread_title
} from '#lib/ui/cord_forum_sends.ts';
import {
	CORD_FORUM_POST_EMPTY_MESSAGE,
	CORD_FORUM_POST_TOO_LONG_MESSAGE,
	CORD_FORUM_THREAD_TITLE_EMPTY_MESSAGE,
	CORD_FORUM_THREAD_TITLE_RULE
} from '#lib/ui/cord_errors.ts';

describe('to_cord_forum_thread_title', () => {
	const refused: Array<[label: string, title: string, words: string]> = [
		['a blank title', ' \t', CORD_FORUM_THREAD_TITLE_EMPTY_MESSAGE],
		['a title with a control character', 'a\u0007b', CORD_FORUM_THREAD_TITLE_RULE],
		['a title past the cap', 'x'.repeat(201), CORD_FORUM_THREAD_TITLE_RULE]
	];
	test.each(refused)('refuses %s with words', (_label, title, words) => {
		assert.deepEqual(to_cord_forum_thread_title(title), { ok: false, message: words });
	});

	test('takes a title trimmed', () => {
		assert.deepEqual(to_cord_forum_thread_title('  a title '), { ok: true, title: 'a title' });
	});
});

describe('to_cord_forum_post_body', () => {
	const refused: Array<[label: string, body: string, words: string]> = [
		['a blank post', ' \u200B\n', CORD_FORUM_POST_EMPTY_MESSAGE],
		['a post past the cap', 'x'.repeat(CORD_FORUM_POST_MAX + 1), CORD_FORUM_POST_TOO_LONG_MESSAGE]
	];
	test.each(refused)('refuses %s with words', (_label, body, words) => {
		assert.deepEqual(to_cord_forum_post_body(body), { ok: false, message: words });
	});

	test('takes a post trimmed', () => {
		assert.deepEqual(to_cord_forum_post_body('\n hello \n'), { ok: true, body: 'hello' });
	});
});

describe('CordForumNonces', () => {
	const create = (): CordForumNonces => {
		let minted = 0;
		return new CordForumNonces(() => `nonce${++minted}`);
	};

	test('the same text from the same form repeats its nonce; other text, or another form, takes a fresh one', () => {
		const nonces = create();
		assert.strictEqual(nonces.take('a', 'hello'), 'nonce1');
		assert.strictEqual(nonces.take('a', 'hello'), 'nonce1');
		assert.strictEqual(nonces.take('b', 'hello'), 'nonce2');
		assert.strictEqual(nonces.take('a', 'hello again'), 'nonce3');
	});

	test('one that landed is let go, answering its text, once', () => {
		const nonces = create();
		const nonce = nonces.take('a', 'hello');
		assert.strictEqual(nonces.landed(nonce), 'hello');
		assert.isNull(nonces.landed(nonce));
		assert.strictEqual(nonces.take('a', 'hello'), 'nonce2');
	});

	test('one whose form has since sent something else is held no more', () => {
		const nonces = create();
		const nonce = nonces.take('a', 'hello');
		nonces.take('a', 'hello again');
		assert.isNull(nonces.landed(nonce));
		assert.strictEqual(nonces.take('a', 'hello again'), 'nonce2', 'which keeps its own');
	});
});
