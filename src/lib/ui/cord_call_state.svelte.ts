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
 * **The mic, the camera, and the screen** are each one fuz_ui `LocalMedia`,
 * off until `toggle_mic`, `toggle_camera`, or `toggle_screen`, released when
 * turned off or when the call ends; the browser's own "stop sharing" turns the
 * screen off the same way. The mic's level probe runs on the call's context.
 * `sync`, which an effect the state owns calls whenever what it reads
 * changes, sends each one's track to every peer in its slot
 * (`CORD_LINE_SLOTS`; the screen's sound, when it has any, in
 * `screen_audio`), keeps the member state saying whether the mic is live
 * (heard, not just starting), whether the camera is (`camera_live`), and
 * whether the screen is (`screen_live`), plays each peer's mic through
 * `RemoteAudio`, and each sharing peer's screen sound beside it under its own
 * id (`to_cord_screen_audio_id`), and reopens a socket closed as superseded
 * while a call is wanted (`ui/cord_socket.svelte.ts` tells why only then). On
 * the server the effect is a no-op, and tests call `sync` themselves. A
 * peer's camera and screen are theirs to show: the line's page reads them
 * from the mesh (`camera_tiles`, `screen_shares`).
 *
 * **The stage** shows one peer's screen at a time: the newest share, as this
 * tab saw each one start (`sync` keeps the order), unless this tab pinned
 * another (`pin_screen`), until that one ends. Your own screen isn't on it.
 *
 * **Video is budgeted**, since every camera and screen goes to every peer:
 * the camera sends at a size that shrinks as the line fills
 * (`cord_line_camera_size`, applied to the live track as the seat count
 * changes), the screen at a low frame rate (`CORD_LINE_SCREEN_OPTIONS`), and
 * a camera or screen that's off can't turn on while `CORD_LINE_VIDEO_MAX`
 * are on, yours included (`video_capped`). These are this client's own
 * choices: media goes browser to browser, so nothing on the server holds
 * them.
 *
 * **How a call ends.** Leaving ends it here at once. A seat lost to a
 * dropped connection isn't an end: the room client rejoins it on the next
 * connection, naming the seat it held, and the mesh connects afresh. A seat
 * the server ends, moved to a newer join of the same member (another tab or
 * device), removed (the member left the cord, or was removed or banned),
 * its access ended (the line was closed to them, while they stay in the
 * cord), or closed (the line was deleted), ends the call and records why in
 * `ended`, as does a join the server refuses, or a rejoin it won't take back
 * (the room client's `rejoin_refused`); nothing rejoins then. The room
 * client says when a seat is a rejoin (`seated`'s `rejoined`), which marks
 * the gap in the call's text.
 *
 * **Text** on a line goes to whoever's seated on it now, relayed by the
 * server, which keeps none of it, through the room's `room_send` beside the
 * mesh's signals (the envelopes tell them apart, `ui/cord_line_wire.ts`).
 * It lives in `texts`, for the call it came in: a message you send shows at
 * once as `pending` and settles as `sent` or `failed` (with words); one that
 * arrives is kept with its sender's actor, read from the room's members as it
 * lands, so a sender who leaves keeps their name. A rejoin keeps the call's
 * texts and adds a marker, since anything said while the seat was gone
 * never reached this tab; the last `CORD_LINE_TEXT_KEPT` are kept, and the
 * call's end clears them. `send_text` sends only while seated. `unread`
 * counts the messages that arrived while no view held `view_texts`, as the
 * line's page does while it shows the call; the call bar shows it.
 *
 * **Reactions** to a text ride `room_send` too, as on/off deltas each reactor
 * sends for their own (`ui/cord_line_wire.ts` has the envelope): one applies
 * to the held text whose key and sender's actor it names, its reactor the
 * room message's sender as the room's members say on arrival, and one for a
 * text not held is dropped. A text arriving with a key its sender already
 * used on a text held here takes none (its key is `null`), so a reaction
 * can't land on either, splitting views. A text's `reactions` stay across a
 * rejoin, a reactor leaving keeps theirs, and the call's end clears them with
 * the texts; they never count toward `unread`. `react` sends your own while
 * seated (`can_react`), showing it at once: the server never echoes a
 * payload to its sender, so nothing counts it twice. One that's refused or
 * lost with the connection is taken back, once nothing else of yours for
 * that text and emoji is on its way, to what the line last heard from you,
 * and the text says so (`reaction_error`), until its reactions next change.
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
import type {
	MemberId,
	RoomMember,
	RoomMessageParams,
	RoomSeatLostReason
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';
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
import {
	CORD_CHAT_REACTION_EMOJIS,
	CORD_LINE_MEMBER_MAX,
	type CordChatReactionEmoji
} from '../cord_action_specs.ts';
import { cord_text_is_blank, cord_text_length, cord_text_trim } from '../cord_text.ts';
import type { CordTextSent, CordTextSettled } from './cord_text_draft.svelte.ts';
import {
	CORD_LINE_MEMBER_STATE_OFF,
	CORD_LINE_TEXT_KEPT,
	CORD_LINE_TEXT_MAX,
	create_cord_call_mesh,
	decode_cord_line_reaction,
	decode_cord_line_text,
	encode_cord_line_member_state,
	encode_cord_line_reaction,
	encode_cord_line_text,
	parse_cord_line_member_state,
	type CordLineReactionDelta
} from './cord_line_wire.ts';
import {
	CORD_LINE_TEXT_EMPTY_MESSAGE,
	CORD_LINE_TEXT_NOT_SEATED_MESSAGE,
	CORD_LINE_TEXT_TOO_LONG_MESSAGE,
	to_cord_line_reaction_failure,
	to_cord_line_text_failure
} from './cord_errors.ts';

/**
 * How long a watch nobody holds any more stays up, in ms, so a page that
 * lets go of a line and another that takes it again (a navigation) don't
 * re-watch it.
 */
export const CORD_LINE_WATCH_LINGER = 30_000;

/**
 * The most videos a line shows at once, each camera and each shared screen
 * counting as one: while this many are on, yours included, a camera or screen
 * that's off stays off (`CordCallState.video_capped`). Every video goes to
 * every peer, so each one adds an upload to every member's link and a decode
 * to every member's device. Advisory: each client counts for itself.
 */
export const CORD_LINE_VIDEO_MAX = 5;

/**
 * The frame rate a shared screen sends at, at most: text and slides read as
 * well at a few frames a second, for a fraction of a camera's upload.
 */
export const CORD_LINE_SCREEN_FRAME_RATE = 5;

/**
 * `DisplayMediaStreamOptions` with Chromium's `selfBrowserSurface` and
 * `systemAudio`, which the DOM types don't have yet.
 */
export interface CordDisplayMediaOptions extends DisplayMediaStreamOptions {
	/** `exclude` keeps this tab out of the picker, so nobody shares the call into itself. */
	selfBrowserSurface?: 'include' | 'exclude';
	/**
	 * `exclude` keeps the system's sound out of a share, since it would carry
	 * the call's own sound back to its peers.
	 */
	systemAudio?: 'include' | 'exclude';
}

/**
 * What a screen share asks the browser for: video at
 * `CORD_LINE_SCREEN_FRAME_RATE`, a tab's sound where the browser offers it
 * (Chromium does), never the system's, and never this tab.
 */
export const CORD_LINE_SCREEN_OPTIONS: Readonly<CordDisplayMediaOptions> = Object.freeze({
	video: { frameRate: { ideal: CORD_LINE_SCREEN_FRAME_RATE, max: CORD_LINE_SCREEN_FRAME_RATE } },
	audio: true,
	selfBrowserSurface: 'exclude',
	systemAudio: 'exclude'
});

/**
 * The `RemoteAudio` id a peer's screen sound plays under, beside their mic's
 * (their member id), so each has its own volume and the speaking dot hears
 * only the mic.
 */
export const to_cord_screen_audio_id = (member_id: MemberId): string => `${member_id}/screen`;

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
	 * `moved` (the member joined a line from another tab or device), `removed`
	 * (they left the cord, or were removed or banned), `access_ended` (they're
	 * still in the cord, but the line was closed to them), `room_closed` (the
	 * line was deleted), or `refused` (the join or a rejoin was refused,
	 * `error` says why). None is rejoined.
	 */
	reason: RoomSeatLostReason | 'refused';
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

/** A peer's shared screen the line's page can show. */
export interface CordScreenShare {
	member: RoomMember;
	track: MediaStreamTrack;
	/** When this tab saw the share start, as an order: a later share's is larger. */
	since: number;
}

/**
 * Where a message stands: this tab's own `pending` on its way, then `sent`
 * (relayed), `failed` (refused, so it never reached the line), or `unknown`
 * (the connection dropped before the server answered, so it may or may not
 * have). A received message is `sent`.
 */
export type CordLineMessageStatus = 'pending' | 'sent' | 'failed' | 'unknown';

/**
 * One emoji's reactions to a line's text: who reacted with it, at least one,
 * in the order they reacted. A text's reactions are in the palette's order
 * (`CORD_CHAT_REACTION_EMOJIS`), the shape a chat message's take.
 */
export interface CordLineReaction {
	emoji: CordChatReactionEmoji;
	actor_ids: ReadonlyArray<Uuid>;
}

/** A message on a line's call, sent or received. */
export interface CordLineMessage {
	kind: 'text';
	/** Unique for the page's life, so a view can key on it. */
	id: number;
	/**
	 * The id its sender picked for it, which reactions name; `null` for a
	 * received one without a key this client can read, which takes none.
	 */
	key: string | null;
	/**
	 * The sender's actor, as the room's members said when it arrived; `self`
	 * for this tab's own, and `null` for a sender the room didn't know.
	 */
	from: Uuid | 'self' | null;
	/** Trimmed, at most `CORD_LINE_TEXT_MAX` code points; plain text. */
	text: string;
	status: CordLineMessageStatus;
	/** The words for a `failed` or `unknown` send, else `null`. */
	error: string | null;
	/** Its reactions, in the palette's order; empty with none. */
	reactions: ReadonlyArray<CordLineReaction>;
	/** The words for your own reaction to it that didn't go through, else `null`. */
	reaction_error: string | null;
}

/** A marker in a call's text: the seat was lost and taken again, so anything said meanwhile isn't here. */
export interface CordLineRejoinMarker {
	kind: 'rejoined';
	id: number;
}

/** One entry in a call's text. */
export type CordLineTextEntry = CordLineMessage | CordLineRejoinMarker;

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
	/** Builds the screen; defaults to a `LocalMedia` asking for `display_options`. */
	create_screen?: (display_options: () => DisplayMediaStreamOptions) => LocalMedia;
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
	screen_track: MediaStreamTrack | null;
	screen_audio_track: MediaStreamTrack | null;
	/** The member state last sent, the join's at first. */
	state: string;
	/** The camera track last sized, and the height it was asked for. */
	camera_sized: { track: MediaStreamTrack; height: number } | null;
	/**
	 * Each track playing through `RemoteAudio`, by its id there: a peer's mic
	 * under their member id, their screen's sound under `to_cord_screen_audio_id`.
	 */
	playing: Map<string, MediaStreamTrack>;
}

/** What `sync` read, for `#apply_sync` to act on untracked. */
interface CordCallSyncRead {
	mic_track: MediaStreamTrack | null;
	camera_track: MediaStreamTrack | null;
	screen_track: MediaStreamTrack | null;
	screen_audio_track: MediaStreamTrack | null;
	state: string;
	/** The seat count, `null` before a seat. */
	seated: number | null;
	/** The remote tracks to play, by their `RemoteAudio` id. */
	playing: Array<[string, MediaStreamTrack]>;
	/** The other members sharing a screen, by their state, in the room's order. */
	sharing: Array<MemberId>;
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

/** A screen asking for `display_options` at each start. */
const create_default_screen = (display_options: () => DisplayMediaStreamOptions): LocalMedia =>
	new LocalMedia({ kind: 'screen', display_options });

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
	/** The screen, off unless a call shares it. */
	readonly screen: LocalMedia;
	/** The peer whose screen this tab pinned to the stage, until their share ends. */
	stage_pin: MemberId | null = $state.raw(null);
	/** The line this tab is on, or `null`. */
	call: CordCall | null = $state.raw(null);
	/** Why the last call ended, when the server ended or refused it; cleared by the next `join` and by `dismiss_ended`. */
	ended: CordCallEnded | null = $state.raw(null);
	/** The call's text, oldest first, at most `CORD_LINE_TEXT_KEPT`; empty with no call. */
	texts: ReadonlyArray<CordLineTextEntry> = $state.raw([]);
	/** The messages that arrived on the call while no view held `view_texts`. */
	unread = $state.raw(0);

	readonly #socket: CordCallSocket;
	readonly #create_room_rpc: (socket: RoomRpcSocket) => RoomRpc;
	readonly #create_mesh: (room: RtcMeshRoom) => CordCallMesh;
	readonly #create_stream: (track: MediaStreamTrack) => MediaStream;
	readonly #timers: CordCallTimers;
	readonly #log: Logger | null;
	/** The height the camera's last start asked for, so its new track isn't asked again. */
	#camera_start_height: number | null = null;
	/** When this tab saw each sharing peer's share start (`CordScreenShare.since`). */
	#screen_order: ReadonlyMap<MemberId, number> = $state.raw(new Map());
	#screens_seen = 0;

	readonly #watches: Map<string, CordLineWatch> = new Map();
	/** What `sync` last did for the call it was for. */
	#synced: { call: CordCall; state: CordCallSynced } | null = null;
	#remove_room_listener: (() => void) | null = null;
	/** The views holding `view_texts`. */
	#text_viewers = 0;
	#text_ids = 0;
	/**
	 * Your own reactions on their way, by text id and emoji
	 * (`to_reaction_send_key`): how many are, and how it stood before the first.
	 */
	readonly #reaction_sends: Map<string, CordLineReactionSends> = new Map();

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
		this.screen = (options.create_screen ?? create_default_screen)(() => ({
			...CORD_LINE_SCREEN_OPTIONS
		}));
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

	/** Whether this tab shares its screen as its peers see it: on a call, its track live. */
	get screen_live(): boolean {
		return this.call !== null && this.screen.status === 'live';
	}

	/** Whether this tab's shared screen carries sound, as a tab's can. */
	get screen_has_sound(): boolean {
		return this.screen_live && (this.screen.stream?.getAudioTracks().length ?? 0) > 0;
	}

	/**
	 * Whether this browser can share a screen at all; phones can't, and the
	 * share button hides there.
	 */
	get can_share_screen(): boolean {
		return this.screen.deps.get_display_media !== null;
	}

	/**
	 * How many videos are on this tab's call, each camera and each screen
	 * counting as one: the others' as their member state says, and this tab's
	 * own while on or starting; `0` with no call.
	 */
	get video_on(): number {
		const { call } = this;
		if (!call) return 0;
		const own = call.room.seat?.member_id;
		let count = (this.camera.status === 'off' ? 0 : 1) + (this.screen.status === 'off' ? 0 : 1);
		for (const member of call.room.members) {
			if (member.member_id === own) continue;
			const state = parse_cord_line_member_state(member.state);
			if (state.camera) count++;
			if (state.screen) count++;
		}
		return count;
	}

	/**
	 * Whether `CORD_LINE_VIDEO_MAX` videos are on, yours included, so this
	 * tab's camera or screen, if off, stays off; one already on keeps going.
	 */
	get video_capped(): boolean {
		return this.video_on >= CORD_LINE_VIDEO_MAX;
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
	 * The peers' screens to show on this tab's call, newest first: each other
	 * member's whose state says they share, once its track has arrived and the
	 * connection to them is up, as `camera_tiles` gates a camera. Empty with no
	 * seat; your own isn't here.
	 */
	get screen_shares(): Array<CordScreenShare> {
		const { call } = this;
		const seat = call?.room.seat;
		if (!call || !seat) return [];
		const order = this.#screen_order;
		const shares: Array<CordScreenShare> = [];
		for (const member of call.room.members) {
			if (member.member_id === seat.member_id) continue;
			if (!parse_cord_line_member_state(member.state).screen) continue;
			const peer = call.mesh.peers.get(member.member_id);
			const track = peer?.remote_tracks.screen;
			if (!track || peer.connection_state !== 'connected') continue;
			// a share `sync` hasn't ordered yet is the newest
			shares.push({ member, track, since: order.get(member.member_id) ?? Infinity });
		}
		return shares.sort((a, b) => b.since - a.since);
	}

	/** The screen the stage shows: the pinned one while it's shown, else the newest. */
	get stage_share(): CordScreenShare | null {
		const shares = this.screen_shares;
		const pin = this.stage_pin;
		const pinned = pin === null ? undefined : shares.find((s) => s.member.member_id === pin);
		return pinned ?? shares[0] ?? null;
	}

	/** Whether `send_text` can send now: on a call, and seated in it. */
	get can_send_text(): boolean {
		return this.call?.room.seat_status === 'joined';
	}

	/**
	 * The actor seated on the call for this tab, as the room's members name its
	 * seat, or `null` while not seated.
	 */
	get self_actor_id(): Uuid | null {
		const room = this.call?.room;
		const seat = room?.seat;
		if (!room || !seat) return null;
		return room.members.find((m) => m.member_id === seat.member_id)?.actor_id ?? null;
	}

	/**
	 * Whether `react` can react to `entry` now: seated, and it's a text that
	 * reached the line, with a key and a sender a reaction can name.
	 */
	can_react(entry: CordLineMessage): boolean {
		return (
			this.can_send_text &&
			this.self_actor_id !== null &&
			entry.status === 'sent' &&
			entry.key !== null &&
			entry.from !== null
		);
	}

	/**
	 * Send `text` to everyone on the line now. Trimmed first (`cord_text.ts`);
	 * a blank one (only white space and invisible characters), one over
	 * `CORD_LINE_TEXT_MAX`, and one sent while not seated are refused with
	 * words and nothing sent. A taken one shows in `texts` at once as
	 * `pending`, then settles as `sent`, or `failed` or `unknown` with words.
	 *
	 * @returns at once, whether it took the text, so a form clears its draft
	 * then, and how it will settle, so a form can give the draft back
	 */
	send_text(text: string): CordTextSent {
		return untrack((): CordTextSent => {
			const trimmed = cord_text_trim(text);
			if (cord_text_is_blank(trimmed)) {
				return { ok: false, message: CORD_LINE_TEXT_EMPTY_MESSAGE };
			}
			if (cord_text_length(trimmed) > CORD_LINE_TEXT_MAX) {
				return { ok: false, message: CORD_LINE_TEXT_TOO_LONG_MESSAGE };
			}
			const { call } = this;
			if (!call || call.room.seat_status !== 'joined') {
				return { ok: false, message: CORD_LINE_TEXT_NOT_SEATED_MESSAGE };
			}
			const id = ++this.#text_ids;
			const key = crypto.randomUUID();
			this.#append_text({
				kind: 'text',
				id,
				key,
				from: 'self',
				text: trimmed,
				status: 'pending',
				error: null,
				reactions: [],
				reaction_error: null
			});
			const fail = (error: unknown): CordTextSettled => {
				const failure = to_cord_line_text_failure(error);
				this.#settle_text(id, failure.status, failure.message);
				return { ok: false, ...failure };
			};
			const settled = call.room
				.send(null, encode_cord_line_text(trimmed, key))
				.then((result): CordTextSettled => {
					if (!result.ok) return fail(result.error);
					this.#settle_text(id, 'sent', null);
					return { ok: true };
				}, fail);
			return { ok: true, settled };
		});
	}

	/**
	 * Add your reaction `emoji` to the text `text_id`, or take it back if
	 * you've made it, sending it to everyone on the line now. It shows at
	 * once; one that doesn't go through (refused, or lost with the
	 * connection) is taken back here once nothing else of yours for that text
	 * and emoji is on its way, and the text says so (`reaction_error`).
	 * Reactions never count toward `unread`.
	 *
	 * @returns whether it went out: `false` when `can_react` is
	 */
	react(text_id: number, emoji: CordChatReactionEmoji): boolean {
		return untrack((): boolean => {
			const { call } = this;
			const entry = this.#find_text(text_id);
			if (!call || !entry || !this.can_react(entry)) return false;
			const self = this.self_actor_id;
			const from = entry.from === 'self' ? self : entry.from;
			if (self === null || from === null || entry.key === null) return false;
			const on = !has_reaction(entry.reactions, emoji, self);
			const send_key = to_reaction_send_key(text_id, emoji);
			let sends = this.#reaction_sends.get(send_key);
			if (!sends) {
				sends = { pending: 0, before: !on, failure: null };
				this.#reaction_sends.set(send_key, sends);
			}
			sends.pending++;
			this.#update_text(text_id, (t) => ({
				...t,
				reactions: to_reactions_toggled(t.reactions, emoji, self, on),
				reaction_error: null
			}));
			const settle = (failure: string | null): void => {
				// after the call's end it finds no text, since ids aren't reused
				sends.pending--;
				if (failure !== null) sends.failure = failure;
				if (sends.pending > 0) return;
				this.#reaction_sends.delete(send_key);
				const words = sends.failure;
				// what the line last heard from you, since only you change your own
				const before = sends.before;
				const current = this.#find_text(text_id);
				if (words === null || !current) return;
				if (has_reaction(current.reactions, emoji, self) === before) return;
				this.#update_text(text_id, (t) => ({
					...t,
					reactions: to_reactions_toggled(t.reactions, emoji, self, before),
					reaction_error: words
				}));
			};
			call.room.send(null, encode_cord_line_reaction({ key: entry.key, from, emoji, on })).then(
				(result) => {
					if (!result.ok) {
						settle(to_cord_line_reaction_failure(result.error));
						return;
					}
					// a success is what the line now has
					sends.before = on;
					settle(null);
				},
				(error: unknown) => settle(to_cord_line_reaction_failure(error))
			);
			return true;
		});
	}

	/**
	 * Hold the call's text in view, counted with its other holders: while any
	 * holds it, arriving messages aren't counted in `unread`, and taking it
	 * clears `unread`.
	 *
	 * @returns the release; safe to call twice
	 */
	view_texts(): () => void {
		return untrack(() => {
			this.#text_viewers++;
			this.unread = 0;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				this.#text_viewers--;
			};
		});
	}

	/**
	 * `space_id`'s room, while a watch or this tab's seat has made it. Makes
	 * no room, so a template may call it before the watch does.
	 */
	line_room(space_id: Uuid): RoomState | undefined {
		return this.rooms.rooms.get(space_id);
	}

	/**
	 * Why the server took `space_id`'s line from this tab, as far as it saw:
	 * its watch's end, else the end of this tab's call on it (a refused join
	 * aside), else `null`. It outlives the line's page, so the not-found view
	 * that replaces the page can say why; a new watch clears the watch's, and
	 * `dismiss_ended` the call's.
	 */
	line_ended(space_id: Uuid): RoomSeatLostReason | null {
		const watch_ended = this.line_room(space_id)?.watch_ended ?? null;
		if (watch_ended !== null) return watch_ended;
		const { ended } = this;
		return ended?.line.space_id === space_id && ended.reason !== 'refused' ? ended.reason : null;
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
			// a seat the server ends or won't take back, and how; the call's
			// text, and a rejoin's gap in it
			this.#remove_room_listener = room.add_listener({
				seated: (_seat, { rejoined }) => {
					if (rejoined && this.call === call) this.#mark_rejoined();
				},
				unseated: () => this.#check_ended(call),
				rejoin_refused: () => this.#check_ended(call),
				message: (message) => this.#receive_message(call, message)
			});
			void room
				.join({ state: encode_cord_line_member_state(CORD_LINE_MEMBER_STATE_OFF) })
				.then(() => this.#check_ended(call));
		});
	}

	/** Leave the line this tab is on, releasing the mic, the camera, and the screen. */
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
	 * camera then. Turns it on only on a call and while `video_capped` is false.
	 */
	toggle_camera(): void {
		untrack(() => {
			if (!this.call) return;
			if (this.camera.status === 'off' && this.video_capped) return;
			void this.remote_audio.resume();
			void this.camera.toggle();
		});
	}

	/**
	 * Share the screen, or stop. Call it from a click: the browser opens its
	 * picker only then. Turns it on only on a call and while `video_capped` is
	 * false.
	 */
	toggle_screen(): void {
		untrack(() => {
			if (!this.call) return;
			if (this.screen.status === 'off' && this.video_capped) return;
			void this.remote_audio.resume();
			void this.screen.toggle();
		});
	}

	/**
	 * Pin `member_id`'s screen to the stage, here only, until their share ends;
	 * `null` goes back to the newest.
	 */
	pin_screen(member_id: MemberId | null): void {
		this.stage_pin = member_id;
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
	 * Keep the call in step with what it reads: the mic's, the camera's, and
	 * the screen's tracks to every peer, the camera sized for the seat count,
	 * the member state saying whether each is live, each peer's mic playing and
	 * each sharing peer's screen sound, the order the shares started in, and a
	 * superseded socket reopened while a call is wanted. A call the server
	 * ended or refused is ended by the room's listener, not here. The state's
	 * own effect calls it; tests call it directly.
	 */
	sync(): void {
		const call = this.call;
		if (!call) return;
		if (!call.room.want_seat) return;
		if (this.#socket.superseded) this.#socket.reopen();
		const own = call.room.seat?.member_id;
		const sharing: Array<MemberId> = [];
		for (const member of call.room.members) {
			if (member.member_id !== own && parse_cord_line_member_state(member.state).screen) {
				sharing.push(member.member_id);
			}
		}
		const playing: Array<[string, MediaStreamTrack]> = [];
		for (const [member_id, peer] of call.mesh.peers) {
			const mic = peer.remote_tracks.mic;
			if (mic) playing.push([member_id, mic]);
			const screen_audio = peer.remote_tracks.screen_audio;
			// played only while their state says they share: the slot's track
			// is there, silent, from the connection's start
			if (screen_audio && sharing.includes(member_id)) {
				playing.push([to_cord_screen_audio_id(member_id), screen_audio]);
			}
		}
		const read: CordCallSyncRead = {
			mic_track: this.mic.track,
			camera_track: this.camera.track,
			screen_track: this.screen.track,
			screen_audio_track: this.screen.stream?.getAudioTracks()[0] ?? null,
			state: encode_cord_line_member_state({
				mic: this.mic.status === 'live',
				camera: this.camera_live,
				screen: this.screen_live
			}),
			// only a seat knows who's on: before one, the camera keeps its size
			seated: call.room.seat ? call.room.members.length : null,
			playing,
			sharing
		};
		untrack(() => this.#apply_sync(call, read));
	}

	#apply_sync(call: CordCall, read: CordCallSyncRead): void {
		if (this.#synced?.call !== call) {
			this.#synced = {
				call,
				state: {
					mic_track: null,
					camera_track: null,
					screen_track: null,
					screen_audio_track: null,
					// the join sent everything off, so a first read of off has nothing to send
					state: encode_cord_line_member_state(CORD_LINE_MEMBER_STATE_OFF),
					camera_sized: null,
					playing: new Map()
				}
			};
		}
		const synced = this.#synced.state;
		if (synced.mic_track !== read.mic_track) {
			synced.mic_track = read.mic_track;
			void call.mesh.set_track('mic', read.mic_track);
		}
		if (synced.camera_track !== read.camera_track) {
			synced.camera_track = read.camera_track;
			void call.mesh.set_track('camera', read.camera_track);
		}
		if (read.camera_track && read.seated !== null) {
			this.#size_camera(synced, read.camera_track, read.seated);
		}
		if (synced.screen_track !== read.screen_track) {
			synced.screen_track = read.screen_track;
			// the encoder keeps text sharp over smooth motion
			if (read.screen_track) read.screen_track.contentHint = 'detail';
			void call.mesh.set_track('screen', read.screen_track);
		}
		if (synced.screen_audio_track !== read.screen_audio_track) {
			synced.screen_audio_track = read.screen_audio_track;
			void call.mesh.set_track('screen_audio', read.screen_audio_track);
		}
		if (synced.state !== read.state) {
			synced.state = read.state;
			void call.room.set_state(read.state);
		}
		this.#order_screens(read.sharing);
		const seen: Set<string> = new Set();
		for (const [id, track] of read.playing) {
			seen.add(id);
			if (synced.playing.get(id) === track) continue;
			synced.playing.set(id, track);
			this.remote_audio.add(id, this.#create_stream(track));
		}
		for (const id of [...synced.playing.keys()]) {
			if (seen.has(id)) continue;
			synced.playing.delete(id);
			this.remote_audio.remove(id);
		}
	}

	/**
	 * Keep when each share started, as this tab saw it: a share new since the
	 * last read is the newest (several at once in the room's order), one that
	 * ended is forgotten, and a pin on it goes.
	 */
	#order_screens(sharing: Array<MemberId>): void {
		const order = this.#screen_order;
		const changed =
			sharing.length !== order.size || sharing.some((member_id) => !order.has(member_id));
		if (!changed) return;
		const next: Map<MemberId, number> = new Map();
		for (const member_id of sharing) {
			next.set(member_id, order.get(member_id) ?? ++this.#screens_seen);
		}
		this.#screen_order = next;
		if (this.stage_pin && !next.has(this.stage_pin)) this.stage_pin = null;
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

	/**
	 * Take a message from `call`'s room, if it's a text or a reaction for
	 * everyone. Its sender is read from the room's members as it lands.
	 */
	#receive_message(call: CordCall, message: RoomMessageParams): void {
		if (this.call !== call) return;
		// one addressed to a member is a signal, or for another actor on this connection
		if (message.to !== null) return;
		const sender = call.room.members.find((m) => m.member_id === message.from)?.actor_id ?? null;
		const text = decode_cord_line_text(message.payload);
		if (text !== null) {
			// a key its sender already used on a text held here would let a
			// reaction land on either, splitting views, so the later takes none
			const key = text.key !== null && this.#find_keyed_text(text.key, sender) ? null : text.key;
			this.#append_text({
				kind: 'text',
				id: ++this.#text_ids,
				key,
				from: sender,
				text: text.text,
				status: 'sent',
				error: null,
				reactions: [],
				reaction_error: null
			});
			if (this.#text_viewers === 0) this.unread++;
			return;
		}
		const reaction = decode_cord_line_reaction(message.payload);
		// a reactor the room didn't know can't be told apart from another
		if (reaction === null || sender === null) return;
		this.#receive_reaction(reaction, sender);
	}

	/**
	 * Apply `reactor`'s reaction to the text it names, by its key and its
	 * sender's actor, if this tab holds it; it changes only `reactor`'s own.
	 */
	#receive_reaction(reaction: CordLineReactionDelta, reactor: Uuid): void {
		const target = this.#find_keyed_text(reaction.key, reaction.from);
		if (!target) return;
		this.#update_text(target.id, (t) => {
			const reactions = to_reactions_toggled(t.reactions, reaction.emoji, reactor, reaction.on);
			// any change to its reactions clears the words for one of yours
			return reactions === t.reactions ? t : { ...t, reactions, reaction_error: null };
		});
	}

	/** The held text with `key` from `sender`, your own matched by the seat's actor. */
	#find_keyed_text(key: string, sender: Uuid | null): CordLineMessage | undefined {
		if (sender === null) return undefined;
		const self = this.self_actor_id;
		return this.texts.find(
			(t): t is CordLineMessage =>
				t.kind === 'text' && t.key === key && (t.from === 'self' ? self : t.from) === sender
		);
	}

	#find_text(id: number): CordLineMessage | undefined {
		const entry = this.texts.find((t) => t.id === id);
		return entry?.kind === 'text' ? entry : undefined;
	}

	/** Change the text `id`, if the call still keeps it. */
	#update_text(id: number, update: (entry: CordLineMessage) => CordLineMessage): void {
		const index = this.texts.findIndex((t) => t.id === id);
		const entry = this.texts[index];
		if (entry?.kind !== 'text') return;
		const texts = [...this.texts];
		texts[index] = update(entry);
		this.texts = texts;
	}

	/** Mark a rejoin in the call's text, once for a run of them. */
	#mark_rejoined(): void {
		if (this.texts.at(-1)?.kind === 'rejoined') return;
		this.#append_text({ kind: 'rejoined', id: ++this.#text_ids });
	}

	#append_text(entry: CordLineTextEntry): void {
		const { texts } = this;
		this.texts =
			texts.length >= CORD_LINE_TEXT_KEPT
				? [...texts.slice(texts.length - CORD_LINE_TEXT_KEPT + 1), entry]
				: [...texts, entry];
	}

	/** Settle a sent message, if the call it went out on still keeps it. */
	#settle_text(id: number, status: CordLineMessageStatus, error: string | null): void {
		this.#update_text(id, (entry) => ({ ...entry, status, error }));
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
			: { line: call.line, reason: 'refused', moved_to: null, error: room.join_error };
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
		this.screen.stop();
		// a failure belongs to the call it happened in, not the next one's controls
		this.mic.error = null;
		this.camera.error = null;
		this.screen.error = null;
		this.#screen_order = new Map();
		this.stage_pin = null;
		this.texts = [];
		this.unread = 0;
		if (this.#synced?.call === call) this.#synced = null;
		this.remote_audio.clear();
	}
}

