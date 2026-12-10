import { assert, describe, test } from 'vitest';

import {
	CORD_CHAT_ATTACHMENT_INLINE_CONTENT_TYPES,
	CORD_CHAT_ATTACHMENT_MAX,
	CORD_CHAT_ATTACHMENT_NAME_MAX,
	CORD_CHAT_ATTACHMENT_SIZE_MAX
} from '#lib/cord_action_specs.ts';
import {
	CORD_ATTACHMENT_CONTENT_TYPE_FALLBACK,
	cord_attachment_is_inline,
	to_cord_attachment_check,
	to_cord_attachment_content_type,
	to_cord_file_size_words
} from '#lib/ui/cord_attachments.ts';
import { to_cord_isolated } from '#lib/ui/cord_names.ts';

const file = (name: string, size = 10, type = 'image/png') => ({ name, size, type });

describe('to_cord_attachment_content_type', () => {
	test('lowercases a type the server takes', () => {
		assert.strictEqual(to_cord_attachment_content_type('image/PNG'), 'image/png');
		assert.strictEqual(to_cord_attachment_content_type('application/pdf'), 'application/pdf');
		assert.strictEqual(
			to_cord_attachment_content_type('application/vnd.ms-excel'),
			'application/vnd.ms-excel'
		);
	});

	test('falls back to octet-stream for none, or one the server would refuse', () => {
		for (const type of ['', 'text/plain; charset=utf-8', 'nonsense', 'a/', '/b', 'é/x']) {
			assert.strictEqual(
				to_cord_attachment_content_type(type),
				CORD_ATTACHMENT_CONTENT_TYPE_FALLBACK,
				type
			);
		}
		assert.strictEqual(
			to_cord_attachment_content_type(`a/${'b'.repeat(255)}`),
			CORD_ATTACHMENT_CONTENT_TYPE_FALLBACK,
			'too long'
		);
	});
});

describe('cord_attachment_is_inline', () => {
	test('the inline raster types only', () => {
		for (const type of CORD_CHAT_ATTACHMENT_INLINE_CONTENT_TYPES) {
			assert.isTrue(cord_attachment_is_inline(type), type);
		}
		for (const type of ['image/svg+xml', 'application/pdf', 'image/bmp', 'IMAGE/PNG']) {
			assert.isFalse(cord_attachment_is_inline(type), type);
		}
	});
});

describe('to_cord_file_size_words', () => {
	test('bytes, kilobytes, and megabytes', () => {
		assert.strictEqual(to_cord_file_size_words(0), '0 bytes');
		assert.strictEqual(to_cord_file_size_words(1), '1 byte');
		assert.strictEqual(to_cord_file_size_words(1023), '1023 bytes');
		assert.strictEqual(to_cord_file_size_words(1024), '1 KB');
		assert.strictEqual(to_cord_file_size_words(1536), '1.5 KB');
		assert.strictEqual(to_cord_file_size_words(3.25 * 1024 * 1024), '3.3 MB');
		assert.strictEqual(to_cord_file_size_words(CORD_CHAT_ATTACHMENT_SIZE_MAX), '25 MB');
	});
});

describe('to_cord_attachment_check', () => {
	test('takes a file, trimming its name and settling its type', () => {
		assert.deepEqual(to_cord_attachment_check(file('  cat.PNG ', 10, 'IMAGE/PNG'), 0), {
			ok: true,
			value: { name: 'cat.PNG', content_type: 'image/png' }
		});
		assert.deepEqual(to_cord_attachment_check(file('notes', 0, ''), 0), {
			ok: true,
			value: { name: 'notes', content_type: CORD_ATTACHMENT_CONTENT_TYPE_FALLBACK }
		});
	});

	test('refuses one past the count, naming it', () => {
		assert.isTrue(to_cord_attachment_check(file('a.png'), CORD_CHAT_ATTACHMENT_MAX - 1).ok);
		assert.deepEqual(to_cord_attachment_check(file('a.png'), CORD_CHAT_ATTACHMENT_MAX), {
			ok: false,
			message: `${to_cord_isolated('a.png')} wasn't added. A message carries up to ${CORD_CHAT_ATTACHMENT_MAX} files.`
		});
	});

	test('refuses one over the size, naming it', () => {
		assert.isTrue(to_cord_attachment_check(file('big', CORD_CHAT_ATTACHMENT_SIZE_MAX), 0).ok);
		assert.deepEqual(to_cord_attachment_check(file('big', CORD_CHAT_ATTACHMENT_SIZE_MAX + 1), 0), {
			ok: false,
			message: `${to_cord_isolated('big')} is too big to attach. A file is up to 25 MB.`
		});
	});

	test('refuses a name the server would', () => {
		for (const name of ['   ', 'a\nb', 'a​b', 'x'.repeat(CORD_CHAT_ATTACHMENT_NAME_MAX + 1)]) {
			const checked = to_cord_attachment_check(file(name), 0);
			assert.ok(!checked.ok, JSON.stringify(name));
			assert.include(checked.message, "can't be attached under that name");
		}
		assert.isTrue(to_cord_attachment_check(file('x'.repeat(CORD_CHAT_ATTACHMENT_NAME_MAX)), 0).ok);
	});
});
