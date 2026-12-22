import { assert, describe, test, vi } from 'vitest';
import {
	ERROR_ROOM_FULL,
	ERROR_ROOM_SEAT_MOVED,
	type MemberId
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { jsonrpc_error_messages } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import { FUZ_APP_TEXTS_EN } from '@fuzdev/fuz_app/ui/fuz_app_texts.ts';

import {
	CORD_LINE_SCREEN_OPTIONS,
	CORD_LINE_VIDEO_MAX,
	CORD_LINE_WATCH_LINGER,
	CordCallState,
	cord_line_camera_size,
	to_cord_line_camera_constraints,
	create_cord_mic_level_probe,
	to_cord_screen_audio_id
} from '#lib/ui/cord_call_state.svelte.ts';
import {
	encode_cord_line_member_state,
	parse_cord_line_member_state
} from '#lib/ui/cord_line_wire.ts';
import { to_cord_call_ended_message, to_cord_watch_ended_message } from '#lib/ui/cord_errors.ts';
import { CORD_LINE_MEMBER_MAX } from '#lib/cord_action_specs.ts';

import {
	ADA,
	BEA,
	create_call_state,
	fake_stream,
	fake_track,
	FakeRoomRpc,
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

describe('CordCallState join and leave', () => {
	test('join unlocks the audio, seats with the mic off, and makes the mesh over the room', async () => {
		const h = create_call_state();
		h.call_state.join(porch);
		assert.strictEqual(h.contexts.length, 1, 'the context opens in the click');
		assert.strictEqual(h.contexts[0]!.resume.mock.calls.length, 1);
		assert.strictEqual(h.meshes.length, 1);
		assert.strictEqual(h.meshes[0]!.room, h.call_state.call!.room);
		assert.isTrue(h.call_state.is_on(PORCH));
		await flush();
		const join = h.rpc.last('room_join');
		assert.strictEqual(join.input.room_id, PORCH);
		assert.deepEqual(parse_cord_line_member_state(join.input.state as string), {
			mic: false,
			camera: false,
			screen: false
		});
		assert.strictEqual(h.call_state.call!.room.seat_status, 'joining');
		join.resolve(join_answer(SEAT_1, [{ member_id: SEAT_1, actor_id: ADA, state: null }]));
		await flush();
		assert.strictEqual(h.call_state.call!.room.seat_status, 'joined');
		assert.strictEqual(h.call_state.occupancy(PORCH)!.length, 1);
		assert.strictEqual(h.call_state.mic.status, 'off', 'joining turns nothing on');
	});

	test("a mesh error is the call's connect failure, until the call ends", async () => {
		const h = create_call_state();
		assert.isFalse(h.call_state.connect_failed, 'no call');
		await join_porch(h);
		assert.isFalse(h.call_state.connect_failed);
		h.meshes[0]!.error = "the ICE servers couldn't be read: invalid";
		assert.isTrue(h.call_state.connect_failed);
		h.call_state.leave();
		assert.isFalse(h.call_state.connect_failed, 'leaving clears it');
	});

	test('leave ends the call here at once, sends the leave, and releases the mic', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.toggle_mic();
		await flush();
		assert.strictEqual(h.call_state.mic.status, 'starting');
		const clear = vi.spyOn(h.call_state.remote_audio, 'clear');
		h.call_state.leave();
		assert.strictEqual(clear.mock.calls.length, 1, 'the peers stop playing');
		assert.isNull(h.call_state.call);
		assert.isTrue(h.meshes[0]!.closed);
		assert.strictEqual(h.call_state.mic.status, 'off');
		await flush();
		assert.strictEqual(h.rpc.methods().at(-1), 'room_leave');
		assert.isNull(h.call_state.ended, 'leaving isn’t an ending to explain');
	});

	test('joining another line leaves the one you’re on first, with a fresh mesh', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.join(kitchen);
		assert.isTrue(h.meshes[0]!.closed);
		assert.strictEqual(h.meshes.length, 2);
		assert.isTrue(h.call_state.is_on(KITCHEN));
		await flush();
		assert.includeMembers(h.rpc.methods(), ['room_leave']);
		assert.strictEqual(h.rpc.last('room_join').input.room_id, KITCHEN);
	});

	test('joining the line you’re on changes nothing', async () => {
		const h = create_call_state();
		await join_porch(h);
		const { call } = h.call_state;
		h.call_state.join(porch);
		assert.strictEqual(h.call_state.call, call);
		assert.strictEqual(h.meshes.length, 1);
	});

	test('toggling the mic without a call does nothing', async () => {
		const h = create_call_state();
		h.call_state.toggle_mic();
		await flush();
		assert.strictEqual(h.call_state.mic.status, 'off');
	});
});

