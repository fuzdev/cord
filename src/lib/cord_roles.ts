/**
 * Cord's membership roles and member rules, which decide the controls the
 * client offers. The server applies them again.
 *
 * Each role is a spine role grant scoped to one cord (`CORD_SCOPE_KIND`,
 * `scope_id` the cord's id), and an actor holds at most one per cord. Only
 * Cord's own actions confer them; the instance admin's role UI and
 * role-grant offers can't.
 *
 * The twin of the server's `crates/cord_server/src/roles.rs` (the roles) and
 * `crates/cord_server/src/cord_authz.rs` (the rules).
 *
 * @module
 */

import { literals, type Infer } from '@fuzdev/fuz_schema/schema.ts';

export const CORD_OWNER = 'cord_owner';

/** A cord steward, managing the cord under its owners. */
export const CORD_STEWARD = 'cord_steward';

export const CORD_MEMBER = 'cord_member';

/** The `role_grant.scope_kind` of every cord-scoped grant. */
export const CORD_SCOPE_KIND = 'cord';

/** A role in one cord, highest authority first. */
export const CordRole = literals([CORD_OWNER, CORD_STEWARD, CORD_MEMBER]);
export type CordRole = Infer<typeof CordRole>;

/** Human labels for the cord roles. */
export const CORD_ROLE_LABELS: Record<CordRole, string> = {
	cord_owner: 'owner',
	cord_steward: 'steward',
	cord_member: 'member'
};

/**
 * Whether a role manages its cord: its name, its invite links, its spaces, and
 * its plain members.
 */
export const cord_role_can_manage = (role: CordRole): boolean =>
	role === CORD_OWNER || role === CORD_STEWARD;

/** Whether a role may set members' roles, to owner, steward, or member: owners only. */
export const cord_role_can_set_member_roles = (role: CordRole): boolean => role === CORD_OWNER;

/**
 * Whether `role` may remove a member holding `target`: an owner removes anyone,
 * a steward removes plain members only, and a member removes no one. The
 * last-owner rule (`cord_leaves_no_owner`) applies on top, and nobody removes
 * themself; they leave instead.
 */
export const cord_role_can_remove = (role: CordRole, target: CordRole): boolean => {
	switch (role) {
		case CORD_OWNER:
			return true;
		case CORD_STEWARD:
			return target === CORD_MEMBER;
		case CORD_MEMBER:
			return false;
	}
};

/**
 * Whether `role` may delete a chat message or forum post someone else wrote,
 * whose author holds `author_role` in the cord: by `cord_role_can_remove`'s
 * tiers, or, when the role isn't known (`null`), any owner or steward.
 *
 * The client knows only the live members' roles, so it offers a former author's
 * post to every owner and steward. The server judges that author by their last
 * role, and refuses a delete past the caller's tier
 * (`query_cord_may_moderate`).
 */
export const cord_role_can_delete_message = (
	role: CordRole,
	author_role: CordRole | null
): boolean =>
	author_role === null ? cord_role_can_manage(role) : cord_role_can_remove(role, author_role);

/**
 * Whether moving one member from `current` to `next` (`null` when they leave or
 * are removed) would leave the cord with no owner, given `owner_count` owners
 * before the change. A cord always keeps an owner: the last one can't leave, be
 * removed, or step down.
 */
export const cord_leaves_no_owner = (
	owner_count: number,
	current: CordRole,
	next: CordRole | null
): boolean => current === CORD_OWNER && next !== CORD_OWNER && owner_count <= 1;
