/**
 * cord's id seeders for `describe_spine_cross_suites`' seeded-foreign runner:
 * one world per call, a cord owned by an invited non-admin, so the runner
 * calls as a cord owner who is a stranger to the other world's cord. A
 * manager's or owner's verb is then held at its level boundary: the caller
 * joins the other world's cord as a member (below a manager) or is made its
 * steward (below an owner), and each is refused with the verb's role reason.
 *
 * `cord_create` is admin-only, so the keeper creates the cord, then brings
 * the owner in through a link and makes them `cord_owner`. The keeper stays
 * in both worlds' cords, which is no reach of the owner's: an instance admin
 * has no implicit cord access, and the runner calls as the owner.
 *
 * @module
 */

import { assert } from 'vitest';
import type {
	IdLevelDeviation,
	IdLevelRaise,
	IdSeededPrincipal,
	IdSeeder,
	IdWorldSeeder
} from '@fuzdev/fuz_app/testing/cross_backend/id_seeding.ts';
import { expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';

import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';

import {
	CORD_CHAT_ATTACHMENTS_PATH,
	CORD_REACTION_EMOJIS,
	CordChatAttachmentUploadOutput,
	CordChatMessageCreateOutput,
	CordForumPostCreateOutput,
	CordForumThreadCreateWritten,
	CordInviteAcceptOutput,
	CordMemberBanOutput,
	CordMemberRoleSetOutput,
	CordSpaceCreateOutput,
	ERROR_CORD_APPROVAL_FORBIDDEN,
	ERROR_CORD_INVITE_FORBIDDEN,
	ERROR_CORD_MEMBER_FORBIDDEN,
	ERROR_CORD_SPACE_FORBIDDEN,
	ERROR_CORD_UPDATE_FORBIDDEN
} from '#lib/cord_action_specs.ts';
import { CORD_MEMBER, CORD_OWNER, CORD_STEWARD } from '#lib/cord_roles.ts';

import {
	call,
	create_cord_approving,
	mint,
	to_written,
	type Fixture
} from './cord_cross_helpers.ts';

/** Bring `account` into `cord_id` through a fresh link the keeper mints. */
const join = async (
	fixture: Fixture,
	cord_id: string,
	account: IdSeededPrincipal
): Promise<void> => {
	const { token } = await mint(fixture, fixture, cord_id);
	expect_output(
		await call(fixture, account, 'cord_invite_accept', { token }),
		CordInviteAcceptOutput
	);
};

/**
 * A cord owned by a fresh non-admin, with a member, a banned former member, a
 * line, a chat space with a message of the owner's and one of the member's
 * waiting for approval, a forum space with a thread of the owner's and a
 * reply of the member's waiting, an unredeemed link, and a file the owner
 * uploaded to the chat space; the owner calls, or with `member_calls`, the
 * member, the waiting post's author.
 */
const seeded_world = async (fixture: Fixture, member_calls: boolean) => {
	// a new cord's approval is on, so the member's message waits
	const cord = await create_cord_approving(fixture, 'a seeded cord');
	const owner = await fixture.create_account();
	await join(fixture, cord.id, owner);
	expect_output(
		await call(fixture, fixture, 'cord_member_role_set', {
			cord_id: cord.id,
			actor_id: owner.actor.id,
			role: CORD_OWNER
		}),
		CordMemberRoleSetOutput
	);
	const member = await fixture.create_account();
	await join(fixture, cord.id, member);
	const banned = await fixture.create_account();
	await join(fixture, cord.id, banned);
	expect_output(
		await call(fixture, fixture, 'cord_member_ban', {
			cord_id: cord.id,
			actor_id: banned.actor.id
		}),
		CordMemberBanOutput
	);
	const { space } = expect_output(
		await call(fixture, fixture, 'cord_space_create', {
			cord_id: cord.id,
			kind: 'line',
			name: 'a seeded space'
		}),
		CordSpaceCreateOutput
	);
	const { space: chat } = expect_output(
		await call(fixture, fixture, 'cord_space_create', {
			cord_id: cord.id,
			kind: 'chat',
			name: 'a seeded chat'
		}),
		CordSpaceCreateOutput
	);
	const message = to_written(
		expect_output(
			await call(fixture, owner, 'cord_chat_message_create', {
				cord_id: cord.id,
				space_id: chat.id,
				body: 'a seeded message',
				nonce: 'a-seeded-message'
			}),
			CordChatMessageCreateOutput
		)
	);
	const held = expect_output(
		await call(fixture, member, 'cord_chat_message_create', {
			cord_id: cord.id,
			space_id: chat.id,
			body: 'a seeded held message',
			nonce: 'a-seeded-held-message'
		}),
		CordChatMessageCreateOutput
	);
	if (held.outcome !== 'waiting') throw Error('the seeded member’s message waits');
	const { space: forum } = expect_output(
		await call(fixture, fixture, 'cord_space_create', {
			cord_id: cord.id,
			kind: 'forum',
			name: 'a seeded forum'
		}),
		CordSpaceCreateOutput
	);
	const thread = expect_output(
		await call(fixture, owner, 'cord_forum_thread_create', {
			cord_id: cord.id,
			space_id: forum.id,
			title: 'a seeded thread',
			body: 'a seeded post',
			nonce: 'a-seeded-thread'
		}),
		CordForumThreadCreateWritten
	);
	// and so does the member's reply to it, which is about the post it answers
	const held_reply = expect_output(
		await call(fixture, member, 'cord_forum_post_create', {
			cord_id: cord.id,
			space_id: forum.id,
			parent_id: thread.post.id,
			body: 'a seeded held reply',
			nonce: 'a-seeded-held-reply'
		}),
		CordForumPostCreateOutput
	);
	if (held_reply.outcome !== 'waiting') throw Error('the seeded member’s reply waits');
	const { invite } = await mint(fixture, fixture, cord.id);
	const uploaded = await fixture.fresh_transport()(
		`${CORD_CHAT_ATTACHMENTS_PATH}?${new URLSearchParams({
			cord_id: cord.id,
			space_id: chat.id,
			name: 'a seeded file.txt',
			content_type: 'text/plain'
		})}`,
		{
			method: 'POST',
			headers: { ...owner.create_session_headers(), 'content-type': 'application/octet-stream' },
			body: new TextEncoder().encode(`a seeded file ${crypto.randomUUID()}`)
		}
	);
	const file = parse_or_throw(CordChatAttachmentUploadOutput, await uploaded.json());
	return {
		owner: member_calls ? member : owner,
		rows: {
			cord_id: cord.id,
			member_actor_id: member.actor.id,
			banned_actor_id: banned.actor.id,
			space_id: space.id,
			chat_space_id: chat.id,
			chat_message_id: message.id,
			forum_space_id: forum.id,
			forum_thread_id: thread.thread.id,
			forum_post_id: thread.post.id,
			invite_id: invite.id,
			chat_attachment_hash: file.hash,
			hold_id: held.hold.id,
			forum_hold_id: held_reply.hold.id
		}
	};
};

const cord_world: IdWorldSeeder = (fixture) => seeded_world(fixture, false);

/** `cord_world`, the member calling: the author of the post that waits. */
const hold_author_world: IdWorldSeeder = (fixture) => seeded_world(fixture, true);

const seed = (
	params: (rows: Readonly<Record<string, string>>) => Record<string, unknown>,
	world: IdWorldSeeder = cord_world
): IdSeeder => ({ world, params: (w) => params(w.rows) });

/**
 * The raise of a `manage` cord id: the caller joins world B's cord through a
 * link B's keeper mints, and the keeper (the cord's first owner) gives it
 * `role`, the role just below the method's. The runner asks a `manage` field
 * only for `edit`, the level below it; the call at `manage` is A's owner on
 * its own cord.
 *
 * Each such call answers the role's 403 rather than `cord_not_found`, a
 * `below` deviation: the mask hides a cord from those outside it, and a
 * member knows the cord exists (`CORD_BELOW_MANAGER`).
 */
const cord_role_level =
	(role: typeof CORD_MEMBER | typeof CORD_STEWARD): IdLevelRaise =>
	async (fixture, _context, world, caller, level) => {
		assert.strictEqual(level, 'edit', 'a cord role raise is the level below manage');
		const cord_id = world.rows.cord_id;
		assert.ok(cord_id !== undefined, 'the cord world names its cord');
		await join(fixture, cord_id, caller);
		if (role === CORD_MEMBER) return;
		expect_output(
			await call(fixture, fixture, 'cord_member_role_set', {
				cord_id,
				actor_id: caller.actor.id,
				role
			}),
			CordMemberRoleSetOutput
		);
	};

/**
 * A member of B's cord, below a manager (`cord_role_can_manage`: an owner or
 * a steward), refused with the verb's role reason, `refusal`.
 */
const cord_below_manager = (refusal: string): IdLevelDeviation => ({
	side: 'below',
	refusal,
	reason:
		"a member of the cord knows it exists — cord's mask hides a cord only from those outside it — so a manager's verb refuses them with its 403 role reason, not cord_not_found"
});

/** A steward of B's cord, below an owner, refused the same way. */
const cord_below_owner = (refusal: string): IdLevelDeviation => ({
	side: 'below',
	refusal,
	reason:
		"a steward of the cord knows it exists — cord's mask hides a cord only from those outside it — so an owner's verb refuses them with its 403 role reason, not cord_not_found"
});

/** `seed`, for a method whose `cord_id` asks a manager: a member of B's cord calls below it. */
const managed = (
	refusal: string,
	params: (rows: Readonly<Record<string, string>>) => Record<string, unknown>
): IdSeeder => ({
	...seed(params),
	levels: { cord_id: cord_role_level(CORD_MEMBER) },
	level_deviations: { cord_id: cord_below_manager(refusal) }
});

/**
 * `seed`, for a method whose `cord_id` asks an owner — setting roles
 * (`cord_role_can_set_member_roles`) and the approval switches (the server's
 * `require_cord_owner`) — a steward of B's cord calls below it, the role just
 * under an owner's.
 */
const owned = (
	refusal: string,
	params: (rows: Readonly<Record<string, string>>) => Record<string, unknown>
): IdSeeder => ({
	...seed(params),
	levels: { cord_id: cord_role_level(CORD_STEWARD) },
	level_deviations: { cord_id: cord_below_owner(refusal) }
});

/** cord's own masked methods, each over a cord world. */
export const CORD_ID_SEEDERS: Readonly<Record<string, IdSeeder>> = {
	cord_approval_set: owned(ERROR_CORD_APPROVAL_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		approval_required: false
	})),
	cord_space_approval_set: owned(ERROR_CORD_APPROVAL_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		space_id: r.chat_space_id,
		approval: 'always'
	})),
	cord_hold_find: seed((r) => ({ cord_id: r.cord_id, space_id: r.chat_space_id })),
	cord_hold_context_find: seed((r) => ({ cord_id: r.cord_id, hold_ids: [r.forum_hold_id] })),
	cord_hold_approve: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.chat_space_id,
		hold_id: r.hold_id,
		revision: 0
	})),
	cord_hold_refuse: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.chat_space_id,
		hold_id: r.hold_id,
		revision: 0
	})),
	cord_hold_withdraw: seed(
		(r) => ({ cord_id: r.cord_id, space_id: r.chat_space_id, hold_id: r.hold_id }),
		hold_author_world
	),
	cord_hold_update: seed(
		(r) => ({
			cord_id: r.cord_id,
			space_id: r.chat_space_id,
			hold_id: r.hold_id,
			body: 'an edited held message'
		}),
		hold_author_world
	),
	cord_get: seed((r) => ({ cord_id: r.cord_id })),
	cord_update: managed(ERROR_CORD_UPDATE_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		name: 'a renamed cord'
	})),
	cord_leave: seed((r) => ({ cord_id: r.cord_id })),
	cord_invite_create: managed(ERROR_CORD_INVITE_FORBIDDEN, (r) => ({ cord_id: r.cord_id })),
	cord_invite_find: managed(ERROR_CORD_INVITE_FORBIDDEN, (r) => ({ cord_id: r.cord_id })),
	cord_invite_revoke: managed(ERROR_CORD_INVITE_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		invite_id: r.invite_id
	})),
	cord_member_find: seed((r) => ({ cord_id: r.cord_id })),
	cord_member_role_set: owned(ERROR_CORD_MEMBER_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		actor_id: r.member_actor_id,
		role: CORD_STEWARD
	})),
	cord_member_remove: managed(ERROR_CORD_MEMBER_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		actor_id: r.member_actor_id
	})),
	cord_member_ban: managed(ERROR_CORD_MEMBER_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		actor_id: r.member_actor_id
	})),
	cord_ban_find: managed(ERROR_CORD_MEMBER_FORBIDDEN, (r) => ({ cord_id: r.cord_id })),
	cord_former_member_find: managed(ERROR_CORD_MEMBER_FORBIDDEN, (r) => ({ cord_id: r.cord_id })),
	cord_ban_delete: managed(ERROR_CORD_MEMBER_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		actor_id: r.banned_actor_id
	})),
	cord_space_find: seed((r) => ({ cord_id: r.cord_id })),
	cord_space_create: managed(ERROR_CORD_SPACE_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		kind: 'line',
		name: 'another space',
		restricted: true,
		actor_ids: [r.member_actor_id]
	})),
	cord_space_update: managed(ERROR_CORD_SPACE_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		space_id: r.space_id,
		name: 'a renamed space'
	})),
	cord_space_delete: managed(ERROR_CORD_SPACE_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		space_id: r.space_id
	})),
	cord_space_member_add: managed(ERROR_CORD_SPACE_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		space_id: r.chat_space_id,
		actor_ids: [r.member_actor_id]
	})),
	cord_space_member_remove: managed(ERROR_CORD_SPACE_FORBIDDEN, (r) => ({
		cord_id: r.cord_id,
		space_id: r.chat_space_id,
		actor_ids: [r.member_actor_id]
	})),
	cord_space_member_find: seed((r) => ({ cord_id: r.cord_id, space_id: r.chat_space_id })),
	cord_chat_message_create: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.chat_space_id,
		body: 'a seeded message',
		nonce: 'a-seeded-nonce',
		attachments: [
			{ hash: r.chat_attachment_hash, name: 'a seeded file.txt', content_type: 'text/plain' }
		]
	})),
	cord_chat_message_find: seed((r) => ({ cord_id: r.cord_id, space_id: r.chat_space_id })),
	cord_chat_message_update: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.chat_space_id,
		message_id: r.chat_message_id,
		body: 'an edited message'
	})),
	cord_chat_message_delete: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.chat_space_id,
		message_id: r.chat_message_id
	})),
	cord_chat_reaction_add: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.chat_space_id,
		message_id: r.chat_message_id,
		emoji: CORD_REACTION_EMOJIS[0]
	})),
	cord_chat_reaction_remove: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.chat_space_id,
		message_id: r.chat_message_id,
		emoji: CORD_REACTION_EMOJIS[0]
	})),
	cord_chat_read_set: seed((r) => ({ cord_id: r.cord_id, space_id: r.chat_space_id, seq: 1 })),
	cord_chat_unread_find: seed((r) => ({ cord_id: r.cord_id })),
	cord_forum_thread_create: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.forum_space_id,
		title: 'another thread',
		body: 'another post',
		nonce: 'a-seeded-nonce'
	})),
	cord_forum_thread_find: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.forum_space_id,
		order: 'activity'
	})),
	cord_forum_post_create: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.forum_space_id,
		parent_id: r.forum_post_id,
		body: 'a seeded reply',
		nonce: 'a-seeded-nonce'
	})),
	cord_forum_post_find: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.forum_space_id,
		thread_id: r.forum_thread_id
	})),
	cord_forum_post_update: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.forum_space_id,
		post_id: r.forum_post_id,
		body: 'an edited post'
	})),
	cord_forum_post_delete: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.forum_space_id,
		post_id: r.forum_post_id
	})),
	cord_forum_thread_update: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.forum_space_id,
		thread_id: r.forum_thread_id,
		pinned: true
	})),
	cord_forum_thread_change_find: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.forum_space_id,
		after_changed_seq: 0
	})),
	cord_forum_post_change_find: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.forum_space_id,
		thread_id: r.forum_thread_id,
		after_changed_seq: 0
	})),
	cord_forum_read_set: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.forum_space_id,
		thread_id: r.forum_thread_id,
		seqs: [1]
	})),
	cord_forum_read_through: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.forum_space_id,
		seq: 1
	})),
	cord_forum_thread_read_through: seed((r) => ({
		cord_id: r.cord_id,
		space_id: r.forum_space_id,
		thread_id: r.forum_thread_id,
		seq: 1
	})),
	cord_forum_unread_find: seed((r) => ({ cord_id: r.cord_id })),
	cord_presence_set: seed((r) => ({ cords: [{ cord_id: r.cord_id, visible: true }] }))
};
