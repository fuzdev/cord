/**
 * Who's online in each cord the tab hears: the roster each cord's push room
 * holds, as the server answers and pushes it.
 *
 * A member who chose to be seen in a cord (`cord_presence_set`, hidden by
 * default) has a **seat** in its push room for each tab they have open, so
 * the roster is a list of seats, one `RoomMember` each, and one person with
 * three tabs is three seats with one `actor_id`. `online` groups them: an
 * actor is online while any of its seats stands, and goes offline only once
 * the last one leaves. A seat carries nothing but that it's there, never
 * where or how.
 *
 * One `CordRosterState` lives in the root layout's context, beside
 * `CordSubscriptionsState`, which feeds it:
 *
 * - **the snapshot**: each `cord_subscribe` answer carries every cord's
 *   roster as of its `seq` (`receive_snapshots`, the subscriptions'
 *   `on_subscribed`), which replaces whatever the cord held;
 * - **the events**: `room_member_joined` and `room_member_left` whose
 *   `room_id` is a cord's id, each with the room's `seq`. One past the
 *   cord's `seq` applies and moves it; one at or below it is stale and
 *   dropped. Events that come before the cord's snapshot (the watch is
 *   admitted before its answer is sent) wait, and replay over the snapshot
 *   once it lands, as fuz_app's `RoomState` buffers its own;
 * - **this tab's own seat ending**: `room_seat_lost` (a hide or a removal)
 *   drops the seat at once. It never means the cord is gone: only the
 *   subscription's end does (`room_watch_ended`), which reaches here as
 *   `release`;
 * - **letting go**: a cord unsubscribed or whose watch ended is forgotten
 *   (`release`), and every cord is when the connection changes or the
 *   account does (`clear`), since a snapshot is one connection's: the next
 *   subscribe's answers in its place.
 *
 * A member's leaving is read from the event alone, never its `reason`: any
 * `room_member_left` drops the seat.
 *
 * Joining a roster is the subscriptions' (`CordSubscriptionsState`), which
 * send `cord_roster_join` on the connection the subscription lives on.
 *
 * **Routing.** The room events reach a socket for a line's room too, keyed by
 * the line's id. `create_cord_room_routing_handlers` sends each to the
 * roster when its `room_id` is a cord the tab holds (`is_cord`), and to the
 * line's room client otherwise, so neither sees the other's rooms.
 *
 * Every method reads nothing trackably but `online`, `is_online`, and
 * `has_roster`, so a component may call the rest from an `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type {
	RoomMember,
	RoomMemberJoinedParams,
	RoomMemberLeftParams,
	RoomSeatLostParams
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import type { CordRoster } from '../cord_action_specs.ts';
import type { FrontendActionHandlers } from '../frontend_action_types.ts';

/** A cord's roster as held: the seats in its room, as of `seq`. */
export interface CordRosterSeats {
	seq: number;
	/** The seats, in the order they came; several may share an `actor_id`. */
	members: ReadonlyArray<RoomMember>;
}

/** A roster event, waiting on its cord's snapshot. */
type CordRosterEvent =
	| { method: 'room_member_joined'; params: RoomMemberJoinedParams }
	| { method: 'room_member_left'; params: RoomMemberLeftParams };

/** Who's online in each cord the tab hears. See the module doc. */
export class CordRosterState {
	/** Each cord's roster, by cord id, once its snapshot has landed. */
	rosters: ReadonlyMap<Uuid, CordRosterSeats> = $state.raw(new Map());

	/** Events that came before their cord's snapshot, by cord id. */
	readonly #waiting: Map<Uuid, Array<CordRosterEvent>> = new Map();

	/**
	 * The actors online in `cord_id`, each once, in the order their first
	 * seat came, or `null` while the tab holds no roster for it.
	 */
	online(cord_id: Uuid): ReadonlyArray<Uuid> | null {
		const roster = this.rosters.get(cord_id);
		if (!roster) return null;
		return [...new Set(roster.members.map((m) => m.actor_id))];
	}

	/** Whether `actor_id` has a seat in `cord_id`'s roster. */
	is_online(cord_id: Uuid, actor_id: Uuid): boolean {
		return !!this.rosters.get(cord_id)?.members.some((m) => m.actor_id === actor_id);
	}

	/** Whether the tab holds a roster for `cord_id`. */
	has_roster(cord_id: Uuid): boolean {
		return this.rosters.has(cord_id);
	}

	/**
	 * Take a subscribe's rosters: each replaces its cord's, and the events
	 * that waited on it replay past its `seq`.
	 */
	receive_snapshots(snapshots: ReadonlyArray<CordRoster>): void {
		untrack(() => {
			if (!snapshots.length) return;
			const rosters = new Map(this.rosters);
			const replays: Array<CordRosterEvent> = [];
			for (const snapshot of snapshots) {
				const cord_id = snapshot.cord_id;
				rosters.set(cord_id, { seq: snapshot.seq, members: snapshot.members });
				const waiting = this.#waiting.get(cord_id);
				if (waiting) {
					this.#waiting.delete(cord_id);
					replays.push(...waiting);
				}
			}
			this.rosters = rosters;
			for (const event of replays) this.#event(event);
		});
	}

