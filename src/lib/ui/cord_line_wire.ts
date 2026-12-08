/**
 * What a line's call reads and writes on the wire: the media slots every peer
 * carries, the member state each seat relays (whether its mic and camera are
 * live, and whether it shares a screen), the text members send each other,
 * and the ICE servers a line join answers in its `extra`, with the call's mesh
 * made over them. `ui/cord_call_state.svelte.ts` holds the call itself.
 *
 * Text and the mesh's signals share the room's `room_send`, told apart by
 * their envelopes: a text is `{"line_text":1,"text":"…"}`, a signal carries
 * the `rtc` key (fuz_app's `rtc/rtc_signal.ts`), and each side drops the
 * other's payloads. The server relays a text to whoever's seated and keeps
 * none of it, and no client stores it past its call.
 *
 * @module
 */

import { RtcMesh, type RtcMeshRoom } from '@fuzdev/fuz_app/rtc/rtc_mesh.svelte.ts';
import {
	create_rtc_peer_deps,
	type RtcPeerDeps,
	type RtcSlot
} from '@fuzdev/fuz_app/rtc/rtc_peer.svelte.ts';
import {
	array,
	boolean,
	literal,
	loose_object,
	min_length,
	optional,
	parse,
	parse_or_throw,
	pipe,
	string,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

/**
 * The media slots of a line's call, the same list on every member's end: the
 * mic, the camera, a shared screen, and its sound. A slot with no track sends
 * nothing, so every slot exists from a call's start.
 *
 * Slots are only ever appended: a tab whose list is a prefix of another's
 * (an older voice-only tab, say) still talks with it, losing only the slots
 * it lacks (an older tab still receives, and drops, the newer one's video),
 * where a reordered list would play one end's camera as the other's screen.
 */
export const CORD_LINE_SLOTS: ReadonlyArray<RtcSlot> = [
	{ name: 'mic', kind: 'audio' },
	{ name: 'camera', kind: 'video' },
	{ name: 'screen', kind: 'video' },
	{ name: 'screen_audio', kind: 'audio' }
];

/**
 * A member's state on a line, as the room relays it: whether their mic is
 * live, whether their camera is, and whether they share a screen. Encoded as
 * JSON in the room's member state string.
 */
export interface CordLineMemberState {
	mic: boolean;
	camera: boolean;
	/** Whether they share a screen, sent with any sound it has. */
	screen: boolean;
}

/** A member state with everything off, as a join sends it. */
export const CORD_LINE_MEMBER_STATE_OFF: Readonly<CordLineMemberState> = Object.freeze({
	mic: false,
	camera: false,
	screen: false
});

/**
 * The JSON in a member state string, as this client reads it: keys a newer
 * client adds are ignored, and a missing key reads as off, so an older
 * client's `{mic}` reads with its camera and screen off.
 */
export const CordLineMemberStateJson = loose_object({
	mic: optional(boolean),
	camera: optional(boolean),
	screen: optional(boolean)
});
export type CordLineMemberStateJson = Infer<typeof CordLineMemberStateJson>;

/** Encode a member state for the room. */
export const encode_cord_line_member_state = (state: CordLineMemberState): string =>
	JSON.stringify({ mic: state.mic, camera: state.camera, screen: state.screen });

/**
 * Read a member's state, leniently: a member that set none, or one this
 * client can't read, reads as everything off; a newer client's fields are
 * ignored.
 */
export const parse_cord_line_member_state = (state: string | null): CordLineMemberState => {
	if (state === null) return { ...CORD_LINE_MEMBER_STATE_OFF };
	let json: unknown;
	try {
		json = JSON.parse(state);
	} catch {
		return { ...CORD_LINE_MEMBER_STATE_OFF };
	}
	const parsed = parse(CordLineMemberStateJson, json);
	if (!parsed.ok) return { ...CORD_LINE_MEMBER_STATE_OFF };
	return {
		mic: parsed.value.mic === true,
		camera: parsed.value.camera === true,
		screen: parsed.value.screen === true
	};
};

/**
 * One ICE server, as a line join's `extra` lists it: an `RTCIceServer`, its
 * `username` and `credential` set only on a TURN relay's entry. Keys a newer
 * server adds are ignored.
 */
export const CordIceServer = loose_object({
	urls: pipe(array(string), min_length(1)),
	username: optional(string),
	credential: optional(string)
});
export type CordIceServer = Infer<typeof CordIceServer>;

/**
 * A line join's `extra`: the ICE servers the instance runs, an empty list when
 * it runs none (`crates/cord_server/src/cord_lines.rs`).
 */
export const CordLineJoinExtra = loose_object({ ice_servers: array(CordIceServer) });
export type CordLineJoinExtra = Infer<typeof CordLineJoinExtra>;

/**
 * Read the ICE servers from a line join's `extra`, as `RTCIceServer`s with
 * only the keys the browser takes.
 *
 * @param extra - the join answer's `extra`
 * @returns the servers, in the server's order
 * @throws SchemaError when `extra` isn't a `CordLineJoinExtra`
 */
export const parse_cord_ice_servers = (extra: unknown): Array<RTCIceServer> =>
	parse_or_throw(CordLineJoinExtra, extra).ice_servers.map(({ urls, username, credential }) => {
		const server: RTCIceServer = { urls: [...urls] };
		if (username !== undefined) server.username = username;
		if (credential !== undefined) server.credential = credential;
		return server;
	});

/**
 * The mesh a call makes by default: an `RtcMesh` over `room` carrying
 * `CORD_LINE_SLOTS`, its ICE servers read from each seat's join answer
 * (`parse_cord_ice_servers`).
 *
 * @param room - the call's room
 * @param deps - the peers' WebRTC; defaults to the browser's own
 */
export const create_cord_call_mesh = (
	room: RtcMeshRoom,
	deps: RtcPeerDeps = create_rtc_peer_deps()
): RtcMesh =>
	new RtcMesh(deps, {
		room,
		slots: CORD_LINE_SLOTS,
		ice_servers: (seat) => parse_cord_ice_servers(seat.extra)
	});

/**
 * The longest text a line carries, in code points after trimming: a sender
 * refuses a longer one, and a receiver drops it. Each client enforces it for
 * itself; the server bounds only the payload's bytes.
 */
export const CORD_LINE_TEXT_MAX = 2000;

/**
 * How many entries a call's text keeps, the oldest dropped first, so a long
 * call doesn't grow without end.
 */
export const CORD_LINE_TEXT_KEPT = 200;

/** The text envelope's version, its `line_text` key. */
export const CORD_LINE_TEXT_VERSION = 1;

/**
 * A text's envelope, as this client reads it: keys a newer client adds are
 * ignored, and a newer version isn't read at all.
 */
export const CordLineTextJson = loose_object({
	line_text: literal(CORD_LINE_TEXT_VERSION),
	text: string
});
export type CordLineTextJson = Infer<typeof CordLineTextJson>;

/** A text's length as `CORD_LINE_TEXT_MAX` counts it: code points, not UTF-16 units. */
export const cord_line_text_length = (text: string): number => {
	let length = 0;
	for (const _ of text) length++;
	return length;
};

const BLANK_TEXT_PATTERN = /^[\p{White_Space}\p{Default_Ignorable_Code_Point}]*$/u;

/**
 * Whether a text has nothing to show: only white space and invisible
 * characters (default-ignorable code points, as joiners and variation
 * selectors are), so a sender refuses it and a receiver drops it.
 */
export const cord_line_text_is_blank = (text: string): boolean => BLANK_TEXT_PATTERN.test(text);

/**
 * Encode a text for the room. The caller has trimmed and bounded it
 * (`CordCallState.send_text`).
 */
export const encode_cord_line_text = (text: string): string =>
	JSON.stringify({ line_text: CORD_LINE_TEXT_VERSION, text });

/**
 * Read a text from a room payload, leniently: anything that isn't one (a
 * signal, a payload this client can't read, another version), and one that's
 * blank (`cord_line_text_is_blank`) or over `CORD_LINE_TEXT_MAX` once trimmed,
 * is `null`.
 *
 * @param payload - a `room_message`'s payload
 * @returns the trimmed text, or `null`
 */
export const decode_cord_line_text = (payload: string): string | null => {
	let json: unknown;
	try {
		json = JSON.parse(payload);
	} catch {
		return null;
	}
	const parsed = parse(CordLineTextJson, json);
	if (!parsed.ok) return null;
	const text = parsed.value.text.trim();
	if (cord_line_text_is_blank(text) || cord_line_text_length(text) > CORD_LINE_TEXT_MAX)
		return null;
	return text;
};