describe('CordCallState seat loss', () => {
	test('a seat moved to a newer join ends the call, says where, and doesn’t rejoin', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.rooms.receive('room_seat_lost', {
			room_id: PORCH,
			member_id: SEAT_1,
			reason: 'moved',
			moved_to: KITCHEN
		});
		assert.isNull(h.call_state.call);
		assert.isTrue(h.meshes[0]!.closed);
		const { ended } = h.call_state;
		assert.ok(ended);
		assert.strictEqual(ended.reason, 'moved');
		assert.strictEqual(ended.moved_to, KITCHEN);
		assert.strictEqual(ended.line.space_id, PORCH);
		// a reconnect rejoins nothing
		const joins = h.rpc.methods().filter((m) => m === 'room_join').length;
		h.rpc.connection = {};
		h.call_state.rooms.sync_connection();
		await flush();
		assert.strictEqual(h.rpc.methods().filter((m) => m === 'room_join').length, joins);
	});

	test('a line closed to you ends the call, says so, and doesn’t rejoin', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.rooms.receive('room_seat_lost', {
			room_id: PORCH,
			member_id: SEAT_1,
			reason: 'access_ended',
			moved_to: null
		});
		assert.isNull(h.call_state.call);
		assert.isTrue(h.meshes[0]!.closed);
		const { ended } = h.call_state;
		assert.ok(ended);
		assert.strictEqual(ended.reason, 'access_ended');
		assert.strictEqual(ended.line.space_id, PORCH);
		assert.strictEqual(
			to_cord_call_ended_message(ended, () => null, FUZ_APP_TEXTS_EN),
			"This line isn't open to you anymore, so the call ended."
		);
		// a reconnect rejoins nothing
		const joins = h.rpc.methods().filter((m) => m === 'room_join').length;
		h.rpc.connection = {};
		h.call_state.rooms.sync_connection();
		await flush();
		assert.strictEqual(h.rpc.methods().filter((m) => m === 'room_join').length, joins);
	});

	test('someone else losing the line leaves it as anyone does, and the call carries on', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.rooms.receive('room_member_left', {
			room_id: PORCH,
			seq: 100,
			member_id: PEER
		});
		assert.ok(h.call_state.call);
		assert.isNull(h.call_state.ended);
		assert.deepEqual(
			h.call_state.occupancy(PORCH)?.map((m) => m.member_id),
			[SEAT_1]
		);
	});

	test('a seat lost to a disconnect rejoins, naming the seat it held, and the call carries on', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.rpc.connection = null;
		h.call_state.rooms.sync_connection();
		const { call } = h.call_state;
		assert.ok(call);
		assert.strictEqual(call.room.seat_status, 'rejoining');
		h.call_state.sync();
		assert.strictEqual(h.call_state.call, call, 'a disconnect isn’t an end');
		h.rpc.connection = {};
		h.call_state.rooms.sync_connection();
		await flush();
		const rejoin = h.rpc.last('room_join');
		assert.strictEqual(rejoin.input.rejoin_of, SEAT_1);
		rejoin.resolve(join_answer(SEAT_2, [{ member_id: SEAT_2, actor_id: ADA, state: null }], 5));
		await flush();
		assert.strictEqual(call.room.seat_status, 'joined');
		assert.strictEqual(h.call_state.call, call);
		assert.isNull(h.call_state.ended);
	});

	test('a rejoin refused as moved ends the call as moved to somewhere unknown', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.rpc.connection = null;
		h.call_state.rooms.sync_connection();
		h.rpc.connection = {};
		h.call_state.rooms.sync_connection();
		await flush();
		h.rpc.last('room_join').resolve({
			ok: false,
			error: jsonrpc_error_messages.conflict('moved', { reason: ERROR_ROOM_SEAT_MOVED })
		});
		await flush();
		// the room client's `rejoin_refused` ends it, with no sync
		assert.isNull(h.call_state.call);
		assert.deepEqual(
			{ reason: h.call_state.ended?.reason, moved_to: h.call_state.ended?.moved_to },
			{ reason: 'moved', moved_to: null }
		);
	});

	test('a removal and a deleted line each end the call and say so', async () => {
		for (const reason of ['removed', 'room_closed'] as const) {
			const h = create_call_state();
			await join_porch(h);
			h.call_state.rooms.receive('room_seat_lost', {
				room_id: PORCH,
				member_id: SEAT_1,
				reason,
				moved_to: null
			});
			assert.isNull(h.call_state.call);
			assert.strictEqual(h.call_state.ended?.reason, reason);
		}
	});

	test('a refused join ends the call with the refusal', async () => {
		const h = create_call_state();
		h.call_state.join(porch);
		await flush();
		h.rpc.last('room_join').resolve({
			ok: false,
			error: jsonrpc_error_messages.conflict('full', { reason: ERROR_ROOM_FULL })
		});
		await flush();
		assert.isNull(h.call_state.call);
		const { ended } = h.call_state;
		assert.strictEqual(ended?.reason, 'refused');
		assert.strictEqual(
			to_cord_call_ended_message(ended!, () => null, FUZ_APP_TEXTS_EN),
			`This line is full. It holds up to ${CORD_LINE_MEMBER_MAX} people at once.`
		);
	});

	test('the next join clears why the last call ended', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.rooms.receive('room_seat_lost', {
			room_id: PORCH,
			member_id: SEAT_1,
			reason: 'removed',
			moved_to: null
		});
		assert.ok(h.call_state.ended);
		h.call_state.join(kitchen);
		assert.isNull(h.call_state.ended);
	});
});

describe('CordCallState phase', () => {
	test('the seat first, then the mic once seated', async () => {
		const h = create_call_state();
		assert.isNull(h.call_state.phase, 'no call');
		h.call_state.join(porch);
		assert.strictEqual(h.call_state.phase, 'joining');
		await flush();
		h.rpc
			.last('room_join')
			.resolve(join_answer(SEAT_1, [{ member_id: SEAT_1, actor_id: ADA, state: null }]));
		await flush();
		assert.strictEqual(h.call_state.phase, 'mic_off');
		h.call_state.toggle_mic();
		await flush();
		assert.strictEqual(h.call_state.phase, 'mic_starting');
		h.hear();
		assert.strictEqual(h.call_state.phase, 'mic_live');
		h.rpc.connection = null;
		h.call_state.rooms.sync_connection();
		assert.strictEqual(h.call_state.phase, 'reconnecting', 'the seat comes before the mic');
		h.call_state.leave();
		assert.isNull(h.call_state.phase);
	});
});

describe('CordCallState line_room', () => {
	test('answers a room once a watch or a seat has made it, and makes none', () => {
		const h = create_call_state();
		assert.isUndefined(h.call_state.line_room(PORCH));
		assert.isUndefined(h.call_state.line_room(PORCH), 'asking made no room');
		h.call_state.watch(PORCH);
		assert.ok(h.call_state.line_room(PORCH));
		h.call_state.join(kitchen);
		assert.strictEqual(h.call_state.line_room(KITCHEN), h.call_state.call!.room);
	});
});

describe('CordCallState sync', () => {
	test('the mic’s track goes to the mesh, and its state says live once it’s heard', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.sync();
		const mesh = h.meshes[0]!;
		assert.deepEqual(mesh.tracks, [], 'no track, nothing sent');
		assert.isFalse(h.rpc.methods().includes('room_state_set'), 'the join already said off');
		h.call_state.toggle_mic();
		await flush();
		h.call_state.sync();
		assert.strictEqual(mesh.tracks.length, 1);
		assert.ok(mesh.tracks[0], 'the track goes out while the mic is starting');
		assert.isFalse(h.rpc.methods().includes('room_state_set'), 'starting isn’t live');
		h.hear();
		assert.strictEqual(h.call_state.mic.status, 'live');
		h.call_state.sync();
		await flush();
		const set = h.rpc.last('room_state_set');
		assert.deepEqual(parse_cord_line_member_state(set.input.state as string), {
			mic: true,
			camera: false,
			screen: false
		});
		set.resolve({ ok: true, value: { seq: 2 } });
		await flush();
		h.call_state.toggle_mic();
		h.call_state.sync();
		await flush();
		assert.isNull(mesh.tracks.at(-1), 'off sends nothing');
		assert.deepEqual(
			parse_cord_line_member_state(h.rpc.last('room_state_set').input.state as string),
			{ mic: false, camera: false, screen: false }
		);
	});

	test('each peer’s mic plays through the remote audio while it’s there', async () => {
		const h = create_call_state();
		await join_porch(h);
		const mesh = h.meshes[0]!;
		mesh.peers.set(PEER, { connection_state: 'connecting', remote_tracks: { mic: null } });
		h.call_state.sync();
		assert.deepEqual(h.added, [], 'no track yet');
		mesh.peers.set(PEER, {
			connection_state: 'connected',
			remote_tracks: { mic: fake_track('bea') }
		});
		h.call_state.sync();
		h.call_state.sync();
		assert.deepEqual(h.added, [PEER], 'added once');
		mesh.peers.delete(PEER);
		h.call_state.sync();
		assert.deepEqual(h.removed, [PEER]);
	});

	test('a superseded socket reopens while a call is wanted, and not otherwise', async () => {
		const h = create_call_state({ superseded: true });
		h.call_state.sync();
		assert.strictEqual(h.reopened.count, 0, 'no call, no reopen: the rail offers a button');
		await join_porch(h);
		h.call_state.sync();
		assert.strictEqual(h.reopened.count, 1);
		h.call_state.leave();
		h.call_state.sync();
		assert.strictEqual(h.reopened.count, 1);
	});
});

