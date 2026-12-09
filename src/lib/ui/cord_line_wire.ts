/**
 * What a line's call reads and writes on the wire: the media slots every peer
 * carries, the member state each seat relays (whether its mic and camera are
 * live, and whether it shares a screen), the text members send each other,
 * and the ICE servers a line join answers in its `extra`, with the call's mesh
 * made over them. `ui/cord_call_state.svelte.ts` holds the call itself.
 *
 * Text, reactions to it, and the mesh's signals share the room's
 * `room_send`, told apart by their envelopes, and each reader drops the
 * others' payloads:
 *
 * - a text is `{"line_text":1,"key":"…","text":"…"}`, its `key` a random id
 *   its sender picks (`CordChatMessageNonce`'s rules), so a reaction can name
 *   it; a text with no key, or one this client can't read, still shows, and
 *   takes no reactions
 * - a reaction is `{"line_reaction":1,"key":"…","from":"…","emoji":"👍","on":true}`:
 *   the text it's to, by its key and its sender's actor (`from`), and one of
 *   the palette's emoji (`CORD_CHAT_REACTION_EMOJIS`, chat's), turned on or
 *   off; who reacted is the room message's sender, never a field of it
 * - a signal carries the `rtc` key (fuz_app's `rtc/rtc_signal.ts`)
 *
 * Every envelope is read loosely, so a newer client's keys are ignored, and
 * an older client, which reads none of the keys it lacks, drops a reaction.
 * The server relays each to whoever's seated, bounding only its bytes, and
 * keeps none of it, and no client stores it past its call.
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

import { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import { CordChatMessageNonce, CordChatReactionEmoji } from '../cord_action_specs.ts';
import { cord_text_is_blank, cord_text_length, cord_text_trim } from '../cord_text.ts';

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
 * The longest text a line carries, in code points after trimming
 * (`cord_text.ts`'s rules, a chat message's too): a sender refuses a longer
 * one, and a receiver drops it. Each client enforces it for itself; the
 * server bounds only the payload's bytes.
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
 * ignored, and a newer version isn't read at all. Its `key` is read apart
 * (`decode_cord_line_text`), so a text without one still shows.
 */
export const CordLineTextJson = loose_object({
	line_text: literal(CORD_LINE_TEXT_VERSION),
	text: string
});
export type CordLineTextJson = Infer<typeof CordLineTextJson>;

/** A text as a receiver reads it. */
export interface CordLineTextDecoded {
	/** Trimmed, at most `CORD_LINE_TEXT_MAX` code points. */
	text: string;
	/**
	 * The id its sender picked for it, which reactions name; `null` when it
	 * has none this client can read, so it takes no reactions.
	 */
	key: string | null;
}

/**
 * Encode a text for the room. The caller has trimmed and bounded it
 * (`CordCallState.send_text`) and picked its key.
 *
 * @param text - the text
 * @param key - a random id for it, a `CordChatMessageNonce`
 */
export const encode_cord_line_text = (text: string, key: string): string =>
	JSON.stringify({ line_text: CORD_LINE_TEXT_VERSION, key, text });

/**
 * Read a text from a room payload, leniently: anything that isn't one (a
 * signal, a reaction, a payload this client can't read, another version),
 * and one that's blank (`cord_text_is_blank`) or over `CORD_LINE_TEXT_MAX`
 * once trimmed (`cord_text_trim`, counted by `cord_text_length`), is `null`.
 * A missing or malformed `key` reads as `null`, and the text still reads.
 *
 * @param payload - a `room_message`'s payload
 * @returns the trimmed text and its key, or `null`
 */
export const decode_cord_line_text = (payload: string): CordLineTextDecoded | null => {
	const json = parse_json(payload);
	const parsed = parse(CordLineTextJson, json);
	if (!parsed.ok) return null;
	const text = cord_text_trim(parsed.value.text);
	if (cord_text_is_blank(text) || cord_text_length(text) > CORD_LINE_TEXT_MAX) return null;
	const key = parse(CordChatMessageNonce, parsed.value.key);
	return { text, key: key.ok ? key.value : null };
};

/** The reaction envelope's version, its `line_reaction` key. */
export const CORD_LINE_REACTION_VERSION = 1;

/**
 * A reaction's envelope, as this client reads it: keys a newer client adds
 * are ignored, a newer version isn't read at all, and an emoji off the
 * palette isn't read.
 */
export const CordLineReactionJson = loose_object({
	line_reaction: literal(CORD_LINE_REACTION_VERSION),
	/** The text's key. */
	key: CordChatMessageNonce,
	/** The text's sender's actor. */
	from: Uuid,
	emoji: CordChatReactionEmoji,
	/** Whether the reactor adds it or takes it back. */
	on: boolean
});
export type CordLineReactionJson = Infer<typeof CordLineReactionJson>;

/** A reaction as a sender writes it and a receiver reads it. */
export interface CordLineReactionDelta {
	/** The text's key. */
	key: string;
	/** The text's sender's actor. */
	from: Uuid;
	emoji: CordChatReactionEmoji;
	/** Whether the reactor adds it or takes it back. */
	on: boolean;
}

/** Encode a reaction for the room. */
export const encode_cord_line_reaction = (reaction: CordLineReactionDelta): string =>
	JSON.stringify({
		line_reaction: CORD_LINE_REACTION_VERSION,
		key: reaction.key,
		from: reaction.from,
		emoji: reaction.emoji,
		on: reaction.on
	});

/**
 * Read a reaction from a room payload, leniently: anything that isn't one (a
 * text, a signal, another version), and one with an emoji off the palette or
 * a malformed field, is `null`.
 *
 * @param payload - a `room_message`'s payload
 * @returns the reaction, or `null`
 */
export const decode_cord_line_reaction = (payload: string): CordLineReactionDelta | null => {
	const parsed = parse(CordLineReactionJson, parse_json(payload));
	if (!parsed.ok) return null;
	const { key, from, emoji, on } = parsed.value;
	return { key, from, emoji, on };
};

/** `payload` as JSON, or `undefined` when it isn't any. */
const parse_json = (payload: string): unknown => {
	try {
		return JSON.parse(payload);
	} catch {
		return undefined;
	}
};
