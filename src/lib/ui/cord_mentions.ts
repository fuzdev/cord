/**
 * Mentions as a space's page shows them, chat's and a forum's alike. A
 * message's or a post's mentions are the server's (`mentions`, actor ids): an
 * `@username` in its body shows as a mention only when one of those is a
 * member here with that username, so a name it didn't reach (a stranger's, or
 * a member who has since gone) stays plain (`to_cord_mention_segments`, which
 * `CordMentionText` renders). One that names the reader is marked beside it
 * by its page.
 *
 * A space's forms offer the members who see it as an `@username` is typed
 * (`CordSpaceMentions.candidates`), once the member list loads: every member
 * for an open space, and for a restricted one, once its list loads, the
 * members on it and the cord's owners and stewards, since a mention reaches
 * only someone who sees the space.
 *
 * @module
 */

import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type { CordKnownSpace } from '../cord_action_specs.ts';
import { cord_text_mentions } from '../cord_text.ts';
import { to_cord_mention_candidates, type CordMentionCandidate } from './cord_mention_picker.ts';
import type { CordMembersState } from './cord_members_state.svelte.ts';
import { cord_space_member_sees } from './cord_space_audience.ts';
import type { CordSpaceAudienceState } from './cord_space_audience_state.svelte.ts';

/** A run of a body: plain text, or a mention shown as one. */
export interface CordMentionSegment {
	text: string;
	/** Whether the run is an `@username` that names someone it mentions. */
	mention: boolean;
}

/**
 * `body` as the runs a page shows: plain text, and each `@username`
 * (`cord_text_mentions`) whose name is in `usernames` as a mention. A name the
 * body doesn't mention (someone not in the cord, or no longer, or a purged
 * account's) stays plain, so only who it reached is marked.
 *
 * @param usernames - the lowercased usernames of the actors it mentions
 * @returns the runs, whose texts join to `body`; `null` when nothing is marked
 */
export const to_cord_mention_segments = (
	body: string,
	usernames: ReadonlySet<string>
): Array<CordMentionSegment> | null => {
	if (!usernames.size) return null;
	const segments: Array<CordMentionSegment> = [];
	let at = 0;
	for (const { start, end, username } of cord_text_mentions(body)) {
		if (!usernames.has(username)) continue;
		if (start > at) segments.push({ text: body.slice(at, start), mention: false });
		segments.push({ text: body.slice(start, end), mention: true });
		at = end;
	}
	if (!segments.length) return null;
	if (at < body.length) segments.push({ text: body.slice(at), mention: false });
	return segments;
};

/** What `CordSpaceMentions` reads. */
export interface CordSpaceMentionsOptions {
	/** The cord's page: its members once loaded, and the signed-in actor. */
	cord_page: {
		readonly members_loaded: boolean;
		readonly self_actor_id: Uuid | null;
		readonly members_state: Pick<CordMembersState, 'members' | 'get_member'>;
	};
	/** Who sees each restricted space. */
	audience: Pick<CordSpaceAudienceState, 'get' | 'ensure'>;
	/** The space, as it stands. */
	get_space: () => Pick<CordKnownSpace, 'cord_id' | 'id' | 'restricted'>;
}

/** One space's mentions, as its page shows them and its forms offer them. See the module doc. */
export class CordSpaceMentions {
	readonly #options: CordSpaceMentionsOptions;

	constructor(options: CordSpaceMentionsOptions) {
		this.#options = options;
	}

	/** The lowercased usernames of the members `mentions` names. Reactive. */
	usernames(mentions: ReadonlyArray<Uuid>): ReadonlySet<string> {
		const { members_state } = this.#options.cord_page;
		return new Set(
			mentions.flatMap((actor_id) => {
				const member = members_state.get_member(actor_id);
				return member ? [member.username.toLowerCase()] : [];
			})
		);
	}

	/**
	 * `body` in runs, the members `mentions` names marked; `null` for one run,
	 * as before the member list loads. Reactive.
	 */
	segments(body: string, mentions: ReadonlyArray<Uuid>): Array<CordMentionSegment> | null {
		if (!this.#options.cord_page.members_loaded) return null;
		return to_cord_mention_segments(body, this.usernames(mentions));
	}

	/** Whether `mentions` names the signed-in actor. Reactive. */
	mentions_you(mentions: ReadonlyArray<Uuid>): boolean {
		const { self_actor_id } = this.#options.cord_page;
		return self_actor_id !== null && mentions.includes(self_actor_id);
	}

	/**
	 * The members to offer for an `@` being typed (the module doc): none until
	 * the member list loads, or a restricted space's list does, and never
	 * yourself. Reactive.
	 */
	candidates(query: string): Array<CordMentionCandidate> {
		const { cord_page, audience, get_space } = this.#options;
		if (!cord_page.members_loaded) return [];
		const space = get_space();
		let { members } = cord_page.members_state;
		if (space.restricted) {
			const list = audience.get(space.id);
			if (!list) {
				// a load that failed is asked again as the picker is, outside
				// the read that asked
				queueMicrotask(() => audience.ensure(space.cord_id, space.id));
				return [];
			}
			const listed = new Set(list.actor_ids);
			members = members.filter((m) => cord_space_member_sees(m, true, listed));
		}
		const self = cord_page.members_state.get_member(cord_page.self_actor_id);
		return to_cord_mention_candidates(members, query, self?.username ?? null);
	}
}
