/**
 * Action specs for the cord actions `cordd` defines: creating, listing,
 * reading, and renaming cords, the instance admins' ops list, a cord's invite
 * links (including newcomer links and their redemption), its members, its
 * spaces, its chat spaces' messages and read state, and its forum spaces'
 * threads, posts, and read state.
 *
 * The server's handlers are in `crates/cord_server/src/cord_actions.rs`,
 * `invite/actions.rs`, `cord_member_actions.rs`, `cord_space_actions.rs`,
 * `cord_chat_actions.rs`, and `cord_forum_actions.rs`; these specs are their
 * wire contract, which the frontend RPC client and the generated action types
 * read. Authorization beyond the spec-level gates (cord membership and role,
 * the global admin grant) is the server's.
 *
 * @module
 */

import {
	array,
	boolean,
	check,
	check_at,
	integer,
	literal,
	max_length,
	max_value,
	message,
	min_length,
	min_value,
	nullable,
	number,
	object,
	literals,
	optional,
	pipe,
	safe_integer,
	string,
	tagged_union,
	transform,
	with_default_fn,
	void as fuz_void,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';
import { meta } from '@fuzdev/fuz_schema/meta.ts';
// bring in the `sensitivity` and `invalid_reason` keys of `SchemaMeta` (declaration merging)
import type {} from '@fuzdev/fuz_app/sensitivity.ts';
import type {} from '@fuzdev/fuz_app/schema_meta.ts';
import type {} from '@fuzdev/fuz_app/id_access.ts';
import {
	ActingActor,
	FactHashSchema,
	Timestamp,
	Username,
	Uuid,
	bounded_string
} from '@fuzdev/fuz_app/primitive_schemas.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import type {
	ActionSpecUnion,
	RemoteNotificationActionSpec,
	RequestResponseActionSpec
} from '@fuzdev/fuz_app/actions/action_spec.ts';

import { CordRole } from './cord_roles.ts';
import { create_cord_text_body_schema } from './cord_text.ts';

/** Error reason: no such cord, or the caller isn't in it. */
export const ERROR_CORD_NOT_FOUND = 'cord_not_found';
/** Error reason: only instance admins create cords. */
export const ERROR_CORD_CREATE_FORBIDDEN = 'cord_create_forbidden';
/** Error reason: only the cord's owner or stewards may change it. */
export const ERROR_CORD_UPDATE_FORBIDDEN = 'cord_update_forbidden';
/**
 * Error reason: the cord name is missing, not a string, empty, too long, or
 * has a forbidden or misplaced character. The `name` field of `cord_create`
 * and `cord_update` declares it, so every refusal of the field carries it.
 */
export const ERROR_CORD_NAME_INVALID = 'cord_name_invalid';
/** Error reason: no invite link has that token (or id, on this cord). */
export const ERROR_CORD_INVITE_NOT_FOUND = 'cord_invite_not_found';
/** Error reason: the invite link was revoked, or ended because its minter can no longer make it. */
export const ERROR_CORD_INVITE_REVOKED = 'cord_invite_revoked';
/** Error reason: the invite link has expired. */
export const ERROR_CORD_INVITE_EXPIRED = 'cord_invite_expired';
/** Error reason: the invite link has no uses left. */
export const ERROR_CORD_INVITE_EXHAUSTED = 'cord_invite_exhausted';
/** Error reason: only the cord's owner or stewards manage its invite links. */
export const ERROR_CORD_INVITE_FORBIDDEN = 'cord_invite_forbidden';
/**
 * Error reason: a link that admits newcomers has an expiry past
 * `CORD_INVITE_NEWCOMER_EXPIRES_IN_SECONDS_MAX`. The bounds every link keeps
 * are the schema's, refused at params validation with no reason.
 */
export const ERROR_CORD_INVITE_INVALID = 'cord_invite_invalid';
/** Error reason: only instance admins mint links that admit newcomers. */
export const ERROR_CORD_INVITE_NEWCOMER_FORBIDDEN = 'cord_invite_newcomer_forbidden';
/** Error reason: a link that admits newcomers needs both an expiry and a use limit. */
export const ERROR_CORD_INVITE_NEWCOMER_UNBOUNDED = 'cord_invite_newcomer_unbounded';
/** Error reason: the link is for people who already have an account. */
export const ERROR_CORD_INVITE_NOT_FOR_NEWCOMERS = 'cord_invite_not_for_newcomers';
/** Error reason: the username breaks the instance's username rules. */
export const ERROR_CORD_INVITE_USERNAME_INVALID = 'cord_invite_username_invalid';
/** Error reason: an account has the username, or an invite reserves it. */
export const ERROR_CORD_INVITE_USERNAME_UNAVAILABLE = 'cord_invite_username_unavailable';
/** Error reason: the target isn't a member of the cord. */
export const ERROR_CORD_MEMBER_NOT_FOUND = 'cord_member_not_found';
/** Error reason: the caller's cord role can't make this change. */
export const ERROR_CORD_MEMBER_FORBIDDEN = 'cord_member_forbidden';
/** Error reason: the change would leave the cord with no owner. */
export const ERROR_CORD_LAST_OWNER = 'cord_last_owner';
/** Error reason: `cord_member_remove` named the caller; a member takes themself out with `cord_leave`. */
export const ERROR_CORD_MEMBER_REMOVE_SELF = 'cord_member_remove_self';
/** Error reason: `cord_member_ban` named the caller, or another actor of the caller's own account. */
export const ERROR_CORD_MEMBER_BAN_SELF = 'cord_member_ban_self';
/** Error reason: the caller's account is banned from the cord, so no link brings them back in. */
export const ERROR_CORD_BANNED = 'cord_banned';
/** Error reason: no live space under the cord has that id. */
export const ERROR_CORD_SPACE_NOT_FOUND = 'cord_space_not_found';
/** Error reason: only the cord's owner or stewards manage its spaces. */
export const ERROR_CORD_SPACE_FORBIDDEN = 'cord_space_forbidden';
/**
 * Error reason: the space name is missing, not a string, empty, too long, or
 * has a forbidden or misplaced character. The `name` field of
 * `cord_space_create` and `cord_space_update` declares it, so every refusal
 * of the field carries it.
 */
export const ERROR_CORD_SPACE_NAME_INVALID = 'cord_space_name_invalid';
/** Error reason: the cord already holds `CORD_SPACE_COUNT_MAX` live spaces. */
export const ERROR_CORD_SPACE_LIMIT_REACHED = 'cord_space_limit_reached';
/**
 * Error reason: the message body is missing, not a string, too long, or
 * blank on a message that carries no file — every refusal of `body` on
 * `cord_chat_message_create` and `cord_chat_message_update`.
 */
export const ERROR_CORD_CHAT_MESSAGE_BODY_INVALID = 'cord_chat_message_body_invalid';
/**
 * Error reason: a create's `attachments` isn't a list of 1 to
 * `CORD_ATTACHMENT_MAX` files with a fact hash, a file name, and a
 * content type each; also the upload route's refusal of its `name` or
 * `content_type`.
 */
export const ERROR_CORD_CHAT_ATTACHMENT_INVALID = 'cord_chat_attachment_invalid';
/**
 * Error reason: a create names a file its author didn't upload, or one the
 * server doesn't have; the two read the same.
 */
export const ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD = 'cord_chat_attachment_not_held';
/**
 * Error reason: the attachment read's one refusal (`404`), whatever it
 * refused: no such cord, space, message, or file, one deleted, or one the
 * reader may not see.
 */
export const ERROR_CORD_CHAT_ATTACHMENT_NOT_FOUND = 'cord_chat_attachment_not_found';
/**
 * Error reason: the uploader has an upload in flight already (`429`), or the
 * server is at its bound on uploads in flight (`503`, with `Retry-After`).
 */
export const ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY = 'cord_chat_attachment_upload_busy';
/** Error reason: the upload's body took too long to arrive (`408`); nothing is stored. */
export const ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_TIMEOUT = 'cord_chat_attachment_upload_timeout';
/**
 * Error reason: the upload's body broke off before its end, the connection
 * cut (`400`); nothing is stored.
 */
export const ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_INCOMPLETE =
	'cord_chat_attachment_upload_incomplete';
/** Error reason: no message of the chat space has that id, or, for an edit, it's deleted. */
export const ERROR_CORD_CHAT_MESSAGE_NOT_FOUND = 'cord_chat_message_not_found';
/**
 * Error reason: the message isn't the caller's to edit, or its author's role
 * in the cord is beyond the caller's to delete.
 */
export const ERROR_CORD_CHAT_MESSAGE_FORBIDDEN = 'cord_chat_message_forbidden';
/**
 * Error reason: the thread title is missing, not a string, empty, too long,
 * or has a forbidden or misplaced character — every refusal of `title` on
 * `cord_forum_thread_create`, and on `cord_forum_post_update`, where it's
 * also one given for a reply.
 */
export const ERROR_CORD_FORUM_THREAD_TITLE_INVALID = 'cord_forum_thread_title_invalid';
/**
 * Error reason: the post body is missing, not a string, blank, or too long —
 * every refusal of `body` on `cord_forum_thread_create`,
 * `cord_forum_post_create`, and `cord_forum_post_update`.
 */
export const ERROR_CORD_FORUM_POST_BODY_INVALID = 'cord_forum_post_body_invalid';
/** Error reason: no thread of the forum space has that id, or every post of the one that does is deleted. */
export const ERROR_CORD_FORUM_THREAD_NOT_FOUND = 'cord_forum_thread_not_found';
/** Error reason: no post of the forum space has that id, or, for an edit, it's deleted. */
export const ERROR_CORD_FORUM_POST_NOT_FOUND = 'cord_forum_post_not_found';
/**
 * Error reason: the post isn't the caller's to edit, or its author's role in
 * the cord is beyond the caller's to delete.
 */
export const ERROR_CORD_FORUM_POST_FORBIDDEN = 'cord_forum_post_forbidden';
/** Error reason: only an owner or steward pins or locks a thread. */
export const ERROR_CORD_FORUM_THREAD_FORBIDDEN = 'cord_forum_thread_forbidden';
/** Error reason: the thread is locked, where only an owner or steward replies or edits. */
export const ERROR_CORD_FORUM_THREAD_LOCKED = 'cord_forum_thread_locked';
/** Error reason: only the cord's owners change whether its posts wait. */
export const ERROR_CORD_APPROVAL_FORBIDDEN = 'cord_approval_forbidden';
/**
 * Error reason: no held post the caller may read has that id in the space,
 * or it's no longer there to act on: approved, withdrawn, erased, or, to a
 * refusal, refused already.
 */
export const ERROR_CORD_HOLD_NOT_FOUND = 'cord_hold_not_found';
/** Error reason: nobody decides their own post. */
export const ERROR_CORD_HOLD_OWN = 'cord_hold_own';
/** Error reason: the waiting post changed since the decider read it: new words, or another decision. */
export const ERROR_CORD_HOLD_CHANGED = 'cord_hold_changed';
/**
 * Error reason: the waiting post's author can no longer post there: they
 * left the cord, were removed or banned, or can no longer see the space.
 */
export const ERROR_CORD_HOLD_AUTHOR_CANNOT_POST = 'cord_hold_author_cannot_post';
/**
 * Error reason: the author already has as many posts waiting in the cord as
 * they may (`CORD_HOLD_PER_AUTHOR_MAX`), so another can't wait, nor a refused
 * one be sent again.
 */
export const ERROR_CORD_HOLD_LIMIT_REACHED = 'cord_hold_limit_reached';
/**
 * Error reason: a create repeats the nonce of a post that wasn't approved:
 * refused, withdrawn or dismissed by its author, or refused and since erased.
 */
export const ERROR_CORD_POST_NOT_APPROVED = 'cord_post_not_approved';

/** The shortest expiry an invite link may be given, in seconds; the twin of the server's constant. */
export const CORD_INVITE_EXPIRES_IN_SECONDS_MIN = 60;
/** The longest expiry an invite link may be given, in seconds (365 days). */
export const CORD_INVITE_EXPIRES_IN_SECONDS_MAX = 365 * 24 * 60 * 60;
/** The longest expiry a link that admits newcomers may be given, in seconds (30 days); the twin of the server's constant. */
export const CORD_INVITE_NEWCOMER_EXPIRES_IN_SECONDS_MAX = 30 * 24 * 60 * 60;
/**
 * How long after a newcomer link expires a newcomer who redeemed it before
 * then may still accept it, in seconds (one hour); the twin of the server's
 * constant.
 */
export const CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS = 60 * 60;
/**
 * How long a newcomer link's redemption holds its username for the
 * newcomer's signup, in seconds (one hour); the twin of the server's
 * constant. A reservation still unclaimed then is released and its use
 * refunded to the link; redeeming the username again doesn't extend it.
 */
export const CORD_INVITE_REDEMPTION_HOLD_SECONDS = 60 * 60;
/** The most uses an invite link may be given. */
export const CORD_INVITE_MAX_USES_MAX = 1000;
/** The longest invite token the server looks up; the twin of the server's constant. */
export const CORD_INVITE_TOKEN_LENGTH_MAX = 128;
/**
 * The most `cord_invite_redeem` calls one IP may make per
 * `CORD_INVITE_REDEEM_RATE_LIMIT_WINDOW_MS`, on top of the IP budget the
 * public actions share; the twin of the server's constant.
 */
export const CORD_INVITE_REDEEM_RATE_LIMIT_MAX_ATTEMPTS = 10;
/** The window of `CORD_INVITE_REDEEM_RATE_LIMIT_MAX_ATTEMPTS`, in milliseconds (15 minutes); the twin of the server's constant. */
export const CORD_INVITE_REDEEM_RATE_LIMIT_WINDOW_MS = 15 * 60_000;

/** The longest cord name, in characters; the twin of the server's constant. */
export const CORD_NAME_LENGTH_MAX = 100;

/** The longest space name, in characters; the twin of the server's constant. */
export const CORD_SPACE_NAME_LENGTH_MAX = 100;

/** The most live spaces a cord may hold; the twin of the server's constant. */
export const CORD_SPACE_COUNT_MAX = 50;

/**
 * The most actors one `cord_space_create`, `cord_space_member_add`, or
 * `cord_space_member_remove` names; the twin of the server's constant.
 */
export const CORD_SPACE_MEMBER_IDS_MAX = 100;

/**
 * The longest chat message, in code points after trimming (`cord_text.ts`);
 * the twin of the server's constant.
 */
export const CORD_CHAT_MESSAGE_MAX = 4000;

/** The largest file a message carries, in bytes (25 MiB); the twin of the server's constant. */
export const CORD_ATTACHMENT_SIZE_MAX = 25 * 1024 * 1024;

/** The most files one message carries; the twin of the server's constant. */
export const CORD_ATTACHMENT_MAX = 10;

/** The longest file name, in characters, under the cord name rules; the twin of the server's constant. */
export const CORD_ATTACHMENT_NAME_MAX = 255;

/** The longest declared content type of a file, in characters; the twin of the server's constant. */
export const CORD_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX = 255;

/**
 * The content types a file is served inline as, raster images a browser runs
 * nothing in; every other type, SVG included, is served as a download. The
 * twin of the server's constant.
 */
export const CORD_ATTACHMENT_INLINE_CONTENT_TYPES = [
	'image/png',
	'image/jpeg',
	'image/gif',
	'image/webp',
	'image/avif'
] as const;

/** Where the attachment routes are: the upload, and each file's read below it. */
export const CORD_CHAT_ATTACHMENTS_PATH = '/api/attachments';

/**
 * The path a message's file is read at, by its message and its place in it:
 * `GET`, behind the chat gate, `404` for anything it may not serve.
 *
 * @param cord_id - the message's cord
 * @param space_id - the message's chat space
 * @param message_id - the message
 * @param ordinal - the file's place in the message, from 0
 * @returns the path, under `CORD_CHAT_ATTACHMENTS_PATH`
 */
export const to_cord_chat_attachment_path = (
	cord_id: string,
	space_id: string,
	message_id: string,
	ordinal: number
): string => `${CORD_CHAT_ATTACHMENTS_PATH}/${cord_id}/${space_id}/${message_id}/${ordinal}`;

/** The path segment between a space and a waiting post in a held file's path. */
export const CORD_HELD_ATTACHMENTS_SEGMENT = 'holds';

/**
 * The path a waiting post's file is read at, by the post and the file's
 * place in it: `GET`, to the post's author and the cord's owners and
 * stewards alone, `404` for anything it may not serve.
 *
 * @param cord_id - the post's cord
 * @param space_id - the post's space
 * @param hold_id - the waiting post
 * @param ordinal - the file's place in the post, from 0
 * @returns the path, under `CORD_CHAT_ATTACHMENTS_PATH`
 */
export const to_cord_held_attachment_path = (
	cord_id: string,
	space_id: string,
	hold_id: string,
	ordinal: number
): string =>
	`${CORD_CHAT_ATTACHMENTS_PATH}/${cord_id}/${space_id}/${CORD_HELD_ATTACHMENTS_SEGMENT}/${hold_id}/${ordinal}`;

