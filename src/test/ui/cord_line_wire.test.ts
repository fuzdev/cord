import { assert, describe, test } from 'vitest';
import type { RoomSeat } from '@fuzdev/fuz_app/actions/room_client.svelte.ts';
import type { MemberId } from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import type { RtcMeshRoom } from '@fuzdev/fuz_app/rtc/rtc_mesh.svelte.ts';
import type { RtcPeerDeps } from '@fuzdev/fuz_app/rtc/rtc_peer.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	create_cord_call_mesh,
	encode_cord_line_member_state,
	parse_cord_ice_servers,
	parse_cord_line_member_state
} from '#lib/ui/cord_line_wire.ts';

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const BEA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;
const PORCH = '10000000-0000-4000-8000-000000000001' as Uuid;
const SEAT_1 = 'e0000000-0000-4000-8000-000000000001' as MemberId;
const PEER = 'f0000000-0000-4000-8000-000000000001' as MemberId;

describe('the member state', () => {
	test('reads leniently: unknown or missing reads as mic off, newer fields are ignored', () => {
		assert.deepEqual(parse_cord_line_member_state(null), { mic: false });
		assert.deepEqual(parse_cord_line_member_state('not json'), { mic: false });
		assert.deepEqual(parse_cord_line_member_state('{"mic":"yes"}'), { mic: false });
		for (const state of ['', 'null', 'true', '[]', '[true]', '{}', '{"mic":null}', '{"mic":1}']) {
			assert.deepEqual(parse_cord_line_member_state(state), { mic: false }, state);
		}
		assert.deepEqual(parse_cord_line_member_state('{"mic":false}'), { mic: false });
		assert.deepEqual(parse_cord_line_member_state('{"mic":true,"camera":true}'), { mic: true });
		assert.deepEqual(parse_cord_line_member_state(encode_cord_line_member_state({ mic: true })), {
			mic: true
		});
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

	/** Peer deps whose connections record the configuration they were made with. */
	const recording_deps = (configurations: Array<RTCConfiguration>): RtcPeerDeps => ({
		create_peer_connection: (configuration) => {
			configurations.push(configuration);
			return {
				addEventListener: () => undefined,
				addTransceiver: () => ({}),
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
