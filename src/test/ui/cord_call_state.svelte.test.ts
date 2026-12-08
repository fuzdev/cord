import { assert, describe, test, vi } from 'vitest';
import type {
	RoomRpc,
	RoomRpcResult,
	RoomRpcSocket
} from '@fuzdev/fuz_app/actions/room_client.svelte.ts';
import {
	ERROR_ROOM_FULL,
	ERROR_ROOM_SEAT_MOVED,
	room_notification_action_specs,
	type MemberId,
	type RoomJoinOutput
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import type { RtcMeshRoom } from '@fuzdev/fuz_app/rtc/rtc_mesh.svelte.ts';
import { LocalMedia, type LocalMediaDeps } from '@fuzdev/fuz_ui/local_media.svelte.ts';
import { RemoteAudio } from '@fuzdev/fuz_ui/remote_audio.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { jsonrpc_error_messages } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import {
	CORD_LINE_VIDEO_MAX,
	CORD_LINE_WATCH_LINGER,
	CordCallState,
	cord_line_camera_size,
	to_cord_line_camera_constraints,
	create_cord_mic_level_probe,
	create_cord_room_handlers,
	type CordCallMesh,
	type CordCallSocket,
	type CordLine
} from '#lib/ui/cord_call_state.svelte.ts';
import {
	encode_cord_line_member_state,
	parse_cord_line_member_state
} from '#lib/ui/cord_line_wire.ts';
import { to_cord_call_ended_message } from '#lib/ui/cord_errors.ts';
import { CORD_LINE_MEMBER_MAX } from '#lib/cord_action_specs.ts';

import { FakeTimers } from './fake_timers.ts';

const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
const BEA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;
const CORD = 'c0000000-0000-4000-8000-000000000000' as Uuid;
const PORCH = '10000000-0000-4000-8000-000000000001' as Uuid;
const KITCHEN = '10000000-0000-4000-8000-000000000002' as Uuid;
const SEAT_1 = 'e0000000-0000-4000-8000-000000000001' as MemberId;
const SEAT_2 = 'e0000000-0000-4000-8000-000000000002' as MemberId;
const PEER = 'f0000000-0000-4000-8000-000000000001' as MemberId;

const porch: CordLine = {
	cord_id: CORD,
	space_id: PORCH,
	cord_name: 'the house',
	space_name: 'porch'
};
const kitchen: CordLine = { ...porch, space_id: KITCHEN, space_name: 'kitchen' };

/** A room verb the test answers as the server. */
interface RoomCall {
	method: string;
	input: Record<string, unknown>;
	resolve: (result: RoomRpcResult<any>) => void;
}

/** The room verbs, answered by the test; `connection` changes as the test opens and drops it. */
class FakeRoomRpc implements RoomRpc {
	connection: object | null = {};
	readonly calls: Array<RoomCall> = [];

	room_join = (input: any) => this.#call('room_join', input);
	room_leave = (input: any) => this.#call('room_leave', input);
	room_send = (input: any) => this.#call('room_send', input);
	room_state_set = (input: any) => this.#call('room_state_set', input);
	room_watch = (input: any) => this.#call('room_watch', input);
	room_unwatch = (input: any) => this.#call('room_unwatch', input);

	methods(): Array<string> {
		return this.calls.map((c) => c.method);
	}

	/** The latest call of `method`. */
	last(method: string): RoomCall {
		const call = this.calls.findLast((c) => c.method === method);
		assert.ok(call, `no ${method} sent`);
		return call;
	}

	#call(method: string, input: Record<string, unknown>): Promise<RoomRpcResult<any>> {
		return new Promise((resolve) => this.calls.push({ method, input, resolve }));
	}
}