/**
 * The most posts one author keeps waiting for approval in one cord; the twin
 * of the server's constant.
 */
export const CORD_HOLD_PER_AUTHOR_MAX = 20;

/**
 * The most holds one `cord_hold_context_list` names; the twin of the
 * server's constant. A reader with more asks in batches.
 */
export const CORD_HOLD_CONTEXT_IDS_MAX = 50;

/**
 * How long a refused post keeps its words and files for its author, in
 * seconds from the refusal (30 days), before they're erased; the twin of the
 * server's constant.
 */
export const CORD_HOLD_REFUSED_KEEP_SECONDS = 30 * 24 * 60 * 60;

/** How many messages `cord_chat_message_list` answers by default; the twin of the server's constant. */
export const CORD_CHAT_MESSAGE_LIST_LIMIT_DEFAULT = 50;

/** The most messages one `cord_chat_message_list` answers; the twin of the server's constant. */
export const CORD_CHAT_MESSAGE_LIST_LIMIT_MAX = 200;

/**
 * The most actors one chat message or forum post mentions; past it, the
 * names written later in its body mention no one. The twin of the server's
 * constant.
 */
export const CORD_MENTION_MAX = 20;

/** The longest nonce, in characters; the twin of the server's constant. */
export const CORD_NONCE_LENGTH_MAX = 64;

/**
 * The most unread messages `cord_chat_unread_list` counts in one chat space;
 * past it, a count reads as this many. The twin of the server's constant.
 */
export const CORD_CHAT_UNREAD_COUNT_MAX = 100;

/** The longest thread title, in characters, under the cord name rules; the twin of the server's constant. */
export const CORD_FORUM_THREAD_TITLE_LENGTH_MAX = 200;

/**
 * The longest forum post, in code points after trimming (`cord_text.ts`);
 * the twin of the server's constant.
 */
export const CORD_FORUM_POST_MAX = 10000;

/** How many threads `cord_forum_thread_list` and `cord_forum_thread_change_list` answer by default; the twin of the server's constant. */
export const CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT = 50;

/** The most threads one `cord_forum_thread_list` or `cord_forum_thread_change_list` answers; the twin of the server's constant. */
export const CORD_FORUM_THREAD_LIST_LIMIT_MAX = 100;

/** How many posts `cord_forum_post_list` and `cord_forum_post_change_list` answer by default; the twin of the server's constant. */
export const CORD_FORUM_POST_LIST_LIMIT_DEFAULT = 100;

/** The most posts one `cord_forum_post_list` or `cord_forum_post_change_list` answers; the twin of the server's constant. */
export const CORD_FORUM_POST_LIST_LIMIT_MAX = 200;

/** The most posts one `cord_forum_read_set` names; the twin of the server's constant. */
export const CORD_FORUM_READ_SEQS_MAX = 200;

/** The most threads `cord_forum_unread_list` answers for one forum; the twin of the server's constant. */
export const CORD_FORUM_UNREAD_THREADS_MAX = 100;

/**
 * The most unread posts `cord_forum_unread_list` and `cord_forum_thread_list`
 * name in one thread; the twin of the server's constant.
 */
export const CORD_FORUM_UNREAD_SEQS_MAX = 100;

/**
 * The most cords one socket watches at once (`presence_watch`), and the most
 * it holds (`presence_hold`); the twin of the server's constant. A watch or a
 * hold past it is refused `presence_watch_limit` or `presence_hold_limit`,
 * admitting none of its cords.
 */
export const CORD_SUBSCRIPTION_MAX = 256;

/**
 * The most people present in one cord's set at once: actors, not tabs, since
 * a member's tabs are one presence. A `presence_hold` that would add one more
 * holds nothing in that cord. The twin of the server's constant.
 */
export const CORD_ROSTER_MEMBER_MAX = 512;

/** The most cords one `cord_presence_set` names; the twin of the server's constant. */
export const CORD_PRESENCE_CORDS_MAX = 256;

/**
 * The most members a line seats, the full mesh's voice size; the twin of the
 * server's constant. A join past it is refused `room_full`.
 */
export const CORD_LINE_MEMBER_MAX = 8;

/**
 * The most former members `cord_former_member_list` answers, the most recent
 * leavers; the twin of the server's constant.
 */
export const CORD_FORMER_MEMBER_LIST_MAX = 200;

/**
 * Characters refused anywhere in a cord name beside the control characters,
 * as inclusive code point ranges.
 *
 * The formula: (Cf ∪ `Default_Ignorable_Code_Point` ∪ {U+2028, U+2029}) −
 * {U+200C, U+200D} − [U+FE00, U+FE0F], as of Unicode 17, with the control
 * characters (Cc) refused separately. That is every format character, every
 * character Unicode says to render invisibly when unsupported (zero-width
 * spaces, bidi marks, overrides and isolates, fillers, tags, the byte order
 * mark, unassigned default-ignorables), and the line and paragraph
 * separators, except:
 *
 * - the join characters U+200C (ZWNJ) and U+200D (ZWJ), which Persian
 *   spelling, Indic conjuncts, and joined emoji need, allowed under the
 *   placement rule (`has_stray_cord_name_joiner`)
 * - the variation selectors U+FE00–FE0F, which emoji need
 *
 * The tag characters stay refused, at the cost of the three subdivision
 * flags (England, Scotland, Wales).
 *
 * Explicit rather than property escapes so it can't drift with the JS
 * engine's Unicode version. It must stay identical to
 * `CORD_NAME_FORBIDDEN_CHAR_RANGES` in the server's `cord_queries.rs`; a unit
 * test checks that, and checks the list against the formula in both
 * directions.
 */
export const CORD_NAME_FORBIDDEN_CHAR_RANGES: ReadonlyArray<readonly [number, number]> = [
	[0x00ad, 0x00ad], // soft hyphen
	[0x034f, 0x034f], // combining grapheme joiner
	[0x0600, 0x0605], // Arabic number signs (Cf)
	[0x061c, 0x061c], // Arabic letter mark
	[0x06dd, 0x06dd], // Arabic end of ayah (Cf)
	[0x070f, 0x070f], // Syriac abbreviation mark (Cf)
	[0x0890, 0x0891], // Arabic pound and piastre marks (Cf)
	[0x08e2, 0x08e2], // Arabic disputed end of ayah (Cf)
	[0x115f, 0x1160], // Hangul choseong and jungseong fillers
	[0x17b4, 0x17b5], // Khmer inherent vowels
	[0x180b, 0x180f], // Mongolian variation selectors and vowel separator
	[0x200b, 0x200b], // zero-width space
	[0x200e, 0x200f], // left-to-right and right-to-left marks
	[0x2028, 0x2029], // line and paragraph separators (Zl, Zp)
	[0x202a, 0x202e], // bidirectional embeddings and overrides
	[0x2060, 0x206f], // word joiner, invisible operators, bidi isolates, deprecated formats
	[0x3164, 0x3164], // Hangul filler
	[0xfeff, 0xfeff], // byte order mark
	[0xffa0, 0xffa0], // halfwidth Hangul filler
	[0xfff0, 0xfff8], // unassigned, default-ignorable
	[0xfff9, 0xfffb], // interlinear annotation marks
	[0x110bd, 0x110bd], // Kaithi number sign (Cf)
	[0x110cd, 0x110cd], // Kaithi number sign above (Cf)
	[0x13430, 0x1343f], // Egyptian hieroglyph format controls (Cf)
	[0x1bca0, 0x1bca3], // shorthand format controls
	[0x1d173, 0x1d17a], // musical symbol format controls
	[0xe0000, 0xe0fff] // tags and supplementary variation selectors
];

/** The two join characters: U+200C (zero-width non-joiner) and U+200D (zero-width joiner). */
export const CORD_NAME_JOIN_CHARS: ReadonlyArray<string> = ['\u200C', '\u200D'];

/**
 * Whether a character may never appear in a cord name: a control character
 * (Cc, which covers `\n`, `\t`, and U+0085), one of
 * `CORD_NAME_FORBIDDEN_CHAR_RANGES`, or a lone surrogate. The twin of the server's
 * `is_forbidden_cord_name_char`.
 */
export const is_forbidden_cord_name_char = (c: string): boolean => {
	const code = c.codePointAt(0);
	if (code === undefined) return false;
	// Cc: C0 controls, DEL, and C1 controls, as Rust's `char::is_control`
	if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
	// a lone surrogate: JS strings can hold one, but it isn't a Unicode scalar
	// value, so the server's JSON parser refuses it and a Rust `String` can
	// never contain one (no server-side twin of this check is needed)
	if (code >= 0xd800 && code <= 0xdfff) return true;
	return CORD_NAME_FORBIDDEN_CHAR_RANGES.some(([start, end]) => code >= start && code <= end);
};

/**
 * Whether a join character in `chars` (code points) sits where it only pads:
 * at either end, or beside whitespace or another join character. The twin of
 * the server's `has_stray_cord_name_joiner`; `\s` differs from Rust's
 * `char::is_whitespace` only on U+FEFF and U+0085, both refused before this
 * runs.
 */
export const has_stray_cord_name_joiner = (chars: ReadonlyArray<string>): boolean => {
	const is_join = (c: string): boolean => CORD_NAME_JOIN_CHARS.includes(c);
	const pads = (c: string | undefined): boolean => c === undefined || /\s/u.test(c) || is_join(c);
	return chars.some((c, i) => is_join(c) && (pads(chars[i - 1]) || pads(chars[i + 1])));
};

/**
 * A name under the cord name rules, validated as the server does and in the
 * same order: no forbidden character anywhere (checked before trimming, so
 * the twins agree even where JS and Rust trim different characters: JS
 * strips U+FEFF and Rust strips U+0085, and both are forbidden), then trimmed
 * and non-empty, then no stray join character, then at most `length_max`
 * characters counted by code point. The twin of the server's
 * `validate_name_under_cord_rules`.
 */
const create_cord_name_schema = (length_max: number) =>
	pipe(
		pipe(
			string,
			message(
				check((s: string) => !Array.from(s).some(is_forbidden_cord_name_char)),
				'name must not contain invisible, control, or line-breaking characters'
			),
			transform((s: string) => s.trim()),
			message(
				check((s: string) => s.length > 0),
				'name is required'
			),
			message(
				check((s: string) => !has_stray_cord_name_joiner(Array.from(s))),
				'name must not have a joining character at an edge, by a space, or doubled'
			)
		),
		message(
			check((s: string) => Array.from(s).length <= length_max),
			`name must be at most ${length_max} characters`
		)
	);

/** A cord's name: the cord name rules, at most `CORD_NAME_LENGTH_MAX` characters. */
export const CordName = create_cord_name_schema(CORD_NAME_LENGTH_MAX);
export type CordName = Infer<typeof CordName>;

/** A space's name: the cord name rules, at most `CORD_SPACE_NAME_LENGTH_MAX` characters. */
export const CordSpaceName = create_cord_name_schema(CORD_SPACE_NAME_LENGTH_MAX);
export type CordSpaceName = Infer<typeof CordSpaceName>;

/**
 * A file's name: the cord name rules, at most
 * `CORD_ATTACHMENT_NAME_MAX` characters. The twin of the server's
 * `validate_cord_attachment_name`.
 */
export const CordAttachmentName = create_cord_name_schema(CORD_ATTACHMENT_NAME_MAX);
export type CordAttachmentName = Infer<typeof CordAttachmentName>;

/**
 * A thread's title: the cord name rules, at most
 * `CORD_FORUM_THREAD_TITLE_LENGTH_MAX` characters. The twin of the server's
 * `validate_cord_forum_thread_title`.
 */
export const CordForumThreadTitle = create_cord_name_schema(CORD_FORUM_THREAD_TITLE_LENGTH_MAX);
export type CordForumThreadTitle = Infer<typeof CordForumThreadTitle>;

/**
 * A file's declared content type: a lowercase `type/subtype`, each a token
 * of ASCII letters, digits, and `!#$&^_.+-` starting with a letter or digit,
 * no parameters, at most `CORD_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX`
 * characters. The twin of the server's `is_cord_attachment_content_type`.
 */
export const CordAttachmentContentType = pipe(
	string,
	message(
		check(
			(s: string) =>
				s.length <= CORD_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX &&
				/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(s)
		),
		'a content type is a lowercase type/subtype'
	)
);
export type CordAttachmentContentType = Infer<typeof CordAttachmentContentType>;

const Int = pipe(number, safe_integer);

/**
 * A cord as one of its members sees it, with the caller's role in it.
 * `approval_required` is the cord's own approval switch: while it's on, its
 * members' posts wait for an owner's or steward's approval (a space's
 * `posts_wait` says whether the caller's do).
 */
export const CordJson = object({
	id: Uuid,
	name: string,
	role: CordRole,
	approval_required: boolean,
	created_at: Timestamp
});
export type CordJson = Infer<typeof CordJson>;

/** A cord in the instance admins' ops list. */
export const CordAdminJson = object({
	id: Uuid,
	name: string,
	member_count: Int,
	created_at: Timestamp
});
export type CordAdminJson = Infer<typeof CordAdminJson>;

/**
 * An invite link's state: usable, or why not. A revoked link reports
 * `revoked` even once expired, and an expired one `expired` even once used
 * up.
 */
export const CordInviteStatus = literals(['active', 'revoked', 'expired', 'exhausted']);
export type CordInviteStatus = Infer<typeof CordInviteStatus>;

/**
 * An invite link as its cord's owner and stewards see it. Never carries the
 * token, which is shown once, when the link is created.
 */
export const CordInviteJson = object({
	id: Uuid,
	cord_id: Uuid,
	role: CordRole,
	/** Whether the link can bring someone with no account onto the instance. */
	admits_newcomers: boolean,
	created_by: nullable(Uuid),
	created_at: Timestamp,
	expires_at: nullable(Timestamp),
	max_uses: nullable(Int),
	use_count: Int,
	revoked_at: nullable(Timestamp),
	status: CordInviteStatus,
	/**
	 * How many times the link was redeemed for a newcomer; each spent a use,
	 * refunded if its hold ran out before the newcomer signed up.
	 */
	redemption_count: Int,
	/** How many of those newcomers have since accepted the link. */
	redemption_accepted_count: Int
});
export type CordInviteJson = Infer<typeof CordInviteJson>;

/** A member of a cord as its members see them. */
export const CordMemberJson = object({
	actor_id: Uuid,
	username: string,
	/** The actor's name, or `null` when it's blank. */
	display_name: nullable(string),
	role: CordRole
});
export type CordMemberJson = Infer<typeof CordMemberJson>;

/**
 * A former member as the cord's owners and stewards see them: someone who held
 * a role on the cord and whose account holds none now. Never an account id.
 */
export const CordFormerMemberJson = object({
	actor_id: Uuid,
	username: string,
	/** The actor's name, or `null` when it's blank. */
	display_name: nullable(string),
	/** The role they last held; banning them takes a role that can remove it. */
	role: CordRole,
	/** When that role ended. */
	left_at: Timestamp
});
export type CordFormerMemberJson = Infer<typeof CordFormerMemberJson>;

/** A ban as the cord's owners and stewards see it. Never an account id. */
export const CordBanJson = object({
	/** The actor the ban was made against. */
	actor_id: Uuid,
	username: string,
	/** The actor's name, or `null` when it's blank. */
	display_name: nullable(string),
	created_at: Timestamp,
	/** The owner or steward who banned, `null` once their actor is gone. */
	created_by: nullable(Uuid),
	/** The banner's role when they banned; lifting the ban takes at least it. */
	banned_as: CordRole
});
export type CordBanJson = Infer<typeof CordBanJson>;

/**
 * What a space is; the twin of the server's `CordSpaceKind`. A `line` is a
 * live room: voice, video, screenshare, and text that isn't kept. A `chat`
 * keeps its messages in order, for the cord's members to read and write. A
 * `forum` holds threads, each a tree of posts below its opening one.
 *
 * Closed on what a client sends (`cord_space_create`), and open on what it
 * reads: a space answered carries its kind as any string
 * (`CordSpaceJson`), so a client built before a kind existed parses a list
 * holding one and drops it, as it drops a kind it doesn't mount
 * (`is_cord_known_space`).
 */
export const CordSpaceKind = literals(['line', 'chat', 'forum']);
export type CordSpaceKind = Infer<typeof CordSpaceKind>;

/**
 * Which space kinds a build mounts, a flag per `CordSpaceKind`; the twin of
 * the server's `CordKindMounts`, whose fields `cord_action_specs.test.ts`
 * holds to these keys. A frontend names its mounts in code, as a server
 * binary does, matching the server it talks to: a kind it leaves out sends
 * no verbs (`to_cord_action_specs`) and shows no spaces.
 */
export type CordKindMounts = Readonly<Record<CordSpaceKind, boolean>>;

