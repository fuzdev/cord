/**
 * Names people chose, as the app sets them among its own words. In markup a
 * name beside other words sits in a `<bdi>`. Where a `<bdi>` can't go,
 * `to_cord_isolated` wraps it, so a name written right to left doesn't reorder
 * the words around it.
 *
 * @module
 */

import type { CordMemberJson } from '../cord_action_specs.ts';

/**
 * `text` between U+2068 (first strong isolate) and U+2069 (pop directional
 * isolate), a bidi isolate inside an accessible name, a title, or a string,
 * where a `<bdi>` can't go.
 */
export const to_cord_isolated = (text: string): string => `\u2068${text}\u2069`;

/** A member's name as the app shows it: their display name, else their username. */
export const to_cord_member_name = (
	member: Pick<CordMemberJson, 'display_name' | 'username'>
): string => member.display_name ?? member.username;

/** Which stand-in a name is, for someone the app can't name. */
export type CordNamePlaceholder = 'someone' | 'former' | 'deleted';

/**
 * The words that stand in for someone the app can't name, one and several:
 * `someone` before the member list loads, or until it's been loaded again for
 * someone it lacks (`CordPageState.ensure_actors`), `former` for an actor no
 * longer in it, one whose account is purged among them, `deleted` for a `null`
 * id.
 */
export const CORD_NAME_PLACEHOLDERS: Record<CordNamePlaceholder, { one: string; many: string }> = {
	someone: { one: 'someone', many: 'people' },
	former: { one: 'a former member', many: 'former members' },
	deleted: { one: 'a deleted account', many: 'deleted accounts' }
};

/**
 * An actor as the app names them: the words, and which stand-in they are, or
 * `null` for a real name (a member's, or "you").
 */
export interface CordActorName {
	text: string;
	placeholder: CordNamePlaceholder | null;
	/**
	 * Whether `text` is a name a member chose, not the app's own words ("you",
	 * a stand-in), so a string built around it sets it in a bidi isolate.
	 */
	name: boolean;
}

/** The stand-in `placeholder`'s name. */
export const to_cord_placeholder_name = (placeholder: CordNamePlaceholder): CordActorName => ({
	text: CORD_NAME_PLACEHOLDERS[placeholder].one,
	placeholder,
	name: false
});

/** The signed-in actor, as the app names them. */
export const CORD_ACTOR_NAME_YOU: CordActorName = { text: 'you', placeholder: null, name: false };

/** A member, as the app names them: by `to_cord_member_name`. */
export const to_cord_actor_name = (
	member: Pick<CordMemberJson, 'display_name' | 'username'>
): CordActorName => ({ text: to_cord_member_name(member), placeholder: null, name: true });

/**
 * An actor's name for a string built around it, as an accessible name or a
 * title: a member's name in a bidi isolate, the app's own words as they are.
 */
export const to_cord_actor_label = (actor: CordActorName): string =>
	actor.name ? to_cord_isolated(actor.text) : actor.text;
