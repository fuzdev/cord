import { assert, describe, test } from 'vitest';
import type { RoomSeat } from '@fuzdev/fuz_app/actions/room_client.svelte.ts';
import type { MemberId } from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import type { RtcMeshRoom } from '@fuzdev/fuz_app/rtc/rtc_mesh.svelte.ts';
import { RTC_VOICE_SLOTS, type RtcPeerDeps } from '@fuzdev/fuz_app/rtc/rtc_peer.svelte.ts';
import { boolean, loose_object, optional, parse } from '@fuzdev/fuz_schema/schema.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import { decode_rtc_signal, encode_rtc_signal } from '@fuzdev/fuz_app/rtc/rtc_signal.ts';

import {
	CORD_LINE_MEMBER_STATE_OFF,
	CORD_LINE_SLOTS,
	CORD_LINE_TEXT_MAX,
	create_cord_call_mesh,
	decode_cord_line_text,
	encode_cord_line_member_state,
	encode_cord_line_text,
	parse_cord_ice_servers,
	parse_cord_line_member_state
} from '#lib/ui/cord_line_wire.ts';
import { cord_text_is_blank, cord_text_length } from '#lib/cord_text.ts';

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const BEA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;
const PORCH = '10000000-0000-4000-8000-000000000001' as Uuid;
const SEAT_1 = 'e0000000-0000-4000-8000-000000000001' as MemberId;
const PEER = 'f0000000-0000-4000-8000-000000000001' as MemberId;

describe('the member state', () => {
	const OFF = { mic: false, camera: false, screen: false };

	test('reads leniently: unknown or missing reads as off, newer fields are ignored', () => {
		assert.deepEqual(parse_cord_line_member_state(null), OFF);
		assert.deepEqual(parse_cord_line_member_state('not json'), OFF);
		assert.deepEqual(parse_cord_line_member_state('{"mic":"yes"}'), OFF);
		for (const state of ['', 'null', 'true', '[]', '[true]', '{}', '{"mic":null}', '{"mic":1}']) {
			assert.deepEqual(parse_cord_line_member_state(state), OFF, state);
		}
		assert.deepEqual(parse_cord_line_member_state('{"mic":false}'), OFF);
		assert.deepEqual(parse_cord_line_member_state('{"camera":1}'), OFF);
		assert.deepEqual(parse_cord_line_member_state('{"screen":"yes"}'), OFF);
		assert.deepEqual(
			parse_cord_line_member_state('{"mic":true,"camera":true,"screen":true,"hand":true}'),
			{ mic: true, camera: true, screen: true }
		);
		for (const state of [
			OFF,
			{ mic: true, camera: false, screen: false },
			{ mic: false, camera: true, screen: false },
			{ mic: false, camera: false, screen: true },
			{ mic: true, camera: true, screen: true }
		]) {
			assert.deepEqual(
				parse_cord_line_member_state(encode_cord_line_member_state(state)),
				state,
				JSON.stringify(state)
			);
		}
		assert.deepEqual(
			parse_cord_line_member_state(encode_cord_line_member_state(CORD_LINE_MEMBER_STATE_OFF)),
			OFF
		);
	});

	test("an older client's state reads with what it lacks off", () => {
		assert.deepEqual(parse_cord_line_member_state('{"mic":true}'), {
			mic: true,
			camera: false,
			screen: false
		});
		assert.deepEqual(parse_cord_line_member_state('{"mic":true,"camera":true}'), {
			mic: true,
			camera: true,
			screen: false
		});
	});

	test('an older reader still reads what it knows from a state with the screen', () => {
		// the readers before the camera and before the screen: loose objects over what they knew
		const MicJson = loose_object({ mic: optional(boolean) });
		const CameraJson = loose_object({ mic: optional(boolean), camera: optional(boolean) });
		for (const on of [true, false]) {
			const encoded = JSON.parse(
				encode_cord_line_member_state({ mic: on, camera: on, screen: true })
			);
			const mic_only = parse(MicJson, encoded);
			assert.ok(mic_only.ok);
			assert.strictEqual(mic_only.value.mic, on);
			const with_camera = parse(CameraJson, encoded);
			assert.ok(with_camera.ok);
			assert.strictEqual(with_camera.value.mic, on);
			assert.strictEqual(with_camera.value.camera, on);
		}
	});
});