/** Every kind, as `cordd` mounts them and cord's own build shows them. */
export const CORD_KIND_MOUNTS_ALL: CordKindMounts = Object.freeze({
	line: true,
	chat: true,
	forum: true
});

/**
 * A space's own approval switch: `cord`, its posts waiting when the cord's
 * switch says so, or `always`, whatever the cord's says.
 */
export const CordSpaceApproval = literals(['cord', 'always']);
export type CordSpaceApproval = Infer<typeof CordSpaceApproval>;

/**
 * A space in a cord, as the cord's members see it. A `restricted` one is seen
 * only by the members listed on it (`cord_space_member_list`) and by the
 * cord's owners and stewards, always; anyone else is never answered it.
 * Its `kind` is any string, so a server with a kind this client doesn't know
 * can still answer it (`CordSpaceKind`); a client keeps only the spaces of
 * the kinds it knows and mounts (`is_cord_known_space`), as
 * `CordKnownSpace`, and no view meets another kind. `approval` is its own
 * approval switch, and `posts_wait` whether a post of the caller's there
 * waits for approval now, both switches and the caller's role weighed: the
 * cord's owners and stewards never wait, and a line never asks.
 */
export const CordSpaceJson = object({
	id: Uuid,
	cord_id: Uuid,
	kind: string,
	name: string,
	restricted: boolean,
	approval: CordSpaceApproval,
	posts_wait: boolean,
	created_at: Timestamp
});
export type CordSpaceJson = Infer<typeof CordSpaceJson>;

/** A space of a kind this client knows: what the views are given. */
export type CordKnownSpace = Omit<CordSpaceJson, 'kind'> & { readonly kind: CordSpaceKind };

/**
 * Whether `space` is of a kind this client knows and `mounts` mounts: the
 * one test a space answered passes before a view meets it.
 *
 * @param space - a space as the server answered it
 * @param mounts - the space kinds the build mounts
 * @returns whether `space` is a `CordKnownSpace` the build shows
 */
export const is_cord_known_space = (
	space: CordSpaceJson,
	mounts: CordKindMounts
): space is CordKnownSpace =>
	(CordSpaceKind.def as ReadonlyArray<string>).includes(space.kind) &&
	mounts[space.kind as CordSpaceKind];

/**
 * A chat message's body: the rules every written text keeps
 * (`create_cord_text_body_schema`), at most `CORD_CHAT_MESSAGE_MAX` code
 * points. The twin of the server's `validate_cord_chat_message_body` for a
 * message that carries a file: a blank body is the empty string here, which
 * `CordChatMessageCreateInput` refuses with no file, and the server refuses
 * on an edit of a message with none.
 */
export const CordChatMessageBody = create_cord_text_body_schema(CORD_CHAT_MESSAGE_MAX, 'a message');
export type CordChatMessageBody = Infer<typeof CordChatMessageBody>;

/**
 * A forum post's body: the rules every written text keeps
 * (`create_cord_text_body_schema`), at most `CORD_FORUM_POST_MAX` code
 * points, and never blank. The twin of the server's
 * `validate_cord_forum_post_body`.
 */
export const CordForumPostBody = pipe(
	create_cord_text_body_schema(CORD_FORUM_POST_MAX, 'a post'),
	message(
		check((s: string) => s !== ''),
		'a post needs something to show'
	)
);
export type CordForumPostBody = Infer<typeof CordForumPostBody>;

/**
 * A nonce: the key its author's client mints for each thing it sends, 1 to
 * `CORD_NONCE_LENGTH_MAX` ASCII letters, digits, `-`, and `_` (a UUID from
 * `crypto.randomUUID()` among them). What a repeat answers is each kind's
 * own: a chat message create answers the message it first wrote, so a
 * retried send posts once, and a line's text and reactions use it as a
 * key. The twin of the server's `is_cord_nonce`. Not an id: it names
 * nothing a caller could reach but their own writing.
 */
export const CordNonce = pipe(
	string,
	message(
		check(
			(s: string) =>
				s.length >= 1 && s.length <= CORD_NONCE_LENGTH_MAX && /^[A-Za-z0-9_-]+$/.test(s)
		),
		`a nonce is 1 to ${CORD_NONCE_LENGTH_MAX} ASCII letters, digits, '-', and '_'`
	)
);
export type CordNonce = Infer<typeof CordNonce>;

/**
 * The emoji a member may react to a message with, in the order a
 * message's reactions are answered; the twin of the server's
 * `CORD_REACTION_EMOJIS`. Each is compared as written, its variation
 * selector included (the heart is U+2764 U+FE0F).
 */
export const CORD_REACTION_EMOJIS = [
	'\u{1F44D}',
	'\u{2764}\u{FE0F}',
	'\u{1F602}',
	'\u{1F62E}',
	'\u{1F622}',
	'\u{1F389}',
	'\u{1F440}'
] as const;

/** One of the reaction palette's emoji, exactly: anything else is refused at the params. */
export const CordReactionEmoji = literals(CORD_REACTION_EMOJIS);
export type CordReactionEmoji = Infer<typeof CordReactionEmoji>;

/**
 * One emoji's reactions to a message: who reacted with it, at least one, in
 * the order they reacted, then by id.
 */
export const CordChatReactionJson = object({
	emoji: CordReactionEmoji,
	actor_ids: pipe(array(Uuid), min_length(1))
});
export type CordChatReactionJson = Infer<typeof CordChatReactionJson>;

/**
 * A message's reactions: each palette emoji someone reacted with, in the
 * palette's order, empty once the message is deleted.
 */
export const CordChatReactions = pipe(
	array(CordChatReactionJson),
	max_length(CORD_REACTION_EMOJIS.length)
);

/**
 * A file a chat message carries: its place in the message (`ordinal`, from
 * 0), and what its author declared it as, `name` and `content_type`, with
 * its stored `size` in bytes. Read at `to_cord_chat_attachment_path`.
 */
export const CordChatAttachmentJson = object({
	ordinal: pipe(number, safe_integer, min_value(0), max_value(CORD_ATTACHMENT_MAX - 1)),
	name: string,
	content_type: string,
	size: pipe(number, safe_integer, min_value(0), max_value(CORD_ATTACHMENT_SIZE_MAX))
});
export type CordChatAttachmentJson = Infer<typeof CordChatAttachmentJson>;

/**
 * A file a create names: the hash the upload answered, and its name and
 * content type, as the upload took them.
 */
export const CordChatAttachmentInput = object({
	hash: meta(FactHashSchema, {
		id_access: { kind: 'own', grain: 'actor' },
		description: 'A file the author uploaded, by its hash.'
	}),
	name: CordAttachmentName,
	content_type: CordAttachmentContentType
});
export type CordChatAttachmentInput = Infer<typeof CordChatAttachmentInput>;

/** What the attachment upload answers: the stored file's hash and size. */
export const CordChatAttachmentUploadOutput = object({
	hash: FactHashSchema,
	size: pipe(number, safe_integer, min_value(0), max_value(CORD_ATTACHMENT_SIZE_MAX))
});
export type CordChatAttachmentUploadOutput = Infer<typeof CordChatAttachmentUploadOutput>;

/** How many times a message's reactions have changed, `0` as written. */
const CordChatReactionRevision = pipe(number, safe_integer, min_value(0));

/**
 * A chat message as the space's readers see it. `seq` is its place in the
 * space, from 1, in the order messages committed; `author_id` is the actor
 * who wrote it, `null` once their account is purged. `edited_at` is its
 * latest edit's time and `deleted_at` its delete's, each `null` until then;
 * a deleted message's body is empty, and `deleted_by_author` says whether
 * its author took it down (`false`: an owner or steward did), `null` while
 * it stands. `revision` counts its changes, `0` as written, one more per
 * edit and for the delete, so of two copies of a message the higher
 * revision is the newer. `nonce` is its author's client's key for it, shown
 * to everyone, opaque. `mentions` is the actors its body's `@username`s
 * reached when it was written or last edited (`cord_text_mentions` reads
 * them), sorted, at most `CORD_MENTION_MAX`: the server
 * resolves them against the cord's members, never its author's own account;
 * empty once it's deleted. `reactions` is its reactions as they stand
 * (`CordChatReactions`), and `reaction_revision` counts their changes, apart
 * from `revision`: one more per reaction added or removed and for a delete
 * that dropped any, never for an edit, so of two snapshots of a message's
 * reactions the higher `reaction_revision` is the newer. `attachments` is
 * the files it carries, by ordinal, fixed when it was written, empty once
 * it's deleted; with one, its body may be empty.
 */
export const CordChatMessageJson = object({
	id: Uuid,
	space_id: Uuid,
	seq: pipe(number, safe_integer, min_value(1)),
	author_id: nullable(Uuid),
	body: string,
	created_at: Timestamp,
	edited_at: nullable(Timestamp),
	deleted_at: nullable(Timestamp),
	nonce: CordNonce,
	revision: pipe(number, safe_integer, min_value(0)),
	deleted_by_author: nullable(boolean),
	mentions: pipe(array(Uuid), max_length(CORD_MENTION_MAX)),
	reaction_revision: CordChatReactionRevision,
	reactions: CordChatReactions,
	attachments: pipe(array(CordChatAttachmentJson), max_length(CORD_ATTACHMENT_MAX))
});
export type CordChatMessageJson = Infer<typeof CordChatMessageJson>;

/** What a waiting post holds: a new post (`create`), or new words for one (`edit`). */
export const CordHoldAct = literals(['create', 'edit']);
export type CordHoldAct = Infer<typeof CordHoldAct>;

/**
 * Where a held post stands: `waiting`; `refused`, its words and files kept
 * for its author a while (`CORD_HOLD_REFUSED_KEEP_SECONDS`); or gone,
 * `approved` and written, or `withdrawn` by its author (a refused one
 * dismissed included) or dropped as the post it edits was deleted or edited,
 * its words erased.
 */
export const CordHoldState = literals(['waiting', 'approved', 'refused', 'withdrawn']);
export type CordHoldState = Infer<typeof CordHoldState>;

/**
 * A post waiting for approval, as its author and the cord's owners and
 * stewards see it; no one else is ever answered it. `act` says what it
 * holds: a new post, its `nonce` the client's key for it, or new words for
 * the written post `edits_id`, which stands as written meanwhile, held over
 * its `revision` `edits_revision` (`null` for a new post): the post's
 * revision moves only as it's edited or deleted, which drops its held edit
 * unless approving it, and an edit back to its own words withdraws the held
 * one, so approving one always writes, and its copy is the one past it.
 * `title` is a forum thread's, or a forum opening post's new one (`null` keeping it),
 * `null` for chat; `parent_id` a forum reply's; `thread_id` the thread a
 * forum reply or edit is in, kept even once that thread has no post left,
 * `null` for a held thread and for chat.
 * `attachments` are the files a new chat message carries, read at
 * `to_cord_held_attachment_path`. `revision` counts every change to it, `0`
 * as held: its author's new words, a refusal, sending it again, a withdrawal,
 * an approval, a drop, each copy answered or pushed carrying the number its
 * change made; both decisions name the one their decider read. `state` is
 * `waiting` until it's decided; refused, it keeps its words and files, for
 * its author to copy, change (which sends it again), or dismiss, and its
 * deciders to approve after all, never saying who refused it; gone any other
 * way, its words and files are erased.
 */
export const CordHoldJson = object({
	id: Uuid,
	cord_id: Uuid,
	space_id: Uuid,
	author_id: Uuid,
	act: CordHoldAct,
	parent_id: nullable(Uuid),
	thread_id: nullable(Uuid),
	edits_id: nullable(Uuid),
	edits_revision: nullable(pipe(number, safe_integer, min_value(0))),
	title: nullable(string),
	body: string,
	nonce: nullable(CordNonce),
	attachments: pipe(array(CordChatAttachmentJson), max_length(CORD_ATTACHMENT_MAX)),
	revision: pipe(number, safe_integer, min_value(0)),
	state: CordHoldState,
	created_at: Timestamp,
	updated_at: Timestamp
});
export type CordHoldJson = Infer<typeof CordHoldJson>;

/** A create's or an edit's answer once it waits for approval: the hold. */
export const CordHoldWaitingOutput = object({ outcome: literal('waiting'), hold: CordHoldJson });
export type CordHoldWaitingOutput = Infer<typeof CordHoldWaitingOutput>;

/**
 * What a create or an edit where approval may be asked answers: written, the
 * message as the list answers it, or waiting, the post held for approval.
 */
export const CordChatSentOutput = tagged_union('outcome', [
	object({ outcome: literal('written'), message: CordChatMessageJson }),
	CordHoldWaitingOutput
]);
export type CordChatSentOutput = Infer<typeof CordChatSentOutput>;

/**
 * An invite link's token, as it appears in the link.
 *
 * `'secret'`: the token is a credential, so `cord_invite_preview` (a read)
 * carries it in a `POST` body, not a `GET` URL that proxies and server logs
 * record.
 *
 * The Rust server refuses a token out of these bounds at params validation
 * too, counting UTF-16 code units as this does, with the same reasonless
 * `invalid params`; a token in bounds that it never minted gets
 * `cord_invite_not_found`.
 */
export const CordInviteToken = meta(bounded_string({ min: 1, max: CORD_INVITE_TOKEN_LENGTH_MAX }), {
	description: "The invite link's token.",
	sensitivity: 'secret'
});
export type CordInviteToken = Infer<typeof CordInviteToken>;

export const CordCreateInput = object({
	name: meta(CordName, {
		description: "The new cord's name.",
		invalid_reason: ERROR_CORD_NAME_INVALID
	}),
	acting: ActingActor
});
export type CordCreateInput = Infer<typeof CordCreateInput>;

export const CordCreateOutput = object({ cord: CordJson });
export type CordCreateOutput = Infer<typeof CordCreateOutput>;

export const CordListInput = with_default_fn(object({ acting: ActingActor }), () => ({}));
export type CordListInput = Infer<typeof CordListInput>;

export const CordListOutput = object({ cords: array(CordJson) });
export type CordListOutput = Infer<typeof CordListOutput>;

export const CordGetInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: 'The cord to read.' }),
	acting: ActingActor
});
export type CordGetInput = Infer<typeof CordGetInput>;

export const CordGetOutput = object({ cord: CordJson });
export type CordGetOutput = Infer<typeof CordGetOutput>;

export const CordUpdateInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'manage' }, description: 'The cord to change.' }),
	name: meta(CordName, {
		description: "The cord's new name.",
		invalid_reason: ERROR_CORD_NAME_INVALID
	}),
	acting: ActingActor
});
export type CordUpdateInput = Infer<typeof CordUpdateInput>;

export const CordUpdateOutput = object({ cord: CordJson });
export type CordUpdateOutput = Infer<typeof CordUpdateOutput>;

export const CordAdminListInput = with_default_fn(object({ acting: ActingActor }), () => ({}));
export type CordAdminListInput = Infer<typeof CordAdminListInput>;

export const CordAdminListOutput = object({ cords: array(CordAdminJson) });
export type CordAdminListOutput = Infer<typeof CordAdminListOutput>;

export const CordInviteCreateInput = object({
	cord_id: meta(Uuid, {
		id_access: { kind: 'manage' },
		description: 'The cord the link invites to.'
	}),
	expires_in_seconds: meta(
		optional(
			pipe(
				number,
				integer,
				min_value(CORD_INVITE_EXPIRES_IN_SECONDS_MIN),
				max_value(CORD_INVITE_EXPIRES_IN_SECONDS_MAX)
			)
		),
		{ description: 'Seconds until the link expires; absent, it never does.' }
	),
	max_uses: meta(
		optional(pipe(number, integer, min_value(1), max_value(CORD_INVITE_MAX_USES_MAX))),
		{
			description: 'How many people the link may bring in; absent, no limit.'
		}
	),
	admits_newcomers: meta(optional(boolean), {
		description:
			'Whether the link can bring someone with no account onto the instance. Instance admins only, and the link needs both a use limit and an expiry, of at most `CORD_INVITE_NEWCOMER_EXPIRES_IN_SECONDS_MAX`.'
	}),
	acting: ActingActor
});
export type CordInviteCreateInput = Infer<typeof CordInviteCreateInput>;

export const CordInviteCreateOutput = object({
	invite: CordInviteJson,
	/** The raw token, returned only here. */
	token: string
});
export type CordInviteCreateOutput = Infer<typeof CordInviteCreateOutput>;

export const CordInviteListInput = object({
	cord_id: meta(Uuid, {
		id_access: { kind: 'manage' },
		description: 'The cord whose links to list.'
	}),
	acting: ActingActor
});
export type CordInviteListInput = Infer<typeof CordInviteListInput>;

export const CordInviteListOutput = object({ invites: array(CordInviteJson) });
export type CordInviteListOutput = Infer<typeof CordInviteListOutput>;

export const CordInviteRevokeInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'manage' }, description: "The link's cord." }),
	invite_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The link to revoke.'
	}),
	acting: ActingActor
});
export type CordInviteRevokeInput = Infer<typeof CordInviteRevokeInput>;

