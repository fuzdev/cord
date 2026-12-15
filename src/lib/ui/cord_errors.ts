/**
 * Reading the cord server's JSON-RPC errors on the frontend: the `reason` a
 * refusal carries, and the words to show for it.
 *
 * A slot keeps its failure as fuz_app's `RequestError` (its default
 * `map_error`), and the template words it through `format_request_error`
 * (`use_format_cord_error`), with cord's words for the reasons it knows
 * (`CORD_REQUEST_ERROR_REASONS`): a reason code there reads as its entry, any
 * other failure as fuz_app's words for its category. The cord verbs put their
 * refusal's reason in `data.reason`; a rate limit carries no reason, only its
 * code and a `data.retry_after`. The socket (`ui/cord_socket.svelte.ts`) adds
 * reasons of its own: a request the connection dropped mid-answer, one that
 * waited too long to send, and one dropped because another account signed in.
 * Those, and the words for them, live here with the rest. So do the room
 * verbs' refusals, a line's, and the words for a call the server ended
 * (`to_cord_call_ended_message`) and for a line's watch it ended
 * (`to_cord_watch_ended_message`), and how a chat message's send settles
 * (`to_cord_chat_send_failure`).
 *
 * @module
 */

import {
	format_request_error,
	to_request_error,
	type RequestError,
	type RequestErrorReasons
} from '@fuzdev/fuz_app/ui/request_error.ts';
import {
	FUZ_APP_TEXTS_EN,
	fuz_app_texts_context,
	type FuzAppTexts
} from '@fuzdev/fuz_app/ui/fuz_app_texts.ts';
import { USERNAME_LENGTH_MAX, USERNAME_LENGTH_MIN } from '@fuzdev/fuz_app/primitive_schemas.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import {
	ERROR_AUTHENTICATION_REQUIRED,
	ERROR_PAYLOAD_TOO_LARGE
} from '@fuzdev/fuz_app/http/error_schemas.ts';
import {
	ERROR_ROOM_FULL,
	ERROR_ROOM_JOIN_SUPERSEDED,
	ERROR_ROOM_MEMBER_NOT_FOUND,
	ERROR_ROOM_NOT_FOUND,
	ERROR_ROOM_NOT_JOINED,
	ERROR_ROOM_PAYLOAD_TOO_LARGE,
	ERROR_ROOM_SEAT_MOVED,
	ERROR_ROOM_STATE_TOO_LARGE,
	ERROR_ROOM_WATCH_LIMIT,
	type RoomSeatLostReason,
	type RoomWatchEndedReason
} from '@fuzdev/fuz_app/actions/room_action_specs.ts';

import {
	CORD_ATTACHMENT_MAX,
	CORD_ATTACHMENT_SIZE_MAX,
	CORD_CHAT_MESSAGE_MAX,
	CORD_FORUM_POST_MAX,
	CORD_FORUM_THREAD_TITLE_LENGTH_MAX,
	CORD_HOLD_PER_AUTHOR_MAX,
	CORD_LINE_MEMBER_MAX,
	CORD_NAME_LENGTH_MAX,
	CORD_SPACE_COUNT_MAX,
	CORD_SPACE_NAME_LENGTH_MAX,
	ERROR_CORD_APPROVAL_FORBIDDEN,
	ERROR_CORD_BANNED,
	ERROR_CORD_CHAT_ATTACHMENT_INVALID,
	ERROR_CORD_CHAT_ATTACHMENT_NOT_FOUND,
	ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD,
	ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY,
	ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_INCOMPLETE,
	ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_TIMEOUT,
	ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
	ERROR_CORD_CHAT_MESSAGE_FORBIDDEN,
	ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
	ERROR_CORD_FORUM_POST_BODY_INVALID,
	ERROR_CORD_FORUM_POST_FORBIDDEN,
	ERROR_CORD_FORUM_POST_NOT_FOUND,
	ERROR_CORD_FORUM_THREAD_FORBIDDEN,
	ERROR_CORD_FORUM_THREAD_LOCKED,
	ERROR_CORD_FORUM_THREAD_NOT_FOUND,
	ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
	ERROR_CORD_HOLD_AUTHOR_CANNOT_POST,
	ERROR_CORD_HOLD_CHANGED,
	ERROR_CORD_HOLD_LIMIT_REACHED,
	ERROR_CORD_HOLD_NOT_FOUND,
	ERROR_CORD_HOLD_OWN,
	ERROR_CORD_INVITE_EXHAUSTED,
	ERROR_CORD_INVITE_EXPIRED,
	ERROR_CORD_INVITE_FORBIDDEN,
	ERROR_CORD_INVITE_INVALID,
	ERROR_CORD_INVITE_NEWCOMER_FORBIDDEN,
	ERROR_CORD_INVITE_NEWCOMER_UNBOUNDED,
	ERROR_CORD_INVITE_NOT_FOR_NEWCOMERS,
	ERROR_CORD_INVITE_NOT_FOUND,
	ERROR_CORD_INVITE_REVOKED,
	ERROR_CORD_INVITE_USERNAME_INVALID,
	ERROR_CORD_INVITE_USERNAME_UNAVAILABLE,
	ERROR_CORD_LAST_OWNER,
	ERROR_CORD_MEMBER_FORBIDDEN,
	ERROR_CORD_MEMBER_NOT_FOUND,
	ERROR_CORD_MEMBER_BAN_SELF,
	ERROR_CORD_MEMBER_REMOVE_SELF,
	ERROR_CORD_NAME_INVALID,
	ERROR_CORD_NOT_FOUND,
	ERROR_CORD_POST_NOT_APPROVED,
	ERROR_CORD_SPACE_LIMIT_REACHED,
	ERROR_CORD_SPACE_FORBIDDEN,
	ERROR_CORD_SPACE_NAME_INVALID,
	ERROR_CORD_SPACE_NOT_FOUND,
	ERROR_CORD_UPDATE_FORBIDDEN
} from '../cord_action_specs.ts';
import type { CordCallEnded } from './cord_call_state.svelte.ts';
import type { CordTextFailure } from './cord_text_draft.svelte.ts';
import { CORD_LINE_TEXT_MAX } from './cord_line_wire.ts';
import { to_cord_isolated } from './cord_names.ts';