/** Seat more members on the porch beside Ada and Bea, each in `state`. */
const seat_others = (
	h: FakedCallState,
	count: number,
	state: string | null = null
): Array<MemberId> => {
	const room = h.call_state.call!.room;
	const ids: Array<MemberId> = [];
	for (let i = 0; i < count; i++) {
		const n = room.members.length;
		const member_id = `f0000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}` as MemberId;
		ids.push(member_id);
		h.call_state.rooms.receive('room_member_joined', {
			room_id: PORCH,
			seq: 100 + n,
			member: {
				member_id,
				actor_id: `a0000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}` as Uuid,
				state
			}
		});
	}
	return ids;
};

const CAMERA_ON = encode_cord_line_member_state({ mic: false, camera: true, screen: false });

describe('CordCallState camera', () => {
	test('toggling the camera without a call does nothing', async () => {
		const h = create_call_state();
		h.call_state.toggle_camera();
		await flush();
		assert.strictEqual(h.call_state.camera.status, 'off');
		assert.deepEqual(h.fake_camera.acquired, []);
	});

	test('the camera’s track goes out in its slot, its state says on, and off releases it', async () => {
		const h = create_call_state();
		await join_porch(h);
		const mesh = h.meshes[0]!;
		h.call_state.sync();
		assert.deepEqual(mesh.sent, [], 'nothing on, nothing sent');
		h.call_state.toggle_camera();
		await flush();
		assert.strictEqual(h.call_state.camera.status, 'live');
		assert.isTrue(h.call_state.camera_live);
		h.call_state.sync();
		await flush();
		assert.deepEqual(mesh.sent, [['camera', h.fake_camera.track]]);
		assert.deepEqual(mesh.tracks, [], 'the mic slot is untouched');
		const set = h.rpc.last('room_state_set');
		assert.deepEqual(parse_cord_line_member_state(set.input.state as string), {
			mic: false,
			camera: true,
			screen: false
		});
		set.resolve({ ok: true, value: { seq: 2 } });
		await flush();
		h.call_state.toggle_camera();
		assert.strictEqual(h.call_state.camera.status, 'off');
		assert.strictEqual(
			(h.fake_camera.track.stop as ReturnType<typeof vi.fn>).mock.calls.length,
			1,
			'off releases the device'
		);
		h.call_state.sync();
		await flush();
		assert.deepEqual(mesh.sent.at(-1), ['camera', null]);
		assert.deepEqual(
			parse_cord_line_member_state(h.rpc.last('room_state_set').input.state as string),
			{ mic: false, camera: false, screen: false }
		);
	});

	test('the mic and the camera share one member state', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.toggle_mic();
		h.call_state.toggle_camera();
		await flush();
		h.hear();
		h.call_state.sync();
		await flush();
		assert.deepEqual(
			parse_cord_line_member_state(h.rpc.last('room_state_set').input.state as string),
			{ mic: true, camera: true, screen: false }
		);
	});

	test('a camera muted at its source reads off in the state, and on again once unmuted', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.toggle_camera();
		await flush();
		h.call_state.sync();
		await flush();
		h.rpc.last('room_state_set').resolve({ ok: true, value: { seq: 2 } });
		await flush();
		h.fake_camera.fire('mute');
		assert.isFalse(h.call_state.camera_live);
		h.call_state.sync();
		await flush();
		const muted = h.rpc.last('room_state_set');
		assert.isFalse(parse_cord_line_member_state(muted.input.state as string).camera);
		assert.deepEqual(h.meshes[0]!.sent, [['camera', h.fake_camera.track]], 'the track stays');
		muted.resolve({ ok: true, value: { seq: 3 } });
		await flush();
		h.fake_camera.fire('unmute');
		assert.isTrue(h.call_state.camera_live);
		h.call_state.sync();
		await flush();
		assert.isTrue(
			parse_cord_line_member_state(h.rpc.last('room_state_set').input.state as string).camera
		);
	});

	test('the camera’s size follows the seat count, a refusal logged and not fatal', async () => {
		const warn = vi.fn();
		const h = create_call_state({ log: { warn } as unknown as Logger });
		await join_porch(h);
		h.call_state.toggle_camera();
		await flush();
		const size_720 = to_cord_line_camera_constraints(cord_line_camera_size(2));
		assert.deepEqual(h.fake_camera.acquired, [{ video: size_720 }], 'it starts sized');
		h.call_state.sync();
		h.call_state.sync();
		assert.deepEqual(
			h.fake_camera.applied,
			[],
			'a new track opened at its size is not asked again'
		);
		seat_others(h, 1);
		h.call_state.sync();
		assert.deepEqual(h.fake_camera.applied, [], 'three seated is still 720p');
		seat_others(h, 1);
		h.call_state.sync();
		assert.deepEqual(h.fake_camera.applied.at(-1), {
			width: { ideal: 960 },
			height: { ideal: 540 }
		});
		seat_others(h, 2);
		h.call_state.sync();
		assert.deepEqual(h.fake_camera.applied.at(-1), {
			width: { ideal: 640 },
			height: { ideal: 360 }
		});
		h.fake_camera.refuse_apply();
		h.call_state.rooms.receive('room_member_left', {
			room_id: PORCH,
			seq: 200,
			member_id: h.call_state.call!.room.members.at(-1)!.member_id
		});
		h.call_state.rooms.receive('room_member_left', {
			room_id: PORCH,
			seq: 201,
			member_id: h.call_state.call!.room.members.at(-1)!.member_id
		});
		h.call_state.sync();
		await flush();
		assert.deepEqual(h.fake_camera.applied.at(-1), {
			width: { ideal: 960 },
			height: { ideal: 540 }
		});
		assert.strictEqual(warn.mock.calls.length, 1, 'the refusal is logged');
		assert.strictEqual(h.call_state.camera.status, 'live', 'and the camera carries on');
	});

	test('the camera starts at the size for the seats taken when it starts', async () => {
		const h = create_call_state();
		await join_porch(h);
		seat_others(h, 2);
		h.call_state.toggle_camera();
		await flush();
		const size_540 = { width: { ideal: 960 }, height: { ideal: 540 } };
		assert.deepEqual(h.fake_camera.acquired, [{ video: size_540 }], 'four seated is 540p');
		h.call_state.sync();
		assert.deepEqual(h.fake_camera.applied, [], 'and it isn’t asked again');
		seat_others(h, 2);
		h.call_state.sync();
		assert.deepEqual(h.fake_camera.applied, [{ width: { ideal: 640 }, height: { ideal: 360 } }]);
	});

	test('a camera turned on while joining isn’t resized until seated', async () => {
		const h = create_call_state();
		// the page's watch shows who's on before the seat does
		h.call_state.watch(PORCH);
		await flush();
		h.rpc.last('room_watch').resolve({
			ok: true,
			value: { room_id: PORCH, seq: 1, members: [{ member_id: PEER, actor_id: BEA, state: null }] }
		});
		await flush();
		h.call_state.join(porch);
		h.call_state.toggle_camera();
		await flush();
		assert.strictEqual(h.call_state.camera.status, 'live');
		const others = Array.from({ length: 5 }, (_, i) => ({
			member_id: `f0000000-0000-4000-8000-00000000030${i}` as MemberId,
			actor_id: `a0000000-0000-4000-8000-00000000030${i}` as Uuid,
			state: null
		}));
		others.forEach((member, i) =>
			h.call_state.rooms.receive('room_member_joined', { room_id: PORCH, seq: 2 + i, member })
		);
		assert.strictEqual(h.call_state.call!.room.members.length, 6, 'the watch sees six');
		h.call_state.sync();
		assert.deepEqual(h.fake_camera.applied, [], 'no seat, no resize');
		h.rpc
			.last('room_join')
			.resolve(
				join_answer(
					SEAT_1,
					[
						{ member_id: PEER, actor_id: BEA, state: null },
						...others,
						{ member_id: SEAT_1, actor_id: ADA, state: null }
					],
					10
				)
			);
		await flush();
		h.call_state.sync();
		assert.deepEqual(h.fake_camera.applied, [{ width: { ideal: 640 }, height: { ideal: 360 } }]);
	});

	test('the camera’s size steps by seat count', () => {
		const heights = [1, 2, 3, 4, 5, 6, 7, CORD_LINE_MEMBER_MAX].map(
			(seated) => cord_line_camera_size(seated).height
		);
		assert.deepEqual(heights.slice(0, 7), [720, 720, 720, 540, 540, 360, 360]);
		assert.strictEqual(heights.at(-1), 360);
	});

	test('the camera can’t turn on while the cap’s worth of videos are on', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.rooms.receive('room_member_state', {
			room_id: PORCH,
			seq: 2,
			member_id: PEER,
			state: CAMERA_ON
		});
		seat_others(h, 1, encode_cord_line_member_state({ mic: true, camera: false, screen: false }));
		seat_others(h, CORD_LINE_VIDEO_MAX - 2, CAMERA_ON);
		assert.strictEqual(h.call_state.video_on, CORD_LINE_VIDEO_MAX - 1);
		assert.isFalse(h.call_state.video_capped);
		seat_others(h, 1, CAMERA_ON);
		assert.strictEqual(h.call_state.video_on, CORD_LINE_VIDEO_MAX);
		assert.isTrue(h.call_state.video_capped);
		h.call_state.toggle_camera();
		await flush();
		assert.strictEqual(h.call_state.camera.status, 'off', 'capped, it stays off');
		assert.deepEqual(h.fake_camera.acquired, []);
		h.call_state.rooms.receive('room_member_state', {
			room_id: PORCH,
			seq: 300,
			member_id: PEER,
			state: null
		});
		assert.isFalse(h.call_state.video_capped, 'one went off');
		h.call_state.toggle_camera();
		await flush();
		assert.strictEqual(h.call_state.camera.status, 'live');
		assert.strictEqual(h.call_state.video_on, CORD_LINE_VIDEO_MAX, 'your own counts');
		seat_others(h, 1, CAMERA_ON);
		assert.isTrue(h.call_state.video_capped);
		h.call_state.toggle_camera();
		assert.strictEqual(h.call_state.camera.status, 'off', 'a camera already on still turns off');
	});

	test('a tile for each camera on: a peer’s once its track is here and the connection is up', async () => {
		const h = create_call_state();
		assert.deepEqual(h.call_state.camera_tiles, [], 'no call');
		await join_porch(h);
		const mesh = h.meshes[0]!;
		const bea_camera = fake_track('bea-camera');
		mesh.peers.set(PEER, {
			connection_state: 'connecting',
			remote_tracks: { mic: null, camera: bea_camera }
		});
		assert.deepEqual(h.call_state.camera_tiles, [], 'her state says off');
		h.call_state.rooms.receive('room_member_state', {
			room_id: PORCH,
			seq: 2,
			member_id: PEER,
			state: CAMERA_ON
		});
		assert.deepEqual(h.call_state.camera_tiles, [], 'not connected yet');
		for (const state of ['failed', 'disconnected'] as const) {
			mesh.peers.set(PEER, { connection_state: state, remote_tracks: { camera: bea_camera } });
			assert.deepEqual(h.call_state.camera_tiles, [], state);
		}
		mesh.peers.set(PEER, { connection_state: 'connected', remote_tracks: { camera: null } });
		assert.deepEqual(h.call_state.camera_tiles, [], 'no track yet');
		mesh.peers.set(PEER, { connection_state: 'connected', remote_tracks: { camera: bea_camera } });
		assert.deepEqual(
			h.call_state.camera_tiles.map((t) => [t.member.member_id, t.track, t.self]),
			[[PEER, bea_camera, false]]
		);
		h.call_state.toggle_camera();
		await flush();
		assert.deepEqual(
			h.call_state.camera_tiles.map((t) => [t.member.member_id, t.track, t.self]),
			[
				[PEER, bea_camera, false],
				[SEAT_1, h.fake_camera.track, true]
			],
			'your own, in the room’s order'
		);
		h.fake_camera.fire('mute');
		assert.deepEqual(
			h.call_state.camera_tiles.map((t) => t.self),
			[false],
			'your own goes while it’s muted'
		);
	});

	test('your own seat’s state doesn’t count toward the cap', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.rooms.receive('room_member_state', {
			room_id: PORCH,
			seq: 2,
			member_id: SEAT_1,
			state: CAMERA_ON
		});
		assert.strictEqual(h.call_state.video_on, 0);
	});

	test('leaving, a seat the server ends, and a reset each release the camera', async () => {
		const end_by = {
			leave: (h: FakedCallState) => h.call_state.leave(),
			removed: (h: FakedCallState) =>
				h.call_state.rooms.receive('room_seat_lost', {
					room_id: PORCH,
					member_id: SEAT_1,
					reason: 'removed',
					moved_to: null
				}),
			reset: (h: FakedCallState) => h.call_state.reset()
		};
		for (const [how, end] of Object.entries(end_by)) {
			const h = create_call_state();
			await join_porch(h);
			h.call_state.toggle_camera();
			await flush();
			assert.strictEqual(h.call_state.camera.status, 'live', how);
			end(h);
			assert.strictEqual(h.call_state.camera.status, 'off', how);
			assert.isFalse(h.call_state.camera_live, how);
			assert.strictEqual(
				(h.fake_camera.track.stop as ReturnType<typeof vi.fn>).mock.calls.length,
				1,
				how
			);
		}
	});
});