describe('CORD_LINE_SLOTS', () => {
	test('appends after the voice slots, so a voice-only end still talks', () => {
		assert.deepEqual(CORD_LINE_SLOTS.slice(0, RTC_VOICE_SLOTS.length), [...RTC_VOICE_SLOTS]);
		assert.deepEqual(CORD_LINE_SLOTS, [
			{ name: 'mic', kind: 'audio' },
			{ name: 'camera', kind: 'video' },
			{ name: 'screen', kind: 'video' },
			{ name: 'screen_audio', kind: 'audio' }
		]);
	});
});

/** A line join's `extra` with a STUN entry and a TURN relay's, as `cordd` answers it. */
const ICE_EXTRA = {
	ice_servers: [
		{ urls: ['stun:cord.test.invalid:3478'] },
		{
			urls: ['turn:cord.test.invalid:3478?transport=udp', 'turns:cord.test.invalid:5349'],
			username: '1700000000:e0000000-0000-4000-8000-000000000001',
			credential: 'c2VjcmV0'
		}
	]
};

describe('parse_cord_ice_servers', () => {
	test('reads the servers in order, a credential only where the server set one', () => {
		assert.deepEqual(parse_cord_ice_servers(ICE_EXTRA), ICE_EXTRA.ice_servers);
		assert.deepEqual(parse_cord_ice_servers({ ice_servers: [] }), []);
	});

	test('ignores keys a newer server adds, and passes none of them on', () => {
		const servers = parse_cord_ice_servers({
			ice_servers: [{ urls: ['stun:cord.test.invalid'], region: 'here' }],
			relay_hint: true
		});
		assert.deepEqual(servers, [{ urls: ['stun:cord.test.invalid'] }]);
	});

	test('refuses an answer it cannot read', () => {
		for (const extra of [
			null,
			undefined,
			'stun:cord.test.invalid',
			{},
			{ ice_servers: null },
			{ ice_servers: [{}] },
			{ ice_servers: [{ urls: [] }] },
			{ ice_servers: [{ urls: 'stun:cord.test.invalid' }] },
			{ ice_servers: [{ urls: [3478] }] },
			{ ice_servers: [{ urls: ['turn:cord.test.invalid'], username: 1 }] },
			{ ice_servers: [{ urls: ['turn:cord.test.invalid'], credential: null }] }
		]) {
			assert.throws(
				() => parse_cord_ice_servers(extra),
				undefined,
				undefined,
				JSON.stringify(extra)
			);
		}
	});
});

describe('create_cord_call_mesh', () => {
	/** A room seated as `SEAT_1` with `PEER` on it, its join answering `extra`. */
	const seated_room = (extra: unknown): RtcMeshRoom => {
		const seat: RoomSeat = { room_id: PORCH, member_id: SEAT_1, topology: 'mesh', extra };
		return {
			seat,
			members: [
				{ member_id: SEAT_1, actor_id: ADA, state: null },
				{ member_id: PEER, actor_id: BEA, state: null }
			],
			add_listener: () => () => undefined,
			send: () => Promise.resolve({ ok: true, value: null })
		};
	};

	/**
	 * Peer deps whose connections record the configuration they were made
	 * with, and the transceivers made on them.
	 */
	const recording_deps = (
		configurations: Array<RTCConfiguration>,
		transceivers: Array<string> = []
	): RtcPeerDeps => ({
		create_peer_connection: (configuration) => {
			configurations.push(configuration);
			return {
				addEventListener: () => undefined,
				addTransceiver: (kind: string) => {
					transceivers.push(kind);
					return { sender: { replaceTrack: () => Promise.resolve() } };
				},
				close: () => undefined
			} as unknown as RTCPeerConnection;
		},
		set_timeout: () => null,
		clear_timeout: () => undefined
	});

	test("each peer connects over the ICE servers the seat's join answered", () => {
		const configurations: Array<RTCConfiguration> = [];
		const mesh = create_cord_call_mesh(seated_room(ICE_EXTRA), recording_deps(configurations));
		try {
			assert.isNull(mesh.error);
			assert.strictEqual(configurations.length, 1, 'one peer, for the other member');
			assert.deepEqual(configurations[0]!.iceServers, ICE_EXTRA.ice_servers);
		} finally {
			mesh.close();
		}
	});

	test("the mesh carries the line's slots, the impolite end making them in order", () => {
		// a member id above the peer's is the impolite end, which makes the transceivers
		const room = seated_room(ICE_EXTRA);
		const impolite: RtcMeshRoom = {
			...room,
			seat: { ...room.seat!, member_id: 'f1000000-0000-4000-8000-000000000001' as MemberId },
			members: [
				{
					member_id: 'f1000000-0000-4000-8000-000000000001' as MemberId,
					actor_id: ADA,
					state: null
				},
				{ member_id: PEER, actor_id: BEA, state: null }
			]
		};
		const transceivers: Array<string> = [];
		const mesh = create_cord_call_mesh(impolite, recording_deps([], transceivers));
		try {
			assert.strictEqual(mesh.slots, CORD_LINE_SLOTS);
			const peer = mesh.peers.get(PEER);
			assert.ok(peer);
			assert.strictEqual(peer.slots, CORD_LINE_SLOTS);
			assert.deepEqual(
				transceivers,
				CORD_LINE_SLOTS.map((slot) => slot.kind)
			);
		} finally {
			mesh.close();
		}
	});

	test('an answer it cannot read is the mesh error, and no peer is made', () => {
		const configurations: Array<RTCConfiguration> = [];
		const mesh = create_cord_call_mesh(
			seated_room({ ice_servers: 'stun:cord.test.invalid' }),
			recording_deps(configurations)
		);
		try {
			assert.include(mesh.error, "the ICE servers couldn't be read");
			assert.strictEqual(configurations.length, 0);
		} finally {
			mesh.close();
		}
	});
});