/**
 * The `data.reason` of a request that was on the wire when the connection
 * dropped, before the server answered: it may or may not have run.
 */
export const CORD_SOCKET_LOST_REASON = 'connection_lost';

/** The words for `CORD_SOCKET_LOST_REASON`. */
export const CORD_SOCKET_LOST_MESSAGE =
	'The connection dropped before the server answered, so this may or may not have gone through. Check before trying again.';

/** The `data.reason` of a request that waited out `CORD_SOCKET_WAIT_TIMEOUT` unsent. */
export const CORD_SOCKET_WAIT_TIMEOUT_REASON = 'connection_wait_timeout';

/** The words for `CORD_SOCKET_WAIT_TIMEOUT_REASON`. */
export const CORD_SOCKET_WAIT_TIMEOUT_MESSAGE =
	"The server's out of reach for now, so this wasn't sent. Try again in a little while.";

/**
 * The `data.reason` of a request dropped unsent because another account
 * signed in on this browser while it waited.
 */
export const CORD_SOCKET_ACCOUNT_CHANGED_REASON = 'account_changed';

/** The words for `CORD_SOCKET_ACCOUNT_CHANGED_REASON`. */
export const CORD_SOCKET_ACCOUNT_CHANGED_MESSAGE =
	"You're signed in as someone else now, so this didn't go through.";

/** What a call whose mesh can't connect shows; the mesh's own detail goes to the log. */
export const CORD_CALL_CONNECT_FAILED_MESSAGE =
	"Couldn't connect this call. Leave and join again; if it keeps happening, the instance's connection settings may need a look.";

/** What a line's text says for a message on the wire when the connection dropped. */
export const CORD_LINE_TEXT_UNKNOWN_MESSAGE =
	'The connection dropped while this was on its way, so it may or may not have reached the line.';

/** What a line's text says for a message the rate limit refused. */
export const CORD_LINE_TEXT_RATE_LIMITED_MESSAGE =
	"That's more than the line can carry at once. Wait a few seconds and send it again.";

/** What a line's text form says for a message with nothing in it. */
export const CORD_LINE_TEXT_EMPTY_MESSAGE = "There's nothing to send.";

/** What a line's text form says for a message over `CORD_LINE_TEXT_MAX`. */
export const CORD_LINE_TEXT_TOO_LONG_MESSAGE = `That's too long to send. A message on a line is up to ${CORD_LINE_TEXT_MAX} characters.`;

/** What a line's text form says for a message sent while this tab isn't seated (joining, or reconnecting). */
export const CORD_LINE_TEXT_NOT_SEATED_MESSAGE =
	"You're not connected to the line right now, so this wasn't sent.";

/**
 * What a line's text says under a text for your reaction to it that the
 * connection lost on its way: it's taken back here, though it may have
 * reached the others.
 */
export const CORD_LINE_REACTION_UNKNOWN_MESSAGE =
	'The connection dropped while your reaction was on its way, so it was taken back here. The others may still see it.';

/** What a line's text says under a text for your reaction to it that the rate limit refused. */
export const CORD_LINE_REACTION_RATE_LIMITED_MESSAGE =
	"That's more than the line can carry at once, so your reaction was taken back. Wait a few seconds and react again.";

/** What a line's text says under a text for your reaction to it that was refused otherwise. */
export const CORD_LINE_REACTION_FAILED_MESSAGE =
	"Your reaction didn't reach the line, so it was taken back.";

/** What a chat space's form says for a message with nothing in it. */
export const CORD_CHAT_MESSAGE_EMPTY_MESSAGE = "There's nothing to send.";

/** What a chat space's form says for a message over `CORD_CHAT_MESSAGE_MAX`. */
export const CORD_CHAT_MESSAGE_TOO_LONG_MESSAGE = `That's too long to send. A message is up to ${CORD_CHAT_MESSAGE_MAX} characters.`;

/** What a chat space's send settles with when its page closed before it went out. */
export const CORD_CHAT_MESSAGE_NOT_OPEN_MESSAGE = "This space isn't open yet, so this wasn't sent.";