const SCREEN_ON = encode_cord_line_member_state({ mic: false, camera: false, screen: true });
const BOTH_ON = encode_cord_line_member_state({ mic: false, camera: true, screen: true });

/** Past `seat_others`' seqs, so a state set here after them applies. */
let member_state_seq = 1000;

/** Set `member_id`'s member state on the porch, as the room relays it. */
const set_member_state = (h: FakedCallState, member_id: MemberId, state: string | null): void => {
	h.call_state.rooms.receive('room_member_state', {
		room_id: PORCH,
		seq: ++member_state_seq,
		member_id,
		state
	});
};

const stopped = (track: MediaStreamTrack): number =>
	(track.stop as ReturnType<typeof vi.fn>).mock.calls.length;

describe('CordCallState screen', () => {
	test('toggling the screen without a call does nothing', async () => {
		const h = create_call_state();
		h.call_state.toggle_screen();
		await flush();
		assert.strictEqual(h.call_state.screen.status, 'off');
		assert.deepEqual(h.fake_screen.requested, []);
	});

	test('the share asks for a low frame rate, any sound, and never this tab', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.toggle_screen();
		await flush();
		assert.deepEqual(h.fake_screen.requested, [{ ...CORD_LINE_SCREEN_OPTIONS }]);
		assert.isTrue(CORD_LINE_SCREEN_OPTIONS.audio);
		assert.strictEqual(CORD_LINE_SCREEN_OPTIONS.selfBrowserSurface, 'exclude');
	});

	test('the screen and its sound go out in their slots, its state says so, and off releases it', async () => {
		const h = create_call_state();
		await join_porch(h);
		const mesh = h.meshes[0]!;
		const { video, audio } = h.fake_screen;
		h.call_state.toggle_screen();
		await flush();
		assert.strictEqual(h.call_state.screen.status, 'live');
		assert.isTrue(h.call_state.screen_live);
		h.call_state.sync();
		await flush();
		assert.deepEqual(mesh.sent, [
			['screen', video],
			['screen_audio', audio]
		]);
		assert.strictEqual(video.contentHint, 'detail', 'sent sharp over smooth');
		const set = h.rpc.last('room_state_set');
		assert.deepEqual(parse_cord_line_member_state(set.input.state as string), {
			mic: false,
			camera: false,
			screen: true
		});
		set.resolve({ ok: true, value: { seq: 2 } });
		await flush();
		h.call_state.toggle_screen();
		assert.strictEqual(h.call_state.screen.status, 'off');
		assert.strictEqual(stopped(video), 1, 'off releases the capture');
		assert.strictEqual(stopped(audio!), 1);
		h.call_state.sync();
		await flush();
		assert.deepEqual(mesh.sent.slice(2), [
			['screen', null],
			['screen_audio', null]
		]);
		assert.isFalse(
			parse_cord_line_member_state(h.rpc.last('room_state_set').input.state as string).screen
		);
	});

	test('a screen without sound sends nothing in the sound slot', async () => {
		const h = create_call_state({ screen_audio: false });
		await join_porch(h);
		h.call_state.toggle_screen();
		await flush();
		h.call_state.sync();
		assert.deepEqual(h.meshes[0]!.sent, [['screen', h.fake_screen.video]]);
		assert.isTrue(h.call_state.screen_live);
		assert.isFalse(h.call_state.screen_has_sound, 'the note says only the screen');
	});

	test('a screen with sound says so, while it’s shared', async () => {
		const h = create_call_state();
		assert.isFalse(h.call_state.screen_has_sound);
		await join_porch(h);
		h.call_state.toggle_screen();
		await flush();
		assert.isTrue(h.call_state.screen_has_sound);
		h.call_state.toggle_screen();
		assert.isFalse(h.call_state.screen_has_sound);
	});

	test('a call’s end takes the mic’s, camera’s, and screen’s errors with it', async () => {
		const h = create_call_state({ can_share: false });
		await join_porch(h);
		h.call_state.toggle_screen();
		await flush();
		assert.strictEqual(h.call_state.screen.error?.reason, 'unsupported');
		const refused = {
			reason: 'denied',
			kind: 'mic',
			name: 'NotAllowedError',
			message: 'refused'
		} as const;
		h.call_state.mic.error = refused;
		h.call_state.camera.error = { ...refused, kind: 'camera' };
		h.call_state.leave();
		assert.isNull(h.call_state.mic.error);
		assert.isNull(h.call_state.camera.error);
		assert.isNull(h.call_state.screen.error, 'the next call’s controls start clean');
	});

	test('the browser’s own stop ends the share cleanly', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.toggle_screen();
		await flush();
		h.call_state.sync();
		await flush();
		h.rpc.last('room_state_set').resolve({ ok: true, value: { seq: 2 } });
		await flush();
		h.fake_screen.end();
		assert.strictEqual(h.call_state.screen.status, 'off');
		assert.isNull(h.call_state.screen.error, 'stopping isn’t a failure');
		assert.strictEqual(stopped(h.fake_screen.audio!), 1, 'its sound goes with it');
		h.call_state.sync();
		await flush();
		assert.deepEqual(h.meshes[0]!.sent.slice(2), [
			['screen', null],
			['screen_audio', null]
		]);
		assert.isFalse(
			parse_cord_line_member_state(h.rpc.last('room_state_set').input.state as string).screen
		);
	});

	test('leaving, a seat the server ends, and a reset each release the screen', async () => {
		const end_by = {
			leave: (h: FakedCallState) => h.call_state.leave(),
			removed: (h: FakedCallState) =>
				h.call_state.rooms.receive('room_seat_lost', {
					room_id: PORCH,
					member_id: SEAT_1,
					reason: 'removed',
					moved_to: null
				}),
			reset: (h: FakedCallState) => h.call_state.reset()
		};
		for (const [how, end] of Object.entries(end_by)) {
			const h = create_call_state();
			await join_porch(h);
			h.call_state.toggle_screen();
			await flush();
			assert.strictEqual(h.call_state.screen.status, 'live', how);
			end(h);
			assert.strictEqual(h.call_state.screen.status, 'off', how);
			assert.isFalse(h.call_state.screen_live, how);
			assert.strictEqual(stopped(h.fake_screen.video), 1, how);
			assert.strictEqual(stopped(h.fake_screen.audio!), 1, how);
		}
	});

	test("can_share_screen is false where the browser can't share a screen", async () => {
		assert.isTrue(create_call_state().call_state.can_share_screen);
		const h = create_call_state({ can_share: false });
		assert.isFalse(h.call_state.can_share_screen);
		await join_porch(h);
		h.call_state.toggle_screen();
		await flush();
		assert.strictEqual(h.call_state.screen.status, 'off');
		// the default screen reads the page's `mediaDevices`, which vitest's Node lacks
		const plain = new CordCallState({ socket: h.socket, create_room_rpc: () => new FakeRoomRpc() });
		assert.isFalse(plain.can_share_screen);
	});
});

