/**
 * The call state: the line this tab is on, and the watches that show who's on
 * the lines in view. One `CordCallState` lives in the root layout's context,
 * beside the cord list, so a call survives navigation, and the root layout
 * resets it on the same account change that resets the rest.
 *
 * It holds one fuz_app `RoomClient` over the account's socket
 * (`create_room_rpc`), replaced on each reset, and one fuz_ui `RemoteAudio`,
 * which plays every peer of a call through one `AudioContext`. The room
 * notifications reach the room client through `create_cord_room_handlers`,
 * which the root layout passes to `create_cord_rpc`.
 *
 * **Joining** (`join`) is one click, and it turns nothing on: it unlocks the
 * call's audio inside that click (a phone plays a peer who arrives later only
 * through a context the click resumed), wants a seat with the mic off in the
 * member state, and makes the call's `RtcMesh` there, never in an effect, so
 * a member coming or going can't remake it. Joining another line leaves the
 * one you're on first.
 *
 * **ICE servers** come from the server: each join answers them in its
 * `extra` (`{ice_servers}`, a TURN credential minted for the seat), which
 * the mesh reads on each seat (`ui/cord_line_wire.ts`, with the member
 * state's encoding), so a rejoin uses fresh credentials. An answer it
 * can't read is the mesh's `error`, and the call connects no one;
 * `connect_failed` says so in the call's controls, and the mesh's own
 * detail goes to the log.
 *
 * **The mic and the camera** are each one fuz_ui `LocalMedia`, off until
 * `toggle_mic` or `toggle_camera`, released when turned off or when the call
 * ends. The mic's level probe runs on the call's context. `sync`, which an
 * effect the state owns calls whenever what it reads changes, sends each
 * one's track to every peer in its slot (`CORD_LINE_SLOTS`), keeps the member
 * state saying whether the mic is live (heard, not just starting) and whether
 * the camera is (`camera_live`), plays each peer's mic through `RemoteAudio`,
 * and reopens a socket closed as superseded while a call is wanted
 * (`ui/cord_socket.svelte.ts` tells why only then). On the server the effect
 * is a no-op, and tests call `sync` themselves. A peer's camera is theirs to
 * show: the line's page reads it from the mesh.
 *
 * **Video is budgeted**, since every camera goes to every peer: the camera
 * sends at a size that shrinks as the line fills (`cord_line_camera_size`,
 * applied to the live track as the seat count changes), and a camera can't
 * turn on while `CORD_LINE_VIDEO_MAX` others are on (`camera_capped`). Both
 * are this client's own choices: media goes browser to browser, so nothing
 * on the server holds them.
 *
 * **How a call ends.** Leaving ends it here at once. A seat lost to a
 * dropped connection isn't an end: the room client rejoins it on the next
 * connection, naming the seat it held, and the mesh connects afresh. A seat
 * the server ends, moved to a newer join of the same member (another tab or
 * device), evicted (the member left the cord, or was removed or banned), or
 * closed (the line was deleted), ends the call and records why in `ended`,
 * as does a join or rejoin the server refuses; nothing rejoins then.
 *
 * **Watches** are counted: the rail and a line's page may watch the same
 * line, and the watch goes once the last one lets go, after
 * `CORD_LINE_WATCH_LINGER`, so moving between pages doesn't re-watch every
 * line in view. A watch draws on the account's shared rate budget, and the
 * room client takes every watch again after a reconnect, so the rail
 * watches only the lines it shows.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type { JsonrpcErrorObject } from '@fuzdev/fuz_app/http/jsonrpc.ts';
import {
	create_room_rpc,
	RoomClient,
	type RoomRpc,
	type RoomRpcSocket,
	type RoomState
} from '@fuzdev/fuz_app/actions/room_client.svelte.ts';
import type { MemberId, RoomMember } from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import type { RtcMeshRoom } from '@fuzdev/fuz_app/rtc/rtc_mesh.svelte.ts';
import { create_rtc_peer_deps } from '@fuzdev/fuz_app/rtc/rtc_peer.svelte.ts';
import { RemoteAudio } from '@fuzdev/fuz_ui/remote_audio.svelte.ts';
import { create_local_media_deps, LocalMedia } from '@fuzdev/fuz_ui/local_media.svelte.ts';
import {
	create_stream_level_probe,
	type AudioLevelProbe
} from '@fuzdev/fuz_ui/audio_level.svelte.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import type { FrontendActionHandlers } from '../frontend_action_types.ts';
import { CORD_LINE_MEMBER_MAX } from '../cord_action_specs.ts';
import {
	CORD_LINE_MEMBER_STATE_OFF,
	create_cord_call_mesh,
	encode_cord_line_member_state,
	parse_cord_line_member_state
} from './cord_line_wire.ts';

/**
 * How long a watch nobody holds any more stays up, in ms, so a page that
 * lets go of a line and another that takes it again (a navigation) don't
 * re-watch it.
 */