export const CordInviteRevokeOutput = object({ invite: CordInviteJson });
export type CordInviteRevokeOutput = Infer<typeof CordInviteRevokeOutput>;

export const CordInvitePreviewInput = object({
	token: CordInviteToken,
	acting: ActingActor
});
export type CordInvitePreviewInput = Infer<typeof CordInvitePreviewInput>;

/** A cord as a link's preview and redemption show it. */
export const CordInviteCordJson = object({ id: Uuid, name: string });
export type CordInviteCordJson = Infer<typeof CordInviteCordJson>;

export const CordInvitePreviewOutput = object({
	status: CordInviteStatus,
	/** Whether the link can bring someone with no account onto the instance. */
	admits_newcomers: boolean,
	/**
	 * Whether the link can be redeemed now: it's active, admits newcomers,
	 * and its minter can still make it (still manages the cord and is an
	 * instance admin).
	 */
	newcomers_open: boolean,
	/**
	 * The cord: for a signed-in caller, when the link is active or they're
	 * already in it; for an anonymous one, only when `newcomers_open`.
	 */
	cord: nullable(CordInviteCordJson),
	/** The caller's role in the cord, or `null` when they aren't in it or aren't signed in. */
	role: nullable(CordRole)
});
export type CordInvitePreviewOutput = Infer<typeof CordInvitePreviewOutput>;

/** No `acting`: redeem is public and never reads the caller. */
export const CordInviteRedeemInput = object({
	token: CordInviteToken,
	username: meta(Username, {
		description: 'The username to reserve for the newcomer, who then signs up with it.',
		invalid_reason: ERROR_CORD_INVITE_USERNAME_INVALID
	})
});
export type CordInviteRedeemInput = Infer<typeof CordInviteRedeemInput>;

export const CordInviteRedeemOutput = object({
	cord: CordInviteCordJson,
	/** The reserved username, lowercased as the instance stores it. */
	username: string,
	/** `false` when this username's redemption through the link was already waiting, so nothing changed and no use was spent. */
	created: boolean
});
export type CordInviteRedeemOutput = Infer<typeof CordInviteRedeemOutput>;

export const CordInviteAcceptInput = object({
	token: CordInviteToken,
	acting: ActingActor
});
export type CordInviteAcceptInput = Infer<typeof CordInviteAcceptInput>;

export const CordInviteAcceptOutput = object({
	cord: CordJson,
	/** `false` when the caller was already in the cord, so nothing changed. */
	joined: boolean
});
export type CordInviteAcceptOutput = Infer<typeof CordInviteAcceptOutput>;

export const CordMemberListInput = object({
	cord_id: meta(Uuid, {
		id_access: { kind: 'member' },
		description: 'The cord whose members to list.'
	}),
	acting: ActingActor
});
export type CordMemberListInput = Infer<typeof CordMemberListInput>;

export const CordMemberListOutput = object({ members: array(CordMemberJson) });
export type CordMemberListOutput = Infer<typeof CordMemberListOutput>;

export const CordMemberRoleSetInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'manage' }, description: 'The cord.' }),
	actor_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The member whose role to set.'
	}),
	role: meta(CordRole, { description: 'Their new role.' }),
	acting: ActingActor
});
export type CordMemberRoleSetInput = Infer<typeof CordMemberRoleSetInput>;

export const CordMemberRoleSetOutput = object({ member: CordMemberJson });
export type CordMemberRoleSetOutput = Infer<typeof CordMemberRoleSetOutput>;

export const CordMemberRemoveInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'manage' }, description: 'The cord.' }),
	actor_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The member to remove.'
	}),
	acting: ActingActor
});
export type CordMemberRemoveInput = Infer<typeof CordMemberRemoveInput>;

export const CordMemberRemoveOutput = object({ ok: literal(true) });
export type CordMemberRemoveOutput = Infer<typeof CordMemberRemoveOutput>;

export const CordMemberBanInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'manage' }, description: 'The cord.' }),
	actor_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'A current or former member to ban.'
	}),
	acting: ActingActor
});
export type CordMemberBanInput = Infer<typeof CordMemberBanInput>;

export const CordMemberBanOutput = object({ ban: CordBanJson });
export type CordMemberBanOutput = Infer<typeof CordMemberBanOutput>;

export const CordBanListInput = object({
	cord_id: meta(Uuid, {
		id_access: { kind: 'manage' },
		description: 'The cord whose bans to list.'
	}),
	acting: ActingActor
});
export type CordBanListInput = Infer<typeof CordBanListInput>;

export const CordBanListOutput = object({ bans: array(CordBanJson) });
export type CordBanListOutput = Infer<typeof CordBanListOutput>;

export const CordFormerMemberListInput = object({
	cord_id: meta(Uuid, {
		id_access: { kind: 'manage' },
		description: 'The cord whose former members to list.'
	}),
	acting: ActingActor
});
export type CordFormerMemberListInput = Infer<typeof CordFormerMemberListInput>;

export const CordFormerMemberListOutput = object({ former_members: array(CordFormerMemberJson) });
export type CordFormerMemberListOutput = Infer<typeof CordFormerMemberListOutput>;

export const CordBanDeleteInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'manage' }, description: 'The cord.' }),
	actor_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The actor the ban names.'
	}),
	acting: ActingActor
});
export type CordBanDeleteInput = Infer<typeof CordBanDeleteInput>;

export const CordBanDeleteOutput = object({ deleted: boolean });
export type CordBanDeleteOutput = Infer<typeof CordBanDeleteOutput>;

export const CordLeaveInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: 'The cord to leave.' }),
	acting: ActingActor
});
export type CordLeaveInput = Infer<typeof CordLeaveInput>;

export const CordLeaveOutput = object({ ok: literal(true) });
export type CordLeaveOutput = Infer<typeof CordLeaveOutput>;

export const CordSpaceListInput = object({
	cord_id: meta(Uuid, {
		id_access: { kind: 'member' },
		description: 'The cord whose spaces to list.'
	}),
	acting: ActingActor
});
export type CordSpaceListInput = Infer<typeof CordSpaceListInput>;

export const CordSpaceListOutput = object({ spaces: array(CordSpaceJson) });
export type CordSpaceListOutput = Infer<typeof CordSpaceListOutput>;

/** The actors a space's list names, up to `CORD_SPACE_MEMBER_IDS_MAX`, each a live member of the cord. */
const CordSpaceActorIds = pipe(array(Uuid), max_length(CORD_SPACE_MEMBER_IDS_MAX));

/** `CordSpaceActorIds` naming at least one actor, as a change to a list does. */
const CordSpaceActorIdsChange = pipe(
	array(Uuid),
	min_length(1),
	max_length(CORD_SPACE_MEMBER_IDS_MAX)
);

/**
 * `cord_space_create`'s input. `actor_ids` lists a restricted space's first
 * members, so it comes only with `restricted: true`: the check runs once
 * every field has passed, as the server's does.
 */
export const CordSpaceCreateInput = pipe(
	object({
		cord_id: meta(Uuid, {
			id_access: { kind: 'manage' },
			description: 'The cord to add the space to.'
		}),
		kind: meta(CordSpaceKind, { description: 'What the space is.' }),
		name: meta(CordSpaceName, {
			description: "The new space's name.",
			invalid_reason: ERROR_CORD_SPACE_NAME_INVALID
		}),
		restricted: meta(optional(boolean), {
			description:
				"Whether only the members listed and the cord's owners and stewards see it; absent, everyone in the cord does."
		}),
		actor_ids: meta(optional(CordSpaceActorIds), {
			id_access: { kind: 'bound', to: 'cord_id' },
			description: `A restricted space's first members, at most ${CORD_SPACE_MEMBER_IDS_MAX}, each a member of the cord.`
		}),
		acting: ActingActor
	}),
	message(
		check_at('actor_ids', (input) => input.actor_ids === undefined || input.restricted === true),
		"actor_ids lists a restricted space's members, so it needs restricted"
	)
);
export type CordSpaceCreateInput = Infer<typeof CordSpaceCreateInput>;

export const CordSpaceCreateOutput = object({ space: CordSpaceJson });
export type CordSpaceCreateOutput = Infer<typeof CordSpaceCreateOutput>;

/**
 * `cord_space_update`'s input: a new name, who sees the space, or both, at
 * least one of them, checked once every field has passed, as the server's
 * check is.
 */
export const CordSpaceUpdateInput = pipe(
	object({
		cord_id: meta(Uuid, { id_access: { kind: 'manage' }, description: "The space's cord." }),
		space_id: meta(Uuid, {
			id_access: { kind: 'bound', to: 'cord_id' },
			description: 'The space to change.'
		}),
		name: meta(optional(CordSpaceName), {
			description: "The space's new name.",
			invalid_reason: ERROR_CORD_SPACE_NAME_INVALID
		}),
		restricted: meta(optional(boolean), {
			description:
				"Restrict the space to its listed members and the cord's owners and stewards, or open it to everyone in the cord; its list stays either way."
		}),
		acting: ActingActor
	}),
	message(
		check_at('restricted', (input) => input.name !== undefined || input.restricted !== undefined),
		'an update names a name, restricted, or both'
	)
);
export type CordSpaceUpdateInput = Infer<typeof CordSpaceUpdateInput>;

export const CordSpaceUpdateOutput = object({ space: CordSpaceJson });
export type CordSpaceUpdateOutput = Infer<typeof CordSpaceUpdateOutput>;

export const CordSpaceDeleteInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'manage' }, description: "The space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The space to delete.'
	}),
	acting: ActingActor
});
export type CordSpaceDeleteInput = Infer<typeof CordSpaceDeleteInput>;

export const CordSpaceDeleteOutput = object({ ok: literal(true) });
export type CordSpaceDeleteOutput = Infer<typeof CordSpaceDeleteOutput>;

/** `cord_space_member_add`'s and `cord_space_member_remove`'s input. */
export const CordSpaceMembersInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'manage' }, description: "The space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The space whose list to change.'
	}),
	actor_ids: meta(CordSpaceActorIdsChange, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: `The members to put on the list or take off it, 1 to ${CORD_SPACE_MEMBER_IDS_MAX}, each a member of the cord.`
	}),
	acting: ActingActor
});
export type CordSpaceMembersInput = Infer<typeof CordSpaceMembersInput>;

export const CordSpaceMemberListInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The space whose list to read.'
	}),
	acting: ActingActor
});
export type CordSpaceMemberListInput = Infer<typeof CordSpaceMemberListInput>;

/**
 * A space's list: whether it's restricted, and the members listed on it, by
 * actor id, sorted. On an open space the list is the managers' draft for
 * restricting it again, answered empty to anyone else.
 */
export const CordSpaceMemberListOutput = object({
	restricted: boolean,
	actor_ids: array(Uuid)
});
export type CordSpaceMemberListOutput = Infer<typeof CordSpaceMemberListOutput>;

/**
 * `cord_chat_message_create`'s input: a body, files, or both, a blank body
 * only with a file, checked once every field has passed, as the server's
 * check is.
 */
export const CordChatMessageCreateInput = pipe(
	object({
		cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The chat space's cord." }),
		space_id: meta(Uuid, {
			id_access: { kind: 'bound', to: 'cord_id' },
			description: 'The chat space to write to.'
		}),
		body: meta(CordChatMessageBody, {
			description: "The message's text, which may be blank when it carries a file.",
			invalid_reason: ERROR_CORD_CHAT_MESSAGE_BODY_INVALID
		}),
		nonce: meta(CordNonce, {
			description:
				"The sending client's key for the message, fresh per message: repeated, it answers the message it first wrote."
		}),
		attachments: meta(
			optional(
				pipe(array(CordChatAttachmentInput), min_length(1), max_length(CORD_ATTACHMENT_MAX))
			),
			{
				description: `The files the message carries, 1 to ${CORD_ATTACHMENT_MAX}, each one the caller uploaded.`,
				invalid_reason: ERROR_CORD_CHAT_ATTACHMENT_INVALID
			}
		),
		acting: ActingActor
	}),
	message(
		check_at('body', (input) => input.body !== '' || input.attachments !== undefined),
		'a message needs something to show'
	)
);
export type CordChatMessageCreateInput = Infer<typeof CordChatMessageCreateInput>;

export const CordChatMessageCreateOutput = CordChatSentOutput;
export type CordChatMessageCreateOutput = Infer<typeof CordChatMessageCreateOutput>;

export const CordChatMessageUpdateInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The chat space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "The message's chat space."
	}),
	message_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "The message to edit, the caller's own."
	}),
	body: meta(CordChatMessageBody, {
		description: "The message's new text, which may be blank only on a message carrying a file.",
		invalid_reason: ERROR_CORD_CHAT_MESSAGE_BODY_INVALID
	}),
	acting: ActingActor
});
export type CordChatMessageUpdateInput = Infer<typeof CordChatMessageUpdateInput>;

export const CordChatMessageUpdateOutput = CordChatSentOutput;
export type CordChatMessageUpdateOutput = Infer<typeof CordChatMessageUpdateOutput>;

export const CordChatMessageDeleteInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The chat space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "The message's chat space."
	}),
	message_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The message to delete.'
	}),
	acting: ActingActor
});
export type CordChatMessageDeleteInput = Infer<typeof CordChatMessageDeleteInput>;

export const CordChatMessageDeleteOutput = object({ message: CordChatMessageJson });
export type CordChatMessageDeleteOutput = Infer<typeof CordChatMessageDeleteOutput>;

export const CordChatReactionInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The chat space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "The message's chat space."
	}),
	message_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The message reacted to.'
	}),
	emoji: meta(CordReactionEmoji, { description: 'The reaction, one of the palette.' }),
	acting: ActingActor
});
export type CordChatReactionInput = Infer<typeof CordChatReactionInput>;

/** A message's reactions as they now stand, after a reaction verb. */
export const CordChatReactionOutput = object({
	message_id: Uuid,
	seq: pipe(number, safe_integer, min_value(1)),
	reaction_revision: CordChatReactionRevision,
	reactions: CordChatReactions
});
export type CordChatReactionOutput = Infer<typeof CordChatReactionOutput>;

/** A message's place in its space, as a list's bound. */
const CordChatSeqBound = optional(pipe(number, safe_integer, min_value(0)));

export const CordChatMessageListInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The chat space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The chat space to read.'
	}),
	before_seq: meta(CordChatSeqBound, {
		description: 'Only messages before this `seq`.'
	}),
	after_seq: meta(CordChatSeqBound, {
		description: 'Only messages after this `seq`, the oldest first; absent, the newest come first.'
	}),
	limit: meta(
		optional(pipe(number, integer, min_value(1), max_value(CORD_CHAT_MESSAGE_LIST_LIMIT_MAX))),
		{
			description: `The most messages to answer; absent, ${CORD_CHAT_MESSAGE_LIST_LIMIT_DEFAULT}.`
		}
	),
	acting: ActingActor
});
export type CordChatMessageListInput = Infer<typeof CordChatMessageListInput>;

export const CordChatMessageListOutput = object({
	messages: array(CordChatMessageJson),
	/** Whether more messages lie past the last one, in the page's direction. */
	has_more: boolean
});
export type CordChatMessageListOutput = Infer<typeof CordChatMessageListOutput>;

export const CordChatReadSetInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The chat space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The chat space read in.'
	}),
	seq: meta(pipe(number, safe_integer, min_value(0)), {
		description: "The `seq` of the newest message read; past the space's newest, its newest."
	}),
	acting: ActingActor
});
export type CordChatReadSetInput = Infer<typeof CordChatReadSetInput>;

export const CordChatReadSetOutput = object({
	/** The marker as stored: `seq`, or the marker's own when it was already past it. */
	read_seq: pipe(number, safe_integer, min_value(0))
});
export type CordChatReadSetOutput = Infer<typeof CordChatReadSetOutput>;

/**
 * What the caller has left to read in one chat space: its newest message's
 * `seq` (`last_seq`, `0` before the first), the caller's read marker
 * (`read_seq`, `0` with none), how many messages past it someone else
 * wrote and nobody deleted (`unread`, at most `CORD_CHAT_UNREAD_COUNT_MAX`),
 * and how many of those mention the caller (`mentions`, under the same cap).
 */
export const CordChatUnreadJson = object({
	space_id: Uuid,
	last_seq: pipe(number, safe_integer, min_value(0)),
	read_seq: pipe(number, safe_integer, min_value(0)),
	unread: pipe(number, integer, min_value(0), max_value(CORD_CHAT_UNREAD_COUNT_MAX)),
	mentions: pipe(number, integer, min_value(0), max_value(CORD_CHAT_UNREAD_COUNT_MAX))
});
export type CordChatUnreadJson = Infer<typeof CordChatUnreadJson>;

export const CordChatUnreadListInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: 'The cord.' }),
	acting: ActingActor
});
export type CordChatUnreadListInput = Infer<typeof CordChatUnreadListInput>;