describe('CordCallState video budget', () => {
	test('each camera and each screen counts, the others’ and your own', async () => {
		const h = create_call_state();
		await join_porch(h);
		assert.strictEqual(h.call_state.video_on, 0);
		seat_others(h, 1, SCREEN_ON);
		assert.strictEqual(h.call_state.video_on, 1);
		set_member_state(h, PEER, BOTH_ON);
		assert.strictEqual(h.call_state.video_on, 3, 'a camera and a screen are two');
		h.call_state.toggle_screen();
		await flush();
		assert.strictEqual(h.call_state.video_on, 4, 'your own screen counts');
		h.call_state.toggle_camera();
		await flush();
		assert.strictEqual(h.call_state.video_on, 5, 'and your own camera');
		assert.strictEqual(h.call_state.video_on, CORD_LINE_VIDEO_MAX);
	});

	test('your own screen holds back your camera only at the cap, and the other way round', async () => {
		const h = create_call_state();
		await join_porch(h);
		seat_others(h, CORD_LINE_VIDEO_MAX - 2, CAMERA_ON);
		h.call_state.toggle_screen();
		await flush();
		assert.isFalse(h.call_state.video_capped, 'under the cap with your screen on');
		h.call_state.toggle_camera();
		await flush();
		assert.strictEqual(h.call_state.camera.status, 'live', 'so the camera goes on');
		h.call_state.toggle_camera();
		h.call_state.toggle_screen();
		seat_others(h, 1, CAMERA_ON);
		h.call_state.toggle_screen();
		await flush();
		assert.strictEqual(h.call_state.screen.status, 'live');
		assert.isTrue(h.call_state.video_capped, 'at the cap with your screen on');
		h.call_state.toggle_camera();
		await flush();
		assert.strictEqual(h.call_state.camera.status, 'off', 'so your screen holds the camera back');
		h.call_state.toggle_screen();
		h.call_state.toggle_camera();
		await flush();
		assert.strictEqual(h.call_state.camera.status, 'live');
		h.call_state.toggle_screen();
		await flush();
		assert.strictEqual(h.call_state.screen.status, 'off', 'and your camera holds the screen back');
		assert.strictEqual(h.fake_screen.requested.length, 2, 'the picker never opened');
	});

	test('others’ screens hold back a share at the cap; one already on keeps going', async () => {
		const h = create_call_state();
		await join_porch(h);
		seat_others(h, CORD_LINE_VIDEO_MAX, SCREEN_ON);
		h.call_state.toggle_screen();
		await flush();
		assert.strictEqual(h.call_state.screen.status, 'off');
		assert.deepEqual(h.fake_screen.requested, []);

		const h2 = create_call_state();
		await join_porch(h2);
		h2.call_state.toggle_screen();
		await flush();
		assert.strictEqual(h2.call_state.screen.status, 'live');
		seat_others(h2, CORD_LINE_VIDEO_MAX - 1, SCREEN_ON);
		assert.isTrue(h2.call_state.video_capped, 'at the cap, yours included');
		h2.call_state.sync();
		assert.strictEqual(h2.call_state.screen.status, 'live', 'a share already on stays live');
		h2.call_state.toggle_screen();
		assert.strictEqual(h2.call_state.screen.status, 'off', 'and still turns off');
		assert.strictEqual(stopped(h2.fake_screen.video), 1);
	});
});