/** What a chat space's log says for a message on the wire when the connection dropped. */
export const CORD_CHAT_MESSAGE_UNKNOWN_MESSAGE =
	"The connection dropped while this was on its way, so it may or may not have been sent. If it was, it shows here once you're back, and trying again won't send it twice.";

/** What a chat space's log says for a send queued behind one the connection lost: it never went out. */
export const CORD_CHAT_MESSAGE_NOT_SENT_MESSAGE =
	"The connection dropped before this went out, so it wasn't sent.";

/** What a chat space's log says for a send that waited too long behind another to go out. */
export const CORD_CHAT_MESSAGE_DEADLINE_MESSAGE =
	"This waited too long behind the one before it, so it wasn't sent.";

/**
 * What a chat space's form says for a message whose files the server no
 * longer holds as the sender's, as it uploads them again.
 */
export const CORD_ATTACHMENT_REUPLOAD_MESSAGE =
	"Some files need to upload again; they're on their way. Send again once they're up.";

/** The `error` of an upload the server had no room to store (`507`). */
export const CORD_ATTACHMENT_STORAGE_FULL_REASON = 'storage_full';

/** What a chat space's form says for a message sent while one of its files failed to upload. */
export const CORD_ATTACHMENT_NOT_UPLOADED_MESSAGE =
	"A file didn't upload, so this wasn't sent. Try that file again, or take it off.";

/** What a chat message's edit form says for an edit with nothing in it. */
export const CORD_CHAT_EDIT_EMPTY_MESSAGE =
	"There's nothing to save. To take the message down, delete it instead.";

/** What a chat message's edit form says for an edit over `CORD_CHAT_MESSAGE_MAX`. */
export const CORD_CHAT_EDIT_TOO_LONG_MESSAGE = `That's too long to save. A message is up to ${CORD_CHAT_MESSAGE_MAX} characters.`;

/** What a chat message's edit form says for a message that's gone while it was open. */
export const CORD_CHAT_EDIT_GONE_MESSAGE = "That message isn't here anymore.";

/** What an edit form, a chat message's or a forum post's, says for an edit on the wire when the connection dropped. */
export const CORD_EDIT_UNKNOWN_MESSAGE =
	'The connection dropped while this was on its way, so it may or may not have been saved. Saving it again is safe.';

/** What a held post's edit form says for words left blank. */
export const CORD_HOLD_EMPTY_MESSAGE =
	"There's nothing to send. To take the post back, withdraw it instead.";

/** What a held post's edit form says for a post that isn't waiting anymore. */
export const CORD_HOLD_GONE_MESSAGE = "That post isn't waiting anymore.";

/** What a held post's edit form says for words over the kind's longest, `max`. */
export const to_cord_hold_too_long_message = (max: number): string =>
	`That's too long to send. It's up to ${max} characters.`;

/** A thread page's words for a thread its space doesn't hold. */
export const CORD_FORUM_THREAD_NOT_FOUND_MESSAGE = 'This thread is gone, or was never here.';

/** What a forum post's edit form says for an edit with nothing in it. */
export const CORD_FORUM_EDIT_EMPTY_MESSAGE =
	"There's nothing to save. To take the post down, delete it instead.";

/** What a forum post's edit form says for an edit over `CORD_FORUM_POST_MAX`. */
export const CORD_FORUM_EDIT_TOO_LONG_MESSAGE = `That's too long to save. A post is up to ${CORD_FORUM_POST_MAX} characters.`;

/** What a forum post's edit form says for a post that's gone while it was open. */
export const CORD_FORUM_EDIT_GONE_MESSAGE = "That post isn't here anymore.";

/** What a forum's thread form says for a thread with no title. */
export const CORD_FORUM_THREAD_TITLE_EMPTY_MESSAGE = 'A thread needs a title.';

/** What a forum's forms say for a post with nothing in it. */
export const CORD_FORUM_POST_EMPTY_MESSAGE = "There's nothing to post.";

/** What a forum's forms say for a post over `CORD_FORUM_POST_MAX`. */
export const CORD_FORUM_POST_TOO_LONG_MESSAGE = `That's too long to post. A post is up to ${CORD_FORUM_POST_MAX} characters.`;

/** What a forum's forms say for a thread or reply on the wire when the connection dropped. */
export const CORD_FORUM_POST_UNKNOWN_MESSAGE =
	"The connection dropped while this was on its way, so it may or may not have been posted. Posting it again won't post it twice.";

/** The words for a request with no session behind it, whichever action it was. */
export const CORD_SIGNED_OUT_MESSAGE = "You're signed out now, so this didn't go through.";

/**
 * The socket's message for a request its caller aborted while it waited to
 * be sent: for the log, as a shown failure reads in fuz_app's words for
 * `request_cancelled`.
 */
export const CORD_SOCKET_CANCELLED_MESSAGE = 'This was cancelled before it was sent.';

/**
 * The socket's message for a request made where no socket opens (off the
 * browser): for the log, as a shown failure reads in fuz_app's words for
 * `service_unavailable`.
 */
export const CORD_SOCKET_NO_SOCKET_MESSAGE =
	"There's no connection to the server here, so this wasn't sent.";

