/**
 * The rules for posts held for approval (`CordHoldJson`), apart from the
 * page: which copy of a hold wins, which holds show, and where each shows,
 * and the words a held post is marked with. `CordHoldsState`
 * (`cord_holds_state.svelte.ts`) keeps the holds by these rules, and the
 * views place them.
 *
 * **Merging.** Pushes and reads arrive in any order, so of two copies of a
 * hold the one with the higher `revision` wins, and nothing else is weighed
 * (`to_merged_cord_hold`): the server moves it on every change, a refusal,
 * an approval, and a withdrawal or drop included, so two copies at one
 * revision are one change's, alike. A gone copy (`approved`, `withdrawn`)
 * carries no words, and every gone copy is newer than any with words, so one
 * that wins over a copy with words keeps those words, and an approved one is
 * marked as still to be written (`awaiting_write`): its post shows as waiting
 * until the kind's own copy of it arrives, so it isn't gone from view before
 * its written post is there. The words kept are the newest this view had,
 * which are the approved ones unless a change in between never reached it;
 * the written copy replaces them either way.
 *
 * **Dropped.** A read is the whole list, so a hold it lacks is gone, and so
 * is one a verb finds gone: it's dropped (`dropped_as_of_read`), hidden
 * while its copy goes on merging by the rule, so no push shows it again. A
 * read begun after the drop that lists it again, as when the reader can see
 * its space again or reads as a decider again, shows it again, as whichever
 * copy the rule keeps (`to_merged_cord_hold`'s `read`): one withdrawn or
 * refused meanwhile stays so.
 *
 * **Written.** An approved post is written through its kind's ordinary
 * write, whose push carries the post with the hold's `nonce` (a create) or
 * the edited post (an edit), in either order with the hold's own push. A
 * kind's copy that answers a hold (`cord_hold_is_written_by`) marks it
 * `written`, and a written hold never shows again, whatever copy comes
 * after. A create is answered by its space, author, and nonce; an edit by
 * its post past the revision it was held over (`edits_revision`), since the
 * post's revision moves while an edit of it is held only as that edit is
 * approved: a written edit or a delete drops the hold, and an edit back to
 * the post's own words withdraws it, so an approval always writes.
 *
 * **Showing.** In the author's own views a hold shows while it waits, is
 * refused, or is approved and not yet written (`cord_hold_entry_shows`); on
 * the queue page only while it waits or is refused (`cord_hold_entry_open`).
 * A chat space shows its new messages at the end of the log and its edits
 * beside the messages they edit (`to_cord_chat_holds`); a forum its new
 * threads in a section of their own (`to_cord_forum_held_threads`) and in a
 * thread its replies under their parents and its edits beside their posts
 * (`to_cord_forum_thread_holds`). The queue groups them by space
 * (`to_cord_hold_groups`), in sections (`to_cord_hold_sections`): what waits,
 * others' then the viewer's own, then what wasn't approved.
 *
 * **What it's about.** The queue shows a hold beside what it's about
 * (`CordHoldContextJson`): a held edit's words as they stand, then the words
 * it would put in their place, the title in both when it changes one
 * (`cord_hold_edit_changes_title`); a held reply's parent, quoted short
 * (`to_cord_hold_quote`).
 *
 * @module
 */

import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import {
	CORD_CHAT_MESSAGE_MAX,
	CORD_FORUM_POST_MAX,
	CORD_HOLD_REFUSED_KEEP_SECONDS,
	type CordHoldJson,
	type CordHoldReplacesJson,
	type CordHoldState,
	type CordKnownSpace
} from '../cord_action_specs.ts';

/** The label over a held edit's post as it stands, on the queue page. */
export const CORD_HOLD_AS_IT_STANDS = 'as it stands';

/** The label over the words a held edit would put in their place, on the queue page. */
export const CORD_HOLD_WITH_THE_EDIT = 'with the edit';

/** What shows for a held edit's words, or the words it replaces, when they're none beside files. */
export const CORD_HOLD_NO_WORDS = 'no words, only files';

/** What a held reply answers when its parent is deleted, on the queue page. */
export const CORD_HOLD_ANSWERS_DELETED = 'answering a deleted post';

/** The queue page's section of what wasn't approved. */
export const CORD_HOLDS_NOT_APPROVED_HEADING = 'Not approved';