	/** Take `room_member_joined` for a cord's room. */
	receive_member_joined(params: RoomMemberJoinedParams): void {
		untrack(() => this.#event({ method: 'room_member_joined', params }));
	}

	/** Take `room_member_left` for a cord's room; whatever its reason, the seat goes. */
	receive_member_left(params: RoomMemberLeftParams): void {
		untrack(() => this.#event({ method: 'room_member_left', params }));
	}

	/**
	 * Take `room_seat_lost` for a cord's room: this tab's own seat ended (its
	 * actor hidden there, or taken out), so it leaves the roster now. The
	 * cord's subscription stays, and nothing joins again.
	 */
	receive_seat_lost(params: RoomSeatLostParams): void {
		untrack(() => {
			const cord_id = params.room_id as Uuid;
			const roster = this.rosters.get(cord_id);
			if (!roster?.members.some((m) => m.member_id === params.member_id)) return;
			this.#put(cord_id, {
				seq: roster.seq,
				members: roster.members.filter((m) => m.member_id !== params.member_id)
			});
		});
	}

	/** Forget the rosters of `cord_ids`: unsubscribed, or their watch ended. */
	release(cord_ids: Iterable<Uuid>): void {
		untrack(() => {
			let rosters: Map<Uuid, CordRosterSeats> | null = null;
			for (const cord_id of cord_ids) {
				this.#waiting.delete(cord_id);
				if (!this.rosters.has(cord_id)) continue;
				rosters ??= new Map(this.rosters);
				rosters.delete(cord_id);
			}
			if (rosters) this.rosters = rosters;
		});
	}

	/** Forget every roster, as on a new connection or account. */
	clear(): void {
		untrack(() => {
			this.#waiting.clear();
			if (this.rosters.size) this.rosters = new Map();
		});
	}

	#event(event: CordRosterEvent): void {
		const cord_id = event.params.room_id as Uuid;
		const roster = this.rosters.get(cord_id);
		if (!roster) {
			let waiting = this.#waiting.get(cord_id);
			if (!waiting) this.#waiting.set(cord_id, (waiting = []));
			waiting.push(event);
			return;
		}
		if (event.params.seq <= roster.seq) return;
		const { seq } = event.params;
		if (event.method === 'room_member_joined') {
			const { member } = event.params;
			this.#put(cord_id, {
				seq,
				members: [...roster.members.filter((m) => m.member_id !== member.member_id), member]
			});
		} else {
			const { member_id } = event.params;
			this.#put(cord_id, {
				seq,
				members: roster.members.filter((m) => m.member_id !== member_id)
			});
		}
	}

	#put(cord_id: Uuid, roster: CordRosterSeats): void {
		const rosters = new Map(this.rosters);
		rosters.set(cord_id, roster);
		this.rosters = rosters;
	}
}

/** The room events a cord's roster and a line's room client both hear, keyed by `room_id`. */
const ROUTED_ROOM_METHODS = ['room_member_joined', 'room_member_left', 'room_seat_lost'] as const;

export interface CordRoomRoutingOptions {
	/** Whether `room_id` is a cord's, the tab's rail or subscriptions holding it. */
	is_cord: (room_id: string) => boolean;
	roster: CordRosterState;
	/**
	 * The line's room handlers (`create_cord_room_handlers`), or `{}` in a
	 * build without lines; the routed methods reach them only for a room
	 * that isn't a cord's.
	 */
	lines: FrontendActionHandlers;
}

/**
 * The room handlers with the roster's events routed: `room_member_joined`,
 * `room_member_left`, and `room_seat_lost` go to the roster when their
 * `room_id` is a cord's, and to the line's handler otherwise; every other
 * method passes through to `lines` as it is.
 */
export const create_cord_room_routing_handlers = (
	options: CordRoomRoutingOptions
): FrontendActionHandlers => {
	const { is_cord, roster, lines } = options;
	const to_roster: Record<(typeof ROUTED_ROOM_METHODS)[number], (params: any) => void> = {
		room_member_joined: (params: RoomMemberJoinedParams) => roster.receive_member_joined(params),
		room_member_left: (params: RoomMemberLeftParams) => roster.receive_member_left(params),
		room_seat_lost: (params: RoomSeatLostParams) => roster.receive_seat_lost(params)
	};
	const handlers: Record<string, unknown> = { ...lines };
	const line_handlers = lines as Record<string, { receive?: (event: any) => unknown } | undefined>;
	for (const method of ROUTED_ROOM_METHODS) {
		const line_receive = line_handlers[method]?.receive;
		handlers[method] = {
			...line_handlers[method],
			receive: (event: { data: { input: { room_id: string } } }) => {
				if (is_cord(event.data.input.room_id)) {
					to_roster[method](event.data.input);
					return;
				}
				return line_receive?.(event);
			}
		};
	}
	return handlers;
};

/** Svelte context for the one `CordRosterState`, which the root layout provides. */
export const cord_roster_state_context = create_context<CordRosterState>();