/** The JSON-RPC `code` of a thrown RPC error, if it has one. */
export const rpc_error_code = (e: unknown): unknown => (e as { code?: unknown } | null)?.code;

/** The `data.reason` of a thrown RPC error, if it has one. */
export const rpc_error_reason = (e: unknown): string | undefined => {
	const reason = (e as { data?: { reason?: unknown } } | null)?.data?.reason;
	return typeof reason === 'string' ? reason : undefined;
};

/** Whether a thrown RPC error is the server's rate limit, which carries no reason. */
export const is_rpc_rate_limited = (e: unknown): boolean =>
	rpc_error_code(e) === JSONRPC_ERROR_CODES.rate_limited;

/** The instance's username rules, in words, for both the form's own check and the server's refusal. */
export const CORD_USERNAME_RULE = `A username is ${USERNAME_LENGTH_MIN} to ${USERNAME_LENGTH_MAX} characters: letters, numbers, dashes, and underscores, starting with a letter and ending with a letter or number.`;

/** The cord name rules, in words, for the server's refusal of a name. */
export const CORD_NAME_RULE = `A cord name is 1 to ${CORD_NAME_LENGTH_MAX} characters, with no invisible, control, or line-breaking characters, and no joining character at an edge, by a space, or doubled.`;

/** The space name rules, in words, for the server's refusal of a name. */
export const CORD_SPACE_NAME_RULE = `A space name is 1 to ${CORD_SPACE_NAME_LENGTH_MAX} characters, with no invisible, control, or line-breaking characters, and no joining character at an edge, by a space, or doubled.`;

/** The words for a seat that moved to a line joined from another tab or device. */
export const CORD_SEAT_MOVED_MESSAGE =
	"While this tab was reconnecting, you joined a line from another tab or device, so you're on that one now.";

/** The words for a username someone else has. */
export const CORD_USERNAME_TAKEN_MESSAGE = "That username's taken. Try another.";

/** The words for a dead invite link, whichever way it died. */
export const CORD_INVITE_DEAD_MESSAGE = "This link doesn't work anymore.";

/** The chat message rules, in words, for the server's refusal of a body. */
export const CORD_CHAT_MESSAGE_RULE = `A message needs something to show, words or a file, and is up to ${CORD_CHAT_MESSAGE_MAX} characters.`;

/** The thread title rules, in words, for the server's refusal of a title. */
export const CORD_FORUM_THREAD_TITLE_RULE = `A thread title is 1 to ${CORD_FORUM_THREAD_TITLE_LENGTH_MAX} characters, with no invisible, control, or line-breaking characters, and no joining character at an edge, by a space, or doubled.`;

/** The forum post rules, in words, for the server's refusal of a body. */
export const CORD_FORUM_POST_RULE = `A post needs something to show, and is up to ${CORD_FORUM_POST_MAX} characters.`;

/** The rules for a chat message's files, in words, for the server's refusal of one. */
export const CORD_CHAT_ATTACHMENT_RULE = `A message carries up to ${CORD_ATTACHMENT_MAX} files of up to ${CORD_ATTACHMENT_SIZE_MAX / (1024 * 1024)} MB each, each named with no invisible, control, or line-breaking characters.`;

/**
 * cord's words for the failures a person can run into, by code: the cord
 * verbs', the room verbs', and the socket's reasons, and a request with no
 * session behind it (`unauthenticated`, with no reason or the spines'
 * `authentication_required`), for
 * `format_request_error`'s `reasons`. A failure not named here reads as
 * fuz_app's words for its category.
 */