describe('line text', () => {
	test('round trips, as the envelope the wire carries', () => {
		const payload = encode_cord_line_text('hello\nthere');
		assert.deepEqual(JSON.parse(payload), { line_text: 1, text: 'hello\nthere' });
		assert.strictEqual(decode_cord_line_text(payload), 'hello\nthere');
		for (const text of ['🌊 on the porch', 'שלום', '<b>not markup</b>', '"quoted" \\ back']) {
			assert.strictEqual(decode_cord_line_text(encode_cord_line_text(text)), text);
		}
	});

	test('reads leniently: anything that isn’t a text it can read is dropped', () => {
		for (const payload of [
			'',
			'not json',
			'null',
			'1',
			'"hi"',
			'[]',
			'{}',
			'{"text":"hi"}',
			'{"line_text":2,"text":"from a newer client"}',
			'{"line_text":"1","text":"hi"}',
			'{"line_text":1}',
			'{"line_text":1,"text":3}',
			'{"line_text":1,"text":"   "}',
			// only invisible characters: zero-width space and joiner, a variation selector, a word joiner
			encode_cord_line_text('\u200b\u200d'),
			encode_cord_line_text(' \ufe0f\u2060 ')
		]) {
			assert.isNull(decode_cord_line_text(payload), payload);
		}
	});

	test('a text with something visible in it is read, joiners and all', () => {
		assert.isTrue(cord_text_is_blank('\u200b\u3000\u00ad'));
		assert.isFalse(cord_text_is_blank('\u200bx'));
		assert.strictEqual(
			decode_cord_line_text(encode_cord_line_text('👩\u200d👩\u200d👧')),
			'👩\u200d👩\u200d👧'
		);
	});

	test('ignores keys a newer client adds, and trims', () => {
		assert.strictEqual(decode_cord_line_text('{"line_text":1,"text":"  hi  ","reply_to":7}'), 'hi');
	});

	test('a signal is never a text, and a text is never a signal', () => {
		const signal = encode_rtc_signal({ description: { type: 'offer', sdp: 'v=0' } });
		assert.isNull(decode_cord_line_text(signal));
		const decoded = decode_rtc_signal(encode_cord_line_text('hi'));
		assert.isFalse(decoded.ok);
		assert.strictEqual(!decoded.ok && decoded.reason, 'not_rtc_signal');
	});

	test('the cap counts code points, so it holds for any script', () => {
		assert.strictEqual(cord_text_length('🌊🌊'), 2);
		const at_cap = '🌊'.repeat(CORD_LINE_TEXT_MAX);
		assert.strictEqual(decode_cord_line_text(encode_cord_line_text(at_cap)), at_cap);
		assert.isNull(decode_cord_line_text(encode_cord_line_text(at_cap + 'x')));
		// padding is trimmed before the count
		assert.strictEqual(
			decode_cord_line_text(encode_cord_line_text(`  ${'x'.repeat(CORD_LINE_TEXT_MAX)}  `)),
			'x'.repeat(CORD_LINE_TEXT_MAX)
		);
	});
});