/** The quiet line for a hold whose context didn't load, beside its "try again". */
export const CORD_HOLD_CONTEXT_FAILED = "Couldn't load what this is about.";

/** How much of a held reply's parent the queue quotes, in code points. */
export const CORD_HOLD_QUOTE_LENGTH_MAX = 280;

/** How many lines of a held reply's parent the queue quotes. */
export const CORD_HOLD_QUOTE_LINES_MAX = 4;

/**
 * `body` kept short to quote beside a held reply: its first
 * `CORD_HOLD_QUOTE_LINES_MAX` lines and `CORD_HOLD_QUOTE_LENGTH_MAX` code
 * points, cut at a space where one is near the end, with "…" where anything
 * was cut. Never the whole of a long post.
 */
export const to_cord_hold_quote = (body: string): string => {
	const lines = body.split('\n');
	let quote = lines.slice(0, CORD_HOLD_QUOTE_LINES_MAX).join('\n');
	let cut = lines.length > CORD_HOLD_QUOTE_LINES_MAX;
	const chars = Array.from(quote);
	if (chars.length > CORD_HOLD_QUOTE_LENGTH_MAX) {
		quote = chars.slice(0, CORD_HOLD_QUOTE_LENGTH_MAX).join('');
		// a word cut in two reads worse than one left out, unless that leaves little
		const space = quote.search(/\s\S*$/);
		if (space > CORD_HOLD_QUOTE_LENGTH_MAX / 2) quote = quote.slice(0, space);
		cut = true;
	}
	quote = quote.trimEnd();
	return cut ? `${quote}…` : quote;
};

/**
 * Whether a held edit changes its post's title, so the queue shows the title
 * as it stands and as it would be: it names one other than the post's.
 */
export const cord_hold_edit_changes_title = (
	hold: CordHoldJson,
	replaces: CordHoldReplacesJson
): boolean => hold.title !== null && hold.title !== replaces.title;

/** A waiting post's mark, beside its words. */
export const CORD_HOLD_WAITING_MARK = 'waiting for approval';

/** A refused post's mark, beside its words. */
export const CORD_HOLD_REFUSED_MARK = 'not approved';

/**
 * `seconds` as a reader says a span of time: whole days, else whole hours,
 * else whole minutes, one of each singular.
 *
 * @param seconds - the span, from 60
 * @returns "30 days", "1 hour", "5 minutes"
 */
export const to_cord_span_words = (seconds: number): string => {
	const [count, unit] =
		seconds % 86_400 === 0
			? [seconds / 86_400, 'day']
			: seconds % 3_600 === 0
				? [seconds / 3_600, 'hour']
				: [Math.round(seconds / 60), 'minute'];
	return `${count} ${unit}${count === 1 ? '' : 's'}`;
};

/** The line under a refused post: who sees it, and how long it's kept. */
export const CORD_HOLD_REFUSED_NOTE = `Only you and the cord's owners and stewards can see this. It's kept for ${to_cord_span_words(CORD_HOLD_REFUSED_KEEP_SECONDS)} after it wasn't approved, to copy, edit and send again, or dismiss.`;

/** The line under a refused post on the queue page, for its deciders. */
export const CORD_HOLD_REFUSED_NOTE_DECIDER = `Its author still has it, for ${to_cord_span_words(CORD_HOLD_REFUSED_KEEP_SECONDS)} after it wasn't approved; approving it now posts it after all.`;

/**
 * A hold's mark in words, by its state: waiting (and approved, until its
 * post shows written), or not approved.
 */
export const to_cord_hold_mark = (state: CordHoldState): string =>
	state === 'refused' ? CORD_HOLD_REFUSED_MARK : CORD_HOLD_WAITING_MARK;

/** Whether a hold in `state` is gone: approved and written, or withdrawn, its words erased. */
export const is_cord_hold_gone = (state: CordHoldState): boolean =>
	state === 'approved' || state === 'withdrawn';