export const CORD_LINE_WATCH_LINGER = 30_000;

/**
 * The most cameras a line shows at once: while this many others are on, a
 * camera that's off stays off (`CordCallState.camera_capped`). Every camera
 * goes to every peer, so each one adds an upload to every member's link and a
 * decode to every member's device. Advisory: each client counts for itself.
 */
export const CORD_LINE_VIDEO_MAX = 5;

/** The size a camera sends at, in pixels; the camera picks its nearest mode. */
export interface CordLineCameraSize {
	width: number;
	height: number;
}

/**
 * The size a camera sends at on a line with `seated` members, the sender
 * included: 720p for up to three, 540p for four or five, and 360p from six,
 * so a fuller line asks less of every member's upload.
 *
 * @param seated - the members on the line, the sender included
 */
export const cord_line_camera_size = (seated: number): CordLineCameraSize =>
	seated <= 3
		? { width: 1280, height: 720 }
		: seated <= 5
			? { width: 960, height: 540 }
			: { width: 640, height: 360 };

/** A camera size as track constraints: ideals, so a camera without the mode still starts. */
export const to_cord_line_camera_constraints = (
	size: CordLineCameraSize
): MediaTrackConstraints => ({
	width: { ideal: size.width },
	height: { ideal: size.height }
});

/** A line, with the names the call bar shows until the loaded lists know better. */
export interface CordLine {
	cord_id: Uuid;
	space_id: Uuid;
	cord_name: string;
	space_name: string;
}

/** Why the server ended this tab's call, or refused it. */
export interface CordCallEnded {
	line: CordLine;
	/**
	 * `moved` (the member joined a line from another tab or device), `evicted`
	 * (they left the cord, or were removed or banned), `room_closed` (the line
	 * was deleted), or `refused` (the join or a rejoin was refused, `error`
	 * says why).
	 */
	reason: 'moved' | 'evicted' | 'room_closed' | 'refused';
	/** The line a `moved` seat went to, `null` when the server didn't say. */
	moved_to: string | null;
	/** The refusal, for `refused`. */
	error: JsonrpcErrorObject | null;
}

/** What a call needs of its mesh: `RtcMesh`'s surface. */
export interface CordCallMesh {
	readonly peers: ReadonlyMap<
		MemberId,
		{
			readonly connection_state: RTCPeerConnectionState;
			readonly remote_tracks: Readonly<Record<string, MediaStreamTrack | null>>;
		}
	>;
	readonly error: string | null;
	set_track: (slot: string, track: MediaStreamTrack | null) => Promise<void>;
	close: () => void;
}

/**
 * Where this tab's call stands, as the rail and the line's page say it: the
 * seat first (`joining`, `reconnecting` while a dropped connection rejoins),
 * then, once seated, the mic (`mic_off`, `mic_starting` until its first sound,
 * `mic_live`).
 */
export type CordCallPhase = 'joining' | 'reconnecting' | 'mic_off' | 'mic_starting' | 'mic_live';

/** A camera the line's page shows. */
export interface CordCameraTile {
	member: RoomMember;
	track: MediaStreamTrack;
	/** Whether it's this tab's own camera. */
	self: boolean;
}

/** The line this tab is on. */
export interface CordCall {
	readonly line: CordLine;
	readonly room: RoomState;
	readonly mesh: CordCallMesh;
}