export const CORD_REQUEST_ERROR_REASONS: RequestErrorReasons = {
	[ERROR_CORD_NOT_FOUND]: () => "There's no cord here, or you're not in it.",
	[ERROR_CORD_UPDATE_FORBIDDEN]: () => "Only the cord's owners and stewards can change it.",
	[ERROR_CORD_NAME_INVALID]: () => CORD_NAME_RULE,
	[ERROR_CORD_LAST_OWNER]: () => 'A cord always keeps an owner. Make someone else an owner first.',
	[ERROR_CORD_MEMBER_FORBIDDEN]: () => "Your role here can't make that change.",
	[ERROR_CORD_MEMBER_NOT_FOUND]: () => "They're not in this cord anymore.",
	[ERROR_CORD_MEMBER_REMOVE_SELF]: () => 'To take yourself out, leave the cord instead.',
	[ERROR_CORD_MEMBER_BAN_SELF]: () => "You can't ban yourself.",
	[ERROR_CORD_BANNED]: () => "You've been banned from this cord, so this link can't bring you in.",
	[ERROR_CORD_INVITE_FORBIDDEN]: () => "Only the cord's owners and stewards manage its links.",
	[ERROR_CORD_INVITE_INVALID]: () => 'That expiry is too long for a link that brings someone new.',
	[ERROR_CORD_INVITE_NEWCOMER_FORBIDDEN]: () =>
		'Only instance admins make links that bring someone new onto the instance.',
	[ERROR_CORD_INVITE_NEWCOMER_UNBOUNDED]: () =>
		'A link for someone new needs both an expiry and a use limit.',
	[ERROR_CORD_INVITE_NOT_FOUND]: () => CORD_INVITE_DEAD_MESSAGE,
	[ERROR_CORD_INVITE_REVOKED]: () => CORD_INVITE_DEAD_MESSAGE,
	[ERROR_CORD_INVITE_EXPIRED]: () => CORD_INVITE_DEAD_MESSAGE,
	[ERROR_CORD_INVITE_EXHAUSTED]: () => CORD_INVITE_DEAD_MESSAGE,
	[ERROR_CORD_INVITE_NOT_FOR_NEWCOMERS]: () => CORD_INVITE_DEAD_MESSAGE,
	[ERROR_CORD_INVITE_USERNAME_INVALID]: () => CORD_USERNAME_RULE,
	[ERROR_CORD_INVITE_USERNAME_UNAVAILABLE]: () => CORD_USERNAME_TAKEN_MESSAGE,
	[ERROR_CORD_SPACE_NOT_FOUND]: () => "That space is gone, or isn't open to you.",
	[ERROR_CORD_SPACE_FORBIDDEN]: () => "Only the cord's owners and stewards can manage its spaces.",
	[ERROR_CORD_SPACE_NAME_INVALID]: () => CORD_SPACE_NAME_RULE,
	[ERROR_CORD_SPACE_LIMIT_REACHED]: () =>
		`A cord holds up to ${CORD_SPACE_COUNT_MAX} spaces. Delete one to make room for another.`,
	[ERROR_CORD_CHAT_MESSAGE_BODY_INVALID]: () => CORD_CHAT_MESSAGE_RULE,
	[ERROR_CORD_CHAT_MESSAGE_NOT_FOUND]: () => "That message isn't here anymore.",
	[ERROR_CORD_CHAT_MESSAGE_FORBIDDEN]: () => "That message isn't yours to change.",
	[ERROR_CORD_CHAT_ATTACHMENT_INVALID]: () => CORD_CHAT_ATTACHMENT_RULE,
	[ERROR_CORD_FORUM_THREAD_TITLE_INVALID]: () => CORD_FORUM_THREAD_TITLE_RULE,
	[ERROR_CORD_FORUM_POST_BODY_INVALID]: () => CORD_FORUM_POST_RULE,
	[ERROR_CORD_FORUM_THREAD_NOT_FOUND]: () => "That thread isn't here anymore.",
	[ERROR_CORD_FORUM_POST_NOT_FOUND]: () => "That post isn't here anymore.",
	[ERROR_CORD_FORUM_POST_FORBIDDEN]: () => "That post isn't yours to change.",
	[ERROR_CORD_FORUM_THREAD_FORBIDDEN]: () =>
		"Only the cord's owners and stewards can pin or lock a thread.",
	[ERROR_CORD_FORUM_THREAD_LOCKED]: () =>
		"This thread is locked. Only the cord's owners and stewards can write in it.",
	[ERROR_CORD_APPROVAL_FORBIDDEN]: () =>
		"Only the cord's owners can change whether posts wait for approval.",
	[ERROR_CORD_HOLD_NOT_FOUND]: () => "That post isn't waiting anymore.",
	[ERROR_CORD_HOLD_OWN]: () => 'Someone else decides on your own posts.',
	[ERROR_CORD_HOLD_CHANGED]: () => 'That post changed since you read it. Read it again first.',
	[ERROR_CORD_HOLD_AUTHOR_CANNOT_POST]: () =>
		"Whoever wrote that post can't post there anymore, so it can't go up.",
	[ERROR_CORD_HOLD_LIMIT_REACHED]: () =>
		`You have ${CORD_HOLD_PER_AUTHOR_MAX} or more posts waiting for approval in this cord. Wait for some to be looked at first.`,
	[ERROR_CORD_POST_NOT_APPROVED]: () => "That post wasn't approved.",
	[ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD]: () =>
		"One of those files didn't finish uploading here. Try adding it again.",
	[ERROR_CORD_CHAT_ATTACHMENT_NOT_FOUND]: () =>
		"That file isn't here anymore, or isn't open to you.",
	[ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_BUSY]: () =>
		'Another file is still uploading. Try again in a moment.',
	[ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_TIMEOUT]: () =>
		'That file took too long to send. Try again on a steadier connection.',
	[ERROR_CORD_CHAT_ATTACHMENT_UPLOAD_INCOMPLETE]: () =>
		"That file didn't finish sending. Try adding it again.",
	[ERROR_ROOM_NOT_FOUND]: () => "This line is gone, or isn't open to you.",
	[ERROR_ROOM_FULL]: () =>
		`This line is full. It holds up to ${CORD_LINE_MEMBER_MAX} people at once.`,
	[ERROR_ROOM_JOIN_SUPERSEDED]: () => 'You left before the join went through.',
	[ERROR_ROOM_SEAT_MOVED]: () => CORD_SEAT_MOVED_MESSAGE,
	[ERROR_ROOM_NOT_JOINED]: () => "You're not on this line anymore.",
	[ERROR_ROOM_MEMBER_NOT_FOUND]: () => "They're not on this line anymore.",
	[ERROR_ROOM_PAYLOAD_TOO_LARGE]: () => 'That was too large to send.',
	[ERROR_ROOM_STATE_TOO_LARGE]: () => 'That was too large to send.',
	[ERROR_ROOM_WATCH_LIMIT]: () => 'This tab is already showing as many lines as it can.',
	[CORD_SOCKET_LOST_REASON]: () => CORD_SOCKET_LOST_MESSAGE,
	[CORD_SOCKET_WAIT_TIMEOUT_REASON]: () => CORD_SOCKET_WAIT_TIMEOUT_MESSAGE,
	[CORD_SOCKET_ACCOUNT_CHANGED_REASON]: () => CORD_SOCKET_ACCOUNT_CHANGED_MESSAGE,
	[ERROR_AUTHENTICATION_REQUIRED]: () => CORD_SIGNED_OUT_MESSAGE,
	unauthenticated: () => CORD_SIGNED_OUT_MESSAGE
};