/** A mesh that records what the call did with it. */
class FakeMesh implements CordCallMesh {
	readonly peers: Map<
		MemberId,
		{
			connection_state: RTCPeerConnectionState;
			remote_tracks: Record<string, MediaStreamTrack | null>;
		}
	> = new Map();
	error: string | null = null;
	closed = false;
	/** The mic's tracks as sent, in order. */
	readonly tracks: Array<MediaStreamTrack | null> = [];
	/** Every track sent, with its slot, in order. */
	readonly sent: Array<[string, MediaStreamTrack | null]> = [];

	readonly room: RtcMeshRoom;

	constructor(room: RtcMeshRoom) {
		this.room = room;
	}

	set_track = (slot: string, track: MediaStreamTrack | null): Promise<void> => {
		if (slot === 'mic') this.tracks.push(track);
		this.sent.push([slot, track]);
		return Promise.resolve();
	};

	close = (): void => {
		this.closed = true;
	};
}

const fake_track = (id: string): MediaStreamTrack =>
	({
		id,
		stop: vi.fn(),
		getSettings: () => ({ deviceId: 'mic-1' }),
		muted: false,
		addEventListener: () => {},
		removeEventListener: () => {}
	}) as unknown as MediaStreamTrack;

const fake_stream = (track: MediaStreamTrack): MediaStream =>
	({
		getAudioTracks: () => [track],
		getVideoTracks: () => [],
		getTracks: () => [track],
		addEventListener: () => {},
		removeEventListener: () => {}
	}) as unknown as MediaStream;

/** A mic whose device answers at once and is heard when the test says. */
const create_fake_mic = () => {
	let heard = 0;
	let tick: (() => void) | null = null;
	const deps: LocalMediaDeps = {
		get_user_media: () => Promise.resolve(fake_stream(fake_track('mic'))),
		get_display_media: null,
		create_level_probe: () => ({ read: () => heard, close: () => {} }),
		repeat: (fn) => {
			tick = fn;
			return () => {
				tick = null;
			};
		},
		timeout: () => () => {}
	};
	return {
		mic: new LocalMedia({ kind: 'mic', deps }),
		/** The mic's first sound reaches the probe. */
		hear: () => {
			heard = 0.1;
			tick?.();
		}
	};
};

/** A camera whose device answers at once, its track recording the sizes asked of it. */
const create_fake_camera = (track_constraints: () => MediaTrackConstraints) => {
	const acquired: Array<MediaStreamConstraints> = [];
	const applied: Array<MediaTrackConstraints> = [];
	const listeners: Map<string, () => void> = new Map();
	let refuse_apply = false;
	const track = {
		id: 'camera',
		kind: 'video',
		stop: vi.fn(),
		getSettings: () => ({ deviceId: 'camera-1' }),
		muted: false,
		applyConstraints: vi.fn((constraints: MediaTrackConstraints) => {
			applied.push(constraints);
			return refuse_apply ? Promise.reject(new Error('OverconstrainedError')) : Promise.resolve();
		}),
		addEventListener: (type: string, listener: () => void) => void listeners.set(type, listener),
		removeEventListener: (type: string) => void listeners.delete(type)
	} as unknown as MediaStreamTrack;
	const stream = {
		getAudioTracks: () => [],
		getVideoTracks: () => [track],
		getTracks: () => [track],
		addEventListener: () => {},
		removeEventListener: () => {}
	} as unknown as MediaStream;
	const deps: LocalMediaDeps = {
		get_user_media: (constraints) => {
			acquired.push(constraints);
			return Promise.resolve(stream);
		},
		get_display_media: null,
		create_level_probe: null,
		repeat: () => () => {},
		timeout: () => () => {}
	};
	return {
		camera: new LocalMedia({ kind: 'camera', deps, track_constraints }),
		track,
		acquired,
		applied,
		/** The browser mutes or unmutes the track at its source. */
		fire: (type: 'mute' | 'unmute') => listeners.get(type)?.(),
		refuse_apply: () => {
			refuse_apply = true;
		}
	};
};

const create_fake_audio_context = () => {
	const context = {
		state: 'suspended',
		resume: vi.fn(() => {
			context.state = 'running';
			return Promise.resolve();
		}),
		close: vi.fn(() => Promise.resolve()),
		addEventListener: () => {},
		removeEventListener: () => {},
		destination: {}
	};
	return context;
};