describe('CordCallState screen sound', () => {
	test('a sharing peer’s screen sound plays under its own id, only while they share', async () => {
		const h = create_call_state();
		await join_porch(h);
		const mesh = h.meshes[0]!;
		const screen_audio_id = to_cord_screen_audio_id(PEER);
		assert.strictEqual(screen_audio_id, `${PEER}/screen`);
		mesh.peers.set(PEER, {
			connection_state: 'connected',
			remote_tracks: {
				mic: fake_track('bea'),
				screen: fake_track('bea-screen'),
				screen_audio: fake_track('bea-screen-audio')
			}
		});
		h.call_state.sync();
		assert.deepEqual(h.added, [PEER], 'her mic plays; her screen’s silent slot doesn’t');
		set_member_state(h, PEER, SCREEN_ON);
		h.call_state.sync();
		assert.deepEqual(h.added, [PEER, screen_audio_id]);
		set_member_state(h, PEER, null);
		h.call_state.sync();
		assert.deepEqual(h.removed, [screen_audio_id], 'her share ended, her mic plays on');
	});

	test('the screen’s volume is its own, apart from the mic’s', async () => {
		const h = create_call_state();
		h.call_state.remote_audio.set_volume(to_cord_screen_audio_id(PEER), 0.25);
		assert.strictEqual(h.call_state.remote_audio.get_volume(to_cord_screen_audio_id(PEER)), 0.25);
		assert.strictEqual(h.call_state.remote_audio.get_volume(PEER), 1);
	});
});

describe('CordCallState stage', () => {
	/** Seat two more beside Ada and Bea, every peer connected with a screen track. */
	const seat_sharers = async (h: FakedCallState) => {
		await join_porch(h);
		const [cy, di] = seat_others(h, 2);
		const ids = [PEER, cy!, di!];
		const screens = new Map<MemberId, MediaStreamTrack>();
		for (const id of ids) {
			const screen = fake_track(`${id}-screen`);
			screens.set(id, screen);
			h.meshes[0]!.peers.set(id, {
				connection_state: 'connected',
				remote_tracks: { screen }
			});
		}
		return { cy: cy!, di: di!, screens };
	};
	const shown = (h: FakedCallState) => h.call_state.screen_shares.map((s) => s.member.member_id);

	test('a peer’s share shows once their state says so, its track is here, and they’re connected', async () => {
		const h = create_call_state();
		assert.isNull(h.call_state.stage_share, 'no call');
		const { screens } = await seat_sharers(h);
		const mesh = h.meshes[0]!;
		assert.deepEqual(shown(h), [], 'nobody says they share');
		set_member_state(h, PEER, SCREEN_ON);
		h.call_state.sync();
		assert.deepEqual(shown(h), [PEER]);
		assert.strictEqual(h.call_state.stage_share!.track, screens.get(PEER));
		mesh.peers.set(PEER, {
			connection_state: 'connecting',
			remote_tracks: { screen: screens.get(PEER)! }
		});
		assert.deepEqual(shown(h), [], 'not connected');
		mesh.peers.set(PEER, { connection_state: 'connected', remote_tracks: { screen: null } });
		assert.deepEqual(shown(h), [], 'no track');
	});

	test('your own share isn’t on the stage', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.toggle_screen();
		await flush();
		set_member_state(h, SEAT_1, SCREEN_ON);
		h.call_state.sync();
		assert.deepEqual(h.call_state.screen_shares, []);
		assert.isNull(h.call_state.stage_share);
	});

	test('the newest share wins, as this tab saw them start', async () => {
		const h = create_call_state();
		const { cy, di } = await seat_sharers(h);
		set_member_state(h, cy, SCREEN_ON);
		h.call_state.sync();
		set_member_state(h, PEER, SCREEN_ON);
		h.call_state.sync();
		assert.deepEqual(shown(h), [PEER, cy], 'newest first');
		assert.strictEqual(h.call_state.stage_share!.member.member_id, PEER);
		set_member_state(h, di, SCREEN_ON);
		h.call_state.sync();
		assert.strictEqual(h.call_state.stage_share!.member.member_id, di);
		set_member_state(h, di, null);
		h.call_state.sync();
		assert.strictEqual(h.call_state.stage_share!.member.member_id, PEER, 'the next newest');
		set_member_state(h, cy, BOTH_ON);
		h.call_state.sync();
		assert.strictEqual(
			h.call_state.stage_share!.member.member_id,
			PEER,
			'a share still on keeps its start'
		);
	});

	test('a pin holds a share on the stage until it ends', async () => {
		const h = create_call_state();
		const { cy, di } = await seat_sharers(h);
		set_member_state(h, cy, SCREEN_ON);
		h.call_state.sync();
		set_member_state(h, PEER, SCREEN_ON);
		h.call_state.sync();
		h.call_state.pin_screen(cy);
		assert.strictEqual(h.call_state.stage_share!.member.member_id, cy);
		set_member_state(h, di, SCREEN_ON);
		h.call_state.sync();
		assert.strictEqual(h.call_state.stage_share!.member.member_id, cy, 'a newer share waits');
		set_member_state(h, cy, null);
		h.call_state.sync();
		assert.isNull(h.call_state.stage_pin, 'unpinned when it ends');
		assert.strictEqual(h.call_state.stage_share!.member.member_id, di);
		set_member_state(h, cy, SCREEN_ON);
		h.call_state.sync();
		assert.strictEqual(
			h.call_state.stage_share!.member.member_id,
			cy,
			'sharing again is the newest, not a pin'
		);
		h.call_state.pin_screen(null);
		assert.strictEqual(h.call_state.stage_share!.member.member_id, cy, 'back to the newest');
		set_member_state(h, di, null);
		h.call_state.sync();
		set_member_state(h, di, SCREEN_ON);
		h.call_state.sync();
		assert.strictEqual(
			h.call_state.stage_share!.member.member_id,
			di,
			'unpinned, it follows new shares'
		);
		h.call_state.pin_screen(di);
		h.call_state.leave();
		assert.isNull(h.call_state.stage_pin, 'the call’s end drops the pin');
	});
});