/** Your own reactions on their way for one text and emoji. */
interface CordLineReactionSends {
	/** How many are on their way. */
	pending: number;
	/** Whether you had it on before the first, or as the last that went through left it. */
	before: boolean;
	/**
	 * The words for the last that didn't go through, else `null`; shown only
	 * when the last one leaves the text other than the line last heard.
	 */
	failure: string | null;
}

const to_reaction_send_key = (text_id: number, emoji: CordChatReactionEmoji): string =>
	`${text_id} ${emoji}`;

/** Whether `actor_id` has reacted with `emoji` in `reactions`. */
const has_reaction = (
	reactions: ReadonlyArray<CordLineReaction>,
	emoji: CordChatReactionEmoji,
	actor_id: Uuid
): boolean => reactions.some((r) => r.emoji === emoji && r.actor_ids.includes(actor_id));

/**
 * `reactions` with `actor_id`'s `emoji` turned `on` or off: added last among
 * that emoji's reactors, an emoji new to the text taking its palette place,
 * and one left with nobody dropped. Already so, it's `reactions` unchanged.
 */
const to_reactions_toggled = (
	reactions: ReadonlyArray<CordLineReaction>,
	emoji: CordChatReactionEmoji,
	actor_id: Uuid,
	on: boolean
): ReadonlyArray<CordLineReaction> => {
	if (has_reaction(reactions, emoji, actor_id) === on) return reactions;
	const existing = reactions.find((r) => r.emoji === emoji);
	const actor_ids = on
		? [...(existing?.actor_ids ?? []), actor_id]
		: (existing?.actor_ids ?? []).filter((id) => id !== actor_id);
	const others = reactions.filter((r) => r.emoji !== emoji);
	const next = actor_ids.length ? [...others, { emoji, actor_ids }] : others;
	return CORD_CHAT_REACTION_EMOJIS.flatMap((e) => next.filter((r) => r.emoji === e));
};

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
