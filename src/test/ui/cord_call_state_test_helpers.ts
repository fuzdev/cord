/**
 * What the `CordCallState` suites share: a call state over fakes of its room
 * verbs, mesh, and media, and the porch's line, joined as ada with bea on it.
 *
 * @module
 */

import { assert, vi } from 'vitest';
import type { RoomRpc } from '@fuzdev/fuz_app/actions/room_rpc.ts';
import type { WsRequestSocket, WsRpcResult } from '@fuzdev/fuz_app/actions/ws_request_rpc.ts';
import type { MemberId, RoomJoinOutput } from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import type { RtcMeshRoom } from '@fuzdev/fuz_app/rtc/rtc_mesh.svelte.ts';
import { LocalMedia, type LocalMediaDeps } from '@fuzdev/fuz_ui/local_media.svelte.ts';
import { RemoteAudio } from '@fuzdev/fuz_ui/remote_audio.svelte.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import {
	CordCallState,
	type CordCallMesh,
	type CordCallSocket,
	type CordLine
} from '#lib/ui/cord_call_state.svelte.ts';
import { encode_cord_line_member_state } from '#lib/ui/cord_line_wire.ts';

import { FakeTimers } from './fake_timers.ts';

export const ADA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as Uuid;
export const BEA = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as Uuid;
const CORD = 'c0000000-0000-4000-8000-000000000000' as Uuid;
export const PORCH = '10000000-0000-4000-8000-000000000001' as Uuid;
export const KITCHEN = '10000000-0000-4000-8000-000000000002' as Uuid;
export const SEAT_1 = 'e0000000-0000-4000-8000-000000000001' as MemberId;
export const SEAT_2 = 'e0000000-0000-4000-8000-000000000002' as MemberId;
export const PEER = 'f0000000-0000-4000-8000-000000000001' as MemberId;

export const porch: CordLine = {
	cord_id: CORD,
	space_id: PORCH,
	cord_name: 'the house',
	space_name: 'porch'
};
export const kitchen: CordLine = { ...porch, space_id: KITCHEN, space_name: 'kitchen' };

/** A room verb the test answers as the server. */
interface RoomCall {
	method: string;
	input: Record<string, unknown>;
	resolve: (result: WsRpcResult<any>) => void;
}

/** The room verbs, answered by the test; `connection` changes as the test opens and drops it. */
export class FakeRoomRpc implements RoomRpc {
	connection: object | null = {};
	readonly calls: Array<RoomCall> = [];

	room_join = (input: any): Promise<WsRpcResult<any>> => this.#call('room_join', input);
	room_leave = (input: any): Promise<WsRpcResult<any>> => this.#call('room_leave', input);
	room_send = (input: any): Promise<WsRpcResult<any>> => this.#call('room_send', input);
	room_state_set = (input: any): Promise<WsRpcResult<any>> => this.#call('room_state_set', input);
	room_watch = (input: any): Promise<WsRpcResult<any>> => this.#call('room_watch', input);
	room_unwatch = (input: any): Promise<WsRpcResult<any>> => this.#call('room_unwatch', input);

	methods(): Array<string> {
		return this.calls.map((c) => c.method);
	}

	/** The latest call of `method`. */
	last(method: string): RoomCall {
		const call = this.calls.findLast((c) => c.method === method);
		assert.ok(call, `no ${method} sent`);
		return call;
	}

	#call(method: string, input: Record<string, unknown>): Promise<WsRpcResult<any>> {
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

export const fake_track = (id: string): MediaStreamTrack =>
	({
		id,
		stop: vi.fn(),
		getSettings: () => ({ deviceId: 'mic-1' }),
		muted: false,
		addEventListener: () => {},
		removeEventListener: () => {}
	}) as unknown as MediaStreamTrack;

export const fake_stream = (track: MediaStreamTrack): MediaStream =>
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
export const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export const join_answer = (
	member_id: MemberId,
	members: Array<{ member_id: MemberId; actor_id: Uuid; state: string | null }>,
	seq = 1
): WsRpcResult<RoomJoinOutput> => ({
	ok: true,
	value: { room_id: PORCH, member_id, seq, members, topology: 'mesh', extra: { ice_servers: [] } }
});

/** A call state and the fakes under it. */
export interface FakedCallState {
	call_state: CordCallState;
	rpcs: Array<FakeRoomRpc>;
	/** The current room client's verbs. */
	readonly rpc: FakeRoomRpc;
	meshes: Array<FakeMesh>;
	contexts: Array<ReturnType<typeof create_fake_audio_context>>;
	timers: FakeTimers;
	socket: CordCallSocket;
	reopened: { count: number };
	added: Array<string>;
	removed: Array<string>;
	hear: ReturnType<typeof create_fake_mic>['hear'];
	fake_camera: ReturnType<typeof create_fake_camera>;
	fake_screen: ReturnType<typeof create_fake_screen>;
}

export const create_call_state = (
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
): FakedCallState => {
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
		create_room_rpc: (_socket: WsRequestSocket) => {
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
export const join_porch = async (h: FakedCallState): Promise<void> => {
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
