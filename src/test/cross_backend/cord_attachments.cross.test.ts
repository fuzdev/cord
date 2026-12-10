import { assert, describe, test } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';
import type { TestAccount } from '@fuzdev/fuz_app/testing/test_app.ts';
import { expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';

import {
	assert_refused,
	call,
	create_cord,
	mint,
	setup_test,
	type Fixture
} from './cord_cross_helpers.ts';
import {
	CORD_CHAT_ATTACHMENTS_PATH,
	CordChatAttachmentUploadOutput,
	CordChatMessageCreateOutput,
	CordChatMessageDeleteOutput,
	CordChatMessageListOutput,
	CordInviteAcceptOutput,
	CordSpaceCreateOutput,
	ERROR_CORD_CHAT_ATTACHMENT_NOT_FOUND,
	ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD,
	to_cord_chat_attachment_path
} from '#lib/cord_action_specs.ts';

/**
 * A chat message's files end to end against a spawned `testing_cordd`: a
 * member uploads a file's bytes over a cookie session, a message names it,
 * any member reads it back (an image inline, anything else a download, with
 * the hardening headers), someone outside the cord and a file the author
 * never uploaded are refused, and a delete stops the file at once. Each test
 * starts from a fresh keeper and no cords (`_testing_reset`).
 */

/** Bring `account` into the cord through a fresh link. */
const join = async (fixture: Fixture, cord_id: string, account: TestAccount): Promise<void> => {
	const { token } = await mint(fixture, fixture, cord_id);
	expect_output(
		await call(fixture, account, 'cord_invite_accept', { token }),
		CordInviteAcceptOutput
	);
};

/** Upload `bytes` to a chat space as `caller`, answering the raw response. */
const upload = (
	fixture: Fixture,
	caller: TestAccount | Fixture,
	cord_id: string,
	space_id: string,
	name: string,
	content_type: string,
	bytes: Uint8Array<ArrayBuffer>
): Promise<Response> => {
	const query = new URLSearchParams({ cord_id, space_id, name, content_type });
	return fixture.fresh_transport()(`${CORD_CHAT_ATTACHMENTS_PATH}?${query}`, {
		method: 'POST',
		headers: {
			...caller.create_session_headers(),
			'content-type': 'application/octet-stream'
		},
		body: bytes
	});
};

/** Read a file as `caller`, answering the raw response. */
const read = (fixture: Fixture, caller: TestAccount | Fixture, path: string): Promise<Response> =>
	fixture.fresh_transport()(path, { method: 'GET', headers: caller.create_session_headers() });

const PNG = new TextEncoder().encode('\x89PNG not really a png');
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

describe('cord chat attachments', () => {
	test('a file is uploaded, carried by a message, read back, and gone with it', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const table = expect_output(
			await call(fixture, fixture, 'cord_space_create', {
				cord_id: cord.id,
				kind: 'chat',
				name: 'the table'
			}),
			CordSpaceCreateOutput
		).space.id;
		const ada = await fixture.create_account({ username: 'ada' });
		const bea = await fixture.create_account({ username: 'bea' });
		const outsider = await fixture.create_account({ username: 'outsider' });
		await join(fixture, cord.id, ada);
		await join(fixture, cord.id, bea);

		// an upload answers the stored file's hash and size
		const png_res = await upload(fixture, ada, cord.id, table, 'photo.png', 'image/png', PNG);
		assert.strictEqual(png_res.status, 200);
		const png = parse_or_throw(CordChatAttachmentUploadOutput, await png_res.json());
		assert.strictEqual(png.size, PNG.length);
		const svg = parse_or_throw(
			CordChatAttachmentUploadOutput,
			await (await upload(fixture, ada, cord.id, table, 'd.svg', 'image/svg+xml', SVG)).json()
		);
		// someone outside the cord can't upload to it
		const refused = await upload(fixture, outsider, cord.id, table, 'x.png', 'image/png', PNG);
		assert.strictEqual(refused.status, 404);
		assert.deepEqual(await refused.json(), { error: 'cord_not_found' });

		// a message of files alone; another member can't name ada's file
		const files = [
			{ hash: png.hash, name: 'photo.png', content_type: 'image/png' },
			{ hash: svg.hash, name: 'drawing.svg', content_type: 'image/svg+xml' }
		];
		assert_refused(
			await call(fixture, bea, 'cord_chat_message_create', {
				cord_id: cord.id,
				space_id: table,
				body: '',
				nonce: crypto.randomUUID(),
				attachments: files
			}),
			ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD
		);
		const message = expect_output(
			await call(fixture, ada, 'cord_chat_message_create', {
				cord_id: cord.id,
				space_id: table,
				body: ' ',
				nonce: crypto.randomUUID(),
				attachments: files
			}),
			CordChatMessageCreateOutput
		).message;
		assert.strictEqual(message.body, '');
		assert.deepEqual(message.attachments, [
			{ ordinal: 0, name: 'photo.png', content_type: 'image/png', size: PNG.length },
			{ ordinal: 1, name: 'drawing.svg', content_type: 'image/svg+xml', size: SVG.length }
		]);
		const listed = expect_output(
			await call(fixture, bea, 'cord_chat_message_list', { cord_id: cord.id, space_id: table }),
			CordChatMessageListOutput
		);
		assert.deepEqual(listed.messages, [message]);

		// another member reads them: the image inline, the SVG a download
		const png_path = to_cord_chat_attachment_path(cord.id, table, message.id, 0);
		const svg_path = to_cord_chat_attachment_path(cord.id, table, message.id, 1);
		const image = await read(fixture, bea, png_path);
		assert.strictEqual(image.status, 200);
		assert.deepEqual(new Uint8Array(await image.arrayBuffer()), PNG);
		assert.strictEqual(image.headers.get('content-type'), 'image/png');
		assert.strictEqual(
			image.headers.get('content-disposition'),
			"inline; filename*=UTF-8''photo.png"
		);
		assert.strictEqual(image.headers.get('x-content-type-options'), 'nosniff');
		assert.strictEqual(image.headers.get('content-security-policy'), "default-src 'none'; sandbox");
		assert.strictEqual(image.headers.get('cache-control'), 'private, no-cache');
		const drawing = await read(fixture, bea, svg_path);
		assert.strictEqual(drawing.status, 200);
		assert.strictEqual(drawing.headers.get('content-type'), 'application/octet-stream');
		assert.strictEqual(
			drawing.headers.get('content-disposition'),
			"attachment; filename*=UTF-8''drawing.svg"
		);
		await drawing.arrayBuffer();
		// someone outside the cord gets the one refusal
		const hidden = await read(fixture, outsider, png_path);
		assert.strictEqual(hidden.status, 404);
		assert.deepEqual(await hidden.json(), { error: ERROR_CORD_CHAT_ATTACHMENT_NOT_FOUND });

		// a delete stops the files at once
		const tombstone = expect_output(
			await call(fixture, ada, 'cord_chat_message_delete', {
				cord_id: cord.id,
				space_id: table,
				message_id: message.id
			}),
			CordChatMessageDeleteOutput
		).message;
		assert.deepEqual(tombstone.attachments, []);
		for (const path of [png_path, svg_path]) {
			const gone = await read(fixture, bea, path);
			assert.strictEqual(gone.status, 404);
			assert.deepEqual(await gone.json(), { error: ERROR_CORD_CHAT_ATTACHMENT_NOT_FOUND });
		}
	});
});