describe('CordCallState stage after a rejoin', () => {
	test('a peer back on a fresh seat, still sharing, is a fresh share', async () => {
		const h = create_call_state();
		await join_porch(h);
		const mesh = h.meshes[0]!;
		const [cy] = seat_others(h, 1, SCREEN_ON);
		h.call_state.sync();
		mesh.peers.set(PEER, {
			connection_state: 'connected',
			remote_tracks: { screen: fake_track('b') }
		});
		mesh.peers.set(cy!, {
			connection_state: 'connected',
			remote_tracks: { screen: fake_track('c') }
		});
		set_member_state(h, PEER, SCREEN_ON);
		h.call_state.sync();
		assert.strictEqual(h.call_state.stage_share!.member.member_id, PEER);
		// Bea's connection drops and she rejoins on a new seat, her screen still on
		h.call_state.rooms.receive('room_member_left', {
			room_id: PORCH,
			seq: ++member_state_seq,
			member_id: PEER
		});
		mesh.peers.delete(PEER);
		h.call_state.sync();
		assert.strictEqual(h.call_state.stage_share!.member.member_id, cy);
		const back = 'f0000000-0000-4000-8000-000000000099' as MemberId;
		h.call_state.rooms.receive('room_member_joined', {
			room_id: PORCH,
			seq: ++member_state_seq,
			member: { member_id: back, actor_id: BEA, state: SCREEN_ON }
		});
		mesh.peers.set(back, {
			connection_state: 'connected',
			remote_tracks: { screen: fake_track('b2') }
		});
		h.call_state.sync();
		assert.strictEqual(h.call_state.stage_share!.member.member_id, back, 'the newest share');
	});
});

describe('CordCallState watches', () => {
	test('watches are counted, and the last release lets go after the linger', async () => {
		const h = create_call_state();
		const release_rail = h.call_state.watch(PORCH);
		const release_page = h.call_state.watch(PORCH);
		await flush();
		assert.deepEqual(h.rpc.methods(), ['room_watch'], 'one watch for both holders');
		h.rpc.last('room_watch').resolve({
			ok: true,
			value: { room_id: PORCH, seq: 3, members: [{ member_id: PEER, actor_id: BEA, state: null }] }
		});
		await flush();
		assert.strictEqual(h.call_state.occupancy(PORCH)?.length, 1);
		release_page();
		release_page();
		release_rail();
		assert.deepEqual(h.call_state.watched, [PORCH], 'it lingers');
		h.timers.advance(CORD_LINE_WATCH_LINGER - 1);
		await flush();
		assert.deepEqual(h.rpc.methods(), ['room_watch']);
		h.timers.advance(1);
		await flush();
		assert.deepEqual(h.rpc.methods(), ['room_watch', 'room_unwatch']);
		assert.deepEqual(h.call_state.watched, []);
	});

	test('a watch taken again while it lingers sends nothing', async () => {
		const h = create_call_state();
		h.call_state.watch(PORCH)();
		const release = h.call_state.watch(PORCH);
		assert.strictEqual(h.timers.pending_count, 0, 'the linger was cancelled');
		h.timers.advance(CORD_LINE_WATCH_LINGER);
		await flush();
		assert.deepEqual(h.rpc.methods(), ['room_watch']);
		release();
		assert.strictEqual(h.timers.pending_count, 1);
	});

	test('a watch the server refused or ended is asked for again by a new holder', async () => {
		const h = create_call_state();
		h.call_state.watch(PORCH);
		await flush();
		h.rpc.last('room_watch').resolve({
			ok: false,
			error: jsonrpc_error_messages.rate_limited('slow down')
		});
		await flush();
		const room = h.call_state.rooms.room(PORCH);
		assert.isFalse(room.want_watch);
		h.call_state.watch(PORCH);
		await flush();
		assert.deepEqual(h.rpc.methods(), ['room_watch', 'room_watch']);
		h.rpc.last('room_watch').resolve({
			ok: true,
			value: { room_id: PORCH, seq: 1, members: [] }
		});
		await flush();
		assert.isTrue(room.watching);
		h.call_state.rooms.receive('room_watch_ended', { room_id: PORCH, reason: 'removed' });
		assert.isFalse(room.watching);
		h.call_state.watch(PORCH);
		await flush();
		assert.strictEqual(h.rpc.methods().filter((m) => m === 'room_watch').length, 3);
		h.call_state.watch(PORCH);
		await flush();
		assert.strictEqual(
			h.rpc.methods().filter((m) => m === 'room_watch').length,
			3,
			'a live watch sends nothing more'
		);
	});

	test('a watch of a line closed to you ends, with words, and isn’t taken again on its own', async () => {
		const h = create_call_state();
		h.call_state.watch(PORCH);
		await flush();
		h.rpc.last('room_watch').resolve({
			ok: true,
			value: { room_id: PORCH, seq: 1, members: [] }
		});
		await flush();
		h.call_state.rooms.receive('room_watch_ended', { room_id: PORCH, reason: 'access_ended' });
		const room = h.call_state.line_room(PORCH);
		assert.ok(room);
		assert.isFalse(room.watching);
		assert.isFalse(room.want_watch);
		assert.strictEqual(room.watch_ended, 'access_ended');
		assert.strictEqual(
			to_cord_watch_ended_message(room.watch_ended, room.watch_error, FUZ_APP_TEXTS_EN),
			"This line isn't open to you anymore."
		);
		h.rpc.connection = {};
		h.call_state.rooms.sync_connection();
		await flush();
		assert.deepEqual(h.rpc.methods(), ['room_watch'], 'a reconnect takes it again nowhere');
	});

	test('why a watch ended outlives the watch, for the not-found view, until a new one', async () => {
		const h = create_call_state();
		assert.isNull(h.call_state.line_ended(PORCH));
		const release = h.call_state.watch(PORCH);
		await flush();
		h.rpc.last('room_watch').resolve({
			ok: true,
			value: { room_id: PORCH, seq: 1, members: [] }
		});
		await flush();
		assert.isNull(h.call_state.line_ended(PORCH), 'a live watch is no end');
		h.call_state.rooms.receive('room_watch_ended', { room_id: PORCH, reason: 'access_ended' });
		assert.strictEqual(h.call_state.line_ended(PORCH), 'access_ended');
		assert.isNull(h.call_state.line_ended(KITCHEN));
		// the line's page goes, and its watch with it, past the linger
		release();
		h.timers.advance(CORD_LINE_WATCH_LINGER);
		await flush();
		assert.strictEqual(h.call_state.line_ended(PORCH), 'access_ended');
		// opened to them again, a new watch forgets it
		h.call_state.watch(PORCH);
		assert.isNull(h.call_state.line_ended(PORCH));
	});

	test('a deleted line’s watch ends as deleted', async () => {
		const h = create_call_state();
		h.call_state.watch(PORCH);
		await flush();
		h.rpc.last('room_watch').resolve({
			ok: true,
			value: { room_id: PORCH, seq: 1, members: [] }
		});
		await flush();
		h.call_state.rooms.receive('room_watch_ended', { room_id: PORCH, reason: 'room_closed' });
		assert.strictEqual(h.call_state.line_ended(PORCH), 'room_closed');
	});

	test('a call the server ended says why its line went, until dismissed; a refused join doesn’t', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.rooms.receive('room_seat_lost', {
			room_id: PORCH,
			member_id: SEAT_1,
			reason: 'access_ended',
			moved_to: null
		});
		assert.strictEqual(h.call_state.line_ended(PORCH), 'access_ended');
		assert.isNull(h.call_state.line_ended(KITCHEN));
		h.call_state.dismiss_ended();
		assert.isNull(h.call_state.line_ended(PORCH));
		h.call_state.join(porch);
		await flush();
		h.rpc.last('room_join').resolve({
			ok: false,
			error: jsonrpc_error_messages.conflict('full', { reason: ERROR_ROOM_FULL })
		});
		await flush();
		assert.strictEqual(h.call_state.ended?.reason, 'refused');
		assert.isNull(h.call_state.line_ended(PORCH));
	});

	test('the occupancy of a line nobody watches is unknown, not empty', () => {
		const h = create_call_state();
		assert.isNull(h.call_state.occupancy(PORCH));
	});
});

