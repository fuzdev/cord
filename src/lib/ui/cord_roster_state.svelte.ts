/**
 * Who's online in each cord the tab hears: the people present in each cord's
 * presence set, as the server answers and pushes them.
 *
 * A member who chose to be seen in a cord (`cord_presence_set`, hidden by
 * default) holds the cord's set from each tab they have open
 * (`presence_hold`), and is present while any of them does, so the roster is
 * a list of people, one `PresenceMember` each, whatever their tabs: the
 * server tells the cord when someone becomes present and when they stop,
 * never how many tabs they have, nor where they are.
 *
 * One `CordRosterState` lives in the root layout's context, beside
 * `CordSubscriptionsState`, which feeds it:
 *
 * - **the snapshot**: each `presence_watch` answer carries every cord's set
 *   as of its `seq` (`receive_snapshots`, the subscriptions'
 *   `on_subscribed`), which replaces whatever the cord held;
 * - **the events**: `presence_joined` and `presence_left` whose `set_id` is
 *   a cord's id, each with the set's `seq`. One past the cord's `seq`
 *   applies and moves it; one at or below it is stale and dropped. Events
 *   that come before the cord's snapshot (the watch is admitted before its
 *   answer is sent) wait, and replay over the snapshot once it lands, as
 *   fuz_app's `RoomState` buffers its own. Every presence event is a cord's:
 *   a line is a room, whose events are its own methods;
 * - **letting go**: a cord unsubscribed or whose watch ended is forgotten
 *   (`release`), and every cord is when the connection changes or the
 *   account does (`clear`), since a snapshot is one connection's: the next
 *   watch's answers in its place.
 *
 * Holding a cord is the subscriptions' (`CordSubscriptionsState`), which
 * send `presence_hold` on the connection the subscription lives on. A hold
 * the server ends (`presence_hold_lost`, a hide or a removal) needs nothing
 * here: whether its person is still present is the set's to say, its last
 * hold's end reaching every watch as `presence_left`, and nothing holds
 * again after a loss but the next connection or the next
 * `cord_presence_changed`. A lost hold never means the cord is gone: only
 * the subscription's end does (`presence_watch_ended`), which reaches here
 * as `release`.
 *
 * Every method reads nothing trackably but `online`, `is_online`, and
 * `has_roster`, so a component may call the rest from an `$effect`.
 *
 * @module
 */

import { untrack } from 'svelte';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import type {
	PresenceJoinedParams,
	PresenceLeftParams,
	PresenceMember,
	PresenceSnapshot
} from '@fuzdev/fuz_app/actions/presence_action_specs.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import type { FrontendActionHandlers } from '../frontend_action_types.ts';

/** A cord's roster as held: the people present in its set, as of `seq`. */
export interface CordRosterPresence {
	seq: number;
	/** The people present, in the order they came, each once. */
	members: ReadonlyArray<PresenceMember>;
}

/** A roster event, waiting on its cord's snapshot. */
type CordRosterEvent =
	| { method: 'presence_joined'; params: PresenceJoinedParams }
	| { method: 'presence_left'; params: PresenceLeftParams };

/** Who's online in each cord the tab hears. See the module doc. */
export class CordRosterState {
	/** Each cord's roster, by cord id, once its snapshot has landed. */
	rosters: ReadonlyMap<Uuid, CordRosterPresence> = $state.raw(new Map());

	/** Events that came before their cord's snapshot, by cord id. */
	readonly #waiting: Map<Uuid, Array<CordRosterEvent>> = new Map();

	/**
	 * The actors online in `cord_id`, in the order they came, or `null` while
	 * the tab holds no roster for it.
	 */
	online(cord_id: Uuid): ReadonlyArray<Uuid> | null {
		const roster = this.rosters.get(cord_id);
		if (!roster) return null;
		return roster.members.map((m) => m.actor_id);
	}

	/** Whether `actor_id` is present in `cord_id`'s roster. */
	is_online(cord_id: Uuid, actor_id: Uuid): boolean {
		return !!this.rosters.get(cord_id)?.members.some((m) => m.actor_id === actor_id);
	}

	/** Whether the tab holds a roster for `cord_id`. */
	has_roster(cord_id: Uuid): boolean {
		return this.rosters.has(cord_id);
	}

	/**
	 * Take a watch's snapshots: each replaces its cord's roster, and the
	 * events that waited on it replay past its `seq`.
	 */
	receive_snapshots(snapshots: ReadonlyArray<PresenceSnapshot>): void {
		untrack(() => {
			if (!snapshots.length) return;
			const rosters = new Map(this.rosters);
			const replays: Array<CordRosterEvent> = [];
			for (const snapshot of snapshots) {
				const cord_id = snapshot.set_id as Uuid;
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

	/** Take `presence_joined`: someone became present in a cord. */
	receive_joined(params: PresenceJoinedParams): void {
		untrack(() => this.#event({ method: 'presence_joined', params }));
	}

	/** Take `presence_left`: someone stopped being present in a cord. */
	receive_left(params: PresenceLeftParams): void {
		untrack(() => this.#event({ method: 'presence_left', params }));
	}

	/** Forget the rosters of `cord_ids`: unsubscribed, or their watch ended. */
	release(cord_ids: Iterable<Uuid>): void {
		untrack(() => {
			let rosters: Map<Uuid, CordRosterPresence> | null = null;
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
		const cord_id = event.params.set_id as Uuid;
		const roster = this.rosters.get(cord_id);
		if (!roster) {
			let waiting = this.#waiting.get(cord_id);
			if (!waiting) this.#waiting.set(cord_id, (waiting = []));
			waiting.push(event);
			return;
		}
		if (event.params.seq <= roster.seq) return;
		const { seq } = event.params;
		if (event.method === 'presence_joined') {
			const { member } = event.params;
			this.#put(cord_id, {
				seq,
				members: [...roster.members.filter((m) => m.actor_id !== member.actor_id), member]
			});
		} else {
			const { actor_id } = event.params;
			this.#put(cord_id, {
				seq,
				members: roster.members.filter((m) => m.actor_id !== actor_id)
			});
		}
	}

	#put(cord_id: Uuid, roster: CordRosterPresence): void {
		const rosters = new Map(this.rosters);
		rosters.set(cord_id, roster);
		this.rosters = rosters;
	}
}

/**
 * The `receive` handlers the roster takes, for `create_cord_rpc`:
 * `presence_joined` and `presence_left`, every one a cord's set's. An event
 * for a cord the tab doesn't hear (`hears`, the subscriptions' `holds`: a
 * cord subscribed, or wanted and not given up on, never one a watch left
 * out, ended, or passed the cap on) is dropped, so a late one never waits in
 * the roster for a snapshot of a set since gone, whose `seq` starts again.
 *
 * @param roster - the roster the events go to
 * @param hears - whether the tab hears the cord `set_id` names
 */
export const create_cord_roster_handlers = (
	roster: CordRosterState,
	hears: (cord_id: string) => boolean
): FrontendActionHandlers => ({
	presence_joined: {
		receive: ({ data }) => {
			if (hears(data.input.set_id)) roster.receive_joined(data.input);
		}
	},
	presence_left: {
		receive: ({ data }) => {
			if (hears(data.input.set_id)) roster.receive_left(data.input);
		}
	}
});

/** Svelte context for the one `CordRosterState`, which the root layout provides. */
export const cord_roster_state_context = create_context<CordRosterState>();