export const CordChatUnreadListOutput = object({
	/** The cord's live chat spaces, oldest first. */
	spaces: array(CordChatUnreadJson)
});
export type CordChatUnreadListOutput = Infer<typeof CordChatUnreadListOutput>;

/**
 * What `cord_chat_event` carries: a message written, edited, or deleted in
 * the chat space `space_id` of the cord `cord_id`, as the list answers it.
 */
export const CordChatEventParams = object({
	cord_id: Uuid,
	space_id: Uuid,
	message: CordChatMessageJson
});
export type CordChatEventParams = Infer<typeof CordChatEventParams>;

/**
 * What `cord_chat_reaction_event` carries: the whole set of reactions to the
 * message `message_id` (at `seq`) in the chat space `space_id` of the cord
 * `cord_id`, as they stand after a reaction was added or removed.
 */
export const CordChatReactionEventParams = object({
	cord_id: Uuid,
	space_id: Uuid,
	message_id: Uuid,
	seq: pipe(number, safe_integer, min_value(1)),
	reaction_revision: CordChatReactionRevision,
	reactions: CordChatReactions
});
export type CordChatReactionEventParams = Infer<typeof CordChatReactionEventParams>;

/**
 * A forum thread as the space's readers see it. `seq` is its number in the
 * space, from 1, which its opening post shares; `author_id` is its opening
 * post's author, `null` once their account is purged, and `title` that
 * post's, `''` once it's deleted. `activity_seq` and `activity_at` are its
 * newest post's number and time, its own until a reply, and `reply_count`
 * counts every reply written below its opening post, deleted or not.
 * `live_count` counts its posts not deleted, the opening one among them: at 0
 * the thread is gone. `pinned` threads list first in the activity order, and
 * in a `locked` one only owners and stewards reply and edit. `changed_seq` is
 * the number of the newest change to it or to a post in it, in the space's
 * own count of changes, so of two copies the higher is the newer.
 */
export const CordForumThreadJson = object({
	id: Uuid,
	space_id: Uuid,
	seq: pipe(number, safe_integer, min_value(1)),
	title: string,
	author_id: nullable(Uuid),
	created_at: Timestamp,
	activity_seq: pipe(number, safe_integer, min_value(1)),
	activity_at: Timestamp,
	reply_count: pipe(number, safe_integer, min_value(0)),
	live_count: pipe(number, safe_integer, min_value(0)),
	pinned: boolean,
	locked: boolean,
	changed_seq: pipe(number, safe_integer, min_value(1))
});
export type CordForumThreadJson = Infer<typeof CordForumThreadJson>;

/**
 * A forum post as the space's readers see it: a thread's opening post
 * (`parent_id` `null`, `depth` 0) or a reply, `parent_id` the post it
 * answers, in the same thread, and `depth` one past its parent's. `seq` is
 * its number in the space, from 1, so a thread's posts in `seq` order have a
 * parent before its replies. `author_id` is the actor who wrote it, `null`
 * once their account is purged. The edit and delete fields are a chat
 * message's (`CordChatMessageJson`): `edited_at` and `deleted_at` `null`
 * until then, `revision` counting its changes from 0, `deleted_by_author`
 * `null` while it stands. `changed_seq` is the number of its newest change,
 * from the count its thread's comes from, so of two copies the higher is the
 * newer. `nonce` is its author's client's key for it, shown to everyone,
 * opaque. `mentions`, as a chat message's (`CordChatMessageJson`), is read from
 * the body alone, never the title: the actors its `@username`s reached when it
 * was written or last edited, sorted, at most `CORD_MENTION_MAX`, empty once
 * it's deleted.
 */
export const CordForumPostJson = object({
	id: Uuid,
	space_id: Uuid,
	thread_id: Uuid,
	parent_id: nullable(Uuid),
	depth: pipe(number, safe_integer, min_value(0)),
	seq: pipe(number, safe_integer, min_value(1)),
	author_id: nullable(Uuid),
	body: string,
	created_at: Timestamp,
	edited_at: nullable(Timestamp),
	deleted_at: nullable(Timestamp),
	nonce: CordNonce,
	revision: pipe(number, safe_integer, min_value(0)),
	deleted_by_author: nullable(boolean),
	changed_seq: pipe(number, safe_integer, min_value(1)),
	mentions: pipe(array(Uuid), max_length(CORD_MENTION_MAX))
});
export type CordForumPostJson = Infer<typeof CordForumPostJson>;

/**
 * What `cord_forum_event` carries: a thread of the forum space `space_id` of
 * the cord `cord_id` as a change left it, and the post the change was to, just
 * written, edited, or deleted, or `null` when it was to the thread alone, each
 * as the lists answer it.
 */
export const CordForumEventParams = object({
	cord_id: Uuid,
	space_id: Uuid,
	thread: CordForumThreadJson,
	post: nullable(CordForumPostJson)
});
export type CordForumEventParams = Infer<typeof CordForumEventParams>;

export const CordForumThreadCreateInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The forum space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The forum space to start the thread in.'
	}),
	title: meta(CordForumThreadTitle, {
		description: "The thread's title.",
		invalid_reason: ERROR_CORD_FORUM_THREAD_TITLE_INVALID
	}),
	body: meta(CordForumPostBody, {
		description: "The thread's opening post.",
		invalid_reason: ERROR_CORD_FORUM_POST_BODY_INVALID
	}),
	nonce: meta(CordNonce, {
		description:
			"The sending client's key for the thread, fresh per thread: repeated, it answers the thread it first started."
	}),
	acting: ActingActor
});
export type CordForumThreadCreateInput = Infer<typeof CordForumThreadCreateInput>;

/** A thread create's answer once written: the thread and its opening post as the lists answer them. */
export const CordForumThreadCreateWritten = object({
	outcome: literal('written'),
	thread: CordForumThreadJson,
	post: CordForumPostJson
});
export type CordForumThreadCreateWritten = Infer<typeof CordForumThreadCreateWritten>;

/** What a thread create answers: written, or waiting, held for approval. */
export const CordForumThreadCreateOutput = tagged_union('outcome', [
	CordForumThreadCreateWritten,
	CordHoldWaitingOutput
]);
export type CordForumThreadCreateOutput = Infer<typeof CordForumThreadCreateOutput>;

/** The orders a thread list reads in: by activity, pins first, or the newest first. */
export const CordForumThreadOrder = literals(['activity', 'new']);
export type CordForumThreadOrder = Infer<typeof CordForumThreadOrder>;

/** A thread's or a post's number in its space, as a list's cursor. */
const CordForumSeqBound = optional(pipe(number, safe_integer, min_value(0)));

/**
 * `cord_forum_thread_list`'s input. The activity order's cursor is
 * `before_pinned` and `before_activity_seq`, both or neither, the last thread
 * of the page before; the new order's is `before_seq`; neither takes the
 * other's. Checked once every field has passed, as the server's check is.
 */
export const CordForumThreadListInput = pipe(
	object({
		cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The forum space's cord." }),
		space_id: meta(Uuid, {
			id_access: { kind: 'bound', to: 'cord_id' },
			description: 'The forum space to read.'
		}),
		order: meta(CordForumThreadOrder, {
			description:
				'`activity`: pinned threads first, then the most recently active; `new`: the newest first.'
		}),
		before_pinned: meta(optional(boolean), {
			description: "In the activity order, the last listed thread's `pinned`."
		}),
		before_activity_seq: meta(CordForumSeqBound, {
			description: "In the activity order, the last listed thread's `activity_seq`."
		}),
		before_seq: meta(CordForumSeqBound, {
			description: 'In the new order, only threads before this `seq`.'
		}),
		limit: meta(
			optional(pipe(number, integer, min_value(1), max_value(CORD_FORUM_THREAD_LIST_LIMIT_MAX))),
			{
				description: `The most threads to answer; absent, ${CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT}.`
			}
		),
		acting: ActingActor
	}),
	message(
		check_at('before_seq', (input) =>
			input.order === 'activity'
				? input.before_seq === undefined &&
					(input.before_pinned === undefined) === (input.before_activity_seq === undefined)
				: input.before_pinned === undefined && input.before_activity_seq === undefined
		),
		'each order takes its own cursor: the activity order before_pinned and before_activity_seq together, the new order before_seq'
	)
);
export type CordForumThreadListInput = Infer<typeof CordForumThreadListInput>;

/** A forum space's newest change number, as of the page it's answered with. */
const CordForumLastChange = pipe(number, safe_integer, min_value(0));

/**
 * What the caller has left to read in one forum thread: the `seq`s of the
 * posts another actor wrote that they haven't read and nobody deleted, its
 * opening post among them, the lowest first (`seqs`, at least one, at most
 * `CORD_FORUM_UNREAD_SEQS_MAX`). `has_more` says more lie past the last one.
 * `mentions` is those of `seqs` whose posts mention the caller, the lowest
 * first; a mention past the last of `seqs` isn't named until more is read.
 */
export const CordForumThreadUnreadJson = object({
	thread_id: Uuid,
	seqs: pipe(
		array(pipe(number, safe_integer, min_value(1))),
		min_length(1),
		max_length(CORD_FORUM_UNREAD_SEQS_MAX)
	),
	has_more: boolean,
	mentions: pipe(
		array(pipe(number, safe_integer, min_value(1))),
		max_length(CORD_FORUM_UNREAD_SEQS_MAX)
	)
});
export type CordForumThreadUnreadJson = Infer<typeof CordForumThreadUnreadJson>;

export const CordForumThreadListOutput = object({
	threads: array(CordForumThreadJson),
	/** Whether more threads lie past the last one, in the page's order. */
	has_more: boolean,
	/**
	 * What the caller has left to read in the page's threads, in their order; a
	 * thread with nothing unread has no entry.
	 */
	unread: array(CordForumThreadUnreadJson),
	/**
	 * The space's newest change number as of the page. Of a list read in pages,
	 * read on with `cord_forum_thread_change_list` from the first page's: a
	 * later page's is past changes to the threads before it.
	 */
	last_change: CordForumLastChange
});
export type CordForumThreadListOutput = Infer<typeof CordForumThreadListOutput>;

export const CordForumPostCreateInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The forum space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "The post's forum space."
	}),
	parent_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The post to reply to; the reply joins its thread.'
	}),
	body: meta(CordForumPostBody, {
		description: "The reply's text.",
		invalid_reason: ERROR_CORD_FORUM_POST_BODY_INVALID
	}),
	nonce: meta(CordNonce, {
		description:
			"The sending client's key for the reply, fresh per reply: repeated, it answers the reply it first wrote."
	}),
	acting: ActingActor
});
export type CordForumPostCreateInput = Infer<typeof CordForumPostCreateInput>;

/** A reply's answer once written: the post as the lists answer it. */
export const CordForumPostCreateWritten = object({
	outcome: literal('written'),
	post: CordForumPostJson
});
export type CordForumPostCreateWritten = Infer<typeof CordForumPostCreateWritten>;

/** What a reply answers: written, or waiting, held for approval. */
export const CordForumPostCreateOutput = tagged_union('outcome', [
	CordForumPostCreateWritten,
	CordHoldWaitingOutput
]);
export type CordForumPostCreateOutput = Infer<typeof CordForumPostCreateOutput>;

export const CordForumPostListInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The forum space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "The thread's forum space."
	}),
	thread_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The thread to read.'
	}),
	after_seq: meta(CordForumSeqBound, {
		description: 'Only posts after this `seq`.'
	}),
	limit: meta(
		optional(pipe(number, integer, min_value(1), max_value(CORD_FORUM_POST_LIST_LIMIT_MAX))),
		{
			description: `The most posts to answer; absent, ${CORD_FORUM_POST_LIST_LIMIT_DEFAULT}.`
		}
	),
	acting: ActingActor
});
export type CordForumPostListInput = Infer<typeof CordForumPostListInput>;

export const CordForumPostListOutput = object({
	thread: CordForumThreadJson,
	/** The thread's posts, oldest first: a parent before its replies. */
	posts: array(CordForumPostJson),
	/** Whether more posts lie past the last one. */
	has_more: boolean,
	/** The `seq`s of the page's posts the caller hasn't read, oldest first. */
	unread: array(pipe(number, safe_integer, min_value(1))),
	/**
	 * The space's newest change number as of the page. Of a thread read in
	 * pages, read on with `cord_forum_post_change_list` from the first page's: a
	 * later page's is past changes to the posts before it.
	 */
	last_change: CordForumLastChange
});
export type CordForumPostListOutput = Infer<typeof CordForumPostListOutput>;

export const CordForumPostUpdateInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The forum space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "The post's forum space."
	}),
	post_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The post to edit.'
	}),
	body: meta(CordForumPostBody, {
		description: "The post's new text.",
		invalid_reason: ERROR_CORD_FORUM_POST_BODY_INVALID
	}),
	title: meta(optional(CordForumThreadTitle), {
		description:
			"The thread's new title, only with its opening post; absent, the title stays as it is.",
		invalid_reason: ERROR_CORD_FORUM_THREAD_TITLE_INVALID
	}),
	acting: ActingActor
});
export type CordForumPostUpdateInput = Infer<typeof CordForumPostUpdateInput>;

/** An edit's answer once written: the post and its thread as they now stand. */
export const CordForumPostUpdateWritten = object({
	outcome: literal('written'),
	thread: CordForumThreadJson,
	post: CordForumPostJson
});
export type CordForumPostUpdateWritten = Infer<typeof CordForumPostUpdateWritten>;

/**
 * What an edit answers: written, or waiting, the new words held while the
 * post stands as it is.
 */
export const CordForumPostUpdateOutput = tagged_union('outcome', [
	CordForumPostUpdateWritten,
	CordHoldWaitingOutput
]);
export type CordForumPostUpdateOutput = Infer<typeof CordForumPostUpdateOutput>;

export const CordForumPostDeleteInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The forum space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "The post's forum space."
	}),
	post_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The post to delete.'
	}),
	acting: ActingActor
});
export type CordForumPostDeleteInput = Infer<typeof CordForumPostDeleteInput>;

export const CordForumPostDeleteOutput = object({
	thread: CordForumThreadJson,
	/** The post as the delete left it: a tombstone. */
	post: CordForumPostJson
});
export type CordForumPostDeleteOutput = Infer<typeof CordForumPostDeleteOutput>;

/**
 * `cord_forum_thread_update`'s input: at least one of `pinned` and `locked`,
 * one left out staying as it is.
 */
export const CordForumThreadUpdateInput = pipe(
	object({
		cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The forum space's cord." }),
		space_id: meta(Uuid, {
			id_access: { kind: 'bound', to: 'cord_id' },
			description: "The thread's forum space."
		}),
		thread_id: meta(Uuid, {
			id_access: { kind: 'bound', to: 'cord_id' },
			description: 'The thread to pin or lock.'
		}),
		pinned: meta(optional(boolean), {
			description: 'Whether the thread lists first; absent, as it is.'
		}),
		locked: meta(optional(boolean), {
			description: 'Whether only owners and stewards reply and edit in it; absent, as it is.'
		}),
		acting: ActingActor
	}),
	message(
		check_at('pinned', (input) => input.pinned !== undefined || input.locked !== undefined),
		'at least one of pinned and locked'
	)
);
export type CordForumThreadUpdateInput = Infer<typeof CordForumThreadUpdateInput>;

export const CordForumThreadUpdateOutput = object({ thread: CordForumThreadJson });
export type CordForumThreadUpdateOutput = Infer<typeof CordForumThreadUpdateOutput>;

/** A change number a reader has read through, as a change list's cursor. */
const CordForumAfterChangedSeq = meta(pipe(number, safe_integer, min_value(0)), {
	description:
		'Only what changed after this number: the `last_change` the first page of a list answered, or, reading on while `has_more`, the `changed_seq` of the last one answered.'
});

export const CordForumThreadChangeListInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The forum space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The forum space to read.'
	}),
	after_changed_seq: CordForumAfterChangedSeq,
	limit: meta(
		optional(pipe(number, integer, min_value(1), max_value(CORD_FORUM_THREAD_LIST_LIMIT_MAX))),
		{
			description: `The most threads to answer; absent, ${CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT}.`
		}
	),
	acting: ActingActor
});
export type CordForumThreadChangeListInput = Infer<typeof CordForumThreadChangeListInput>;

/** As `CordForumThreadListOutput`, its threads in the order they last changed. */
export const CordForumThreadChangeListOutput = object({
	/** The threads that changed, those with no post left among them. */
	threads: array(CordForumThreadJson),
	/** Whether more changed past the last one. */
	has_more: boolean,
	/** What the caller has left to read in the page's threads, in their order. */
	unread: array(CordForumThreadUnreadJson),
	/** The space's newest change number as of the page. */
	last_change: CordForumLastChange
});
export type CordForumThreadChangeListOutput = Infer<typeof CordForumThreadChangeListOutput>;