/**
 * The reasons for a failed revoke, shown to a cord's owner or steward. A link
 * the server can't find is one that's already gone, which the join page's
 * "doesn't work anymore" would misdescribe to the person managing it.
 */
export const CORD_INVITE_REVOKE_REQUEST_ERROR_REASONS: RequestErrorReasons = {
	...CORD_REQUEST_ERROR_REASONS,
	[ERROR_CORD_INVITE_NOT_FOUND]: () => "That link's already gone."
};

/**
 * cord's words for a delete of someone else's chat message, an owner's or
 * steward's: a refusal says it isn't theirs to remove, where an author's
 * edit says it isn't theirs to change.
 */
export const CORD_CHAT_REMOVE_REQUEST_ERROR_REASONS: RequestErrorReasons = {
	...CORD_REQUEST_ERROR_REASONS,
	[ERROR_CORD_CHAT_MESSAGE_FORBIDDEN]: () => "That message isn't yours to remove."
};

/**
 * cord's words for a delete of someone else's forum post, an owner's or
 * steward's, as `CORD_CHAT_REMOVE_REQUEST_ERROR_REASONS` are a chat
 * message's.
 */
export const CORD_FORUM_REMOVE_REQUEST_ERROR_REASONS: RequestErrorReasons = {
	...CORD_REQUEST_ERROR_REASONS,
	[ERROR_CORD_FORUM_POST_FORBIDDEN]: () => "That post isn't yours to remove."
};

/**
 * cord's words for a decision on a waiting post: a post changed since it was
 * read (its author's new words, or another decider's decision) is read again
 * where it's decided, so the words say it's shown as it is now.
 */
export const CORD_HOLD_DECIDE_REQUEST_ERROR_REASONS: RequestErrorReasons = {
	...CORD_REQUEST_ERROR_REASONS,
	[ERROR_CORD_HOLD_CHANGED]: () =>
		'It changed since you read it. It shows as it is now, to look over again.'
};

/** What a read that's tried again by itself says when the connection dropped. */
export const CORD_CATCH_UP_LOST_MESSAGE = 'The connection dropped. Trying again.';

/** What a read that's tried again by itself says when the server couldn't be reached or didn't answer. */
export const CORD_CATCH_UP_UNREACHABLE_MESSAGE = "The server's out of reach for now. Trying again.";

/** What a read that's tried again by itself says when the rate limit refused it. */
export const CORD_CATCH_UP_RATE_LIMITED_MESSAGE =
	"That's a lot at once for the server. Trying again in a little while.";

/**
 * cord's words for a page's catch-up (`CordCatchUp`), which is a read tried
 * again by itself: where the shared ones tell whoever sent something to
 * check, or to try again, these say it's being done.
 */
export const CORD_CATCH_UP_REQUEST_ERROR_REASONS: RequestErrorReasons = {
	...CORD_REQUEST_ERROR_REASONS,
	[CORD_SOCKET_LOST_REASON]: () => CORD_CATCH_UP_LOST_MESSAGE,
	[CORD_SOCKET_WAIT_TIMEOUT_REASON]: () => CORD_CATCH_UP_UNREACHABLE_MESSAGE,
	timeout: () => CORD_CATCH_UP_UNREACHABLE_MESSAGE,
	service_unavailable: () => CORD_CATCH_UP_UNREACHABLE_MESSAGE,
	queue_overflow: () => CORD_CATCH_UP_UNREACHABLE_MESSAGE
};

/**
 * cord's words for an attachment upload's refusals: the shared ones, and
 * the upload route's own, a file over the cap and a server out of room.
 */
export const CORD_ATTACHMENT_UPLOAD_REQUEST_ERROR_REASONS: RequestErrorReasons = {
	...CORD_REQUEST_ERROR_REASONS,
	[ERROR_PAYLOAD_TOO_LARGE]: () =>
		`That file is too big to attach. A file is up to ${CORD_ATTACHMENT_SIZE_MAX / (1024 * 1024)} MB.`,
	[CORD_ATTACHMENT_STORAGE_FULL_REASON]: () =>
		"The instance is out of room for files right now, so this one wasn't stored."
};

/**
 * A failure in cord's words where it has some, else fuz_app's for its
 * category, in the texts' language.
 *
 * @param error - the failure
 * @param texts - fuz_app's texts, usually `fuz_app_texts_context`'s
 * @param reasons - the words by code, `CORD_REQUEST_ERROR_REASONS` by default
 */
