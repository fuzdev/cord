import { assert, describe, test, vi } from 'vitest';
import {
	ERROR_ROOM_NOT_JOINED,
	ERROR_ROOM_PAYLOAD_TOO_LARGE,
	type MemberId
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import type { RtcMesh } from '@fuzdev/fuz_app/rtc/rtc_mesh.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { jsonrpc_error_messages } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { encode_rtc_signal } from '@fuzdev/fuz_app/rtc/rtc_signal.ts';

import type { CordLineMessage } from '#lib/ui/cord_call_state.svelte.ts';
import type { CordTextSent } from '#lib/ui/cord_text_draft.svelte.ts';
import {
	CORD_LINE_TEXT_KEPT,
	CORD_LINE_TEXT_MAX,
	create_cord_call_mesh,
	encode_cord_line_reaction,
	encode_cord_line_text
} from '#lib/ui/cord_line_wire.ts';
import {
	CORD_LINE_REACTION_FAILED_MESSAGE,
	CORD_LINE_REACTION_RATE_LIMITED_MESSAGE,
	CORD_LINE_REACTION_UNKNOWN_MESSAGE,
	CORD_LINE_TEXT_EMPTY_MESSAGE,
	CORD_LINE_TEXT_NOT_SEATED_MESSAGE,
	CORD_LINE_TEXT_RATE_LIMITED_MESSAGE,
	CORD_LINE_TEXT_TOO_LONG_MESSAGE,
	CORD_LINE_TEXT_UNKNOWN_MESSAGE,
	CORD_SOCKET_LOST_MESSAGE,
	CORD_SOCKET_LOST_REASON
} from '#lib/ui/cord_errors.ts';

import {
	ADA,
	BEA,
	create_call_state,
	flush,
	join_answer,
	join_porch,
	KITCHEN,
	kitchen,
	PEER,
	PORCH,
	porch,
	SEAT_1,
	SEAT_2,
	type FakedCallState
} from './cord_call_state_test_helpers.ts';

describe('CordCallState text', () => {
	let seq = 100;
	/** A `room_message` reaching the porch's room, as the server pushes it. */
	const message = (
		h: FakedCallState,
		payload: string,
		options: { from?: MemberId; to?: MemberId | null } = {}
	): void => {
		h.call_state.rooms.receive('room_message', {
			room_id: PORCH,
			seq: ++seq,
			from: options.from ?? PEER,
			to: options.to ?? null,
			payload
		});
	};
	let keys = 0;
	const say = (h: FakedCallState, text: string): void =>
		message(h, encode_cord_line_text(text, `key-${++keys}`));
	/** The texts, without their ids, keys, and reactions. */
	const texts = (h: FakedCallState) =>
		h.call_state.texts.map((t) => {
			if (t.kind !== 'text') return t;
			const { id: _id, key: _key, reactions: _reactions, reaction_error: _error, ...rest } = t;
			return rest;
		});
	/** Drop the connection, then take the seat again on a fresh one. */
	const rejoin = async (h: FakedCallState): Promise<void> => {
		h.rpc.connection = null;
		h.call_state.rooms.sync_connection();
		h.rpc.connection = {};
		h.call_state.rooms.sync_connection();
		await flush();
		h.rpc.last('room_join').resolve(
			join_answer(
				SEAT_2,
				[
					{ member_id: PEER, actor_id: BEA, state: null },
					{ member_id: SEAT_2, actor_id: ADA, state: null }
				],
				++seq
			)
		);
		await flush();
	};

	test('a text for everyone is kept with its sender, read from the room as it lands', async () => {
		const h = create_call_state();
		await join_porch(h);
		say(h, '  hello from the porch  ');
		message(h, encode_cord_line_text('who said that', 'k'), {
			from: 'f0000000-0000-4000-8000-0000000000ff' as MemberId
		});
		assert.deepEqual(texts(h), [
			{ kind: 'text', from: BEA, text: 'hello from the porch', status: 'sent', error: null },
			{ kind: 'text', from: null, text: 'who said that', status: 'sent', error: null }
		]);
		// bea leaves; her message keeps her
		h.call_state.rooms.receive('room_member_left', {
			room_id: PORCH,
			seq: ++seq,
			member_id: PEER
		});
		assert.strictEqual((h.call_state.texts[0] as { from: unknown }).from, BEA);
	});

	test('a payload addressed to one member, a signal, and what it can’t read never show', async () => {
		const h = create_call_state();
		await join_porch(h);
		message(h, encode_cord_line_text('just for you', 'k'), { to: SEAT_1 });
		message(h, encode_rtc_signal({ description: { type: 'offer', sdp: 'v=0' } }));
		message(h, 'not json');
		message(h, '{"line_text":2,"text":"from a newer client"}');
		message(h, encode_cord_line_text('x'.repeat(CORD_LINE_TEXT_MAX + 1), 'k'));
		assert.deepEqual(h.call_state.texts, []);
		assert.strictEqual(h.call_state.unread, 0);
	});

	/** How a text `send_text` took will settle. */
	const settled_of = (sent: CordTextSent) => {
		assert.ok(sent.ok, 'taken');
		return sent.settled;
	};

	test('your own text shows at once as pending, goes to everyone, then settles as sent', async () => {
		const h = create_call_state();
		await join_porch(h);
		const sent = h.call_state.send_text('  hi all \n ');
		assert.isTrue(sent.ok, 'taken at once, before the server answers');
		assert.deepEqual(texts(h), [
			{ kind: 'text', from: 'self', text: 'hi all', status: 'pending', error: null }
		]);
		const send = h.rpc.last('room_send');
		const key = (h.call_state.texts[0] as CordLineMessage).key;
		assert.ok(key, 'it picks a key');
		assert.deepEqual(send.input, {
			room_id: PORCH,
			to: null,
			payload: encode_cord_line_text('hi all', key),
			acting: undefined
		});
		send.resolve({ ok: true, value: null });
		assert.deepEqual(await settled_of(sent), { ok: true });
		assert.deepEqual(texts(h), [
			{ kind: 'text', from: 'self', text: 'hi all', status: 'sent', error: null }
		]);
		assert.strictEqual(h.call_state.unread, 0, 'your own text isn’t unread');
	});

	test('a second text goes out while the first is on its way', async () => {
		const h = create_call_state();
		await join_porch(h);
		const first = h.call_state.send_text('one');
		const second = h.call_state.send_text('two');
		assert.isTrue(first.ok && second.ok);
		assert.strictEqual(h.rpc.methods().filter((m) => m === 'room_send').length, 2);
		assert.deepEqual(
			h.call_state.texts.map((t) => (t.kind === 'text' ? [t.text, t.status] : t.kind)),
			[
				['one', 'pending'],
				['two', 'pending']
			]
		);
	});

	test('a refused send fails with the line’s words', async () => {
		const refusals: Array<[string, unknown, string]> = [
			[
				'rate limited',
				jsonrpc_error_messages.rate_limited('rate limited', { retry_after: 3 }),
				CORD_LINE_TEXT_RATE_LIMITED_MESSAGE
			],
			[
				'not joined',
				jsonrpc_error_messages.conflict('not joined', { reason: ERROR_ROOM_NOT_JOINED }),
				CORD_LINE_TEXT_NOT_SEATED_MESSAGE
			],
			[
				'too large',
				jsonrpc_error_messages.invalid_params('too large', {
					reason: ERROR_ROOM_PAYLOAD_TOO_LARGE
				}),
				'That was too large to send.'
			]
		];
		for (const [label, error, words] of refusals) {
			const h = create_call_state();
			await join_porch(h);
			const sent = h.call_state.send_text('one too many');
			h.rpc.last('room_send').resolve({ ok: false, error: error as any });
			assert.deepEqual(
				await settled_of(sent),
				{ ok: false, status: 'failed', message: words },
				label
			);
			assert.deepEqual(
				texts(h),
				[{ kind: 'text', from: 'self', text: 'one too many', status: 'failed', error: words }],
				label
			);
		}
	});

	test('a send the connection lost on its way is unknown, not failed', async () => {
		const h = create_call_state();
		await join_porch(h);
		const sent = h.call_state.send_text('did it?');
		h.rpc.last('room_send').resolve({
			ok: false,
			error: {
				code: -32603,
				message: CORD_SOCKET_LOST_MESSAGE,
				data: { reason: CORD_SOCKET_LOST_REASON }
			} as any
		});
		assert.deepEqual(await settled_of(sent), {
			ok: false,
			status: 'unknown',
			message: CORD_LINE_TEXT_UNKNOWN_MESSAGE
		});
		assert.deepEqual(texts(h), [
			{
				kind: 'text',
				from: 'self',
				text: 'did it?',
				status: 'unknown',
				error: CORD_LINE_TEXT_UNKNOWN_MESSAGE
			}
		]);
	});

	test('nothing goes out for a blank text, one over the cap, or while not seated', async () => {
		const h = create_call_state();
		h.call_state.join(porch);
		assert.isFalse(h.call_state.can_send_text, 'joining');
		assert.deepEqual(h.call_state.send_text('early'), {
			ok: false,
			message: CORD_LINE_TEXT_NOT_SEATED_MESSAGE
		});
		await flush();
		h.rpc
			.last('room_join')
			.resolve(join_answer(SEAT_1, [{ member_id: SEAT_1, actor_id: ADA, state: null }]));
		await flush();
		assert.isTrue(h.call_state.can_send_text);
		// white space, then invisible characters: a zero-width space and joiner,
		// a variation selector, a word joiner, a soft hyphen, and an ideographic space
		for (const blank of [' \n\t ', '​‍', '️', '⁠­', '　​']) {
			assert.deepEqual(
				h.call_state.send_text(blank),
				{ ok: false, message: CORD_LINE_TEXT_EMPTY_MESSAGE },
				JSON.stringify(blank)
			);
		}
		assert.deepEqual(h.call_state.send_text('🌊'.repeat(CORD_LINE_TEXT_MAX + 1)), {
			ok: false,
			message: CORD_LINE_TEXT_TOO_LONG_MESSAGE
		});
		h.rpc.connection = null;
		h.call_state.rooms.sync_connection();
		assert.isFalse(h.call_state.can_send_text, 'reconnecting');
		assert.deepEqual(h.call_state.send_text('while away'), {
			ok: false,
			message: CORD_LINE_TEXT_NOT_SEATED_MESSAGE
		});
		assert.notInclude(h.rpc.methods(), 'room_send');
		assert.deepEqual(h.call_state.texts, []);
		h.call_state.leave();
		assert.isFalse(h.call_state.can_send_text, 'no call');
	});

	test('a text at the cap in code points goes out, and one with a joiner in it', async () => {
		const h = create_call_state();
		await join_porch(h);
		assert.isTrue(h.call_state.send_text('🌊'.repeat(CORD_LINE_TEXT_MAX)).ok);
		assert.isTrue(h.call_state.send_text('👩‍👩‍👧').ok);
		assert.strictEqual(h.rpc.methods().filter((m) => m === 'room_send').length, 2);
	});

	test('a rejoin keeps the call’s text and marks the gap, once for a run of them', async () => {
		const h = create_call_state();
		await join_porch(h);
		say(h, 'before');
		await rejoin(h);
		assert.deepEqual(
			h.call_state.texts.map((t) => t.kind),
			['text', 'rejoined']
		);
		await rejoin(h);
		assert.strictEqual(h.call_state.texts.length, 2, 'no second marker in a row');
		say(h, 'after');
		assert.deepEqual(
			h.call_state.texts.map((t) => (t.kind === 'text' ? t.text : t.kind)),
			['before', 'rejoined', 'after']
		);
		assert.strictEqual(new Set(h.call_state.texts.map((t) => t.id)).size, 3, 'ids are unique');
	});

	test('the first seat isn’t a rejoin', async () => {
		const h = create_call_state();
		await join_porch(h);
		assert.deepEqual(h.call_state.texts, []);
	});

	test('leaving, moving to another line, a seat the server ends, and a reset each clear it', async () => {
		const ends: Array<[string, (h: FakedCallState) => void]> = [
			['leave', (h) => h.call_state.leave()],
			['another line', (h) => h.call_state.join(kitchen)],
			[
				'moved',
				(h) =>
					h.call_state.rooms.receive('room_seat_lost', {
						room_id: PORCH,
						member_id: SEAT_1,
						reason: 'moved',
						moved_to: KITCHEN
					})
			],
			[
				'removed',
				(h) =>
					h.call_state.rooms.receive('room_seat_lost', {
						room_id: PORCH,
						member_id: SEAT_1,
						reason: 'removed',
						moved_to: null
					})
			],
			['reset', (h) => h.call_state.reset()]
		];
		for (const [label, end] of ends) {
			const h = create_call_state();
			await join_porch(h);
			say(h, 'hi');
			assert.strictEqual(h.call_state.texts.length, 1, label);
			assert.strictEqual(h.call_state.unread, 1, label);
			end(h);
			assert.deepEqual(h.call_state.texts, [], label);
			assert.strictEqual(h.call_state.unread, 0, label);
		}
	});

	test('a send settling after its call ended touches nothing', async () => {
		const h = create_call_state();
		await join_porch(h);
		const sent = h.call_state.send_text('bye');
		const send = h.rpc.last('room_send');
		h.call_state.leave();
		send.resolve({ ok: true, value: null });
		assert.deepEqual(await settled_of(sent), { ok: true });
		assert.deepEqual(h.call_state.texts, []);
	});

	test('keeps the last CORD_LINE_TEXT_KEPT, dropping the oldest', async () => {
		const h = create_call_state();
		await join_porch(h);
		for (let i = 0; i < CORD_LINE_TEXT_KEPT + 5; i++) say(h, `message ${i}`);
		const kept = h.call_state.texts.map((t) => (t.kind === 'text' ? t.text : t.kind));
		assert.strictEqual(kept.length, CORD_LINE_TEXT_KEPT);
		assert.strictEqual(kept[0], 'message 5');
		assert.strictEqual(kept.at(-1), `message ${CORD_LINE_TEXT_KEPT + 4}`);
	});

	test('unread counts what arrives while no view holds the text, and a view clears it', async () => {
		const h = create_call_state();
		await join_porch(h);
		say(h, 'one');
		say(h, 'two');
		assert.strictEqual(h.call_state.unread, 2);
		const release = h.call_state.view_texts();
		assert.strictEqual(h.call_state.unread, 0, 'taking the view clears it');
		say(h, 'seen');
		assert.strictEqual(h.call_state.unread, 0, 'nothing counts while it’s in view');
		const release_other = h.call_state.view_texts();
		release();
		release();
		say(h, 'still seen');
		assert.strictEqual(h.call_state.unread, 0, 'counted: another view still holds it');
		release_other();
		say(h, 'unseen');
		assert.strictEqual(h.call_state.unread, 1);
		message(h, encode_cord_line_text('not a text for everyone', 'k'), { to: SEAT_1 });
		assert.strictEqual(h.call_state.unread, 1, 'only shown texts count');
	});

	test('a signal and a text through one room: each reaches only its own reader', async () => {
		let mesh: RtcMesh | null = null;
		const h = create_call_state({
			create_mesh: (room) => {
				mesh = create_cord_call_mesh(room, {
					create_peer_connection: () =>
						({
							addEventListener: () => undefined,
							addTransceiver: () => ({ sender: { replaceTrack: () => Promise.resolve() } }),
							close: () => undefined
						}) as unknown as RTCPeerConnection,
					set_timeout: () => null,
					clear_timeout: () => undefined
				});
				return mesh;
			}
		});
		await join_porch(h);
		const peer = (mesh as RtcMesh | null)?.peers.get(PEER);
		assert.ok(peer, 'the mesh made a peer for bea');
		const on_signal = vi.spyOn(peer, 'on_signal').mockImplementation(() => Promise.resolve());
		say(h, 'hello');
		assert.strictEqual(on_signal.mock.calls.length, 0, 'the text never reaches the mesh');
		const signal = { description: { type: 'offer' as const, sdp: 'v=0' } };
		message(h, encode_rtc_signal(signal));
		assert.deepEqual(on_signal.mock.calls, [[signal]], 'the signal does');
		assert.deepEqual(
			h.call_state.texts.map((t) => (t.kind === 'text' ? t.text : t.kind)),
			['hello'],
			'and never shows as text'
		);
		h.call_state.leave();
	});
});

describe('CordCallState reactions', () => {
	const CYD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' as Uuid;
	const CYD_SEAT = 'f0000000-0000-4000-8000-000000000003' as MemberId;
	const THUMBS = '\u{1F44D}' as const;
	const HEART = '\u{2764}\u{FE0F}' as const;
	let seq = 500;
	const message = (
		h: FakedCallState,
		payload: string,
		options: { from?: MemberId; to?: MemberId | null } = {}
	): void => {
		h.call_state.rooms.receive('room_message', {
			room_id: PORCH,
			seq: ++seq,
			from: options.from ?? PEER,
			to: options.to ?? null,
			payload
		});
	};
	const say = (h: FakedCallState, text: string, key: string, from: MemberId = PEER): void =>
		message(h, encode_cord_line_text(text, key), { from });
	const react = (
		h: FakedCallState,
		reaction: { key: string; from: Uuid; emoji?: typeof THUMBS | typeof HEART; on?: boolean },
		options: { from?: MemberId; to?: MemberId | null } = {}
	): void =>
		message(h, encode_cord_line_reaction({ emoji: THUMBS, on: true, ...reaction }), options);
	/** The text `text`, as the call holds it. */
	const text_entry = (h: FakedCallState, text: string): CordLineMessage => {
		const entry = h.call_state.texts.find(
			(t): t is CordLineMessage => t.kind === 'text' && t.text === text
		);
		assert.ok(entry, `no text ${text}`);
		return entry;
	};
	const reactions_of = (h: FakedCallState, text: string) => text_entry(h, text).reactions;
	/** Seat cyd on the porch. */
	const cyd_joins = (h: FakedCallState): void => {
		h.call_state.rooms.receive('room_member_joined', {
			room_id: PORCH,
			seq: ++seq,
			member: { member_id: CYD_SEAT, actor_id: CYD, state: null }
		});
	};
	/** Your own text, sent and settled. */
	const send_own = async (h: FakedCallState, text: string): Promise<CordLineMessage> => {
		assert.isTrue(h.call_state.send_text(text).ok);
		h.rpc.last('room_send').resolve({ ok: true, value: null });
		await flush();
		return text_entry(h, text);
	};
	const sends = (h: FakedCallState) => h.rpc.calls.filter((c) => c.method === 'room_send');

	test('a reaction applies to the text it names, by its key and its sender', async () => {
		const h = create_call_state();
		await join_porch(h);
		say(h, 'from bea', 'k1');
		const own = await send_own(h, 'from ada');
		assert.isNotNull(own.key);
		react(h, { key: 'k1', from: BEA, emoji: HEART });
		react(h, { key: own.key, from: ADA });
		assert.deepEqual(reactions_of(h, 'from bea'), [{ emoji: HEART, actor_ids: [BEA] }]);
		assert.deepEqual(reactions_of(h, 'from ada'), [{ emoji: THUMBS, actor_ids: [BEA] }]);
	});

	test('a spoofed sender, an unknown key, an unknown reactor, or one addressed to a member is dropped', async () => {
		const h = create_call_state();
		await join_porch(h);
		say(h, 'from bea', 'k1');
		const own = await send_own(h, 'from ada');
		// bea's key, claimed as ada's text; ada's key, claimed as bea's
		react(h, { key: 'k1', from: ADA });
		react(h, { key: own.key!, from: BEA });
		// a text not held: scrolled out, or said before this tab joined
		react(h, { key: 'k-gone', from: BEA });
		// a reactor the room doesn't know
		react(
			h,
			{ key: 'k1', from: BEA },
			{ from: 'f0000000-0000-4000-8000-0000000000ff' as MemberId }
		);
		react(h, { key: 'k1', from: BEA }, { to: SEAT_1 });
		// off the palette
		message(h, JSON.stringify({ line_reaction: 1, key: 'k1', from: BEA, emoji: '🍕', on: true }));
		assert.deepEqual(reactions_of(h, 'from bea'), []);
		assert.deepEqual(reactions_of(h, 'from ada'), []);
	});

	test('one reactor turns a reaction on and off, and a repeat changes nothing', async () => {
		const h = create_call_state();
		await join_porch(h);
		say(h, 'hi', 'k1');
		react(h, { key: 'k1', from: BEA, on: false });
		assert.deepEqual(reactions_of(h, 'hi'), [], 'off of nothing is nothing');
		react(h, { key: 'k1', from: BEA });
		react(h, { key: 'k1', from: BEA });
		assert.deepEqual(reactions_of(h, 'hi'), [{ emoji: THUMBS, actor_ids: [BEA] }]);
		react(h, { key: 'k1', from: BEA, emoji: HEART });
		assert.deepEqual(
			reactions_of(h, 'hi').map((r) => r.emoji),
			[THUMBS, HEART],
			'in the palette’s order'
		);
		react(h, { key: 'k1', from: BEA, on: false });
		assert.deepEqual(reactions_of(h, 'hi'), [{ emoji: HEART, actor_ids: [BEA] }]);
	});

	test('emoji arriving out of the palette’s order are kept in it', async () => {
		const h = create_call_state();
		await join_porch(h);
		cyd_joins(h);
		say(h, 'hi', 'k1');
		react(h, { key: 'k1', from: BEA, emoji: HEART });
		react(h, { key: 'k1', from: BEA, emoji: THUMBS }, { from: CYD_SEAT });
		assert.deepEqual(reactions_of(h, 'hi'), [
			{ emoji: THUMBS, actor_ids: [CYD] },
			{ emoji: HEART, actor_ids: [BEA] }
		]);
		// your own goes in its palette place too
		h.call_state.react(text_entry(h, 'hi').id, HEART);
		assert.deepEqual(reactions_of(h, 'hi'), [
			{ emoji: THUMBS, actor_ids: [CYD] },
			{ emoji: HEART, actor_ids: [BEA, ADA] }
		]);
	});

	test('a key its sender already used on a held text takes no reactions the second time', async () => {
		const h = create_call_state();
		await join_porch(h);
		cyd_joins(h);
		say(h, 'first', 'k1');
		say(h, 'second', 'k1');
		// another sender's text with the same key is its own
		say(h, 'cyd’s', 'k1', CYD_SEAT);
		assert.strictEqual(text_entry(h, 'first').key, 'k1');
		assert.isNull(text_entry(h, 'second').key);
		assert.strictEqual(text_entry(h, 'cyd’s').key, 'k1');
		assert.isFalse(h.call_state.can_react(text_entry(h, 'second')));
		react(h, { key: 'k1', from: BEA }, { from: CYD_SEAT });
		react(h, { key: 'k1', from: CYD });
		assert.deepEqual(reactions_of(h, 'first'), [{ emoji: THUMBS, actor_ids: [CYD] }]);
		assert.deepEqual(reactions_of(h, 'second'), []);
		assert.deepEqual(reactions_of(h, 'cyd’s'), [{ emoji: THUMBS, actor_ids: [BEA] }]);
	});

	test('two reactors each change only their own, in the order they reacted', async () => {
		const h = create_call_state();
		await join_porch(h);
		cyd_joins(h);
		say(h, 'hi', 'k1');
		react(h, { key: 'k1', from: BEA }, { from: CYD_SEAT });
		react(h, { key: 'k1', from: BEA });
		assert.deepEqual(reactions_of(h, 'hi'), [{ emoji: THUMBS, actor_ids: [CYD, BEA] }]);
		react(h, { key: 'k1', from: BEA, on: false });
		assert.deepEqual(reactions_of(h, 'hi'), [{ emoji: THUMBS, actor_ids: [CYD] }]);
		// cyd leaves the line; the reaction is about the text, so it stays
		h.call_state.rooms.receive('room_member_left', {
			room_id: PORCH,
			seq: ++seq,
			member_id: CYD_SEAT
		});
		assert.deepEqual(reactions_of(h, 'hi'), [{ emoji: THUMBS, actor_ids: [CYD] }]);
	});

	test('a reaction never counts toward unread', async () => {
		const h = create_call_state();
		await join_porch(h);
		say(h, 'hi', 'k1');
		assert.strictEqual(h.call_state.unread, 1);
		react(h, { key: 'k1', from: BEA });
		react(h, { key: 'k1', from: BEA, emoji: HEART });
		assert.strictEqual(h.call_state.unread, 1);
		const release = h.call_state.view_texts();
		react(h, { key: 'k1', from: BEA, on: false });
		release();
		react(h, { key: 'k1', from: BEA });
		assert.strictEqual(h.call_state.unread, 0);
	});

	test('your own reaction shows at once and goes to everyone, naming the text', async () => {
		const h = create_call_state();
		await join_porch(h);
		say(h, 'hi', 'k1');
		const entry = text_entry(h, 'hi');
		assert.isTrue(h.call_state.can_react(entry));
		assert.isTrue(h.call_state.react(entry.id, THUMBS));
		assert.deepEqual(
			reactions_of(h, 'hi'),
			[{ emoji: THUMBS, actor_ids: [ADA] }],
			'before the answer'
		);
		const send = h.rpc.last('room_send');
		assert.deepEqual(send.input, {
			room_id: PORCH,
			to: null,
			payload: encode_cord_line_reaction({ key: 'k1', from: BEA, emoji: THUMBS, on: true }),
			acting: undefined
		});
		send.resolve({ ok: true, value: null });
		await flush();
		assert.deepEqual(reactions_of(h, 'hi'), [{ emoji: THUMBS, actor_ids: [ADA] }]);
		assert.isNull(text_entry(h, 'hi').reaction_error);
		// again takes it back
		assert.isTrue(h.call_state.react(entry.id, THUMBS));
		assert.deepEqual(reactions_of(h, 'hi'), []);
		assert.strictEqual(
			h.rpc.last('room_send').input.payload,
			encode_cord_line_reaction({ key: 'k1', from: BEA, emoji: THUMBS, on: false })
		);
		assert.strictEqual(h.call_state.unread, 1, 'only bea’s text counted');
	});

	test('your reaction to your own text names you as its sender', async () => {
		const h = create_call_state();
		await join_porch(h);
		const own = await send_own(h, 'mine');
		assert.isTrue(h.call_state.react(own.id, HEART));
		assert.strictEqual(
			h.rpc.last('room_send').input.payload,
			encode_cord_line_reaction({ key: own.key!, from: ADA, emoji: HEART, on: true })
		);
	});

	test('a reaction that doesn’t go through is taken back, with words', async () => {
		const failures: Array<[string, unknown, string]> = [
			[
				'refused',
				jsonrpc_error_messages.conflict('not joined', { reason: ERROR_ROOM_NOT_JOINED }),
				CORD_LINE_REACTION_FAILED_MESSAGE
			],
			[
				'rate limited',
				jsonrpc_error_messages.rate_limited('rate limited', { retry_after: 3 }),
				CORD_LINE_REACTION_RATE_LIMITED_MESSAGE
			],
			[
				'lost',
				{
					code: -32603,
					message: CORD_SOCKET_LOST_MESSAGE,
					data: { reason: CORD_SOCKET_LOST_REASON }
				},
				CORD_LINE_REACTION_UNKNOWN_MESSAGE
			]
		];
		for (const [label, error, words] of failures) {
			const h = create_call_state();
			await join_porch(h);
			say(h, 'hi', 'k1');
			const { id } = text_entry(h, 'hi');
			h.call_state.react(id, THUMBS);
			h.rpc.last('room_send').resolve({ ok: false, error: error as any });
			await flush();
			assert.deepEqual(reactions_of(h, 'hi'), [], label);
			assert.strictEqual(text_entry(h, 'hi').reaction_error, words, label);
			// the next reaction clears the words
			h.call_state.react(id, HEART);
			assert.isNull(text_entry(h, 'hi').reaction_error, label);
		}
	});

	test('the words for a reaction taken back go once the text’s reactions change', async () => {
		const h = create_call_state();
		await join_porch(h);
		say(h, 'hi', 'k1');
		const { id } = text_entry(h, 'hi');
		const fail = async (): Promise<void> => {
			h.call_state.react(id, THUMBS);
			h.rpc.last('room_send').resolve({
				ok: false,
				error: jsonrpc_error_messages.rate_limited('rate limited', { retry_after: 3 })
			});
			await flush();
			assert.strictEqual(
				text_entry(h, 'hi').reaction_error,
				CORD_LINE_REACTION_RATE_LIMITED_MESSAGE
			);
		};
		await fail();
		// someone else's that changes nothing leaves them
		react(h, { key: 'k1', from: BEA, on: false });
		assert.isNotNull(text_entry(h, 'hi').reaction_error, 'no change, no clear');
		// someone else's change clears them
		react(h, { key: 'k1', from: BEA });
		assert.isNull(text_entry(h, 'hi').reaction_error);
		// and so does your own
		await fail();
		h.call_state.react(id, HEART);
		assert.isNull(text_entry(h, 'hi').reaction_error);
	});

	test('a reaction settling after the call ended changes nothing, here or in the next call', async () => {
		const h = create_call_state();
		await join_porch(h);
		say(h, 'hi', 'k1');
		// on, and the line heard it, then off and on its way as the call ends,
		// so a stale failure would put it back on whatever text it found
		h.call_state.react(text_entry(h, 'hi').id, THUMBS);
		h.rpc.last('room_send').resolve({ ok: true, value: null });
		await flush();
		h.call_state.react(text_entry(h, 'hi').id, THUMBS);
		const in_flight = h.rpc.last('room_send');
		h.call_state.leave();
		h.rpc.last('room_leave').resolve({ ok: true, value: { left: true } });
		await flush();
		await join_porch(h);
		say(h, 'hi', 'k1');
		const before = h.call_state.texts;
		in_flight.resolve({
			ok: false,
			error: jsonrpc_error_messages.rate_limited('rate limited', { retry_after: 3 })
		});
		await flush();
		assert.strictEqual(h.call_state.texts, before, 'the new call’s text, untouched');
		assert.deepEqual(reactions_of(h, 'hi'), []);
		assert.isNull(text_entry(h, 'hi').reaction_error);
	});

	test('a failure is settled against what the line last heard, once nothing else is on its way', async () => {
		const h = create_call_state();
		await join_porch(h);
		say(h, 'hi', 'k1');
		const { id } = text_entry(h, 'hi');
		const refusal = jsonrpc_error_messages.rate_limited('rate limited', { retry_after: 3 }) as any;
		// on, then off: the on fails, the off goes through, and off is what the line has
		h.call_state.react(id, THUMBS);
		h.call_state.react(id, THUMBS);
		const [on, off] = sends(h);
		on!.resolve({ ok: false, error: refusal });
		await flush();
		assert.deepEqual(reactions_of(h, 'hi'), [], 'held while the off is on its way');
		off!.resolve({ ok: true, value: null });
		await flush();
		assert.deepEqual(reactions_of(h, 'hi'), []);
		assert.isNull(text_entry(h, 'hi').reaction_error, 'nothing to take back');
		// on goes through, then off fails: back to on
		h.call_state.react(id, THUMBS);
		h.call_state.react(id, THUMBS);
		const [, , on_2, off_2] = sends(h);
		on_2!.resolve({ ok: true, value: null });
		off_2!.resolve({ ok: false, error: refusal });
		await flush();
		assert.deepEqual(reactions_of(h, 'hi'), [{ emoji: THUMBS, actor_ids: [ADA] }]);
		assert.strictEqual(text_entry(h, 'hi').reaction_error, CORD_LINE_REACTION_RATE_LIMITED_MESSAGE);
	});

	test('a pending text, one without a key or a known sender, and one while not seated take none', async () => {
		const h = create_call_state();
		await join_porch(h);
		assert.isTrue(h.call_state.send_text('on its way').ok);
		message(h, '{"line_text":1,"text":"keyless"}');
		say(h, 'stranger', 'k2', 'f0000000-0000-4000-8000-0000000000ff' as MemberId);
		say(h, 'hi', 'k1');
		const before = sends(h).length;
		for (const text of ['on its way', 'keyless', 'stranger']) {
			const entry = text_entry(h, text);
			assert.isFalse(h.call_state.can_react(entry), text);
			assert.isFalse(h.call_state.react(entry.id, THUMBS), text);
			assert.deepEqual(entry.reactions, [], text);
		}
		h.rpc.connection = null;
		h.call_state.rooms.sync_connection();
		assert.isFalse(h.call_state.react(text_entry(h, 'hi').id, THUMBS), 'reconnecting');
		assert.strictEqual(sends(h).length, before, 'nothing went out');
	});

	test('a rejoin keeps the texts’ reactions, and the call’s end clears them', async () => {
		const h = create_call_state();
		await join_porch(h);
		say(h, 'hi', 'k1');
		react(h, { key: 'k1', from: BEA });
		h.call_state.react(text_entry(h, 'hi').id, HEART);
		const pending = h.rpc.last('room_send');
		h.rpc.connection = null;
		h.call_state.rooms.sync_connection();
		h.rpc.connection = {};
		h.call_state.rooms.sync_connection();
		await flush();
		h.rpc.last('room_join').resolve(
			join_answer(
				SEAT_2,
				[
					{ member_id: PEER, actor_id: BEA, state: null },
					{ member_id: SEAT_2, actor_id: ADA, state: null }
				],
				++seq
			)
		);
		await flush();
		assert.deepEqual(reactions_of(h, 'hi'), [
			{ emoji: THUMBS, actor_ids: [BEA] },
			{ emoji: HEART, actor_ids: [ADA] }
		]);
		// reactions to it still land on the fresh seat
		react(h, { key: 'k1', from: BEA, on: false });
		assert.deepEqual(reactions_of(h, 'hi'), [{ emoji: HEART, actor_ids: [ADA] }]);
		h.call_state.leave();
		assert.deepEqual(h.call_state.texts, []);
		// a send settling after the call ended touches nothing
		pending.resolve({ ok: false, error: jsonrpc_error_messages.conflict('gone', {}) });
		await flush();
		assert.deepEqual(h.call_state.texts, []);
	});
});
