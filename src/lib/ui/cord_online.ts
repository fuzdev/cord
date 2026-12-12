/**
 * Who's online in a cord, in words: the actors a roster holds
 * (`CordSubscriptionsState.online`), each named from the cord's member list,
 * the signed-in actor as "you" and first, the rest by name, and anyone the
 * list doesn't hold yet (a member who joined since it loaded, or a list still
 * loading) by a stand-in, last. Pure, so it's tested without a page.
 *
 * @module
 */

import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordMemberJson } from '../cord_action_specs.ts';
import {
	CORD_ACTOR_NAME_YOU,
	to_cord_actor_name,
	to_cord_placeholder_name,
	type CordActorName
} from './cord_reactions.ts';

/** One actor online, named. */
export interface CordOnlineEntry {
	actor_id: Uuid;
	name: CordActorName;
}

/**
 * The actors in `online`, named and ordered: you first, then the members the
 * list names by name, then the ones it doesn't.
 *
 * @param online - the actors online, each once
 * @param members - the cord's members, or `null` while they haven't loaded
 * @param self_actor_id - the signed-in actor, named "you"
 */
export const to_cord_online_entries = (
	online: ReadonlyArray<Uuid>,
	members: ReadonlyArray<CordMemberJson> | null,
	self_actor_id: Uuid | null
): Array<CordOnlineEntry> => {
	const by_actor = new Map(members?.map((m) => [m.actor_id, m]));
	const you: Array<CordOnlineEntry> = [];
	const named: Array<CordOnlineEntry> = [];
	const unnamed: Array<CordOnlineEntry> = [];
	for (const actor_id of online) {
		if (actor_id === self_actor_id) {
			you.push({ actor_id, name: CORD_ACTOR_NAME_YOU });
			continue;
		}
		const member = by_actor.get(actor_id);
		if (member) named.push({ actor_id, name: to_cord_actor_name(member) });
		else unnamed.push({ actor_id, name: to_cord_placeholder_name('someone') });
	}
	named.sort((a, b) => a.name.text.localeCompare(b.name.text));
	return [...you, ...named, ...unnamed];
};

/** The most people the rail lists online under a cord; the rest it counts. */
export const CORD_RAIL_ONLINE_SHOWN = 8;