export const format_cord_error = (
	error: RequestError,
	texts: FuzAppTexts,
	reasons: RequestErrorReasons = CORD_REQUEST_ERROR_REASONS
): string => format_request_error(error, texts, reasons);

/**
 * The formatter for templates, over the texts in `fuz_app_texts_context`:
 * empty for no error, so a keyed slot's `error(key)` reads straight through.
 * Call during component init; the returned function reads the texts at each
 * call, so it's reactive wherever it's read.
 *
 * @param reasons - the words by code, `CORD_REQUEST_ERROR_REASONS` by default
 */
export const use_format_cord_error = (
	reasons: RequestErrorReasons = CORD_REQUEST_ERROR_REASONS
): ((error: RequestError | null) => string) => {
	const get_texts = fuz_app_texts_context.get();
	return (error) => (error === null ? '' : format_cord_error(error, get_texts(), reasons));
};

/**
 * A failed catch-up in words for a read that's tried again by itself
 * (`CORD_CATCH_UP_REQUEST_ERROR_REASONS`, and the rate limit's, which has no
 * code to word it by).
 */
export const format_cord_catch_up_error = (error: RequestError, texts: FuzAppTexts): string =>
	error.kind === 'rate_limited'
		? CORD_CATCH_UP_RATE_LIMITED_MESSAGE
		: format_cord_error(error, texts, CORD_CATCH_UP_REQUEST_ERROR_REASONS);

/** `format_cord_catch_up_error` for templates, as `use_format_cord_error` is for the rest. */
export const use_format_cord_catch_up_error = (): ((error: RequestError | null) => string) => {
	const get_texts = fuz_app_texts_context.get();
	return (error) => (error === null ? '' : format_cord_catch_up_error(error, get_texts()));
};

/**
 * The words for a call the server ended or refused.
 *
 * @param ended - why it ended
 * @param line_name - the name of a line by its space id, when this tab knows
 * it; asked for a move's `moved_to`, which may be a line of another cord
 * @param texts - fuz_app's texts, for a refusal cord has no words for
 */
export const to_cord_call_ended_message = (
	ended: CordCallEnded,
	line_name: (space_id: string) => string | null,
	texts: FuzAppTexts
): string => {
	switch (ended.reason) {
		case 'moved': {
			const { moved_to } = ended;
			if (moved_to === null) return CORD_SEAT_MOVED_MESSAGE;
			if (moved_to === ended.line.space_id) {
				return "You're on this line from another tab or device now, so you've left it here.";
			}
			const name = line_name(moved_to);
			return name !== null
				? `You joined ${to_cord_isolated(name)} from another tab or device, so you've left this line here.`
				: "You joined another line from another tab or device, so you've left this one here.";
		}
		case 'removed':
			return "You're not in this cord anymore, so the call ended.";
		case 'access_ended':
			return "This line isn't open to you anymore, so the call ended.";
		case 'room_closed':
			return 'This line was deleted, so the call ended.';
		case 'refused':
			return ended.error
				? format_cord_error(to_request_error(ended.error), texts)
				: "Couldn't join the line.";
	}
};

/** The words for a line the server closed to the reader. */
export const CORD_LINE_ACCESS_ENDED_MESSAGE = "This line isn't open to you anymore.";

/** The words for a line deleted while the reader watched it or was on it. */
export const CORD_LINE_DELETED_MESSAGE = 'This line was deleted.';

/** A space page's words for a space it can't show, when nothing says why. */
export const CORD_SPACE_NOT_FOUND_MESSAGE = "This space is gone, or isn't open to you.";

/**
 * A space page's words for a space it can't show: a line's own when this tab
 * saw the server take it (`CordCallState.line_ended`: closed to the reader,
 * or deleted), else the words that cover a space gone and one not open to
 * the reader alike.
 *
 * @param line_ended - why the server took the space's line from this tab, if
 * it did
 */
export const to_cord_space_not_found_message = (line_ended: RoomSeatLostReason | null): string => {
	switch (line_ended) {
		case 'access_ended':
			return CORD_LINE_ACCESS_ENDED_MESSAGE;
		case 'room_closed':
			return CORD_LINE_DELETED_MESSAGE;
		default:
			return CORD_SPACE_NOT_FOUND_MESSAGE;
	}
};

/**
 * The words for a line's watch that isn't up: why the server ended it, or
 * its refusal, else `null` (no word yet, or none to give).
 *
 * @param watch_ended - why the server ended the watch, if it did
 * @param error - the room's last refusal of a watch
 * @param texts - fuz_app's texts, for a refusal cord has no words for
 */
export const to_cord_watch_ended_message = (
	watch_ended: RoomWatchEndedReason | null,
	error: unknown,
	texts: FuzAppTexts
): string | null => {
	switch (watch_ended) {
		case 'removed':
			return "You're not in this cord anymore.";
		case 'access_ended':
			return CORD_LINE_ACCESS_ENDED_MESSAGE;
		case 'room_closed':
			return CORD_LINE_DELETED_MESSAGE;
		case null:
			return error ? format_cord_error(to_request_error(error), texts) : null;
	}
};