/** What the call state needs of the socket: `CordSocket`'s surface. */
export interface CordCallSocket extends RoomRpcSocket {
	/** Whether the server closed the socket to admit a newer one on the account (4004). */
	readonly superseded: boolean;
	/** Reopen a superseded socket. */
	reopen: () => void;
}

/** The timers a watch lingers on. */
export interface CordCallTimers {
	set_timeout: (callback: () => void, ms: number) => unknown;
	clear_timeout: (handle: unknown) => void;
}

export interface CordCallStateOptions {
	socket: CordCallSocket;
	/** Builds the room verbs over the socket; defaults to `create_room_rpc`. */
	create_room_rpc?: (socket: RoomRpcSocket) => RoomRpc;
	/** Builds a call's mesh; defaults to `create_cord_call_mesh`, on the browser's own WebRTC. */
	create_mesh?: (room: RtcMeshRoom) => CordCallMesh;
	/** Defaults to one over the browser's Web Audio. */
	remote_audio?: RemoteAudio;
	/** Builds the mic; defaults to a `LocalMedia` probing on the call's context. */
	create_mic?: (get_context: () => AudioContext | null) => LocalMedia;
	/**
	 * Builds the camera; defaults to a `LocalMedia` asking for
	 * `track_constraints`, which size it for the line at each start.
	 */
	create_camera?: (track_constraints: () => MediaTrackConstraints) => LocalMedia;
	/** Wraps a remote track for `RemoteAudio`; defaults to `new MediaStream([track])`. */
	create_stream?: (track: MediaStreamTrack) => MediaStream;
	/** Defaults to the global timers. */
	timers?: CordCallTimers;
	/** Where the room client's and the mesh's diagnostics go; `null` or omitted, nowhere. */
	log?: Logger | null;
}

/** A counted watch, and its linger once nobody holds it. */
interface CordLineWatch {
	count: number;
	linger: unknown;
}

/** What a call has sent and played, which `sync` compares against. */
interface CordCallSynced {
	mic_track: MediaStreamTrack | null;
	camera_track: MediaStreamTrack | null;
	/** The member state last sent, the join's at first. */
	state: string;
	/** The camera track last sized, and the height it was asked for. */
	camera_sized: { track: MediaStreamTrack; height: number } | null;
	/** Each peer's mic track playing through `RemoteAudio`, by member id. */
	playing: Map<MemberId, MediaStreamTrack>;
}