export const CordForumPostChangeListInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The forum space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "The thread's forum space."
	}),
	thread_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The thread to read.'
	}),
	after_changed_seq: CordForumAfterChangedSeq,
	limit: meta(
		optional(pipe(number, integer, min_value(1), max_value(CORD_FORUM_POST_LIST_LIMIT_MAX))),
		{
			description: `The most posts to answer; absent, ${CORD_FORUM_POST_LIST_LIMIT_DEFAULT}.`
		}
	),
	acting: ActingActor
});
export type CordForumPostChangeListInput = Infer<typeof CordForumPostChangeListInput>;

/** As `CordForumPostListOutput`, its posts in the order they last changed. */
export const CordForumPostChangeListOutput = object({
	thread: CordForumThreadJson,
	/** The posts that changed; a reply can come before the post it answers. */
	posts: array(CordForumPostJson),
	/** Whether more changed past the last one. */
	has_more: boolean,
	/** The `seq`s of the page's posts the caller hasn't read, the lowest first. */
	unread: array(pipe(number, safe_integer, min_value(1))),
	/** The space's newest change number as of the page. */
	last_change: CordForumLastChange
});
export type CordForumPostChangeListOutput = Infer<typeof CordForumPostChangeListOutput>;

export const CordForumReadSetInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The forum space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "The thread's forum space."
	}),
	thread_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The thread read in.'
	}),
	seqs: meta(
		pipe(
			array(pipe(number, safe_integer, min_value(1))),
			min_length(1),
			max_length(CORD_FORUM_READ_SEQS_MAX)
		),
		{
			description: `The \`seq\`s of the thread's posts read, 1 to ${CORD_FORUM_READ_SEQS_MAX}, in any order; one the thread holds no post under is ignored.`
		}
	),
	acting: ActingActor
});
export type CordForumReadSetInput = Infer<typeof CordForumReadSetInput>;

export const CordForumReadSetOutput = object({ ok: literal(true) });
export type CordForumReadSetOutput = Infer<typeof CordForumReadSetOutput>;

export const CordForumReadThroughInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The forum space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The forum space to mark read.'
	}),
	seq: meta(pipe(number, safe_integer, min_value(0)), {
		description:
			"The newest `seq` in the space the client knows of; past the space's newest, its newest."
	}),
	acting: ActingActor
});
export type CordForumReadThroughInput = Infer<typeof CordForumReadThroughInput>;

export const CordForumReadThroughOutput = object({
	/**
	 * Every post of the space up to it is read. It's lower than `seq` when that
	 * was past the newest, and higher when more was read already.
	 */
	read_seq: pipe(number, safe_integer, min_value(0))
});
export type CordForumReadThroughOutput = Infer<typeof CordForumReadThroughOutput>;

export const CordForumThreadReadThroughInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The forum space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "The thread's forum space."
	}),
	thread_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The thread to mark read.'
	}),
	seq: meta(pipe(number, safe_integer, min_value(0)), {
		description:
			"The newest `seq` among the thread's posts the client knows of; past the thread's newest, its newest."
	}),
	acting: ActingActor
});
export type CordForumThreadReadThroughInput = Infer<typeof CordForumThreadReadThroughInput>;

export const CordForumThreadReadThroughOutput = object({
	/**
	 * Every post of the thread up to it is read. It's lower than `seq` when that
	 * was past the newest, and higher when more was read already.
	 */
	read_seq: pipe(number, safe_integer, min_value(0))
});
export type CordForumThreadReadThroughOutput = Infer<typeof CordForumThreadReadThroughOutput>;

/**
 * What the caller has left to read in one forum space: the newest `seq` it has
 * given out (`last_seq`, `0` before the first), and its threads with something
 * unread, the most recently active first (`threads`, at most
 * `CORD_FORUM_UNREAD_THREADS_MAX`). `has_more` says more threads have something
 * unread. The `seqs` may be newer than `last_seq`, read after it.
 */
export const CordForumUnreadJson = object({
	space_id: Uuid,
	last_seq: pipe(number, safe_integer, min_value(0)),
	threads: pipe(array(CordForumThreadUnreadJson), max_length(CORD_FORUM_UNREAD_THREADS_MAX)),
	has_more: boolean
});
export type CordForumUnreadJson = Infer<typeof CordForumUnreadJson>;

export const CordForumUnreadListInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: 'The cord.' }),
	acting: ActingActor
});
export type CordForumUnreadListInput = Infer<typeof CordForumUnreadListInput>;

export const CordForumUnreadListOutput = object({
	/** The cord's live forum spaces the caller sees, oldest first. */
	spaces: array(CordForumUnreadJson)
});
export type CordForumUnreadListOutput = Infer<typeof CordForumUnreadListOutput>;

/** A cord's override, as the setting answers it. */
export const CordPresenceCordJson = object({
	cord_id: Uuid,
	visible: boolean
});
export type CordPresenceCordJson = Infer<typeof CordPresenceCordJson>;

export const CordPresenceGetInput = with_default_fn(object({ acting: ActingActor }), () => ({}));
export type CordPresenceGetInput = Infer<typeof CordPresenceGetInput>;

/**
 * The caller's roster setting: the global flag (`false` until turned on),
 * and its override in each cord it's a member of that has one.
 */
export const CordPresenceJson = object({
	visible: boolean,
	cords: array(CordPresenceCordJson)
});
export type CordPresenceJson = Infer<typeof CordPresenceJson>;

export const CordPresenceGetOutput = CordPresenceJson;
export type CordPresenceGetOutput = Infer<typeof CordPresenceGetOutput>;

/** One cord's override in a set: on, off, or `null` to clear it and follow the flag. */
export const CordPresenceCordInput = object({
	cord_id: meta(Uuid, {
		id_access: { kind: 'member' },
		description: 'A cord the caller is a member of.'
	}),
	visible: meta(nullable(boolean), {
		description: "Shown there, hidden there, or `null` to follow the caller's flag."
	})
});
export type CordPresenceCordInput = Infer<typeof CordPresenceCordInput>;

export const CordPresenceSetInput = pipe(
	object({
		visible: meta(optional(boolean), {
			description:
				"The caller's flag: shown on the roster of every cord it's in without an override."
		}),
		cords: meta(
			optional(
				pipe(
					array(CordPresenceCordInput),
					min_length(1),
					max_length(CORD_PRESENCE_CORDS_MAX),
					message(
						check((cords) => new Set(cords.map((cord) => cord.cord_id)).size === cords.length),
						'each cord is named once'
					)
				)
			),
			{
				description: `Overrides to set or clear, 1 to ${CORD_PRESENCE_CORDS_MAX}, each cord once.`
			}
		),
		acting: ActingActor
	}),
	message(
		check_at('cords', (input) => input.visible !== undefined || input.cords !== undefined),
		'a set names visible, cords, or both'
	)
);
export type CordPresenceSetInput = Infer<typeof CordPresenceSetInput>;

export const CordPresenceSetOutput = CordPresenceJson;
export type CordPresenceSetOutput = Infer<typeof CordPresenceSetOutput>;

/** `cord_presence_changed`'s params: the cord the actor is now shown in. */
export const CordPresenceChangedParams = object({
	cord_id: Uuid
});
export type CordPresenceChangedParams = Infer<typeof CordPresenceChangedParams>;

export const CordApprovalSetInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'manage' }, description: 'The cord to change.' }),
	approval_required: meta(boolean, {
		description: "Whether the cord's members' posts wait for an owner's or steward's approval."
	}),
	acting: ActingActor
});
export type CordApprovalSetInput = Infer<typeof CordApprovalSetInput>;

export const CordApprovalSetOutput = object({ cord: CordJson });
export type CordApprovalSetOutput = Infer<typeof CordApprovalSetOutput>;

export const CordSpaceApprovalSetInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'manage' }, description: "The space's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The space to change.'
	}),
	approval: meta(CordSpaceApproval, {
		description: "`cord` to follow the cord's switch, or `always` to have every member's post wait."
	}),
	acting: ActingActor
});
export type CordSpaceApprovalSetInput = Infer<typeof CordSpaceApprovalSetInput>;

export const CordSpaceApprovalSetOutput = object({ space: CordSpaceJson });
export type CordSpaceApprovalSetOutput = Infer<typeof CordSpaceApprovalSetOutput>;

export const CordHoldListInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: 'The cord to read.' }),
	space_id: meta(optional(Uuid), {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "One of the cord's spaces, to read only what waits there."
	}),
	acting: ActingActor
});
export type CordHoldListInput = Infer<typeof CordHoldListInput>;

export const CordHoldListOutput = object({ holds: array(CordHoldJson) });
export type CordHoldListOutput = Infer<typeof CordHoldListOutput>;

export const CordHoldContextListInput = object({
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: 'The cord to read.' }),
	hold_ids: meta(pipe(array(Uuid), min_length(1), max_length(CORD_HOLD_CONTEXT_IDS_MAX)), {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: `The held posts to read what's about, 1 to ${CORD_HOLD_CONTEXT_IDS_MAX}, each read once.`
	}),
	acting: ActingActor
});
export type CordHoldContextListInput = Infer<typeof CordHoldContextListInput>;

/**
 * The words a held edit would replace: its post's own, which can't change
 * while the edit waits, since a written edit or a delete of the post drops
 * it. `title` is an opening post's, `null` for any other; `attachment_count`
 * the files a chat message carries, which the edit keeps, so with any its
 * words may be blank (`0` in a forum).
 */
export const CordHoldReplacesJson = object({
	title: nullable(string),
	body: string,
	attachment_count: pipe(number, safe_integer, min_value(0))
});
export type CordHoldReplacesJson = Infer<typeof CordHoldReplacesJson>;

/**
 * The post a held reply answers, as it stands: anyone who may can edit or
 * delete it while the reply waits. A deleted one's `body` is empty;
 * `author_id` is `null` once its author is purged.
 */
export const CordHoldAnswersJson = object({
	post_id: Uuid,
	author_id: nullable(Uuid),
	body: string,
	deleted: boolean
});
export type CordHoldAnswersJson = Infer<typeof CordHoldAnswersJson>;

/**
 * What a decision on a held post needs from the written posts, read apart
 * from the hold so no list or push carries it: `thread_title`, a held forum
 * reply's or edit's thread's (`null` once its opening post is deleted, for a
 * held thread, and in chat); `replaces`, a held edit's
 * (`CordHoldReplacesJson`), `null` for a new post; `answers`, a held reply's
 * (`CordHoldAnswersJson`), `null` otherwise.
 */
export const CordHoldContextJson = object({
	hold_id: Uuid,
	thread_title: nullable(string),
	replaces: nullable(CordHoldReplacesJson),
	answers: nullable(CordHoldAnswersJson)
});
export type CordHoldContextJson = Infer<typeof CordHoldContextJson>;

/**
 * One context for each hold named that the caller may read and that's about
 * something written, oldest hold first: a new chat message and a held thread
 * are about nothing written yet, and are left out, as a hold the caller
 * can't read is.
 */
export const CordHoldContextListOutput = object({ contexts: array(CordHoldContextJson) });
export type CordHoldContextListOutput = Infer<typeof CordHoldContextListOutput>;

const cord_hold_ids = {
	cord_id: meta(Uuid, { id_access: { kind: 'member' }, description: "The post's cord." }),
	space_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: "The post's space."
	}),
	hold_id: meta(Uuid, {
		id_access: { kind: 'bound', to: 'cord_id' },
		description: 'The waiting post.'
	})
};

export const CordHoldApproveInput = object({
	...cord_hold_ids,
	revision: meta(pipe(number, safe_integer, min_value(0)), {
		description:
			"The post's `revision` the caller read, so nobody approves words they didn't, or a post another decider has refused since; a refused post's own revision undoes the refusal."
	}),
	acting: ActingActor
});
export type CordHoldApproveInput = Infer<typeof CordHoldApproveInput>;

export const CordHoldRefuseInput = object({
	...cord_hold_ids,
	revision: meta(pipe(number, safe_integer, min_value(0)), {
		description:
			"The post's `revision` the caller read, so nobody refuses words they didn't, or a post another decider has decided since."
	}),
	acting: ActingActor
});
export type CordHoldRefuseInput = Infer<typeof CordHoldRefuseInput>;

/** An author's withdrawal's input: the waiting or refused post. */
export const CordHoldInput = object({ ...cord_hold_ids, acting: ActingActor });
export type CordHoldInput = Infer<typeof CordHoldInput>;

export const CordHoldUpdateInput = object({
	...cord_hold_ids,
	body: meta(string, {
		description:
			"The post's new words, by its kind's rules (a chat message's, or a forum post's), with that kind's reason."
	}),
	title: meta(optional(CordForumThreadTitle), {
		description:
			"A held forum thread's new title, or a held edit's of a thread's opening post; absent, the title stays as held. Refused for any other post.",
		invalid_reason: ERROR_CORD_FORUM_THREAD_TITLE_INVALID
	}),
	acting: ActingActor
});
export type CordHoldUpdateInput = Infer<typeof CordHoldUpdateInput>;

/** What a decision or an author's change answers: the post as it leaves it. */
export const CordHoldOutput = object({ hold: CordHoldJson });
export type CordHoldOutput = Infer<typeof CordHoldOutput>;

/**
 * What `cord_hold_event` carries: a waiting post held, changed, or decided,
 * in the space `space_id` of the cord `cord_id`.
 */
export const CordHoldEventParams = object({
	cord_id: Uuid,
	space_id: Uuid,
	hold: CordHoldJson
});
export type CordHoldEventParams = Infer<typeof CordHoldEventParams>;

export const cord_create_action_spec = {
	method: 'cord_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: true,
	input: CordCreateInput,
	output: CordCreateOutput,
	async: true,
	rate_limit: 'account',
	description:
		'Create a cord. Instance admins only (a global `admin` grant). The caller becomes its `cord_owner`.'
} satisfies RequestResponseActionSpec;

export const cord_list_action_spec = {
	method: 'cord_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordListInput,
	output: CordListOutput,
	async: true,
	description: "The caller's cords, with their role in each."
} satisfies RequestResponseActionSpec;

export const cord_get_action_spec = {
	method: 'cord_get',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordGetInput,
	output: CordGetOutput,
	async: true,
	description:
		'Read one cord. Members only; anyone else gets `cord_not_found`, as for a cord that does not exist.'
} satisfies RequestResponseActionSpec;

export const cord_update_action_spec = {
	method: 'cord_update',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordUpdateInput,
	output: CordUpdateOutput,
	async: true,
	rate_limit: 'mutation',
	description: "Rename a cord. The cord's owner or stewards only. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_admin_list_action_spec = {
	method: 'cord_admin_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', roles: [ROLE_ADMIN] },
	side_effects: false,
	input: CordAdminListInput,
	output: CordAdminListOutput,
	async: true,
	description:
		'Every cord on the instance with its member count, for instance admins (a global `admin` grant).'
} satisfies RequestResponseActionSpec;

export const cord_invite_create_action_spec = {
	method: 'cord_invite_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordInviteCreateInput,
	output: CordInviteCreateOutput,
	async: true,
	rate_limit: 'account',
	description: `Create an invite link to a cord, with an optional expiry and use limit. The cord's owner or stewards only; a link that admits newcomers also needs an instance admin (a global \`admin\` grant) and both limits, with an expiry of at most ${CORD_INVITE_NEWCOMER_EXPIRES_IN_SECONDS_MAX / (24 * 60 * 60)} days. Returns the link's token, which is never shown again. A cookie session only.`
} satisfies RequestResponseActionSpec;

export const cord_invite_list_action_spec = {
	method: 'cord_invite_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordInviteListInput,
	output: CordInviteListOutput,
	async: true,
	description:
		"A cord's invite links with their status and redemption counts, newest first. The cord's owner or stewards only."
} satisfies RequestResponseActionSpec;

export const cord_invite_revoke_action_spec = {
	method: 'cord_invite_revoke',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CordInviteRevokeInput,
	output: CordInviteRevokeOutput,
	async: true,
	rate_limit: 'account',
	description:
		"Revoke an invite link. The cord's owner or stewards only. Revoking a revoked link succeeds and changes nothing."
} satisfies RequestResponseActionSpec;

export const cord_invite_preview_action_spec = {
	method: 'cord_invite_preview',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'optional', actor: 'optional' },
	side_effects: false,
	input: CordInvitePreviewInput,
	output: CordInvitePreviewOutput,
	async: true,
	rate_limit: 'ip',
	description:
		"An invite link's status, whether it admits newcomers, and whether it can be redeemed now, signed in or not. A link whose minter can no longer make it (they left the cord, were removed or made a plain member, lost their account, or, for a newcomer link, are no longer an instance admin) shows as revoked. Names its cord to a signed-in caller when the link is active or they're already in the cord, and to an anonymous caller only when the link can be redeemed now."
} satisfies RequestResponseActionSpec;