/**
 * A text send's failure in cord's words, else fuz_app's English ones for its
 * category. A send settles in its state class, which words it as it settles
 * and holds no texts, unlike a slot, whose failure is worded where it renders.
 */
const to_cord_send_failure_message = (error: unknown): string =>
	format_cord_error(to_request_error(error), FUZ_APP_TEXTS_EN);

/**
 * How a send the server refused, or that the connection lost, shows in a
 * call's text: `unknown` for a send on the wire when the connection
 * dropped, else `failed`, each with the line's own words for the reasons a
 * line meets and the shared ones otherwise.
 */
export const to_cord_line_text_failure = (error: unknown): CordTextFailure => {
	const reason = rpc_error_reason(error);
	if (reason === CORD_SOCKET_LOST_REASON) {
		return { status: 'unknown', message: CORD_LINE_TEXT_UNKNOWN_MESSAGE };
	}
	if (is_rpc_rate_limited(error)) {
		return { status: 'failed', message: CORD_LINE_TEXT_RATE_LIMITED_MESSAGE };
	}
	if (reason === ERROR_ROOM_NOT_JOINED) {
		return { status: 'failed', message: CORD_LINE_TEXT_NOT_SEATED_MESSAGE };
	}
	return { status: 'failed', message: to_cord_send_failure_message(error) };
};

/**
 * The words for your reaction to a line's text that the server refused, or
 * that the connection lost: in each case it's taken back here.
 */
export const to_cord_line_reaction_failure = (error: unknown): string => {
	if (rpc_error_reason(error) === CORD_SOCKET_LOST_REASON) {
		return CORD_LINE_REACTION_UNKNOWN_MESSAGE;
	}
	if (is_rpc_rate_limited(error)) return CORD_LINE_REACTION_RATE_LIMITED_MESSAGE;
	return CORD_LINE_REACTION_FAILED_MESSAGE;
};

/**
 * How a chat message the server refused, or that the connection lost,
 * shows in the space's log: `unknown` for a send on the wire when the
 * connection dropped, else `failed`, with the shared words for its reason,
 * or, for files the server doesn't hold as the sender's, words saying
 * they're uploading again and the `reason`, so the form can.
 */
export const to_cord_chat_send_failure = (error: unknown): CordTextFailure => {
	const reason = rpc_error_reason(error);
	if (reason === CORD_SOCKET_LOST_REASON) {
		return { status: 'unknown', message: CORD_CHAT_MESSAGE_UNKNOWN_MESSAGE };
	}
	// the form uploads the files again (`CordAttachmentUploads.reupload`)
	if (reason === ERROR_CORD_CHAT_ATTACHMENT_NOT_HELD) {
		return { status: 'failed', message: CORD_ATTACHMENT_REUPLOAD_MESSAGE, reason };
	}
	return { status: 'failed', message: to_cord_send_failure_message(error) };
};

/**
 * How an edit of a chat message or a forum post the server refused, or that
 * the connection lost, shows in its form: `unknown` for one on the wire when the
 * connection dropped, else `failed`, with the shared words for its reason.
 */
export const to_cord_edit_failure = (error: unknown): CordTextFailure =>
	rpc_error_reason(error) === CORD_SOCKET_LOST_REASON
		? { status: 'unknown', message: CORD_EDIT_UNKNOWN_MESSAGE }
		: { status: 'failed', message: to_cord_send_failure_message(error) };

/**
 * How a forum thread or reply the server refused, or that the connection
 * lost, shows in its form: `unknown` for one on the wire when the connection
 * dropped, else `failed`, with the shared words for its reason. The form
 * keeps what was written either way, and posting it again unchanged repeats
 * its nonce, so the server answers what it first wrote rather than writing
 * it twice.
 */
export const to_cord_forum_send_failure = (error: unknown): CordTextFailure =>
	rpc_error_reason(error) === CORD_SOCKET_LOST_REASON
		? { status: 'unknown', message: CORD_FORUM_POST_UNKNOWN_MESSAGE }
		: { status: 'failed', message: to_cord_send_failure_message(error) };

/**
 * Whether a refused read or write says the space isn't there for the reader:
 * deleted, closed to them, or its cord no longer theirs.
 */
export const is_cord_space_gone = (error: unknown): boolean => {
	const reason = rpc_error_reason(error);
	return reason === ERROR_CORD_SPACE_NOT_FOUND || reason === ERROR_CORD_NOT_FOUND;
};

/**
 * Whether a send failed for the connection rather than the message: lost on
 * the wire, never sent for want of a socket (the wait timed out, there was
 * none, or the session ended or moved to another account). A send queued
 * behind one that failed this way would meet the same.
 */
export const is_cord_connection_failure = (error: unknown): boolean => {
	const reason = rpc_error_reason(error);
	if (
		reason === CORD_SOCKET_LOST_REASON ||
		reason === CORD_SOCKET_WAIT_TIMEOUT_REASON ||
		reason === CORD_SOCKET_ACCOUNT_CHANGED_REASON
	) {
		return true;
	}
	const code = rpc_error_code(error);
	return (
		code === JSONRPC_ERROR_CODES.unauthenticated || code === JSONRPC_ERROR_CODES.service_unavailable
	);
};
