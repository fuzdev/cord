import { assert, describe, test, vi } from 'vitest';
import type {
	RoomRpc,
	RoomRpcResult,
	RoomRpcSocket
} from '@fuzdev/fuz_app/actions/room_client.svelte.ts';
import {
	ERROR_ROOM_FULL,
	ERROR_ROOM_NOT_JOINED,
	ERROR_ROOM_PAYLOAD_TOO_LARGE,
	ERROR_ROOM_SEAT_MOVED,
	room_notification_action_specs,
	type MemberId,
	type RoomJoinOutput
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import type { RtcMesh, RtcMeshRoom } from '@fuzdev/fuz_app/rtc/rtc_mesh.svelte.ts';
import { LocalMedia, type LocalMediaDeps } from '@fuzdev/fuz_ui/local_media.svelte.ts';
import { RemoteAudio } from '@fuzdev/fuz_ui/remote_audio.svelte.ts';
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
	create_cord_room_handlers,
	to_cord_screen_audio_id,
	type CordCallMesh,
	type CordCallSocket,
	type CordLine,
	type CordLineMessage
} from '#lib/ui/cord_call_state.svelte.ts';
import type { CordTextSent } from '#lib/ui/cord_text_draft.svelte.ts';
import { encode_rtc_signal } from '@fuzdev/fuz_app/rtc/rtc_signal.ts';

import {
	CORD_LINE_TEXT_KEPT,
	CORD_LINE_TEXT_MAX,
	create_cord_call_mesh,
	encode_cord_line_member_state,
	encode_cord_line_reaction,
	encode_cord_line_text,
	parse_cord_line_member_state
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
	CORD_SOCKET_LOST_REASON,
	to_cord_call_ended_message,
	to_cord_watch_ended_message
} from '#lib/ui/cord_errors.ts';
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

/**
 * A screen whose picker answers at once, with sound when `audio` is set, or
 * one the browser can't share at all when `supported` is false.
 */
