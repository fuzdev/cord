/**
 * The words reactions are shown with, a chat message's and a line text's
 * alike: each palette emoji's plain name, and a reaction's accessible name,
 * which names who reacted, collapsing the stand-ins for those the log can't
 * name (`cord_names.ts`). Pure, so it's tested without a page.
 *
 * @module
 */

import type { CordReactionEmoji } from '../cord_action_specs.ts';
import {
	CORD_NAME_PLACEHOLDERS,
	to_cord_actor_label,
	type CordActorName,
	type CordNamePlaceholder
} from './cord_names.ts';

/**
 * Each palette emoji's plain name, for a screen reader and a tooltip: an
 * emoji read aloud by its glyph alone varies by platform.
 */
export const CORD_REACTION_NAMES: Record<CordReactionEmoji, string> = {
	'\u{1F44D}': 'thumbs up',
	'\u{2764}\u{FE0F}': 'red heart',
	'\u{1F602}': 'face with tears of joy',
	'\u{1F62E}': 'face with open mouth',
	'\u{1F622}': 'crying face',
	'\u{1F389}': 'party popper',
	'\u{1F440}': 'eyes'
};

/**
 * `names` as one list in words: "ada", "ada and you", "ada, bea, and you".
 *
 * @param names - each already in words, in the order they're read
 */
export const to_cord_name_list = (names: ReadonlyArray<string>): string => {
	if (names.length <= 2) return names.join(' and ');
	return `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`;
};

/**
 * `names` in words, each stand-in that repeats collapsed into one count where
 * it first appears: a member, then two former members, read as "ada", "2
 * former members". Collapsed by kind, never by the words, so a member whose
 * name reads like a stand-in, or two members who share a name, stay apart.
 * A member's name comes in a bidi isolate (`to_cord_actor_label`).
 *
 * @param names - in the order they're read
 */
export const to_cord_names_collapsed = (names: ReadonlyArray<CordActorName>): Array<string> => {
	const counts = new Map<CordNamePlaceholder, number>();
	for (const { placeholder } of names) {
		if (placeholder !== null) counts.set(placeholder, (counts.get(placeholder) ?? 0) + 1);
	}
	const collapsed: Array<string> = [];
	const seen = new Set<CordNamePlaceholder>();
	for (const actor of names) {
		const { placeholder } = actor;
		const count = placeholder === null ? undefined : counts.get(placeholder);
		if (placeholder === null || count === undefined || count === 1) {
			collapsed.push(to_cord_actor_label(actor));
		} else if (!seen.has(placeholder)) {
			seen.add(placeholder);
			collapsed.push(`${count} ${CORD_NAME_PLACEHOLDERS[placeholder].many}`);
		}
	}
	return collapsed;
};

/**
 * A reaction chip's accessible name and tooltip: the emoji's plain name and
 * who reacted with it, as "thumbs up from ada and you", repeated stand-ins
 * collapsed ("thumbs up from ada and 2 former members"), each member's name
 * in a bidi isolate.
 *
 * @param emoji - the reaction's emoji
 * @param names - who reacted, in the order they reacted
 */
export const to_cord_reaction_label = (
	emoji: CordReactionEmoji,
	names: ReadonlyArray<CordActorName>
): string =>
	`${CORD_REACTION_NAMES[emoji]} from ${to_cord_name_list(to_cord_names_collapsed(names))}`;
