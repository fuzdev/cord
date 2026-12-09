/**
 * The words reactions are shown with, a chat message's and a line text's
 * alike: each palette emoji's plain name, a reaction's accessible name, which
 * names who reacted, collapsing the stand-ins for those the log can't name,
 * and those stand-ins' words, which the log's author names use too. Pure, so
 * it's tested without a page.
 *
 * @module
 */

import type { CordChatReactionEmoji } from '../cord_action_specs.ts';

/**
 * Each palette emoji's plain name, for a screen reader and a tooltip: an
 * emoji read aloud by its glyph alone varies by platform.
 */
export const CORD_REACTION_NAMES: Record<CordChatReactionEmoji, string> = {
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

/** Which stand-in a name is, for someone the log can't name. */
export type CordNamePlaceholder = 'someone' | 'former' | 'deleted';

/**
 * The words that stand in for someone the log can't name, one and several:
 * `someone` before the member list loads, `former` for an actor no longer in
 * it, `deleted` for a purged account.
 */
export const CORD_NAME_PLACEHOLDERS: Record<CordNamePlaceholder, { one: string; many: string }> = {
	someone: { one: 'someone', many: 'people' },
	former: { one: 'a former member', many: 'former members' },
	deleted: { one: 'a deleted account', many: 'deleted accounts' }
};

/**
 * An actor as the log names them: the words, and which stand-in they are, or
 * `null` for a real name (a member's, or "you").
 */
export interface CordActorName {
	text: string;
	placeholder: CordNamePlaceholder | null;
}

/** The stand-in `placeholder`'s name. */
export const to_cord_placeholder_name = (placeholder: CordNamePlaceholder): CordActorName => ({
	text: CORD_NAME_PLACEHOLDERS[placeholder].one,
	placeholder
});

/**
 * `names` in words, each stand-in that repeats collapsed into one count where
 * it first appears: a member, then two former members, read as "ada", "2
 * former members". Collapsed by kind, never by the words, so a member whose
 * name reads like a stand-in, or two members who share a name, stay apart.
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
	for (const { text, placeholder } of names) {
		const count = placeholder === null ? undefined : counts.get(placeholder);
		if (placeholder === null || count === undefined || count === 1) {
			collapsed.push(text);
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
 * collapsed ("thumbs up from ada and 2 former members").
 *
 * @param emoji - the reaction's emoji
 * @param names - who reacted, in the order they reacted
 */
export const to_cord_reaction_label = (
	emoji: CordChatReactionEmoji,
	names: ReadonlyArray<CordActorName>
): string =>
	`${CORD_REACTION_NAMES[emoji]} from ${to_cord_name_list(to_cord_names_collapsed(names))}`;