/** Let the room runners' awaits run. */
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const join_answer = (
	member_id: MemberId,
	members: Array<{ member_id: MemberId; actor_id: Uuid; state: string | null }>,
	seq = 1
): RoomRpcResult<RoomJoinOutput> => ({
	ok: true,
	value: { room_id: PORCH, member_id, seq, members, topology: 'mesh', extra: { ice_servers: [] } }
});

const create_call_state = (options: { superseded?: boolean; log?: Logger } = {}) => {
	const rpcs: Array<FakeRoomRpc> = [];
	const meshes: Array<FakeMesh> = [];
	const contexts: Array<ReturnType<typeof create_fake_audio_context>> = [];
	const timers = new FakeTimers();
	const reopened = { count: 0 };
	const socket: CordCallSocket = {
		connected: true,
		ws: {},
		request: () => Promise.reject(new Error('the fake room verbs stand in for the socket')),
		superseded: options.superseded ?? false,
		reopen: () => {
			reopened.count++;
		}
	};
	const remote_audio = new RemoteAudio({
		helper_elements: false,
		deps: {
			create_audio_context: () => {
				const context = create_fake_audio_context();
				contexts.push(context);
				return context as unknown as AudioContext;
			},
			create_audio_element: () => {
				throw new Error('no elements without helpers');
			},
			can_choose_output: () => false
		}
	});
	const added: Array<string> = [];
	const removed: Array<string> = [];
	vi.spyOn(remote_audio, 'add').mockImplementation((id) => void added.push(id));
	vi.spyOn(remote_audio, 'remove').mockImplementation((id) => void removed.push(id));
	const fake_mic = create_fake_mic();
	let fake_camera: ReturnType<typeof create_fake_camera> | null = null;
	const call_state = new CordCallState({
		socket,
		create_room_rpc: (_socket: RoomRpcSocket) => {
			const rpc = new FakeRoomRpc();
			rpcs.push(rpc);
			return rpc;
		},
		create_mesh: (room) => {
			const mesh = new FakeMesh(room);
			meshes.push(mesh);
			return mesh;
		},
		remote_audio,
		create_mic: () => fake_mic.mic,
		create_camera: (track_constraints) => {
			fake_camera = create_fake_camera(track_constraints);
			return fake_camera.camera;
		},
		create_stream: (track) => fake_stream(track),
		timers,
		log: options.log
	});
	return {
		call_state,
		rpcs,
		/** The current room client's verbs. */
		get rpc(): FakeRoomRpc {
			return rpcs.at(-1)!;
		},
		meshes,
		contexts,
		timers,
		socket,
		reopened,
		added,
		removed,
		hear: fake_mic.hear,
		fake_camera: fake_camera!
	};
};