export const cord_invite_redeem_action_spec = {
	method: 'cord_invite_redeem',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'none', actor: 'none' },
	side_effects: true,
	input: CordInviteRedeemInput,
	output: CordInviteRedeemOutput,
	async: true,
	rate_limit: 'ip',
	description: `Reserve a username on the instance through a newcomer link, spending one of its uses; the newcomer then signs up with that username and accepts the link. Needs no session, and ignores one. The username is held for ${CORD_INVITE_REDEMPTION_HOLD_SECONDS / 60} minutes: on a link that hasn't expired, if its signup hasn't claimed it by then, the reservation lapses on the next sweep or the link's next redeem, the link gets its use back, and the username is free again. Redeeming the same username through the same link again, before its signup, changes nothing (the hold isn't extended) and answers \`created: false\` wherever accept would still take it: once the link is used up, or expired within the accept grace. Past the hold, on a link not yet expired, it reserves the username afresh. A new username needs an active link. A dead link (revoked, which includes one whose minter can no longer make it because they no longer manage the cord or are no longer an instance admin; expired past the grace; or not for newcomers) refuses a waiting username as it would any other. Besides the IP budget the public actions share, each IP gets ${CORD_INVITE_REDEEM_RATE_LIMIT_MAX_ATTEMPTS} redeems per ${CORD_INVITE_REDEEM_RATE_LIMIT_WINDOW_MS / 60_000} minutes.`
} satisfies RequestResponseActionSpec;

export const cord_invite_accept_action_spec = {
	method: 'cord_invite_accept',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordInviteAcceptInput,
	output: CordInviteAcceptOutput,
	async: true,
	rate_limit: 'account',
	description: `Join a cord through an invite link, as a member. A cookie session only. Someone already in the cord keeps their role and spends no use of the link, and so does a newcomer who redeemed the link before signing up, whose use was spent then; they may accept until ${CORD_INVITE_NEWCOMER_ACCEPT_GRACE_SECONDS / 60} minutes after the link expires. A link whose minter can no longer make it (they left the cord, were removed or made a plain member, lost their account, or, for a newcomer link, are no longer an instance admin) is refused as revoked, a newcomer's redemption included. Someone banned from the cord is refused, whatever the link.`
} satisfies RequestResponseActionSpec;

export const cord_member_list_action_spec = {
	method: 'cord_member_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordMemberListInput,
	output: CordMemberListOutput,
	async: true,
	description: "A cord's members with their roles, owners first. Members only."
} satisfies RequestResponseActionSpec;

export const cord_member_role_set_action_spec = {
	method: 'cord_member_role_set',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordMemberRoleSetInput,
	output: CordMemberRoleSetOutput,
	async: true,
	rate_limit: 'account',
	description:
		"Set a member's role in a cord. The cord's owners only; a cord keeps at least one owner. Making someone a plain member ends the invite links they made to the cord. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_member_remove_action_spec = {
	method: 'cord_member_remove',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordMemberRemoveInput,
	output: CordMemberRemoveOutput,
	async: true,
	rate_limit: 'account',
	description:
		'Remove another member from a cord. An owner removes anyone but the last owner; a steward removes plain members. Nobody removes themself; they leave with `cord_leave`. Ends the invite links the member made to the cord. A cookie session only.'
} satisfies RequestResponseActionSpec;

export const cord_leave_action_spec = {
	method: 'cord_leave',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CordLeaveInput,
	output: CordLeaveOutput,
	async: true,
	rate_limit: 'account',
	description:
		"Leave a cord. Anyone but the cord's last owner. Ends the invite links the member made to the cord."
} satisfies RequestResponseActionSpec;

export const cord_member_ban_action_spec = {
	method: 'cord_member_ban',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordMemberBanInput,
	output: CordMemberBanOutput,
	async: true,
	rate_limit: 'account',
	description:
		"Ban someone from a cord: a current member, whom it removes, or a former one, so leaving first doesn't avoid it. The ban covers their whole account, and no invite link brings them back until it's lifted. An owner bans anyone but the last owner; a steward bans plain members, current or former. Nobody bans themself. The ban records the banner's role. Banning someone already banned keeps the first ban. Ends the invite links the member made to the cord. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_ban_list_action_spec = {
	method: 'cord_ban_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: false,
	input: CordBanListInput,
	output: CordBanListOutput,
	async: true,
	description:
		"A cord's bans, newest first. The cord's owners and stewards only. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_former_member_list_action_spec = {
	method: 'cord_former_member_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: false,
	input: CordFormerMemberListInput,
	output: CordFormerMemberListOutput,
	async: true,
	description: `A cord's former members: the people who held a role on it and whose account holds none now, each with the role they last held and when it ended, the most recent first, at most ${CORD_FORMER_MEMBER_LIST_MAX}. Anyone the cord bans isn't listed. The cord's owners and stewards only. A cookie session only.`
} satisfies RequestResponseActionSpec;

export const cord_ban_delete_action_spec = {
	method: 'cord_ban_delete',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordBanDeleteInput,
	output: CordBanDeleteOutput,
	async: true,
	rate_limit: 'account',
	description:
		'Lift a ban. An owner lifts any ban; a steward lifts only a ban a steward made. It gives back no role: the person comes back only through an invite link. Answers whether a ban was lifted. A cookie session only.'
} satisfies RequestResponseActionSpec;

export const cord_space_list_action_spec = {
	method: 'cord_space_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordSpaceListInput,
	output: CordSpaceListOutput,
	async: true,
	description: "A cord's spaces, oldest first. Members only."
} satisfies RequestResponseActionSpec;

export const cord_space_create_action_spec = {
	method: 'cord_space_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordSpaceCreateInput,
	output: CordSpaceCreateOutput,
	async: true,
	rate_limit: 'mutation',
	description: `Add a space to a cord, open to everyone in it or restricted to the members listed and the cord's owners and stewards. The cord's owner or stewards only; a cord holds at most ${CORD_SPACE_COUNT_MAX} spaces. A cookie session only.`
} satisfies RequestResponseActionSpec;

