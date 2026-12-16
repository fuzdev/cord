/**
 * The rows the state classes' tests hold, as the server answers them: a chat
 * message, a forum's thread and post, and a space, each numbered or named by
 * its test and taking `overrides` for what that test is about. A test file
 * keeps a helper of its own only to name its own space and people.
 *
 * @module
 */

import type { Uuid } from '@fuzdev/fuz_app/primitive_schemas.ts';

import type {
	CordChatMessageJson,
	CordHoldJson,
	CordForumPostJson,
	CordForumThreadJson,
	CordKnownSpace
} from '#lib/cord_action_specs.ts';

/** When every row here was made. */
const CREATED_AT = '2026-01-01T00:00:00Z';

const CORD = '11111111-1111-4111-8111-111111111111' as Uuid;
const SPACE = '22222222-2222-4222-8222-222222222222' as Uuid;
const THREAD = '33333333-3333-4333-8333-333333333333' as Uuid;
const AUTHOR = '44444444-4444-4444-8444-444444444444' as Uuid;

/**
 * The id of the row numbered `seq`, so a test can name it. With `space_id`,
 * as a message's is, the same number in two spaces is two ids.
 */
export const to_row_id = (seq: number, space_id = '0000'): Uuid =>
	`00000000-0000-4000-8000-${space_id.slice(0, 4)}${String(seq).padStart(8, '0')}` as Uuid;

/** The chat message numbered `seq`, as first written: `m1`, under the nonce `n1`. */
export const create_chat_message = (
	seq: number,
	overrides: Partial<CordChatMessageJson> = {}
): CordChatMessageJson => ({
	id: to_row_id(seq, overrides.space_id ?? SPACE),
	space_id: SPACE,
	seq,
	author_id: AUTHOR,
	body: `m${seq}`,
	created_at: CREATED_AT,
	edited_at: null,
	deleted_at: null,
	nonce: `n${seq}`,
	revision: 0,
	deleted_by_author: null,
	mentions: [],
	reaction_revision: 0,
	reactions: [],
	attachments: [],
	...overrides
});

/**
 * A chat message numbered `seq` held for approval, as its author sends it:
 * `m1` under the nonce `n1`, waiting.
 */
export const create_chat_hold = (
	seq: number,
	overrides: Partial<CordHoldJson> = {}
): CordHoldJson => ({
	id: to_row_id(seq, 'ffff'),
	cord_id: CORD,
	space_id: SPACE,
	author_id: AUTHOR,
	act: 'create',
	parent_id: null,
	thread_id: null,
	edits_id: null,
	edits_revision: null,
	title: null,
	body: `m${seq}`,
	nonce: `n${seq}`,
	attachments: [],
	revision: 0,
	state: 'waiting',
	created_at: CREATED_AT,
	updated_at: CREATED_AT,
	...overrides
});

/**
 * A forum post numbered `seq` held for approval: a reply to the post
 * `parent_id` of the thread `thread_id`, `p1` under the nonce `n1`, waiting;
 * `overrides` makes it a thread or an edit.
 */
export const create_forum_hold = (
	seq: number,
	parent_id: Uuid,
	thread_id: Uuid,
	overrides: Partial<CordHoldJson> = {}
): CordHoldJson => create_chat_hold(seq, { parent_id, thread_id, body: `p${seq}`, ...overrides });

/** `m` edited to `body`, its next revision. */
export const to_edited = (
	m: CordChatMessageJson,
	body = `${m.body} again`
): CordChatMessageJson => ({
	...m,
	body,
	edited_at: '2026-01-01T00:00:02Z',
	revision: m.revision + 1
});

/** `m` deleted, its next revision, by its author unless `by_author` is false. */
export const to_deleted = (m: CordChatMessageJson, by_author = true): CordChatMessageJson => ({
	...m,
	body: '',
	deleted_at: '2026-01-01T00:00:03Z',
	deleted_by_author: by_author,
	revision: m.revision + 1
});

/**
 * The forum thread numbered `seq`, as started: `t1`, with no replies. With
 * some, each stands unless `live_count` says otherwise, and its newest change
 * is its newest activity unless `changed_seq` does.
 */
export const create_forum_thread = (
	seq: number,
	overrides: Partial<CordForumThreadJson> = {}
): CordForumThreadJson => ({
	id: to_row_id(seq),
	space_id: SPACE,
	seq,
	title: `t${seq}`,
	author_id: AUTHOR,
	created_at: CREATED_AT,
	activity_seq: seq,
	activity_at: CREATED_AT,
	reply_count: 0,
	live_count: (overrides.reply_count ?? 0) + 1,
	pinned: false,
	locked: false,
	changed_seq: overrides.activity_seq ?? seq,
	...overrides
});

/**
 * The forum post numbered `seq`, as first written: `p1`, under the nonce `n1`,
 * answering the post numbered `parent` (`null`: the opening post). Each
 * `revision` is a change number later, unless `changed_seq` says otherwise.
 */
export const create_forum_post = (
	seq: number,
	parent: number | null,
	depth: number,
	overrides: Partial<CordForumPostJson> = {}
): CordForumPostJson => ({
	id: to_row_id(seq),
	space_id: SPACE,
	thread_id: THREAD,
	parent_id: parent === null ? null : to_row_id(parent),
	depth,
	seq,
	author_id: AUTHOR,
	body: `p${seq}`,
	created_at: CREATED_AT,
	edited_at: null,
	deleted_at: null,
	nonce: `n${seq}`,
	revision: 0,
	deleted_by_author: null,
	changed_seq: seq + (overrides.revision ?? 0),
	mentions: [],
	...overrides
});

/** The opening post of `thread`, as its create answers it. */
export const create_opening_post = (
	thread: CordForumThreadJson,
	overrides: Partial<CordForumPostJson> = {}
): CordForumPostJson =>
	create_forum_post(thread.seq, null, 0, {
		id: thread.id,
		space_id: thread.space_id,
		thread_id: thread.id,
		author_id: thread.author_id,
		created_at: thread.created_at,
		...overrides
	});

/** The open space `id`, a line. */
export const create_space = (
	id: Uuid,
	overrides: Partial<CordKnownSpace> = {}
): CordKnownSpace => ({
	id,
	cord_id: CORD,
	kind: 'line',
	name: 'hearth',
	restricted: false,
	approval: 'cord',
	posts_wait: false,
	created_at: CREATED_AT,
	...overrides
});