/** A hold as a view keeps it: its newest copy, and what's known of its post. */
export interface CordHoldEntry {
	/** The newest copy; a gone one keeps the words of the copy it replaced, if any. */
	hold: CordHoldJson;
	/** Approved over a copy with words, so its post shows as waiting until it's written. */
	awaiting_write: boolean;
	/** Its kind's copy of the post it held has arrived: it never shows again. */
	written: boolean;
	/**
	 * Set as a read lacks it, or a verb finds it gone: the number of that read,
	 * or of the last read begun when the verb found it gone, whichever is
	 * higher, counted as reads begin. It's hidden until a read of a higher
	 * number lists it again; `null` while it isn't.
	 */
	dropped_as_of_read: number | null;
}

/**
 * The entry `incoming` makes of `held`, by the merge rule (the module doc), or
 * `null` when `held` stays as it is. A dropped hold stays dropped, whatever
 * copy a push brings; a read begun after the drop that lists it shows it
 * again, as whichever copy the merge rule keeps.
 *
 * @param held - the entry kept, if any
 * @param incoming - a copy from a push, an answer, or a read
 * @param read - the number of the read that lists `incoming`, `null` for a
 * push or an answer
 */
export const to_merged_cord_hold = (
	held: CordHoldEntry | undefined,
	incoming: CordHoldJson,
	read: number | null = null
): CordHoldEntry | null => {
	if (!held) {
		return { hold: incoming, awaiting_write: false, written: false, dropped_as_of_read: null };
	}
	const shown_again =
		read !== null && held.dropped_as_of_read !== null && read > held.dropped_as_of_read;
	const dropped_as_of_read = shown_again ? null : held.dropped_as_of_read;
	const h = held.hold;
	if (incoming.revision <= h.revision) return shown_again ? { ...held, dropped_as_of_read } : null;
	if (!is_cord_hold_gone(incoming.state) || is_cord_hold_gone(h.state)) {
		return { hold: incoming, awaiting_write: false, written: held.written, dropped_as_of_read };
	}
	// gone over words: keep the words, an approved one showing until it's written
	return {
		hold: {
			...incoming,
			title: h.title,
			body: h.body,
			attachments: h.attachments
		},
		awaiting_write: incoming.state === 'approved',
		written: held.written,
		dropped_as_of_read
	};
};

/** A kind's copy of a post, as it answers a hold: a chat message or a forum post. */
export interface CordHoldWrittenPost {
	id: Uuid;
	space_id: Uuid;
	author_id: Uuid | null;
	nonce: string;
	revision: number;
}

/**
 * Whether `post`, a kind's copy, is the post `hold` held written: a create's
 * by its space, author, and nonce, an edit's by its post past the revision
 * it was held over.
 */
export const cord_hold_is_written_by = (hold: CordHoldJson, post: CordHoldWrittenPost): boolean =>
	hold.act === 'create'
		? hold.nonce !== null &&
			post.nonce === hold.nonce &&
			post.author_id === hold.author_id &&
			post.space_id === hold.space_id
		: post.id === hold.edits_id &&
			hold.edits_revision !== null &&
			post.revision > hold.edits_revision;

/**
 * Whether an entry shows where its post would be: waiting, refused, or
 * approved and not yet written, and not dropped.
 */
export const cord_hold_entry_shows = (entry: CordHoldEntry): boolean =>
	!entry.written &&
	entry.dropped_as_of_read === null &&
	(entry.hold.state === 'waiting' ||
		entry.hold.state === 'refused' ||
		(entry.hold.state === 'approved' && entry.awaiting_write));

/** Whether an entry is still open to a decision or its author's change: waiting or refused. */
export const cord_hold_entry_open = (entry: CordHoldEntry): boolean =>
	!entry.written &&
	entry.dropped_as_of_read === null &&
	(entry.hold.state === 'waiting' || entry.hold.state === 'refused');

/**
 * Holds oldest first, as the server lists them.
 *
 * `created_at` reaches the client only to the second, so holds made within
 * one second are ordered by id, not by when they were made.
 */
export const compare_cord_holds = (a: CordHoldJson, b: CordHoldJson): number =>
	a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id < b.id ? -1 : 1;

/** The holds `author_id` wrote in `space_id`, of `holds`. */
export const to_cord_space_holds_by = (
	holds: ReadonlyArray<CordHoldJson>,
	space_id: Uuid,
	author_id: Uuid | null
): Array<CordHoldJson> =>
	author_id === null
		? []
		: holds.filter((h) => h.space_id === space_id && h.author_id === author_id);

