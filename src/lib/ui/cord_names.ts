/**
 * Names people chose, as the app sets them among its own words: a member's
 * name, and a bidi isolate for any name (a cord's, a space's, a member's)
 * inside an accessible name, a title, or a string built for one. In markup a
 * name beside other words sits in a `<bdi>`; where a `<bdi>` can't go,
 * `to_cord_isolated` wraps it, so a name written right to left doesn't
 * reorder the words around it. Pure, so it's tested without a page.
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