const create_fake_screen = (
	display_options: () => DisplayMediaStreamOptions,
	options: { audio: boolean; supported: boolean }
) => {
	const requested: Array<DisplayMediaStreamOptions> = [];
	const listeners: Map<string, () => void> = new Map();
	const video = {
		id: 'screen',
		kind: 'video',
		contentHint: '',
		stop: vi.fn(),
		getSettings: () => ({}),
		muted: false,
		addEventListener: (type: string, listener: () => void) => void listeners.set(type, listener),
		removeEventListener: (type: string) => void listeners.delete(type)
	} as unknown as MediaStreamTrack;
	const audio = options.audio ? fake_track('screen-audio') : null;
	const stream = {
		getAudioTracks: () => (audio ? [audio] : []),
		getVideoTracks: () => [video],
		getTracks: () => (audio ? [video, audio] : [video]),
		addEventListener: () => {},
		removeEventListener: () => {}
	} as unknown as MediaStream;
	const deps: LocalMediaDeps = {
		get_user_media: null,
		get_display_media: options.supported
			? (display) => {
					requested.push(display);
					return Promise.resolve(stream);
				}
			: null,
		create_level_probe: null,
		repeat: () => () => {},
		timeout: () => () => {}
	};
	return {
		screen: new LocalMedia({ kind: 'screen', deps, display_options }),
		video,
		audio,
		requested,
		/** The browser's own "stop sharing" ends the video track. */
		end: () => listeners.get('ended')?.()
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

const create_call_state = (
	options: {
		/** Builds the call's mesh in place of the recording fake. */
		create_mesh?: (room: RtcMeshRoom) => CordCallMesh;
		superseded?: boolean;
		log?: Logger;
		/** Whether the shared screen has sound; it does by default. */
		screen_audio?: boolean;
		/** Whether the browser can share a screen; it can by default. */
		can_share?: boolean;
	} = {}
) => {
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
	let fake_screen: ReturnType<typeof create_fake_screen> | null = null;
	const call_state = new CordCallState({
		socket,
		create_room_rpc: (_socket: RoomRpcSocket) => {
			const rpc = new FakeRoomRpc();
			rpcs.push(rpc);
			return rpc;
		},
		create_mesh: (room) => {
			if (options.create_mesh) return options.create_mesh(room);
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
		create_screen: (display_options) => {
			fake_screen = create_fake_screen(display_options, {
				audio: options.screen_audio ?? true,
				supported: options.can_share ?? true
			});
			return fake_screen.screen;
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
		fake_camera: fake_camera!,
		fake_screen: fake_screen!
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
				state: encode_cord_line_member_state({ mic: false, camera: false, screen: false })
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
			member_id: PEER,
			reason: 'access_ended'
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

const SCREEN_ON = encode_cord_line_member_state({ mic: false, camera: false, screen: true });
const BOTH_ON = encode_cord_line_member_state({ mic: false, camera: true, screen: true });

/** Past `seat_others`' seqs, so a state set here after them applies. */
let member_state_seq = 1000;

/** Set `member_id`'s member state on the porch, as the room relays it. */
const set_member_state = (
	h: ReturnType<typeof create_call_state>,
	member_id: MemberId,
	state: string | null
): void => {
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
	const seat_sharers = async (h: ReturnType<typeof create_call_state>) => {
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
	const shown = (h: ReturnType<typeof create_call_state>) =>
		h.call_state.screen_shares.map((s) => s.member.member_id);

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
			member_id: PEER,
			reason: 'disconnected'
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
			to_cord_watch_ended_message(room.watch_ended, room.error, FUZ_APP_TEXTS_EN),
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

describe('CordCallState text', () => {
	let seq = 100;
	/** A `room_message` reaching the porch's room, as the server pushes it. */
	const message = (
		h: ReturnType<typeof create_call_state>,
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
	const say = (h: ReturnType<typeof create_call_state>, text: string): void =>
		message(h, encode_cord_line_text(text, `key-${++keys}`));
	/** The texts, without their ids, keys, and reactions. */
	const texts = (h: ReturnType<typeof create_call_state>) =>
		h.call_state.texts.map((t) => {
			if (t.kind !== 'text') return t;
			const { id: _id, key: _key, reactions: _reactions, reaction_error: _error, ...rest } = t;
			return rest;
		});
	/** Drop the connection, then take the seat again on a fresh one. */
	const rejoin = async (h: ReturnType<typeof create_call_state>): Promise<void> => {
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
			member_id: PEER,
			reason: 'left'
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
		const ends: Array<[string, (h: ReturnType<typeof create_call_state>) => void]> = [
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
				'evicted',
				(h) =>
					h.call_state.rooms.receive('room_seat_lost', {
						room_id: PORCH,
						member_id: SEAT_1,
						reason: 'evicted',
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
	type Harness = ReturnType<typeof create_call_state>;
	const message = (
		h: Harness,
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
	const say = (h: Harness, text: string, key: string, from: MemberId = PEER): void =>
		message(h, encode_cord_line_text(text, key), { from });
	const react = (
		h: Harness,
		reaction: { key: string; from: Uuid; emoji?: typeof THUMBS | typeof HEART; on?: boolean },
		options: { from?: MemberId; to?: MemberId | null } = {}
	): void =>
		message(h, encode_cord_line_reaction({ emoji: THUMBS, on: true, ...reaction }), options);
	/** The text `text`, as the call holds it. */
	const text_entry = (h: Harness, text: string): CordLineMessage => {
		const entry = h.call_state.texts.find(
			(t): t is CordLineMessage => t.kind === 'text' && t.text === text
		);
		assert.ok(entry, `no text ${text}`);
		return entry;
	};
	const reactions_of = (h: Harness, text: string) => text_entry(h, text).reactions;
	/** Seat cyd on the porch. */
	const cyd_joins = (h: Harness): void => {
		h.call_state.rooms.receive('room_member_joined', {
			room_id: PORCH,
			seq: ++seq,
			member: { member_id: CYD_SEAT, actor_id: CYD, state: null }
		});
	};
	/** Your own text, sent and settled. */
	const send_own = async (h: Harness, text: string): Promise<CordLineMessage> => {
		assert.isTrue(h.call_state.send_text(text).ok);
		h.rpc.last('room_send').resolve({ ok: true, value: null });
		await flush();
		return text_entry(h, text);
	};
	const sends = (h: Harness) => h.rpc.calls.filter((c) => c.method === 'room_send');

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
			member_id: CYD_SEAT,
			reason: 'left'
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
