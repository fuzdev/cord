/**
 * Reactive state for one cord's pages: the cord the route names, its
 * members, and what the viewer's role there lets them see.
 *
 * The `/c/[cord_id]` layout creates one `CordPageState`, drives its fetches,
 * and provides it through `cord_page_state_context` to the tab pages under
 * it, so the cord and its member list load once for every tab, and the
 * members tab refreshes the list when it opens. Its derived views (`cord`,
 * `role`, `members_loaded`, and the rest) answer only for the cord the
 * route names, so a navigation to another cord drops the last one's in the
 * same update that changes the route; the held `cord_state` and
 * `members_state` may still hold the last cord until the next fetch. The
 * invite links belong to the invites page alone, which builds its own
 * `CordInvitesState`.
 *
 * **Naming who wrote.** Someone can join the cord and write in it after its
 * member list loaded here, so a page showing what actors wrote tells the
 * state whose names it needs (`ensure_actors`): one the list lacks has it
 * loaded again, once for each such actor, since one still missing from a
 * list read after they were first seen is a former member. Until that read
 * lands they're "someone", not yet known to be anyone's former member.
 *
 * @module
 */

import { untrack } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { create_context } from '@fuzdev/fuz_ui/context_helpers.ts';

import { ERROR_CORD_NOT_FOUND, type CordJson } from '../cord_action_specs.ts';
import { cord_role_can_manage, type CordRole } from '../cord_roles.ts';
import { rpc_error_reason } from './cord_errors.ts';
import { CordMembersState } from './cord_members_state.svelte.ts';
import { CordState, type CordStateOptions } from './cords_state.svelte.ts';
import {
	CORD_ACTOR_NAME_YOU,
	to_cord_actor_name,
	to_cord_placeholder_name,
	type CordActorName
} from './cord_reactions.ts';

/**
 * Options for `CordPageState`: the RPC client, readers of its reactive
 * inputs, and `CordState`'s rename hook.
 */
export interface CordPageStateOptions extends CordStateOptions {
	/**
	 * Reads the id of the cord the route names, `undefined` when the route's
	 * segment isn't a uuid (and so can't name a cord).
	 */
	get_cord_id: () => Uuid | undefined;
	/** Reads the viewer's actor id, `null` while signed out. */
	get_self_actor_id: () => Uuid | null;
}

/** One cord as its pages show it: the cord, its members, and the viewer's place in it. */
export class CordPageState {
	readonly cord_state: CordState;
	readonly members_state: CordMembersState;

	readonly #get_cord_id: () => Uuid | undefined;
	readonly #get_self_actor_id: () => Uuid | null;

