/**
 * Who sees a space, in words: a space names its audience rather than wearing
 * a tag. An open space is seen by everyone in its cord. A restricted one is
 * seen by the members listed on it and by the cord's owners and stewards,
 * always; its phrase names the listed members up to
 * `CORD_SPACE_AUDIENCE_NAMES_MAX`, then counts them, and ends with the
 * owners and stewards. The space's page shows the phrase, the rail's glyph
 * for a restricted space carries it as its name, and the full list is a
 * disclosure on the page.
 *
 * A listed member who's an owner or steward now is one of the owners and
 * stewards, so isn't named apart. The signed-in member is named "you", first.
 *
 * @module
 */

import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordMemberJson, CordSpaceJson } from '../cord_action_specs.ts';
import { cord_role_can_manage, type CordRole } from '../cord_roles.ts';

/** The most listed members a restricted space's phrase names before it counts them instead. */
export const CORD_SPACE_AUDIENCE_NAMES_MAX = 5;

/** An open space's audience. */
export const CORD_SPACE_AUDIENCE_EVERYONE_PHRASE = 'everyone in this cord';

/** The end of every restricted space's phrase: who always sees it. */
export const CORD_SPACE_AUDIENCE_MANAGERS_PHRASE = "this cord's owners and stewards";

/**
 * A restricted space's audience while its list or the cord's members aren't
 * loaded: true, without the names.
 */
export const CORD_SPACE_AUDIENCE_UNKNOWN_PHRASE = `the people chosen for it and ${CORD_SPACE_AUDIENCE_MANAGERS_PHRASE}`;

/** A member as a space's audience shows them. */
export interface CordSpaceViewer {
	actor_id: Uuid;
	/** As the app names a member: their display name, else their username; "you" for yourself. */
	name: string;
	role: CordRole;
	/** Whether they see it as an owner or steward, apart from any list. */
	manages: boolean;
	/** Whether it's the signed-in member, named "you". */
	self: boolean;
}

/**
 * The id of the space settings page's who-sees-it section, which the space
 * page's "change" link opens at.
 */
export const CORD_SPACE_AUDIENCE_SECTION_ID = 'who-sees-it';

/**
 * `text` between U+2068 and U+2069, a bidi isolate inside an accessible name
 * or a title, where a `<bdi>` can't go.
 */
export const to_cord_isolated = (text: string): string => `\u2068${text}\u2069`;

/** A member's name as the app shows it. */
export const to_cord_member_name = (
	member: Pick<CordMemberJson, 'display_name' | 'username'>
): string => member.display_name ?? member.username;

/**
 * Whether `member` sees a space: every member sees an open one, and a
 * restricted one the members `listed` names and the cord's owners and
 * stewards.
 */
export const cord_space_member_sees = (
	member: Pick<CordMemberJson, 'actor_id' | 'role'>,
	restricted: boolean,
	listed: ReadonlySet<Uuid>
): boolean => !restricted || listed.has(member.actor_id) || cord_role_can_manage(member.role);

/**
 * The members who see a restricted space, in `members`' order with you
 * first: the listed ones who don't manage the cord, then the owners and
 * stewards.
 *
 * @param members - the cord's members
 * @param listed - the actors on the space's list
 * @param self_actor_id - the signed-in actor, named "you"
 */
export const to_cord_space_viewers = (
	members: ReadonlyArray<CordMemberJson>,
	listed: ReadonlyArray<Uuid>,
	self_actor_id: Uuid | null
): Array<CordSpaceViewer> => {
	const on_list = new Set(listed);
	const chosen: Array<CordSpaceViewer> = [];
	const managers: Array<CordSpaceViewer> = [];
	for (const member of members) {
		const manages = cord_role_can_manage(member.role);
		if (!manages && !on_list.has(member.actor_id)) continue;
		const viewer: CordSpaceViewer = {
			actor_id: member.actor_id,
			name: member.actor_id === self_actor_id ? 'you' : to_cord_member_name(member),
			role: member.role,
			manages,
			self: member.actor_id === self_actor_id
		};
		const group = manages ? managers : chosen;
		if (member.actor_id === self_actor_id) group.unshift(viewer);
		else group.push(viewer);
	}
	return [...chosen, ...managers];
};