/** Where a chat space's holds show: new messages at the log's end, edits by their message. */
export interface CordChatHolds {
	creates: Array<CordHoldJson>;
	edits: Map<Uuid, CordHoldJson>;
}

/** A chat space's holds by where they show (`holds` of one space). */
export const to_cord_chat_holds = (holds: ReadonlyArray<CordHoldJson>): CordChatHolds => {
	const creates: Array<CordHoldJson> = [];
	const edits: Map<Uuid, CordHoldJson> = new Map();
	for (const hold of holds) {
		if (hold.act === 'create') creates.push(hold);
		else if (hold.edits_id) edits.set(hold.edits_id, hold);
	}
	return { creates, edits };
};

/** A forum's held new threads, of its holds (`holds` of one space). */
export const to_cord_forum_held_threads = (
	holds: ReadonlyArray<CordHoldJson>
): Array<CordHoldJson> => holds.filter((h) => h.act === 'create' && h.parent_id === null);

/** Where a thread's holds show: replies under their parents, edits by their posts. */
export interface CordForumThreadHolds {
	/** Held replies by the post they answer, of the posts shown. */
	replies: Map<Uuid, Array<CordHoldJson>>;
	/** Held edits by the post they edit, of the posts shown. */
	edits: Map<Uuid, CordHoldJson>;
	/** Held replies and edits of posts not shown, at the thread's foot. */
	elsewhere: Array<CordHoldJson>;
}

/**
 * A thread's holds by where they show (`holds` of one space): those of
 * `thread_id`, placed by `has_post`, which says whether a post is shown.
 */
export const to_cord_forum_thread_holds = (
	holds: ReadonlyArray<CordHoldJson>,
	thread_id: Uuid,
	has_post: (post_id: Uuid) => boolean
): CordForumThreadHolds => {
	const replies: Map<Uuid, Array<CordHoldJson>> = new Map();
	const edits: Map<Uuid, CordHoldJson> = new Map();
	const elsewhere: Array<CordHoldJson> = [];
	for (const hold of holds) {
		if (hold.thread_id !== thread_id) continue;
		if (hold.act === 'create' && hold.parent_id && has_post(hold.parent_id)) {
			const list = replies.get(hold.parent_id);
			if (list) list.push(hold);
			else replies.set(hold.parent_id, [hold]);
		} else if (hold.act === 'edit' && hold.edits_id && has_post(hold.edits_id)) {
			edits.set(hold.edits_id, hold);
		} else {
			elsewhere.push(hold);
		}
	}
	return { replies, edits, elsewhere };
};

/** A space's holds, on the queue page. */
export interface CordHoldGroup {
	space: CordKnownSpace;
	holds: Array<CordHoldJson>;
}

/**
 * `holds` grouped by space, in `spaces`' order, each oldest first; a hold of
 * a space not among `spaces` (deleted, or of a kind not mounted) shows in
 * none.
 */
export const to_cord_hold_groups = (
	holds: ReadonlyArray<CordHoldJson>,
	spaces: ReadonlyArray<CordKnownSpace>
): Array<CordHoldGroup> => {
	const by_space: Map<Uuid, Array<CordHoldJson>> = new Map();
	for (const hold of holds) {
		const list = by_space.get(hold.space_id);
		if (list) list.push(hold);
		else by_space.set(hold.space_id, [hold]);
	}
	return spaces.flatMap((space) => {
		const list = by_space.get(space.id);
		return list ? [{ space, holds: list.sort(compare_cord_holds) }] : [];
	});
};

/** The queue page's sections, each grouped by space (`to_cord_hold_sections`). */
export interface CordHoldSections {
	/** Others' posts that wait, for a decider. */
	others: Array<CordHoldGroup>;
	/** The viewer's own that wait. */
	own: Array<CordHoldGroup>;
	/**
	 * What wasn't approved: a decider's of others' posts, then the viewer's
	 * own, in each space.
	 */
	not_approved: Array<CordHoldGroup>;
}

/**
 * The queue page's sections of `holds` (the ones it may show), for the actor
 * `self`, a decider when `deciding`, in `spaces`' order: what waits first,
 * others' and then their own, and below it what wasn't approved, others' and
 * their own together by space. A decider sees others'; everyone sees their
 * own.
 */