export const cord_space_update_action_spec = {
	method: 'cord_space_update',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordSpaceUpdateInput,
	output: CordSpaceUpdateOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Rename a space, restrict it to its listed members and the cord's owners and stewards, or open it to everyone in the cord. The cord's owner or stewards only. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_space_delete_action_spec = {
	method: 'cord_space_delete',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordSpaceDeleteInput,
	output: CordSpaceDeleteOutput,
	async: true,
	rate_limit: 'mutation',
	description: "Delete a space. The cord's owner or stewards only. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_space_member_add_action_spec = {
	method: 'cord_space_member_add',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordSpaceMembersInput,
	output: CordSpaceMemberListOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Put members of the cord on a space's list, so a restricted space opens to them; one already on it changes nothing. Answers the list as it stands. The cord's owner or stewards only, over a cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_space_member_remove_action_spec = {
	method: 'cord_space_member_remove',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordSpaceMembersInput,
	output: CordSpaceMemberListOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Take members off a space's list, so a restricted space closes to them unless they're an owner or steward; one not on it changes nothing. Answers the list as it stands. The cord's owner or stewards only, over a cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_space_member_list_action_spec = {
	method: 'cord_space_member_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordSpaceMemberListInput,
	output: CordSpaceMemberListOutput,
	async: true,
	rate_limit: 'account',
	description:
		"A space's list: whether it's restricted, and the members listed on it. Anyone who sees the space; on an open space the list is answered only to the cord's owners and stewards."
} satisfies RequestResponseActionSpec;

export const cord_chat_message_create_action_spec = {
	method: 'cord_chat_message_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordChatMessageCreateInput,
	output: CordChatMessageCreateOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Write a message to a chat space. Any member of the cord. It's numbered next in the space and answered as `written`, and once written it's pushed to every socket subscribed to the cord as `cord_chat_event`. Where approval is asked, a member's message waits instead, answered as `waiting` and pushed only to its author and the cord's owners and stewards as `cord_hold_event`. The body's `@username`s that name members of the cord are answered as its `mentions`. A `nonce` its author already used in the space answers the message it wrote, or the post still waiting, writing and pushing nothing, and one whose post wasn't approved is refused. A cookie session only, since it speaks in its author's name."
} satisfies RequestResponseActionSpec;

export const cord_chat_message_list_action_spec = {
	method: 'cord_chat_message_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordChatMessageListInput,
	output: CordChatMessageListOutput,
	async: true,
	rate_limit: 'account',
	description: `A page of a chat space's messages by their \`seq\`: the newest first, before \`before_seq\` when given; or, given \`after_seq\`, the ones after it, the oldest first (and before \`before_seq\` too, when both are given). At most \`limit\` (${CORD_CHAT_MESSAGE_LIST_LIMIT_DEFAULT} by default, up to ${CORD_CHAT_MESSAGE_LIST_LIMIT_MAX}); \`has_more\` says whether more lie past the last one in that direction. Members only.`
} satisfies RequestResponseActionSpec;

export const cord_chat_message_update_action_spec = {
	method: 'cord_chat_message_update',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordChatMessageUpdateInput,
	output: CordChatMessageUpdateOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Edit a message: its author only, never a deleted one. The body it replaces is kept on the server, and the message's `revision` goes up; its `mentions` are read afresh from the new body; the message is answered as `written` and pushed as `cord_chat_event`. Where approval is asked, a member's edit waits instead, the message standing as it is, answered as `waiting`; another edit while one waits replaces its words. An edit that changes nothing writes nothing, and withdraws any edit of the message held, waiting or refused: written, the body it already has reaching the same mentions; where it waits, the body alone. A cookie session only, since it speaks in its author's name."
} satisfies RequestResponseActionSpec;

export const cord_chat_message_delete_action_spec = {
	method: 'cord_chat_message_delete',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordChatMessageDeleteInput,
	output: CordChatMessageDeleteOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Delete a message: its author, or an owner or steward whose role may remove its author's (its role now, or a former member's last role; any owner or steward once its author's account is purged). Its text and every earlier version of it are gone; it keeps its place as an empty message saying whether its author deleted it, answered and pushed as `cord_chat_event`. One already deleted changes nothing for anyone who may delete it. An owner's or steward's delete of another's message is audited, without its text. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_chat_reaction_add_action_spec = {
	method: 'cord_chat_reaction_add',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordChatReactionInput,
	output: CordChatReactionOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"React to a message with one of the palette's emoji. Any member of the cord, never on a deleted message. Answers the message's reactions as they now stand, with a higher `reaction_revision`, and pushes them as `cord_chat_reaction_event`. A reaction the caller already has changes nothing. A cookie session only, since it speaks in the reactor's name."
} satisfies RequestResponseActionSpec;

export const cord_chat_reaction_remove_action_spec = {
	method: 'cord_chat_reaction_remove',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordChatReactionInput,
	output: CordChatReactionOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Take back the caller's reaction to a message. Any member of the cord, never on a deleted message. Answers the message's reactions as they now stand, with a higher `reaction_revision`, and pushes them as `cord_chat_reaction_event`. A reaction the caller doesn't have changes nothing. A cookie session only, since it speaks in the reactor's name."
} satisfies RequestResponseActionSpec;

export const cord_chat_read_set_action_spec = {
	method: 'cord_chat_read_set',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CordChatReadSetInput,
	output: CordChatReadSetOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Mark a chat space read through `seq`, for the caller alone: no other member sees it. The mark only moves forward, and never past the space's newest message; answers it as stored. Members only."
} satisfies RequestResponseActionSpec;

export const cord_chat_unread_list_action_spec = {
	method: 'cord_chat_unread_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordChatUnreadListInput,
	output: CordChatUnreadListOutput,
	async: true,
	rate_limit: 'account',
	description: `What the caller has left to read in each of a cord's chat spaces: the newest message's \`seq\`, where the caller's mark stands, and how many messages past it someone else wrote, up to ${CORD_CHAT_UNREAD_COUNT_MAX}, and how many of those mention the caller. Members only.`
} satisfies RequestResponseActionSpec;

/**
 * A chat message written, edited, or deleted: pushed to every socket
 * subscribed to its cord (`presence_watch`), its author's included, once it
 * has committed. A reader merges it by `seq`, keeping the higher `revision`,
 * since pushes can arrive out of order. It mounts with the chat kind.
 */
export const cord_chat_event_action_spec = {
	method: 'cord_chat_event',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: CordChatEventParams,
	output: fuz_void,
	async: true,
	description:
		"A chat message written, edited, or deleted in a cord, to every socket subscribed to the cord, the author's included. Of two copies of one message, the higher `revision` is the newer."
} satisfies RemoteNotificationActionSpec;

/**
 * A message's reactions changed: pushed to every socket subscribed to its
 * cord, the reactor's included, once the change has committed. It carries
 * the message's whole set, so a reader keeps the snapshot with the higher
 * `reaction_revision`, whatever order pushes arrive in. Reactions never
 * count as unread. It mounts with the chat kind.
 */
export const cord_chat_reaction_event_action_spec = {
	method: 'cord_chat_reaction_event',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: CordChatReactionEventParams,
	output: fuz_void,
	async: true,
	description:
		"A chat message's reactions, as they stand after one was added or removed, to every socket subscribed to the cord, the reactor's included. Of two snapshots of one message's reactions, the higher `reaction_revision` is the newer."
} satisfies RemoteNotificationActionSpec;

/** `cord_spaces_changed`'s params: the cord whose spaces changed, and nothing of how. */
export const CordSpacesChangedParams = object({
	cord_id: Uuid
});
export type CordSpacesChangedParams = Infer<typeof CordSpacesChangedParams>;

/**
 * A cord's spaces changed, or who sees them did, or whose posts wait in
 * them, or what a member may change on them (an approval switch flipped,
 * or a role changed): pushed to every socket subscribed to the cord once
 * the change has committed. It's nameless (it says only which cord), since
 * a change to a restricted space is no one's business but its viewers', so
 * a client refetches its spaces and unread counts. It mounts whatever the
 * kinds.
 */
export const cord_spaces_changed_action_spec = {
	method: 'cord_spaces_changed',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: CordSpacesChangedParams,
	output: fuz_void,
	async: true,
	description:
		"A cord's spaces, or who sees them, changed, to every socket subscribed to the cord: fetch them again."
} satisfies RemoteNotificationActionSpec;

export const cord_forum_thread_create_action_spec = {
	method: 'cord_forum_thread_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordForumThreadCreateInput,
	output: CordForumThreadCreateOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Start a thread in a forum space, with its title and opening post. Any member who sees the space. The thread and its opening post share the space's next number and are answered as `written`, the opening post's body's `@username`s that name members who see the space as its `mentions`, and once written they're pushed to every socket subscribed to the cord that may see the space as `cord_forum_event`. Where approval is asked, a member's thread waits instead, answered as `waiting` and pushed only to its author and the cord's owners and stewards as `cord_hold_event`. A `nonce` its author already used in the space for a thread answers that thread and post, or the thread still waiting, writing and pushing nothing; one whose thread wasn't approved is refused, and so is one used for a reply. A cookie session only, since it speaks in its author's name."
} satisfies RequestResponseActionSpec;

export const cord_forum_thread_list_action_spec = {
	method: 'cord_forum_thread_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordForumThreadListInput,
	output: CordForumThreadListOutput,
	async: true,
	rate_limit: 'account',
	description: `A page of a forum space's threads, each with its opening post's author: by \`activity\`, pinned threads first, then the most recently active, past \`before_pinned\` and \`before_activity_seq\`; or \`new\`, the newest first, before \`before_seq\`. At most \`limit\` (${CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT} by default, up to ${CORD_FORUM_THREAD_LIST_LIMIT_MAX}); \`has_more\` says whether more lie past the last one, \`unread\` what the caller has left to read in the page's threads and which of it mentions them, and \`last_change\` the number to read later changes from, the first page's when reading several. A thread whose every post is deleted isn't listed. Members who see the space.`
} satisfies RequestResponseActionSpec;

export const cord_forum_post_create_action_spec = {
	method: 'cord_forum_post_create',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordForumPostCreateInput,
	output: CordForumPostCreateOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Reply to a post in a forum space, below it in its thread. Any member who sees the space; in a locked thread, owners and stewards alone. The reply takes the space's next number, one more depth than its parent, and moves the thread's activity and reply count; it's answered as `written`, with its body's `@username`s that name members who see the space as its `mentions`, and once written it's pushed with its thread to every socket subscribed to the cord that may see the space as `cord_forum_event`. Where approval is asked, a member's reply waits instead, answered as `waiting` and pushed only to its author and the cord's owners and stewards as `cord_hold_event`. A `nonce` its author already used in the space for a reply answers that reply, or the reply still waiting, writing and pushing nothing; one whose reply wasn't approved is refused, and so is one used for a thread. A cookie session only, since it speaks in its author's name."
} satisfies RequestResponseActionSpec;

export const cord_forum_post_list_action_spec = {
	method: 'cord_forum_post_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordForumPostListInput,
	output: CordForumPostListOutput,
	async: true,
	rate_limit: 'account',
	description: `A forum thread and a page of its posts, the oldest first, after \`after_seq\` when given, so a parent comes before its replies. At most \`limit\` (${CORD_FORUM_POST_LIST_LIMIT_DEFAULT} by default, up to ${CORD_FORUM_POST_LIST_LIMIT_MAX}); \`has_more\` says whether more lie past the last one, \`unread\` which of the page's posts the caller hasn't read, and \`last_change\` the number to read later changes from, the first page's when reading several. Members who see the space.`
} satisfies RequestResponseActionSpec;

export const cord_forum_post_update_action_spec = {
	method: 'cord_forum_post_update',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordForumPostUpdateInput,
	output: CordForumPostUpdateOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Edit a forum post: its author only, never a deleted one, and in a locked thread only while its author is an owner or steward. `title` is for a thread's opening post, whose title it is; left out, the title stays. What it replaces is kept on the server, and the post's `revision` goes up; its `mentions` are read afresh from the new body; the post and its thread are answered as `written` and pushed as `cord_forum_event`. Where approval is asked, a member's edit waits instead, answered as `waiting`, the post standing as it is; another edit replaces the words waiting, and an edit written drops them. An edit that changes nothing writes nothing, and withdraws any edit of the post held, waiting or refused: written, the body it already has, its title unchanged or the one it has, reaching the same mentions; where it waits, the words alone. A cookie session only, since it speaks in its author's name."
} satisfies RequestResponseActionSpec;

export const cord_forum_post_delete_action_spec = {
	method: 'cord_forum_post_delete',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordForumPostDeleteInput,
	output: CordForumPostDeleteOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Delete a forum post: its author, in a locked thread too, or an owner or steward whose role may remove its author's (its role now, or a former member's last role; any owner or steward once its author's account is purged). Its text, an opening post's title, every earlier version of them, and its mentions are gone; it keeps its place, with the replies below it, as an empty post saying whether its author deleted it, answered with its thread and pushed as `cord_forum_event`; an edit of it waiting for approval goes with it. A thread whose every post is deleted is gone from the lists. One already deleted changes nothing for anyone who may delete it. An owner's or steward's delete of another's post is audited, without its text. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_forum_thread_update_action_spec = {
	method: 'cord_forum_thread_update',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordForumThreadUpdateInput,
	output: CordForumThreadUpdateOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		'Pin, unpin, lock, or unlock a forum thread: owners and stewards. A pinned thread lists first in the activity order; in a locked one only owners and stewards reply and edit, and anyone else may still delete their own posts. The thread is answered, and pushed as `cord_forum_event` with a `null` post. Flags already as asked change nothing. Audited, without any text. A cookie session only.'
} satisfies RequestResponseActionSpec;

export const cord_forum_thread_change_list_action_spec = {
	method: 'cord_forum_thread_change_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordForumThreadChangeListInput,
	output: CordForumThreadChangeListOutput,
	async: true,
	rate_limit: 'account',
	description: `A page of a forum space's threads that changed after \`after_changed_seq\`, in the order they last changed: started, replied to, pinned, locked, or with a post edited or deleted. One whose every post is deleted is among them, with a \`live_count\` of 0. At most \`limit\` (${CORD_FORUM_THREAD_LIST_LIMIT_DEFAULT} by default, up to ${CORD_FORUM_THREAD_LIST_LIMIT_MAX}); \`has_more\` says whether more lie past the last one, and \`unread\` what the caller has left to read in the page's threads and which of it mentions them. Members who see the space.`
} satisfies RequestResponseActionSpec;

export const cord_forum_post_change_list_action_spec = {
	method: 'cord_forum_post_change_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordForumPostChangeListInput,
	output: CordForumPostChangeListOutput,
	async: true,
	rate_limit: 'account',
	description: `A forum thread and a page of its posts that changed after \`after_changed_seq\`, in the order they last changed: written, edited, or deleted. A reply can come before the post it answers. At most \`limit\` (${CORD_FORUM_POST_LIST_LIMIT_DEFAULT} by default, up to ${CORD_FORUM_POST_LIST_LIMIT_MAX}); \`has_more\` says whether more lie past the last one, and \`unread\` which of the page's posts the caller hasn't read. Members who see the space.`
} satisfies RequestResponseActionSpec;

export const cord_forum_read_set_action_spec = {
	method: 'cord_forum_read_set',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CordForumReadSetInput,
	output: CordForumReadSetOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Mark posts of a forum thread read, by their `seq`s, for the caller alone: no other member sees it. They're seen in any order, so one left out stays unread, and a `seq` the thread holds no post under is ignored. Members who see the space."
} satisfies RequestResponseActionSpec;

/** Nothing undoes it, so it's a verb apart from the thread's, never that one with no thread named. */
export const cord_forum_read_through_action_spec = {
	method: 'cord_forum_read_through',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CordForumReadThroughInput,
	output: CordForumReadThroughOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Mark a whole forum space read through `seq`, the newest the client knows of, for the caller alone, so what's posted meanwhile stays unread. It only moves forward, and never past the space's newest; answers how far the space is read. Members who see the space."
} satisfies RequestResponseActionSpec;

export const cord_forum_thread_read_through_action_spec = {
	method: 'cord_forum_thread_read_through',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: true,
	input: CordForumThreadReadThroughInput,
	output: CordForumThreadReadThroughOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Mark a forum thread read through `seq`, the newest of its posts the client knows of, for the caller alone, so what's posted meanwhile stays unread. It only moves forward, and never past the thread's newest; answers how far the thread is read. Members who see the space."
} satisfies RequestResponseActionSpec;

export const cord_forum_unread_list_action_spec = {
	method: 'cord_forum_unread_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordForumUnreadListInput,
	output: CordForumUnreadListOutput,
	async: true,
	rate_limit: 'account',
	description: `What the caller has left to read in each of a cord's forum spaces they see: the newest \`seq\`, and the threads with something unread, the most recently active first, up to ${CORD_FORUM_UNREAD_THREADS_MAX}, each with the \`seq\`s of its unread posts, up to ${CORD_FORUM_UNREAD_SEQS_MAX}, and which of those mention the caller. Members only.`
} satisfies RequestResponseActionSpec;

/**
 * A thread started, a reply written, a post edited or deleted, or a thread
 * pinned, unpinned, locked, or unlocked, with a `null` post for the last four:
 * pushed to every socket subscribed to its cord (`presence_watch`), its
 * author's included, once it has committed; a restricted space's only to its
 * viewers. It carries the thread whole beside the post, so a reader merges it
 * into a thread list or an open thread without a read. Pushes can arrive out
 * of order: of two copies of one thread, or of one post, the higher
 * `changed_seq` is the newer. A purge only ever nulls an author, and moves no
 * number, so of two copies of one thread or post a null `author_id` wins,
 * whichever is newer. A post whose parent a reader of its thread doesn't hold
 * means an earlier one is still on its way or was missed. It mounts with the
 * forum kind.
 */
export const cord_forum_event_action_spec = {
	method: 'cord_forum_event',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: CordForumEventParams,
	output: fuz_void,
	async: true,
	description:
		"A change in a cord's forum space: a thread started, a reply written, a post edited or deleted, each the post with its thread as it now stands, or a thread pinned, unpinned, locked, or unlocked, its `post` `null`. To every socket subscribed to the cord that may see the space, the one who made it included. Of two copies of one thread, or of one post, the higher `changed_seq` is the newer."
} satisfies RemoteNotificationActionSpec;

/** Read the caller's roster setting. Private to the caller. */
export const cord_presence_get_action_spec = {
	method: 'cord_presence_get',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required' },
	side_effects: false,
	input: CordPresenceGetInput,
	output: CordPresenceGetOutput,
	async: true,
	rate_limit: 'account',
	description:
		"Whether the caller shows on the online rosters of the cords it's in: its flag, off until turned on, and its override in each cord that has one."
} satisfies RequestResponseActionSpec;

/**
 * Change the caller's roster setting. A cookie session only, since it shows
 * the caller to its cords in its own name.
 */
export const cord_presence_set_action_spec = {
	method: 'cord_presence_set',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordPresenceSetInput,
	output: CordPresenceSetOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Choose whether the caller shows on the online rosters of the cords it's in: its flag, its per-cord overrides, or both. A cord it's no longer shown in drops its holds there at once; one it's now shown in tells its own sockets `cord_presence_changed`. Answers the setting. Never audited, and no other member reads it."
} satisfies RequestResponseActionSpec;

/**
 * The caller is now shown on a cord's roster: pushed to the caller's own
 * sockets subscribed to that cord once a `cord_presence_set` commits, so
 * each holds the cord's presence set there (`presence_hold`). No one else
 * hears it.
 */
export const cord_presence_changed_action_spec = {
	method: 'cord_presence_changed',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: CordPresenceChangedParams,
	output: fuz_void,
	async: true,
	description:
		"The caller is now shown on a cord's online roster, to its own sockets subscribed to the cord: hold the cord's presence set there."
} satisfies RemoteNotificationActionSpec;

export const cord_approval_set_action_spec = {
	method: 'cord_approval_set',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordApprovalSetInput,
	output: CordApprovalSetOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Turn approval on or off for a cord: while it's on, its members' posts wait for an owner's or steward's approval. The cord's owners only. What already waits stays waiting. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_space_approval_set_action_spec = {
	method: 'cord_space_approval_set',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordSpaceApprovalSetInput,
	output: CordSpaceApprovalSetOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Set a space's approval: following the cord's, or always asked. The cord's owners only. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_hold_list_action_spec = {
	method: 'cord_hold_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: false,
	input: CordHoldListInput,
	output: CordHoldListOutput,
	async: true,
	rate_limit: 'account',
	description:
		"What waits for approval in a cord, or one of its spaces, and what was refused and is still kept, each marked by its `state`, oldest first: every post for its owners and stewards, the caller's own for anyone else. Members only. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_hold_approve_action_spec = {
	method: 'cord_hold_approve',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordHoldApproveInput,
	output: CordHoldOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Approve a post that waits, or one refused, undoing the refusal, at the `revision` read: it's written as its author wrote it, and pushed as any post is. The cord's owners and stewards, never of their own. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_hold_refuse_action_spec = {
	method: 'cord_hold_refuse',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordHoldRefuseInput,
	output: CordHoldOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Refuse a waiting post at the `revision` read: its author hears it wasn't approved, and nothing of who decided, and keeps its words and files for a while (`CORD_HOLD_REFUSED_KEEP_SECONDS`) to copy, change, or dismiss. The cord's owners and stewards, never of their own. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_hold_withdraw_action_spec = {
	method: 'cord_hold_withdraw',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordHoldInput,
	output: CordHoldOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		'Withdraw a post of your own that waits, or dismiss one refused: its words and files are erased. Its author only. A cookie session only.'
} satisfies RequestResponseActionSpec;

export const cord_hold_update_action_spec = {
	method: 'cord_hold_update',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: true,
	input: CordHoldUpdateInput,
	output: CordHoldOutput,
	async: true,
	rate_limit: 'mutation',
	description:
		"Change the words of a post of your own that waits, or of one refused, which sends it again to wait, under `CORD_HOLD_PER_AUTHOR_MAX`; by its kind's rules, a change of its words bumping its `revision`, and the same words waiting changing nothing. A held edit changed back to its post's own words, its title included, is withdrawn instead, answered and pushed as withdrawn. Its author only. A cookie session only."
} satisfies RequestResponseActionSpec;

export const cord_hold_context_list_action_spec = {
	method: 'cord_hold_context_list',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'required', credential_types: ['session'] },
	side_effects: false,
	input: CordHoldContextListInput,
	output: CordHoldContextListOutput,
	async: true,
	rate_limit: 'account',
	description: `What a decision on each of up to ${CORD_HOLD_CONTEXT_IDS_MAX} held posts needs from what's written: the words a held edit would replace, the post a held reply answers, and the thread a forum post is in. For whoever may read the hold, its author and the cord's owners and stewards; a hold the caller can't read, or that's gone, is left out, as one about nothing written is. Members only. A cookie session only.`
} satisfies RequestResponseActionSpec;

/**
 * A post held for approval held, changed, or decided: pushed to its author's
 * sockets and the cord's owners' and stewards', subscribed to the cord, once
 * it has committed, and to no one else, whoever sees the space. A reader
 * keeps the copy with the higher `revision`, which every change to it moves.
 * It mounts with a kind that holds posts, chat or the forum.
 */
export const cord_hold_event_action_spec = {
	method: 'cord_hold_event',
	kind: 'remote_notification',
	initiator: 'backend',
	auth: null,
	side_effects: true,
	input: CordHoldEventParams,
	output: fuz_void,
	async: true,
	description:
		"A post waiting for approval held, changed, or decided, to its author's and the cord's owners' and stewards' sockets subscribed to the cord."
} satisfies RemoteNotificationActionSpec;

/** The chat verbs, which mount with the chat kind. */
export const cord_chat_action_specs: Array<ActionSpecUnion> = [
	cord_chat_message_create_action_spec,
	cord_chat_message_list_action_spec,
	cord_chat_message_update_action_spec,
	cord_chat_message_delete_action_spec,
	cord_chat_reaction_add_action_spec,
	cord_chat_reaction_remove_action_spec,
	cord_chat_read_set_action_spec,
	cord_chat_unread_list_action_spec
];

/** The forum verbs, which mount with the forum kind. */
export const cord_forum_action_specs: Array<ActionSpecUnion> = [
	cord_forum_thread_create_action_spec,
	cord_forum_thread_list_action_spec,
	cord_forum_post_create_action_spec,
	cord_forum_post_list_action_spec,
	cord_forum_post_update_action_spec,
	cord_forum_post_delete_action_spec,
	cord_forum_thread_update_action_spec,
	cord_forum_thread_change_list_action_spec,
	cord_forum_post_change_list_action_spec,
	cord_forum_read_set_action_spec,
	cord_forum_read_through_action_spec,
	cord_forum_thread_read_through_action_spec,
	cord_forum_unread_list_action_spec
];

/**
 * The verbs over what waits for approval, which mount with a kind that holds
 * posts: chat or the forum.
 */
export const cord_hold_action_specs: Array<ActionSpecUnion> = [
	cord_hold_list_action_spec,
	cord_hold_approve_action_spec,
	cord_hold_refuse_action_spec,
	cord_hold_withdraw_action_spec,
	cord_hold_update_action_spec,
	cord_hold_context_list_action_spec
];

/** The notification what waits pushes, which mounts with the hold verbs. */
export const cord_hold_notification_action_specs: Array<ActionSpecUnion> = [
	cord_hold_event_action_spec
];

/** The approval switches' verbs, which mount whatever the kinds. */
export const cord_approval_action_specs: Array<RequestResponseActionSpec> = [
	cord_approval_set_action_spec,
	cord_space_approval_set_action_spec
];

/** The notifications chat pushes, which mount with the chat kind. */
export const cord_chat_notification_action_specs: Array<ActionSpecUnion> = [
	cord_chat_event_action_spec,
	cord_chat_reaction_event_action_spec
];

/** The notifications the forum pushes, which mount with the forum kind. */
export const cord_forum_notification_action_specs: Array<ActionSpecUnion> = [
	cord_forum_event_action_spec
];

/** The notifications a cord's presence set carries whatever the kinds. */
export const cord_notification_action_specs: Array<ActionSpecUnion> = [
	cord_spaces_changed_action_spec,
	cord_presence_changed_action_spec
];

/** The roster setting's verbs, which mount whatever the kinds. */
export const cord_presence_action_specs: Array<RequestResponseActionSpec> = [
	cord_presence_get_action_spec,
	cord_presence_set_action_spec
];

/** The cord actions, in the order the server registers them. */
export const all_cord_domain_action_specs: Array<ActionSpecUnion> = [
	cord_create_action_spec,
	cord_list_action_spec,
	cord_get_action_spec,
	cord_update_action_spec,
	cord_admin_list_action_spec,
	cord_invite_create_action_spec,
	cord_invite_list_action_spec,
	cord_invite_revoke_action_spec,
	cord_invite_preview_action_spec,
	cord_invite_redeem_action_spec,
	cord_invite_accept_action_spec,
	cord_member_list_action_spec,
	cord_member_role_set_action_spec,
	cord_member_remove_action_spec,
	cord_leave_action_spec,
	cord_member_ban_action_spec,
	cord_ban_list_action_spec,
	cord_former_member_list_action_spec,
	cord_ban_delete_action_spec,
	cord_space_list_action_spec,
	cord_space_create_action_spec,
	cord_space_update_action_spec,
	cord_space_delete_action_spec,
	cord_space_member_add_action_spec,
	cord_space_member_remove_action_spec,
	cord_space_member_list_action_spec,
	...cord_approval_action_specs,
	...cord_presence_action_specs,
	...cord_chat_action_specs,
	...cord_forum_action_specs,
	...cord_hold_action_specs
];