const default_timers: CordCallTimers = {
	set_timeout: (callback, ms) => setTimeout(callback, ms),
	clear_timeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

/**
 * The mic's probe for its first sound: on the call's context while it runs,
 * else on one of the probe's own. A suspended context (an iOS interruption,
 * a page backgrounded) reads silence, which would hold the mic at starting
 * and its member state at off while the peers already hear it.
 *
 * @param get_context - the call's context, read at each mic start
 * @param create_own_probe - a probe on a context of its own
 */
export const create_cord_mic_level_probe =
	(
		get_context: () => AudioContext | null,
		create_own_probe: (stream: MediaStream) => AudioLevelProbe
	) =>
	(stream: MediaStream): AudioLevelProbe => {
		const context = get_context();
		return context?.state === 'running'
			? create_stream_level_probe(context, stream)
			: create_own_probe(stream);
	};

/** A mic probing for its first sound on the call's context, else on one of its own. */
const create_default_mic = (get_context: () => AudioContext | null): LocalMedia => {
	const deps = create_local_media_deps();
	const create_own_probe = deps.create_level_probe;
	return new LocalMedia({
		kind: 'mic',
		deps: {
			...deps,
			create_level_probe: create_own_probe
				? create_cord_mic_level_probe(get_context, create_own_probe)
				: null
		}
	});
};

/** A camera asking for `track_constraints` at each start. */
const create_default_camera = (track_constraints: () => MediaTrackConstraints): LocalMedia =>
	new LocalMedia({ kind: 'camera', track_constraints });

/** The line this tab is on, the lines it watches, and the call's media. See the module doc. */
export class CordCallState {
	/** The room client; a fresh one after each `reset`. */
	rooms: RoomClient;
	/** The call's remote audio, one for the page's life. */
	readonly remote_audio: RemoteAudio;
	/** The mic, off unless a call has it on. */
	readonly mic: LocalMedia;
	/** The camera, off unless a call has it on. */
	readonly camera: LocalMedia;
	/** The line this tab is on, or `null`. */
	call: CordCall | null = $state.raw(null);
	/** Why the last call ended, when the server ended or refused it; cleared by the next `join` and by `dismiss_ended`. */
	ended: CordCallEnded | null = $state.raw(null);

	readonly #socket: CordCallSocket;
	readonly #create_room_rpc: (socket: RoomRpcSocket) => RoomRpc;
	readonly #create_mesh: (room: RtcMeshRoom) => CordCallMesh;
	readonly #create_stream: (track: MediaStreamTrack) => MediaStream;
	readonly #timers: CordCallTimers;
	readonly #log: Logger | null;
	/** The height the camera's last start asked for, so its new track isn't asked again. */
	#camera_start_height: number | null = null;

	readonly #watches: Map<string, CordLineWatch> = new Map();
	/** What `sync` last did for the call it was for. */
	#synced: { call: CordCall; state: CordCallSynced } | null = null;
	#remove_room_listener: (() => void) | null = null;

	constructor(options: CordCallStateOptions) {
		this.#socket = options.socket;
		this.#create_room_rpc = options.create_room_rpc ?? create_room_rpc;
		this.#create_mesh =
			options.create_mesh ??
			((room) => create_cord_call_mesh(room, create_rtc_peer_deps(this.#log)));
		this.#create_stream = options.create_stream ?? ((track) => new MediaStream([track]));
		this.#timers = options.timers ?? default_timers;
		this.#log = options.log ?? null;
		this.remote_audio = options.remote_audio ?? new RemoteAudio();
		this.mic = (options.create_mic ?? create_default_mic)(() => this.remote_audio.context);
		this.camera = (options.create_camera ?? create_default_camera)(() => {
			const size = cord_line_camera_size(untrack(() => this.call?.room.members.length) || 1);
			this.#camera_start_height = size.height;
			return to_cord_line_camera_constraints(size);
		});
		this.rooms = $state.raw(this.#new_rooms());
		// keeps the call's media and member state in step; on the server the
		// compiler makes this a no-op, and the root layout's state lives as long
		// as the page, so nothing ends it
		$effect.root(() => {
			$effect(() => this.sync());
		});
	}

	/**
	 * Whether this tab's call can't connect: its mesh has an error (the ICE
	 * servers the join answered couldn't be read, or a peer couldn't be made).
	 * The detail is the mesh's, logged; the controls show cord's words.
	 */
	get connect_failed(): boolean {
		return this.call !== null && this.call.mesh.error !== null;
	}

	/**
	 * Where this tab's call stands, `null` with no call. A getter, since the
	 * room's `seat_status` is one.
	 */
	get phase(): CordCallPhase | null {
		const { call } = this;
		if (!call) return null;
		switch (call.room.seat_status) {
			case 'joined':
				return this.mic.status === 'live'
					? 'mic_live'
					: this.mic.status === 'starting'
						? 'mic_starting'
						: 'mic_off';
			case 'rejoining':
				return 'reconnecting';
			default:
				return 'joining';
		}
	}

	/**
	 * Whether this tab's camera is on as its peers see it: on a call, its
	 * track live and not muted at its source (a phone mutes the camera while
	 * the page is in the background). The member state says the same.
	 */
	get camera_live(): boolean {
		return this.call !== null && this.camera.status === 'live' && !this.camera.track_muted;
	}

	/**
	 * How many others on this tab's call have their camera on, as their member
	 * state says; `0` with no call.
	 */
	get cameras_on(): number {
		const { call } = this;
		if (!call) return 0;
		const own = call.room.seat?.member_id;
		let count = 0;
		for (const member of call.room.members) {
			if (member.member_id !== own && parse_cord_line_member_state(member.state).camera) count++;
		}
		return count;
	}

	/**
	 * The cameras to show on this tab's call: each other member's whose state
	 * says it's on, once its track has arrived and the connection to them is
	 * up (one that never connects would otherwise wait on its first frame for
	 * good), and this tab's own while `camera_live`; in the room's order.
	 * Empty with no seat.
	 */
	get camera_tiles(): Array<CordCameraTile> {
		const { call } = this;
		const seat = call?.room.seat;
		if (!call || !seat) return [];
		const tiles: Array<CordCameraTile> = [];
		for (const member of call.room.members) {
			if (member.member_id === seat.member_id) {
				const { track } = this.camera;
				if (this.camera_live && track) tiles.push({ member, track, self: true });
			} else if (parse_cord_line_member_state(member.state).camera) {
				const peer = call.mesh.peers.get(member.member_id);
				const track = peer?.remote_tracks.camera;
				if (track && peer.connection_state === 'connected') {
					tiles.push({ member, track, self: false });
				}
			}
		}
		return tiles;
	}

	/**
	 * Whether this tab's camera, off, stays off because `CORD_LINE_VIDEO_MAX`
	 * others are on; a camera already on keeps going.
	 */
	get camera_capped(): boolean {
		return this.camera.status === 'off' && this.cameras_on >= CORD_LINE_VIDEO_MAX;
	}

	/**
	 * `space_id`'s room, while a watch or this tab's seat has made it. Makes
	 * no room, so a template may call it before the watch does.
	 */
	line_room(space_id: Uuid): RoomState | undefined {
		return this.rooms.rooms.get(space_id);
	}

	/** Whether this tab is on `space_id`'s line, or joining it. */
	is_on(space_id: Uuid): boolean {
		return this.call?.line.space_id === space_id;
	}

	/**
	 * The members on `space_id`'s line, as a watch or this tab's seat sees
	 * them, or `null` while neither is live. Makes no room, so a template may
	 * call it before the watch does.
	 */
	occupancy(space_id: Uuid): ReadonlyArray<RoomMember> | null {
		const room = this.line_room(space_id);
		return room && (room.watching || room.seat) ? room.members : null;
	}

	/**
	 * Whether `space_id`'s line seats as many as it can and this tab isn't on
	 * it, as its watch sees it, so the page can say so before a join the
	 * server would refuse (`room_full` still covers a race). The viewer's own
	 * seat from another tab or device doesn't count: joining here moves it.
	 *
	 * @param space_id - the line
	 * @param self_actor_id - the viewer's actor, whose seats don't count
	 */
	is_full(space_id: Uuid, self_actor_id: Uuid | null): boolean {
		if (this.is_on(space_id)) return false;
		const members = this.occupancy(space_id) ?? [];
		const others = members.filter((m) => m.actor_id !== self_actor_id).length;
		return others >= CORD_LINE_MEMBER_MAX;
	}

	/**
	 * Join `line`. Call it synchronously from the Join click: it unlocks the
	 * call's audio in that gesture. Leaves another line first; joining the one
	 * you're on does nothing. The mic stays off.
	 */
	join(line: CordLine): void {
		// before anything else, so it's still inside the click
		void this.remote_audio.unlock();
		untrack(() => {
			const current = this.call;
			if (current?.line.space_id === line.space_id) return;
			if (current) this.#leave_call(current);
			this.ended = null;
			const room = this.rooms.room(line.space_id);
			const call: CordCall = { line, room, mesh: this.#create_mesh(room) };
			this.call = call;
			// a seat the server ends, and how
			this.#remove_room_listener = room.add_listener({
				unseated: () => this.#check_ended(call)
			});
			void room
				.join({ state: encode_cord_line_member_state(CORD_LINE_MEMBER_STATE_OFF) })
				.then(() => this.#check_ended(call));
		});
	}

	/** Leave the line this tab is on, releasing the mic and the camera. */
	leave(): void {
		untrack(() => {
			const call = this.call;
			if (call) this.#leave_call(call);
		});
	}

	/** Turn the mic on or off. Call it from a click: the browser asks for the mic then. */
	toggle_mic(): void {
		untrack(() => {
			if (!this.call) return;
			// a click, so it may also resume the call's sound where the browser paused it
			void this.remote_audio.resume();
			void this.mic.toggle();
		});
	}

	/**
	 * Turn the camera on or off. Call it from a click: the browser asks for the
	 * camera then. Turns it on only on a call and while `camera_capped` is false.
	 */
	toggle_camera(): void {
		untrack(() => {
			if (!this.call) return;
			if (this.camera_capped) return;
			void this.remote_audio.resume();
			void this.camera.toggle();
		});
	}

	/** Forget why the last call ended. */
	dismiss_ended(): void {
		this.ended = null;
	}

	/**
	 * Watch `space_id`'s line, counted with its other holders. A watch the
	 * server refused or ended is asked for again when a holder takes it.
	 *
	 * @returns the release, which lets the watch go once nobody else holds it,
	 * after `CORD_LINE_WATCH_LINGER`; safe to call twice, and after a `reset`
	 */
	watch(space_id: Uuid): () => void {
		return untrack(() => {
			let entry = this.#watches.get(space_id);
			if (entry) {
				if (entry.linger !== null) {
					this.#timers.clear_timeout(entry.linger);
					entry.linger = null;
				}
				// a watch the server refused or ended is taken again by a new holder
				const room = this.rooms.room(space_id);
				if (!room.want_watch && !room.watching) void room.watch();
			} else {
				entry = { count: 0, linger: null };
				this.#watches.set(space_id, entry);
				void this.rooms.room(space_id).watch();
			}
			entry.count++;
			const held = entry;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				untrack(() => this.#release_watch(space_id, held));
			};
		});
	}

	/**
	 * The lines watched now, lingering ones included. No view reads it: it's
	 * the counted watches as this state holds them, apart from the room
	 * client's, for the tests to check a linger and a reset against.
	 */
	get watched(): Array<string> {
		return [...this.#watches.keys()];
	}

	/**
	 * Forget everything, as when the account changes: the call ends (its
	 * leave goes out only if the same socket is still open), the watches go,
	 * the room client is replaced, and the audio context closes. Reads
	 * nothing trackably.
	 */
	reset(): void {
		untrack(() => {
			const call = this.call;
			if (call) this.#leave_call(call);
			this.ended = null;
			for (const entry of this.#watches.values()) {
				if (entry.linger !== null) this.#timers.clear_timeout(entry.linger);
			}
			this.#watches.clear();
			void this.rooms.dispose();
			this.rooms = this.#new_rooms();
			if (this.remote_audio.context) this.remote_audio.close();
			else this.remote_audio.clear();
		});
	}

	/**
	 * Keep the call in step with what it reads: the mic's and the camera's
	 * tracks to every peer, the camera sized for the seat count, the member
	 * state saying whether each is live, each peer's mic playing, a superseded
	 * socket reopened while a call is wanted, and a call the server ended or
	 * refused while rejoining ended here. The state's own effect calls it;
	 * tests call it directly.
	 */
	sync(): void {
		const call = this.call;
		if (!call) return;
		if (!call.room.want_seat) {
			untrack(() => this.#check_ended(call));
			return;
		}
		if (this.#socket.superseded) this.#socket.reopen();
		const mic_track = this.mic.track;
		const camera_track = this.camera.track;
		const state = encode_cord_line_member_state({
			mic: this.mic.status === 'live',
			camera: this.camera_live
		});
		// only a seat knows who's on: before one, the camera keeps its size
		const seated = call.room.seat ? call.room.members.length : null;
		const tracks: Array<[MemberId, MediaStreamTrack]> = [];
		for (const [member_id, peer] of call.mesh.peers) {
			const track = peer.remote_tracks.mic;
			if (track) tracks.push([member_id, track]);
		}
		untrack(() => this.#apply_sync(call, mic_track, camera_track, state, seated, tracks));
	}

	#apply_sync(
		call: CordCall,
		mic_track: MediaStreamTrack | null,
		camera_track: MediaStreamTrack | null,
		state: string,
		seated: number | null,
		tracks: Array<[MemberId, MediaStreamTrack]>
	): void {
		if (this.#synced?.call !== call) {
			this.#synced = {
				call,
				state: {
					mic_track: null,
					camera_track: null,
					// the join sent everything off, so a first read of off has nothing to send
					state: encode_cord_line_member_state(CORD_LINE_MEMBER_STATE_OFF),
					camera_sized: null,
					playing: new Map()
				}
			};
		}
		const synced = this.#synced.state;
		if (synced.mic_track !== mic_track) {
			synced.mic_track = mic_track;
			void call.mesh.set_track('mic', mic_track);
		}
		if (synced.camera_track !== camera_track) {
			synced.camera_track = camera_track;
			void call.mesh.set_track('camera', camera_track);
		}
		if (camera_track && seated !== null) this.#size_camera(synced, camera_track, seated);
		if (synced.state !== state) {
			synced.state = state;
			void call.room.set_state(state);
		}
		const seen: Set<MemberId> = new Set();
		for (const [member_id, track] of tracks) {
			seen.add(member_id);
			if (synced.playing.get(member_id) === track) continue;
			synced.playing.set(member_id, track);
			this.remote_audio.add(member_id, this.#create_stream(track));
		}
		for (const member_id of [...synced.playing.keys()]) {
			if (seen.has(member_id)) continue;
			synced.playing.delete(member_id);
			this.remote_audio.remove(member_id);
		}
	}

	/**
	 * Ask `track` for the size `seated` members call for, unless it was last
	 * asked for that. A camera that can't change size keeps sending as it is.
	 */
	#size_camera(synced: CordCallSynced, track: MediaStreamTrack, seated: number): void {
		const size = cord_line_camera_size(seated);
		// a new track opened at the size its start asked for
		if (synced.camera_sized?.track !== track && this.#camera_start_height !== null) {
			synced.camera_sized = { track, height: this.#camera_start_height };
		}
		if (synced.camera_sized?.track === track && synced.camera_sized.height === size.height) return;
		synced.camera_sized = { track, height: size.height };
		track.applyConstraints(to_cord_line_camera_constraints(size)).catch((error: unknown) => {
			this.#log?.warn('[cord_call] the camera could not change its size:', error);
		});
	}

	#new_rooms(): RoomClient {
		return new RoomClient(this.#create_room_rpc(this.#socket), { log: this.#log });
	}

	#release_watch(space_id: string, entry: CordLineWatch): void {
		if (this.#watches.get(space_id) !== entry) return; // reset since
		entry.count--;
		if (entry.count > 0) return;
		entry.linger = this.#timers.set_timeout(() => {
			if (this.#watches.get(space_id) !== entry || entry.count > 0) return;
			this.#watches.delete(space_id);
			void this.rooms.room(space_id).unwatch();
		}, CORD_LINE_WATCH_LINGER);
	}

	/** End `call` here when the server ended its seat or refused it. */
	#check_ended(call: CordCall): void {
		if (this.call !== call || call.room.want_seat) return;
		const { room } = call;
		const ended: CordCallEnded = room.ended
			? {
					line: call.line,
					reason: room.ended.reason,
					moved_to: room.ended.moved_to,
					error: null
				}
			: { line: call.line, reason: 'refused', moved_to: null, error: room.error };
		this.#end_call(call);
		this.ended = ended;
	}

	#leave_call(call: CordCall): void {
		this.#end_call(call);
		void call.room.leave();
	}

	/** Let go of `call`'s media and forget it; the seat is the caller's to settle. */
	#end_call(call: CordCall): void {
		this.call = null;
		this.#remove_room_listener?.();
		this.#remove_room_listener = null;
		call.mesh.close();
		this.mic.stop();
		this.camera.stop();
		if (this.#synced?.call === call) this.#synced = null;
		this.remote_audio.clear();
	}
}

/**
 * The room notifications' `receive` handlers, for `create_cord_rpc`: each
 * hands its params to `receive`, the call state's current room client.
 */
export const create_cord_room_handlers = (
	receive: (method: string, params: unknown) => void
): FrontendActionHandlers => ({
	room_member_joined: { receive: ({ data }) => receive('room_member_joined', data.input) },
	room_member_left: { receive: ({ data }) => receive('room_member_left', data.input) },
	room_member_state: { receive: ({ data }) => receive('room_member_state', data.input) },
	room_message: { receive: ({ data }) => receive('room_message', data.input) },
	room_seat_lost: { receive: ({ data }) => receive('room_seat_lost', data.input) },
	room_watch_ended: { receive: ({ data }) => receive('room_watch_ended', data.input) }
});

/** Svelte context for the one `CordCallState`, which the root layout provides. */
export const cord_call_state_context = create_context<CordCallState>();
