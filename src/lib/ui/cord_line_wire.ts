/**
 * What a line's call reads and writes on the wire: the member state each seat
 * relays (whether its mic is live), and the ICE servers a line join answers in
 * its `extra`, with the call's mesh made over them. `ui/cord_call_state.svelte.ts`
 * holds the call itself.
 *
 * @module
 */

import { RtcMesh, type RtcMeshRoom } from '@fuzdev/fuz_app/rtc/rtc_mesh.svelte.ts';
import { create_rtc_peer_deps, type RtcPeerDeps } from '@fuzdev/fuz_app/rtc/rtc_peer.svelte.ts';
import {
	array,
	boolean,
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
 * A member's state on a line, as the room relays it: whether their mic is
 * live. Encoded as JSON in the room's member state string.
 */
export interface CordLineMemberState {
	mic: boolean;
}

/**
 * The JSON in a member state string, as this client reads it: keys a newer
 * client adds are ignored, and a missing `mic` reads as off.
 */
export const CordLineMemberStateJson = loose_object({ mic: optional(boolean) });
export type CordLineMemberStateJson = Infer<typeof CordLineMemberStateJson>;

/** Encode a member state for the room. */
export const encode_cord_line_member_state = (state: CordLineMemberState): string =>
	JSON.stringify({ mic: state.mic });

/**
 * Read a member's state, leniently: a member that set none, or one this
 * client can't read (a newer client's fields are ignored), reads as mic off.
 */
export const parse_cord_line_member_state = (state: string | null): CordLineMemberState => {
	if (state === null) return { mic: false };
	let json: unknown;
	try {
		json = JSON.parse(state);
	} catch {
		return { mic: false };
	}
	const parsed = parse(CordLineMemberStateJson, json);
	return { mic: parsed.ok && parsed.value.mic === true };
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
 * The mesh a call makes by default: an `RtcMesh` over `room`, its ICE servers
 * read from each seat's join answer (`parse_cord_ice_servers`).
 *
 * @param room - the call's room
 * @param deps - the peers' WebRTC; defaults to the browser's own
 */
export const create_cord_call_mesh = (
	room: RtcMeshRoom,
	deps: RtcPeerDeps = create_rtc_peer_deps()
): RtcMesh =>
	new RtcMesh(deps, { room, ice_servers: (seat) => parse_cord_ice_servers(seat.extra) });