	/** The id of the cord the route names, `undefined` for a malformed one. */
	readonly cord_id: Uuid | undefined = $derived.by(() => this.#get_cord_id());
	/** The viewer's actor id. */
	readonly self_actor_id: Uuid | null = $derived.by(() => this.#get_self_actor_id());

	/**
	 * The route's cord once loaded; `null` while loading, when it isn't
	 * found, and while the state still holds another cord, so a navigation
	 * to another cord clears it in the same update that changes the route.
	 */
	readonly cord: CordJson | null = $derived.by(() => {
		const cord = this.cord_state.cord;
		return cord && cord.id === this.cord_id ? cord : null;
	});

	/**
	 * Whether loading the route's cord failed; a failed load of a cord the
	 * state has moved off says nothing about this one.
	 */
	readonly load_failed: boolean = $derived.by(
		() => this.cord_state.cord_id === this.cord_id && this.cord_state.load.failed
	);

	/**
	 * Whether the route names no cord the viewer is in. The server answers a
	 * cord you aren't in exactly as one that doesn't exist, and a malformed id
	 * names none.
	 */
	readonly not_found: boolean = $derived.by(
		() =>
			!this.cord_id ||
			(this.load_failed &&
				rpc_error_reason(this.cord_state.load.error_data) === ERROR_CORD_NOT_FOUND)
	);

	/**
	 * Whether the member list is this cord's, loaded; a list still loading,
	 * failed, or left from another cord says nothing about this one.
	 */
	readonly members_loaded: boolean = $derived.by(
		() => !!this.cord && this.members_state.loaded_cord_id === this.cord.id
	);

	/**
	 * The viewer's role, from this cord's member list once it's loaded (so
	 * their own role change shows at once), else from the cord.
	 */
	readonly role: CordRole | undefined = $derived.by(
		() =>
			(this.members_loaded ? this.members_state.get_member(this.self_actor_id)?.role : undefined) ??
			this.cord?.role
	);

	/** Whether the viewer's role manages the cord: renaming it, and its invite links. */
	readonly can_manage: boolean = $derived.by(
		() => this.role !== undefined && cord_role_can_manage(this.role)
	);

	/** The cord `#looking_up` and `#looked_up` speak of. */
	#actors_cord_id: Uuid | null = null;
	/** The actors a page names that the list lacks, until a read begun since says whether it holds them. */
	readonly #looking_up: SvelteSet<Uuid> = new SvelteSet();
	/** The ones a read since didn't hold, so never read for again: former members. */
	readonly #looked_up: Set<Uuid> = new Set();
	/** The token of the lookup running, one at a time. */
	#lookup: symbol | null = null;

	constructor(options: CordPageStateOptions) {
		this.cord_state = new CordState(options);
		this.members_state = new CordMembersState(options);
		this.#get_cord_id = options.get_cord_id;
		this.#get_self_actor_id = options.get_self_actor_id;
	}

	/**
	 * An actor as a log or a thread names them: "you" for the viewer, a
	 * member by their name, and a stand-in for anyone else (`someone` before
	 * the member list loads, and for one it's being loaded again for, a former
	 * member, a deleted account for `null`).
	 */
	actor_name(actor_id: Uuid | null): CordActorName {
		if (actor_id === null) return to_cord_placeholder_name('deleted');
		if (actor_id === this.self_actor_id) return CORD_ACTOR_NAME_YOU;
		if (!this.members_loaded) return to_cord_placeholder_name('someone');
		const member = this.members_state.get_member(actor_id);
		if (member) return to_cord_actor_name(member);
		return to_cord_placeholder_name(this.#looking_up.has(actor_id) ? 'someone' : 'former');
	}

	/**
	 * Have the list hold everyone named among `actor_ids` in the cord
	 * `cord_id`, loading it again for any it lacks (the module doc). One load
	 * runs at a time, after any already running, which may have been read too
	 * early: everyone asked for while it runs shares the next. An actor no
	 * load finds is asked for once, a failed load's again with the next call.
	 * A `null` id, a purged account's, names no one. Reads nothing trackably,
	 * so an `$effect` may call it with the ids it read.
	 */
	ensure_actors(cord_id: Uuid, actor_ids: Iterable<Uuid | null>): void {
		untrack(() => {
			if (this.#actors_cord_id !== cord_id) {
				this.#actors_cord_id = cord_id;
				this.#looking_up.clear();
				this.#looked_up.clear();
				this.#lookup = null;
			}
			for (const actor_id of actor_ids) {
				if (actor_id === null || actor_id === this.self_actor_id) continue;
				if (this.#looked_up.has(actor_id) || this.#has_member(cord_id, actor_id)) continue;
				this.#looking_up.add(actor_id);
			}
			if (this.#looking_up.size && !this.#lookup) void this.#look_up(cord_id);
		});
	}

	#has_member(cord_id: Uuid, actor_id: Uuid): boolean {
		const { members_state } = this;
		return members_state.loaded_cord_id === cord_id && !!members_state.get_member(actor_id);
	}

	/** Load the list until everyone looked up has been answered for, or a load fails. */
	async #look_up(cord_id: Uuid): Promise<void> {
		const { members_state } = this;
		const token = Symbol('lookup');
		this.#lookup = token;
		for (;;) {
			// a write's own reload isn't cut short, and may be what finds them
			await members_state.fetch_settled();
			if (this.#lookup !== token) return;
			for (const actor_id of this.#looking_up) {
				if (this.#has_member(cord_id, actor_id)) this.#looking_up.delete(actor_id);
			}
			const asked = [...this.#looking_up];
			// a list moved on to another cord is that cord's to load
			if (!asked.length || members_state.cord_id !== cord_id) break;
			const landed = await members_state.fetch(cord_id);
			if (this.#lookup !== token) return;
			if (!landed) {
				if (members_state.list.failed) break;
				// a later fetch took its place, so that one is waited for
				continue;
			}
			for (const actor_id of asked) {
				this.#looking_up.delete(actor_id);
				if (!this.#has_member(cord_id, actor_id)) this.#looked_up.add(actor_id);
			}
		}
		this.#lookup = null;
	}

	/**
	 * Load the member list of the cord `cord_id`, unless a load of it is
	 * already running. The layout calls it when a cord loads and the members
	 * page when it opens, so whichever comes first sends the one request. A
	 * load for the cord the list already holds keeps the list up while it
	 * runs. Reads nothing trackably, so an `$effect` may call it.
	 */
	async fetch_members(cord_id: Uuid): Promise<void> {
		const running = untrack(
			() => this.members_state.cord_id === cord_id && this.members_state.list.loading
		);
		if (running) return;
		await this.members_state.fetch(cord_id);
	}
}

/**
 * Svelte context for the `CordPageState` the `/c/[cord_id]` layout provides
 * to its tab pages.
 */
export const cord_page_state_context = create_context<CordPageState>();
