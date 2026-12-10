import { assert, describe, test } from 'vitest';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	CORD_CHAT_ATTACHMENT_MAX,
	CORD_CHAT_ATTACHMENT_SIZE_MAX,
	ERROR_CORD_CHAT_ATTACHMENT_INVALID,
	ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY,
	ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_INCOMPLETE,
	ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_TIMEOUT,
	ERROR_CORD_SPACE_NOT_FOUND,
	type CordChatAttachmentInput
} from '#lib/cord_action_specs.ts';
import {
	CORD_ATTACHMENT_BUSY_RETRY_DELAY,
	CORD_ATTACHMENT_BUSY_RETRY_DELAY_MAX,
	CordAttachmentUploads,
	type CordAttachmentSource,
	type CordAttachmentUploadAnswer,
	type CordAttachmentUploadRequest
} from '#lib/ui/cord_attachment_uploads.svelte.ts';
import {
	CORD_ATTACHMENT_NOT_UPLOADED_MESSAGE,
	CORD_ATTACHMENT_UPLOAD_REQUEST_ERROR_REASONS,
	CORD_CHAT_ATTACHMENT_RULE,
	CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE
} from '#lib/ui/cord_errors.ts';
import { CORD_ATTACHMENT_CONTENT_TYPE_FALLBACK } from '#lib/ui/cord_attachments.ts';

import { FakeTimers } from './fake_timers.ts';
import { cord_error_text } from './cord_error_text.ts';

const PORCH = '11111111-1111-4111-8111-111111111111' as Uuid;
const HEARTH = '22222222-2222-4222-8222-222222222222' as Uuid;
/** Fact hashes, as the server answers them. */
const HASH_A = `blake3:${'a'.repeat(64)}` as CordChatAttachmentInput['hash'];
const HASH_B = `blake3:${'b'.repeat(64)}` as CordChatAttachmentInput['hash'];

/** A file the browser would hand over, its size claimed apart from its bytes so a big one costs nothing. */
const source = (name: string, type = 'application/pdf', size = 3): CordAttachmentSource => {
	const blob = new Blob(['abc'], { type });
	Object.defineProperty(blob, 'size', { value: size });
	return Object.assign(blob, { name });
};

/** A transport whose uploads the test answers by hand, in call order. */
const create_held_transport = () => {
	const requests: Array<{
		request: CordAttachmentUploadRequest;
		answer: (answer: Partial<CordAttachmentUploadAnswer>) => void;
		fail: (error: unknown) => void;
	}> = [];
	const transport = (request: CordAttachmentUploadRequest) =>
		new Promise<CordAttachmentUploadAnswer>((resolve, reject) => {
			requests.push({
				request,
				answer: (a) => resolve({ status: 200, body: null, retry_after: null, ...a }),
				fail: reject
			});
		});
	return { transport, requests };
};

/** Previews' URLs, made and revoked in order. */
const create_object_urls = () => {
	const made: Array<string> = [];
	const revoked: Array<string> = [];
	return {
		made,
		revoked,
		object_urls: {
			create: () => {
				const url = `blob:test/${made.length}`;
				made.push(url);
				return url;
			},
			revoke: (url: string) => revoked.push(url)
		}
	};
};

/** Lets an answer's continuation settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const create = () => {
	const held = create_held_transport();
	const urls = create_object_urls();
	const timers = new FakeTimers();
	const uploads = new CordAttachmentUploads({
		transport: held.transport,
		cord_id: PORCH,
		space_id: HEARTH,
		object_urls: urls.object_urls,
		timers
	});
	return { ...held, ...urls, timers, uploads };
};

const statuses = (uploads: CordAttachmentUploads) => uploads.files.map((f) => f.status);

/** A file's failure in the picker's words. */
const words = (uploads: CordAttachmentUploads, index: number) =>
	cord_error_text(uploads.files[index]!.error, CORD_ATTACHMENT_UPLOAD_REQUEST_ERROR_REASONS);