describe('CordCallState full lines', () => {
	test('a line its watch sees at the cap is full, unless this tab is on it', async () => {
		const h = create_call_state();
		h.call_state.watch(PORCH);
		await flush();
		const members = Array.from({ length: CORD_LINE_MEMBER_MAX }, (_, i) => ({
			member_id: `e0000000-0000-4000-8000-00000000010${i}` as MemberId,
			// Ada sits on it from another tab or device; one seat per actor
			actor_id: i === 0 ? ADA : (`a0000000-0000-4000-8000-00000000010${i}` as Uuid),
			state: null
		}));
		h.rpc.last('room_watch').resolve({
			ok: true,
			value: { room_id: PORCH, seq: 1, members: members.slice(0, -1) }
		});
		await flush();
		assert.isFalse(h.call_state.is_full(PORCH, BEA), 'one seat left');
		h.call_state.rooms.receive('room_member_joined', {
			room_id: PORCH,
			seq: 2,
			member: members.at(-1)
		});
		assert.isTrue(h.call_state.is_full(PORCH, BEA));
		assert.isFalse(
			h.call_state.is_full(PORCH, ADA),
			'Ada’s own seat elsewhere doesn’t count: joining here moves it'
		);
		assert.isFalse(
			h.call_state.is_full(KITCHEN, BEA),
			'a line nobody watches isn’t known to be full'
		);
		h.call_state.join(porch);
		assert.isFalse(h.call_state.is_full(PORCH, BEA), 'the line this tab is on');
	});
});

describe('the mic’s level probe', () => {
	const fake_probe_context = (state: string) => {
		const analyser = { fftSize: 0, getFloatTimeDomainData: () => {} };
		const context: any = { state, createAnalyser: () => analyser };
		context.createMediaStreamSource = () => ({
			context,
			connect: () => {},
			disconnect: () => {}
		});
		return context as AudioContext;
	};

	test('probes on the call’s context while it runs, else on one of its own', () => {
		const own = vi.fn(() => ({ read: () => 0, close: () => {} }));
		const stream = fake_stream(fake_track('mic'));
		let context: AudioContext | null = null;
		const create = create_cord_mic_level_probe(() => context, own);
		create(stream);
		assert.strictEqual(own.mock.calls.length, 1, 'no context yet');
		context = fake_probe_context('suspended');
		create(stream);
		assert.strictEqual(own.mock.calls.length, 2, 'a suspended context reads silence');
		context = fake_probe_context('running');
		const probe = create(stream);
		assert.strictEqual(own.mock.calls.length, 2, 'a running context takes the probe');
		probe.close();
	});

	test('turning the mic on resumes the call’s sound, from the click', async () => {
		const h = create_call_state();
		await join_porch(h);
		const resume = vi.spyOn(h.call_state.remote_audio, 'resume');
		h.call_state.toggle_mic();
		assert.strictEqual(resume.mock.calls.length, 1);
	});
});

describe('CordCallState reset', () => {
	test('an account change ends the call, drops the watches, and replaces the room client', async () => {
		const h = create_call_state();
		const release = h.call_state.watch(KITCHEN);
		await join_porch(h);
		const old_rooms = h.call_state.rooms;
		h.call_state.reset();
		assert.isNull(h.call_state.call);
		assert.isNull(h.call_state.ended);
		assert.isTrue(h.meshes[0]!.closed);
		assert.strictEqual(h.call_state.mic.status, 'off');
		assert.isTrue(old_rooms.disposed);
		assert.notStrictEqual(h.call_state.rooms, old_rooms);
		assert.strictEqual(h.rpcs.length, 2, 'a fresh room client over fresh verbs');
		assert.deepEqual(h.call_state.watched, []);
		assert.strictEqual(h.timers.pending_count, 0);
		assert.isNull(h.call_state.occupancy(KITCHEN));
		assert.strictEqual(h.contexts[0]!.close.mock.calls.length, 1, 'the audio context closes');
		// an old holder letting go after the reset touches nothing
		release();
		assert.strictEqual(h.timers.pending_count, 0);
		await flush();
		assert.deepEqual(h.rpc.methods(), []);
	});
});