export const to_cord_hold_sections = (
	holds: ReadonlyArray<CordHoldJson>,
	self: Uuid | null,
	deciding: boolean,
	spaces: ReadonlyArray<CordKnownSpace>
): CordHoldSections => {
	const own = (h: CordHoldJson): boolean => h.author_id === self;
	const shown = holds.filter((h) => own(h) || deciding);
	const refused = to_cord_hold_groups(
		shown.filter((h) => h.state === 'refused'),
		spaces
	);
	for (const group of refused) {
		// others' first, then the viewer's own, each oldest first
		group.holds.sort((a, b) => Number(own(a)) - Number(own(b)) || compare_cord_holds(a, b));
	}
	return {
		others: to_cord_hold_groups(
			shown.filter((h) => h.state === 'waiting' && !own(h)),
			spaces
		),
		own: to_cord_hold_groups(
			shown.filter((h) => h.state === 'waiting' && own(h)),
			spaces
		),
		not_approved: refused
	};
};

/**
 * What a hold is, in a few words, by its space's kind: "a message", "an edit
 * of a message", "a new thread", "a reply", "an edit of a post", "an edit of
 * an opening post" (an edit that carries a title).
 */
export const to_cord_hold_what = (hold: CordHoldJson, kind: CordKnownSpace['kind']): string => {
	if (kind === 'chat') return hold.act === 'create' ? 'a message' : 'an edit of a message';
	if (hold.act === 'create') return hold.parent_id === null ? 'a new thread' : 'a reply';
	return hold.title === null ? 'an edit of a post' : 'an edit of an opening post';
};

/** A hold's noun in a control's name, by its space's kind: "message", "thread", "reply", "edit". */
export const to_cord_hold_noun = (hold: CordHoldJson, kind: CordKnownSpace['kind']): string =>
	hold.act === 'edit'
		? 'edit'
		: kind === 'chat'
			? 'message'
			: hold.parent_id === null
				? 'thread'
				: 'reply';

/**
 * What a hold's controls act on, in their names: "your waiting reply from
 * …", "your reply from … that wasn't approved", or for a decider "bea's
 * waiting reply from …".
 *
 * @param whose - "your", or the author's label with its possessive, isolated
 * @param noun - `to_cord_hold_noun`'s
 * @param state - the hold's
 * @param when - when it was held, in words
 */
export const to_cord_hold_target = (
	whose: string,
	noun: string,
	state: CordHoldState,
	when: string
): string =>
	state === 'refused'
		? `${whose} ${noun} from ${when} that wasn't approved`
		: `${whose} waiting ${noun} from ${when}`;

/**
 * `holds` less what's dropped without a push and not yet read again: a hold
 * of a space not in `space_ids` (deleted), or, once the members are known
 * (`is_member` not `null`), of an author no longer a member (left, removed,
 * or banned).
 */
export const to_cord_holds_known = (
	holds: ReadonlyArray<CordHoldJson>,
	space_ids: ReadonlySet<Uuid>,
	is_member: ((actor_id: Uuid) => boolean) | null
): Array<CordHoldJson> =>
	holds.filter((h) => space_ids.has(h.space_id) && (is_member === null || is_member(h.author_id)));

/** How a held post's edit form opens and checks its words. */
export interface CordHoldEditRules {
	/** The kind's longest post. */
	max: number;
	/** Whether its words may be blank: a new chat message that carries files. */
	allow_blank: boolean;
	/** The title the form opens with, for a post that carries one; absent, the body's alone. */
	title?: string;
}

/**
 * A held post's edit rules, by its space's kind and what the hold says: a
 * held thread's title, or a held edit's of an opening post. A view that
 * knows more widens them: `replaces`, the post a held edit is of, whose
 * files a chat edit keeps, so its words may be blank beside them.
 */
export const to_cord_hold_edit_rules = (
	hold: CordHoldJson,
	kind: CordKnownSpace['kind'],
	replaces?: CordHoldReplacesJson | null
): CordHoldEditRules =>
	kind === 'chat'
		? {
				max: CORD_CHAT_MESSAGE_MAX,
				allow_blank: hold.attachments.length > 0 || (replaces?.attachment_count ?? 0) > 0
			}
		: hold.title === null
			? { max: CORD_FORUM_POST_MAX, allow_blank: false }
			: { max: CORD_FORUM_POST_MAX, allow_blank: false, title: hold.title };