/**
 * A piece of an audience phrase: plain words, or a member's name, which a
 * view sets apart in a bidi isolate (a `<bdi>`, or U+2068 and U+2069 in an
 * accessible name), so a name written right to left doesn't reorder the
 * words around it.
 */
export interface CordSpaceAudiencePart {
	text: string;
	/** Whether this is a member's name, not words of the app's own. */
	name: boolean;
}

const words = (text: string): CordSpaceAudiencePart => ({ text, name: false });

/** `items` joined as a list in words: "a", "a and b", "a, b, and c". */
const join_parts = (items: ReadonlyArray<CordSpaceAudiencePart>): Array<CordSpaceAudiencePart> => {
	const parts: Array<CordSpaceAudiencePart> = [];
	items.forEach((item, i) => {
		if (i > 0) {
			const last = i === items.length - 1;
			parts.push(words(items.length === 2 ? ' and ' : last ? ', and ' : ', '));
		}
		parts.push(item);
	});
	return parts;
};

/**
 * Who sees a space, as the parts of a phrase that follows "seen by":
 * "everyone in this cord" for an open one; for a restricted one, its listed
 * members who don't manage the cord named up to `names_max` (else counted),
 * then the cord's owners and stewards.
 *
 * @param restricted - whether the space is restricted
 * @param chosen - the listed members who don't manage the cord, you first as
 *   "you" (not a name); `null` while unknown
 * @param names_max - the most named before they're counted
 */
export const to_cord_space_audience_parts = (
	restricted: boolean,
	chosen: ReadonlyArray<CordSpaceAudiencePart> | null,
	names_max: number = CORD_SPACE_AUDIENCE_NAMES_MAX
): Array<CordSpaceAudiencePart> => {
	if (!restricted) return [words(CORD_SPACE_AUDIENCE_EVERYONE_PHRASE)];
	if (chosen === null) return [words(CORD_SPACE_AUDIENCE_UNKNOWN_PHRASE)];
	if (!chosen.length) return [words(CORD_SPACE_AUDIENCE_MANAGERS_PHRASE)];
	if (chosen.length > names_max) {
		return [words(`${chosen.length} people in this cord and its owners and stewards`)];
	}
	return join_parts([...chosen, words(CORD_SPACE_AUDIENCE_MANAGERS_PHRASE)]);
};

/**
 * An audience phrase's parts as one string; with `isolate`, each name
 * between U+2068 and U+2069, as an accessible name carries it.
 */
export const to_cord_space_audience_phrase = (
	parts: ReadonlyArray<CordSpaceAudiencePart>,
	isolate = false
): string => parts.map((p) => (isolate && p.name ? to_cord_isolated(p.text) : p.text)).join('');

/**
 * A space's audience phrase, as parts, from what's loaded: its flag, and,
 * for a restricted one, its list and the cord's members (either `null` while
 * not loaded, giving the phrase without names).
 */
export const to_cord_space_audience = (
	space: Pick<CordSpaceJson, 'restricted'>,
	listed: ReadonlyArray<Uuid> | null,
	members: ReadonlyArray<CordMemberJson> | null,
	self_actor_id: Uuid | null
): Array<CordSpaceAudiencePart> => {
	if (!space.restricted) return to_cord_space_audience_parts(false, null);
	if (!listed || !members) return to_cord_space_audience_parts(true, null);
	const chosen = to_cord_space_viewers(members, listed, self_actor_id)
		.filter((v) => !v.manages)
		.map((v) => ({ text: v.name, name: !v.self }));
	return to_cord_space_audience_parts(true, chosen);
};