describe('CordAttachmentUploads', () => {
	test('uploads one file at a time, in the order added', async () => {
		const { uploads, requests } = create();
		assert.strictEqual(uploads.add([source('a.pdf'), source('b.png', 'image/png')]), 2);
		assert.strictEqual(requests.length, 1, 'the second waits its turn');
		const { request } = requests[0]!;
		assert.strictEqual(request.cord_id, PORCH);
		assert.strictEqual(request.space_id, HEARTH);
		assert.strictEqual(request.name, 'a.pdf');
		assert.strictEqual(request.content_type, 'application/pdf');
		assert.strictEqual(request.body, uploads.files[0]!.source);
		assert.deepEqual(statuses(uploads), ['uploading', 'queued']);
		assert.isTrue(uploads.uploading);

		requests[0]!.answer({ body: { hash: HASH_A, size: 3 } });
		await settle();
		assert.strictEqual(requests.length, 2);
		assert.strictEqual(requests[1]!.request.name, 'b.png');
		assert.deepEqual(statuses(uploads), ['uploaded', 'uploading']);
		assert.strictEqual(uploads.files[0]!.hash, HASH_A);

		requests[1]!.answer({ body: { hash: HASH_B, size: 3 } });
		await settle();
		assert.deepEqual(statuses(uploads), ['uploaded', 'uploaded']);
		assert.isFalse(uploads.uploading);
	});

	test('progress shows as the bytes go', async () => {
		const { uploads, requests } = create();
		uploads.add([source('a.pdf', 'application/pdf', 1000)]);
		requests[0]!.request.on_progress(250);
		assert.strictEqual(uploads.files[0]!.loaded, 250);
		requests[0]!.request.on_progress(1000);
		assert.strictEqual(uploads.files[0]!.loaded, 1000);
		requests[0]!.answer({ body: { hash: HASH_A, size: 1000 } });
		await settle();
		assert.strictEqual(uploads.files[0]!.loaded, 1000);
	});

	test('checks each file as it’s added, leaving out the refused with words', () => {
		const { uploads, requests } = create();
		const added = uploads.add([
			source('ok.pdf'),
			source('huge.bin', '', CORD_CHAT_ATTACHMENT_SIZE_MAX + 1),
			source('bad\nname.txt', 'text/plain'),
			source('odd', 'Not A Type')
		]);
		assert.strictEqual(added, 2);
		assert.deepEqual(
			uploads.files.map((f) => [f.name, f.content_type]),
			[
				['ok.pdf', 'application/pdf'],
				['odd', CORD_ATTACHMENT_CONTENT_TYPE_FALLBACK]
			]
		);
		assert.strictEqual(uploads.refusals.length, 2);
		assert.include(uploads.refusals[0]!, 'too big to attach');
		assert.include(uploads.refusals[1]!, "can't be attached under that name");
		assert.strictEqual(requests.length, 1);
		uploads.add([source('next.pdf')]);
		assert.deepEqual(uploads.refusals, [], 'the next add forgets them');
	});

	test('refuses files past the count', () => {
		const { uploads } = create();
		const many = Array.from({ length: CORD_CHAT_ATTACHMENT_MAX + 2 }, (_, i) => source(`f${i}`));
		assert.strictEqual(uploads.add(many), CORD_CHAT_ATTACHMENT_MAX);
		assert.strictEqual(uploads.refusals.length, 2);
		assert.include(uploads.refusals[0]!, `up to ${CORD_CHAT_ATTACHMENT_MAX} files`);
		uploads.remove(uploads.files[0]!.key);
		assert.strictEqual(uploads.add([source('room')]), 1, 'room again once one is off');
	});

	test('an inline image gets a preview, revoked when it goes', () => {
		const { uploads, made, revoked } = create();
		uploads.add([source('cat.png', 'image/png'), source('doc.svg', 'image/svg+xml')]);
		assert.deepEqual(made, ['blob:test/0'], 'an SVG is a download, so no preview');
		assert.strictEqual(uploads.files[0]!.preview_url, 'blob:test/0');
		assert.isTrue(uploads.files[0]!.inline);
		assert.isFalse(uploads.files[1]!.inline);
		uploads.remove(uploads.files[0]!.key);
		assert.deepEqual(revoked, ['blob:test/0']);
		uploads.add([source('dog.webp', 'image/webp')]);
		uploads.clear();
		assert.deepEqual(revoked, ['blob:test/0', 'blob:test/1']);
	});

	test('removing a file mid-upload aborts it and starts the next', async () => {
		const { uploads, requests } = create();
		uploads.add([source('a.pdf'), source('b.pdf')]);
		const { signal } = requests[0]!.request;
		uploads.remove(uploads.files[0]!.key);
		assert.isTrue(signal.aborted);
		assert.strictEqual(requests.length, 2, 'the next goes at once');
		assert.strictEqual(requests[1]!.request.name, 'b.pdf');
		// the aborted upload's late answer changes nothing
		requests[0]!.fail(new DOMException('aborted', 'AbortError'));
		await settle();
		assert.deepEqual(statuses(uploads), ['uploading']);
	});

	test('a busy server is waited out and tried again, nothing else starting meanwhile', async () => {
		const { uploads, requests, timers } = create();
		uploads.add([source('a.pdf'), source('b.pdf')]);
		requests[0]!.answer({ status: 429, body: { error: ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY } });
		await settle();
		assert.deepEqual(statuses(uploads), ['waiting', 'queued']);
		assert.isFalse(uploads.failed);
		assert.isTrue(uploads.uploading, 'still on its way');
		assert.strictEqual(requests.length, 1, 'b waits too');

		timers.advance(CORD_ATTACHMENT_BUSY_RETRY_DELAY - 1);
		assert.strictEqual(requests.length, 1);
		timers.advance(1);
		assert.strictEqual(requests.length, 2);
		assert.strictEqual(requests[1]!.request.name, 'a.pdf', 'the same file again');

		// the wait grows while the server stays busy
		requests[1]!.answer({ status: 429, body: { error: ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY } });
		await settle();
		timers.advance(CORD_ATTACHMENT_BUSY_RETRY_DELAY * 2 - 1);
		assert.strictEqual(requests.length, 2);
		timers.advance(1);
		assert.strictEqual(requests.length, 3);
		requests[2]!.answer({ body: { hash: HASH_A, size: 3 } });
		await settle();
		assert.deepEqual(statuses(uploads), ['uploaded', 'uploading']);
	});

	test('the server’s own bound waits its Retry-After', async () => {
		const { uploads, requests, timers } = create();
		uploads.add([source('a.pdf')]);
		requests[0]!.answer({
			status: 503,
			body: { error: ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY },
			retry_after: 5
		});
		await settle();
		assert.deepEqual(statuses(uploads), ['waiting']);
		timers.advance(4_999);
		assert.strictEqual(requests.length, 1);
		timers.advance(1);
		assert.strictEqual(requests.length, 2);
	});

	test('the busy wait never grows past its cap', async () => {
		const { uploads, requests, timers } = create();
		uploads.add([source('a.pdf')]);
		for (let i = 0; i < 8; i++) {
			requests[i]!.answer({ status: 429, body: { error: ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY } });
			await settle();
			timers.advance(CORD_ATTACHMENT_BUSY_RETRY_DELAY_MAX);
		}
		assert.strictEqual(requests.length, 9);
	});

	test('removing a waiting file ends its wait', async () => {
		const { uploads, requests, timers } = create();
		uploads.add([source('a.pdf'), source('b.pdf')]);
		requests[0]!.answer({ status: 429, body: { error: ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY } });
		await settle();
		uploads.remove(uploads.files[0]!.key);
		assert.strictEqual(timers.pending_count, 0);
		assert.strictEqual(requests.length, 2);
		assert.strictEqual(requests[1]!.request.name, 'b.pdf');
	});

	test('each refusal fails the file in cord’s words, and the next goes', async () => {
		const cases: Array<[Partial<CordAttachmentUploadAnswer>, string | RegExp]> = [
			[
				{ status: 400, body: { error: ERROR_CORD_CHAT_ATTACHMENT_INVALID } },
				CORD_CHAT_ATTACHMENT_RULE
			],
			[
				{ status: 408, body: { error: ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_TIMEOUT } },
				'That file took too long to send. Try again on a steadier connection.'
			],
			[
				{ status: 400, body: { error: ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_INCOMPLETE } },
				"That file didn't finish sending. Try adding it again."
			],
			[
				{ status: 404, body: { error: ERROR_CORD_SPACE_NOT_FOUND } },
				"That space is gone, or isn't open to you."
			],
			[
				{ status: 413, body: { error: 'payload_too_large' } },
				'That file is too big to attach. A file is up to 25 MB.'
			],
			[
				{ status: 507, body: { error: 'storage_full' } },
				"The instance is out of room for files right now, so this one wasn't stored."
			],
			[{ status: 429, body: { error: 'rate_limit_exceeded', retry_after: 30 } }, /30/],
			[{ status: 0 }, /./],
			[{ status: 200, body: { nope: true } }, /./]
		];
		for (const [answer, expected] of cases) {
			const { uploads, requests } = create();
			uploads.add([source('a.pdf'), source('b.pdf')]);
			requests[0]!.answer(answer);
			await settle();
			assert.deepEqual(statuses(uploads), ['failed', 'uploading'], JSON.stringify(answer));
			assert.isTrue(uploads.failed);
			const text = words(uploads, 0);
			assert.ok(text);
			if (typeof expected === 'string') assert.strictEqual(text, expected);
			else assert.match(text, expected);
		}
	});

	test('a rate limit and no answer read as such', async () => {
		const { uploads, requests } = create();
		uploads.add([source('a.pdf'), source('b.pdf')]);
		requests[0]!.answer({ status: 429, body: { error: 'rate_limit_exceeded', retry_after: 30 } });
		await settle();
		assert.deepEqual(uploads.files[0]!.error, { kind: 'rate_limited', retry_after: 30 });
		requests[1]!.fail(new TypeError('network'));
		await settle();
		assert.strictEqual(uploads.files[1]!.error?.kind, 'connection');
	});

	test('a failed file is tried again on retry', async () => {
		const { uploads, requests } = create();
		uploads.add([source('a.pdf')]);
		requests[0]!.answer({ status: 0 });
		await settle();
		uploads.retry(uploads.files[0]!.key);
		assert.deepEqual(statuses(uploads), ['uploading']);
		assert.isNull(uploads.files[0]!.error);
		requests[1]!.answer({ body: { hash: HASH_A, size: 3 } });
		await settle();
		assert.deepEqual(statuses(uploads), ['uploaded']);
	});

	describe('ready', () => {
		test('waits for every file, then answers what the create names', async () => {
			const { uploads, requests } = create();
			uploads.add([source(' a.pdf '), source('b.png', 'image/png')]);
			let answered: unknown = null;
			void uploads.ready().then((r) => (answered = r));
			requests[0]!.answer({ body: { hash: HASH_A, size: 3 } });
			await settle();
			assert.isNull(answered, 'one still on its way');
			requests[1]!.answer({ body: { hash: HASH_B, size: 3 } });
			await settle();
			assert.deepEqual(answered, {
				ok: true,
				attachments: [
					{ hash: HASH_A, name: 'a.pdf', content_type: 'application/pdf' },
					{ hash: HASH_B, name: 'b.png', content_type: 'image/png' }
				]
			});
		});

		test('answers words when a file failed', async () => {
			const { uploads, requests } = create();
			uploads.add([source('a.pdf')]);
			const ready = uploads.ready();
			requests[0]!.answer({ status: 0 });
			assert.deepEqual(await ready, { ok: false, message: CORD_ATTACHMENT_NOT_UPLOADED_MESSAGE });
		});

		test('waits through a busy server', async () => {
			const { uploads, requests, timers } = create();
			uploads.add([source('a.pdf')]);
			let answered: unknown = null;
			void uploads.ready().then((r) => (answered = r));
			requests[0]!.answer({ status: 429, body: { error: ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY } });
			await settle();
			assert.isNull(answered);
			timers.advance(CORD_ATTACHMENT_BUSY_RETRY_DELAY);
			requests[1]!.answer({ body: { hash: HASH_A, size: 3 } });
			await settle();
			assert.deepEqual(answered, {
				ok: true,
				attachments: [{ hash: HASH_A, name: 'a.pdf', content_type: 'application/pdf' }]
			});
		});

		test('a file taken off while it waits is left out', async () => {
			const { uploads, requests } = create();
			uploads.add([source('a.pdf'), source('b.pdf')]);
			const ready = uploads.ready();
			requests[0]!.answer({ body: { hash: HASH_A, size: 3 } });
			await settle();
			uploads.remove(uploads.files[1]!.key);
			assert.deepEqual(await ready, {
				ok: true,
				attachments: [{ hash: HASH_A, name: 'a.pdf', content_type: 'application/pdf' }]
			});
		});
	});

	test('the nonce stays until clear, so a retry sends the same message', async () => {
		const { uploads, requests } = create();
		uploads.add([source('a.pdf')]);
		const nonce = uploads.take_nonce('look');
		assert.strictEqual(uploads.take_nonce('look'), nonce);
		requests[0]!.answer({ body: { hash: HASH_A, size: 3 } });
		await settle();
		// a retry of the create waits on nothing and uploads nothing again
		assert.deepEqual(await uploads.ready(), {
			ok: true,
			attachments: [{ hash: HASH_A, name: 'a.pdf', content_type: 'application/pdf' }]
		});
		assert.strictEqual(requests.length, 1);
		assert.strictEqual(uploads.take_nonce('look'), nonce);
		uploads.clear();
		assert.deepEqual(uploads.files, []);
		assert.notStrictEqual(uploads.take_nonce('look'), nonce, 'a fresh one for the next message');
	});

	test('dispose aborts what’s on its way and takes no more', () => {
		const { uploads, requests } = create();
		uploads.add([source('a.pdf')]);
		uploads.dispose();
		assert.isTrue(requests[0]!.request.signal.aborted);
		assert.strictEqual(uploads.add([source('b.pdf')]), 0);
		assert.strictEqual(requests.length, 1);
	});

	test('a file added while another uploads waits its turn', async () => {
		const { uploads, requests } = create();
		uploads.add([source('a.pdf')]);
		uploads.add([source('b.pdf')]);
		assert.strictEqual(requests.length, 1, 'b waits for a');
		assert.deepEqual(statuses(uploads), ['uploading', 'queued']);
		requests[0]!.answer({ body: { hash: HASH_A, size: 3 } });
		await settle();
		assert.strictEqual(requests.length, 2);
	});

	test('an upload that goes through starts the busy wait over', async () => {
		const { uploads, requests, timers } = create();
		uploads.add([source('a.pdf'), source('b.pdf')]);
		const busy = { status: 429, body: { error: ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY } };
		requests[0]!.answer(busy);
		await settle();
		timers.advance(CORD_ATTACHMENT_BUSY_RETRY_DELAY);
		requests[1]!.answer(busy);
		await settle();
		timers.advance(CORD_ATTACHMENT_BUSY_RETRY_DELAY * 2);
		requests[2]!.answer({ body: { hash: HASH_A, size: 3 } });
		await settle();
		// b, busy: back to the first wait
		requests[3]!.answer(busy);
		await settle();
		timers.advance(CORD_ATTACHMENT_BUSY_RETRY_DELAY - 1);
		assert.strictEqual(requests.length, 4);
		timers.advance(1);
		assert.strictEqual(requests.length, 5);
	});

	test('a Retry-After shorter than the first wait waits the first wait', async () => {
		const { uploads, requests, timers } = create();
		uploads.add([source('a.pdf')]);
		requests[0]!.answer({
			status: 503,
			body: { error: ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY },
			retry_after: 0
		});
		await settle();
		timers.advance(CORD_ATTACHMENT_BUSY_RETRY_DELAY - 1);
		assert.strictEqual(requests.length, 1, 'no instant retry');
		timers.advance(1);
		assert.strictEqual(requests.length, 2);
	});

	test('dispose settles a waiting ready as not sent, and a later one too', async () => {
		const { uploads } = create();
		uploads.add([source('a.pdf')]);
		const ready = uploads.ready();
		uploads.dispose();
		assert.deepEqual(await ready, { ok: false, message: CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE });
		assert.deepEqual(await uploads.ready(), {
			ok: false,
			message: CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE
		});
	});

	test('landed clears the files only for their own nonce', async () => {
		const { uploads, requests } = create();
		uploads.add([source('a.pdf')]);
		assert.isNull(uploads.peek_nonce, 'peeking makes none');
		assert.isNull(uploads.landed('anything'), 'no send yet, nothing to let go');
		const nonce = uploads.take_nonce('look');
		assert.strictEqual(uploads.peek_nonce, nonce);
		requests[0]!.answer({ body: { hash: HASH_A, size: 3 } });
		await settle();
		assert.isNull(uploads.landed('another'));
		assert.strictEqual(uploads.files.length, 1);
		assert.strictEqual(uploads.landed(nonce), 'look', 'the text that send carried');
		assert.deepEqual(uploads.files, []);
		assert.isNull(uploads.peek_nonce, 'a fresh nonce next time');
	});

	test('reupload sends every uploaded file again, keeping the nonce', async () => {
		const { uploads, requests } = create();
		uploads.add([source('a.pdf'), source('b.pdf')]);
		const nonce = uploads.take_nonce('look');
		requests[0]!.answer({ body: { hash: HASH_A, size: 3 } });
		await settle();
		requests[1]!.answer({ body: { hash: HASH_B, size: 3 } });
		await settle();
		uploads.reupload();
		assert.deepEqual(statuses(uploads), ['uploading', 'queued']);
		assert.isNull(uploads.files[0]!.hash);
		assert.isTrue(uploads.uploading);
		const ready = uploads.ready();
		requests[2]!.answer({ body: { hash: HASH_A, size: 3 } });
		await settle();
		requests[3]!.answer({ body: { hash: HASH_B, size: 3 } });
		assert.deepEqual(await ready, {
			ok: true,
			attachments: [
				{ hash: HASH_A, name: 'a.pdf', content_type: 'application/pdf' },
				{ hash: HASH_B, name: 'b.pdf', content_type: 'application/pdf' }
			]
		});
		assert.strictEqual(uploads.take_nonce('look'), nonce);
	});

	test('landed after a file is added since the send keeps the new file', async () => {
		const { uploads, requests } = create();
		uploads.add([source('a.pdf')]);
		const nonce = uploads.take_nonce('look');
		requests[0]!.answer({ body: { hash: HASH_A, size: 3 } });
		await settle();
		uploads.add([source('b.pdf')]);
		assert.isNull(uploads.peek_nonce, 'the form changed: the nonce is retired');
		assert.isNull(uploads.landed(nonce), 'the first message landing lets nothing go');
		assert.deepEqual(
			uploads.files.map((f) => f.name),
			['a.pdf', 'b.pdf']
		);
		assert.notStrictEqual(uploads.take_nonce('look'), nonce, 'a resend is a new message');
	});

	test('a file taken off since the send retires the nonce too', async () => {
		const { uploads, requests } = create();
		uploads.add([source('a.pdf'), source('b.pdf')]);
		const nonce = uploads.take_nonce('look');
		requests[0]!.answer({ body: { hash: HASH_A, size: 3 } });
		await settle();
		uploads.remove(uploads.files[1]!.key);
		assert.isNull(uploads.landed(nonce));
		assert.strictEqual(uploads.files.length, 1);
	});

	test("a file taken off while a send waits keeps that send's nonce", () => {
		const { uploads } = create();
		uploads.add([source('a.pdf'), source('b.pdf')]);
		const nonce = uploads.take_nonce('look');
		void uploads.ready();
		uploads.remove(uploads.files[1]!.key);
		assert.strictEqual(uploads.peek_nonce, nonce);
	});

	test('a changed-text resend after an unknown send takes a fresh nonce', () => {
		const { uploads } = create();
		uploads.add([source('a.pdf')]);
		const nonce = uploads.take_nonce('look');
		assert.strictEqual(uploads.take_nonce('look'), nonce, 'the same form, the same message');
		const changed = uploads.take_nonce('look at this');
		assert.notStrictEqual(changed, nonce, 'other text is a new message');
		assert.isNull(uploads.landed(nonce), 'the first one landing lets the changed form be');
		assert.strictEqual(uploads.landed(changed), 'look at this');
	});
});