/** Join the porch and seat Ada there, Bea already on it. */
const join_porch = async (h: ReturnType<typeof create_call_state>): Promise<void> => {
	h.call_state.join(porch);
	await flush();
	h.rpc.last('room_join').resolve(
		join_answer(SEAT_1, [
			{ member_id: PEER, actor_id: BEA, state: null },
			{
				member_id: SEAT_1,
				actor_id: ADA,
				state: encode_cord_line_member_state({ mic: false, camera: false })
			}
		])
	);
	await flush();
};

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
			camera: false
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
		h.call_state.sync();
		assert.isNull(h.call_state.call);
		assert.deepEqual(
			{ reason: h.call_state.ended?.reason, moved_to: h.call_state.ended?.moved_to },
			{ reason: 'moved', moved_to: null }
		);
	});

	test('an eviction and a deleted line each end the call and say so', async () => {
		for (const reason of ['evicted', 'room_closed'] as const) {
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
			to_cord_call_ended_message(ended!, () => null),
			`This line is full. It holds up to ${CORD_LINE_MEMBER_MAX} people at once.`
		);
	});

	test('the next join clears why the last call ended', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.rooms.receive('room_seat_lost', {
			room_id: PORCH,
			member_id: SEAT_1,
			reason: 'evicted',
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
			camera: false
		});
		set.resolve({ ok: true, value: { seq: 2 } });
		await flush();
		h.call_state.toggle_mic();
		h.call_state.sync();
		await flush();
		assert.isNull(mesh.tracks.at(-1), 'off sends nothing');
		assert.deepEqual(
			parse_cord_line_member_state(h.rpc.last('room_state_set').input.state as string),
			{ mic: false, camera: false }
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
	h: ReturnType<typeof create_call_state>,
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

const CAMERA_ON = encode_cord_line_member_state({ mic: false, camera: true });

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
			camera: true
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
			{ mic: false, camera: false }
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
			{ mic: true, camera: true }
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
			member_id: h.call_state.call!.room.members.at(-1)!.member_id,
			reason: 'left'
		});
		h.call_state.rooms.receive('room_member_left', {
			room_id: PORCH,
			seq: 201,
			member_id: h.call_state.call!.room.members.at(-1)!.member_id,
			reason: 'left'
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

	test('the camera can’t turn on while the cap’s worth of others are on', async () => {
		const h = create_call_state();
		await join_porch(h);
		h.call_state.rooms.receive('room_member_state', {
			room_id: PORCH,
			seq: 2,
			member_id: PEER,
			state: CAMERA_ON
		});
		seat_others(h, 1, encode_cord_line_member_state({ mic: true, camera: false }));
		seat_others(h, CORD_LINE_VIDEO_MAX - 2, CAMERA_ON);
		assert.strictEqual(h.call_state.cameras_on, CORD_LINE_VIDEO_MAX - 1);
		assert.isFalse(h.call_state.camera_capped);
		seat_others(h, 1, CAMERA_ON);
		assert.strictEqual(h.call_state.cameras_on, CORD_LINE_VIDEO_MAX);
		assert.isTrue(h.call_state.camera_capped);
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
		assert.isFalse(h.call_state.camera_capped, 'one went off');
		h.call_state.toggle_camera();
		await flush();
		assert.strictEqual(h.call_state.camera.status, 'live');
		seat_others(h, 1, CAMERA_ON);
		assert.isFalse(h.call_state.camera_capped, 'a camera already on keeps going');
		h.call_state.toggle_camera();
		assert.strictEqual(h.call_state.camera.status, 'off', 'and turns off');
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
		assert.strictEqual(h.call_state.cameras_on, 0);
	});

	test('leaving, a seat the server ends, and a reset each release the camera', async () => {
		const end_by = {
			leave: (h: ReturnType<typeof create_call_state>) => h.call_state.leave(),
			evicted: (h: ReturnType<typeof create_call_state>) =>
				h.call_state.rooms.receive('room_seat_lost', {
					room_id: PORCH,
					member_id: SEAT_1,
					reason: 'evicted',
					moved_to: null
				}),
			reset: (h: ReturnType<typeof create_call_state>) => h.call_state.reset()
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
		h.call_state.rooms.receive('room_watch_ended', { room_id: PORCH, reason: 'evicted' });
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

describe('create_cord_room_handlers', () => {
	test('each room notification reaches the receiver under its own method, with its params', () => {
		const received: Array<[string, unknown]> = [];
		const handlers = create_cord_room_handlers((method, params) => received.push([method, params]));
		const methods = room_notification_action_specs.map((spec) => spec.method);
		assert.sameMembers(Object.keys(handlers), methods, 'a handler for every room notification');
		const by_method = handlers as Record<string, { receive: (event: any) => unknown }>;
		for (const method of methods) {
			void by_method[method]!.receive({ data: { input: { room_id: PORCH, method } } });
		}
		assert.deepEqual(
			received,
			methods.map((method) => [method, { room_id: PORCH, method }])
		);
	});
});
