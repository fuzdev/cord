import { assert, describe, test } from 'vitest';
import type { TestAccount } from '@fuzdev/fuz_app/testing/test_app.ts';
import { cross_rpc_call, expect_output } from '@fuzdev/fuz_app/testing/cross_backend/cross_rpc.ts';
import { JSONRPC_ERROR_CODES } from '@fuzdev/fuz_app/http/jsonrpc_errors.ts';
import { ROLE_ADMIN } from '@fuzdev/fuz_app/auth/role_schema.ts';
import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '@fuzdev/fuz_app/http/error_schemas.ts';

import {
	assert_invalid_params,
	assert_refused,
	audit_events,
	call,
	create_cord,
	mint,
	rpc_path,
	setup_test,
	type Caller,
	type Fixture
} from './cord_cross_helpers.ts';
import {
	CORD_INVITE_TOKEN_LENGTH_MAX,
	CordGetOutput,
	CordInviteAcceptOutput,
	CordInviteListOutput,
	CordInvitePreviewOutput,
	CordInviteRevokeOutput,
	CordLeaveOutput,
	CordListOutput,
	CordBanDeleteOutput,
	CordBanListOutput,
	CordFormerMemberListOutput,
	CordMemberBanOutput,
	CordMemberListOutput,
	CordMemberRemoveOutput,
	CordMemberRoleSetOutput,
	ERROR_CORD_BANNED,
	ERROR_CORD_INVITE_EXHAUSTED,
	ERROR_CORD_INVITE_EXPIRED,
	ERROR_CORD_INVITE_FORBIDDEN,
	ERROR_CORD_INVITE_NOT_FOUND,
	ERROR_CORD_INVITE_REVOKED,
	ERROR_CORD_LAST_OWNER,
	ERROR_CORD_MEMBER_BAN_SELF,
	ERROR_CORD_MEMBER_FORBIDDEN,
	ERROR_CORD_MEMBER_NOT_FOUND,
	ERROR_CORD_MEMBER_REMOVE_SELF,
	ERROR_CORD_NOT_FOUND
} from '#lib/cord_action_specs.ts';
import {
	CORD_MEMBER,
	CORD_OWNER,
	CORD_SCOPE_KIND,
	CORD_STEWARD,
	type CordRole
} from '#lib/cord_roles.ts';

/**
 * Cord invite links and members end to end against a spawned
 * `testing_cordd`: the keeper (an instance admin) creates a cord and owns
 * it, other accounts join through links, and the member verbs hold their
 * permission tiers and the last-owner rule. Everyone outside a cord gets
 * `cord_not_found` from every verb that names it. Each test starts from a
 * fresh keeper and no cords (`_testing_reset`).
 */

/** Bring `account` into the cord through a fresh link, then give them `role`. */
const join_as = async (
	fixture: Fixture,
	cord_id: string,
	account: TestAccount,
	role: CordRole = CORD_MEMBER
): Promise<void> => {
	const { token } = await mint(fixture, fixture, cord_id);
	expect_output(
		await call(fixture, account, 'cord_invite_accept', { token }),
		CordInviteAcceptOutput
	);
	if (role !== CORD_MEMBER) {
		expect_output(
			await call(fixture, fixture, 'cord_member_role_set', {
				cord_id,
				actor_id: account.actor.id,
				role
			}),
			CordMemberRoleSetOutput
		);
	}
};

/** The cord's members as `[actor_id, role]`, read by `caller`. */
const roster = async (
	fixture: Fixture,
	caller: Caller,
	cord_id: string
): Promise<Array<[string, CordRole]>> =>
	expect_output(
		await call(fixture, caller, 'cord_member_list', { cord_id }),
		CordMemberListOutput
	).members.map((m) => [m.actor_id, m.role]);

describe('invite links', () => {
	test('an owner mints a link and an existing account joins through it', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const guest = await fixture.create_account({ username: 'guest' });

		const minted = await mint(fixture, fixture, cord.id, {
			expires_in_seconds: 3600,
			max_uses: 2
		});
		assert.strictEqual(minted.token.length, 43);
		assert.deepEqual(
			{ ...minted.invite, id: '', created_at: '', expires_at: '' },
			{
				id: '',
				cord_id: cord.id,
				role: CORD_MEMBER,
				admits_newcomers: false,
				created_by: fixture.actor.id,
				created_at: '',
				expires_at: '',
				max_uses: 2,
				use_count: 0,
				revoked_at: null,
				status: 'active',
				redemption_count: 0,
				redemption_accepted_count: 0
			}
		);

		// the join page's read
		const preview = expect_output(
			await call(fixture, guest, 'cord_invite_preview', { token: minted.token }),
			CordInvitePreviewOutput
		);
		assert.deepEqual(preview, {
			status: 'active',
			admits_newcomers: false,
			newcomers_open: false,
			cord: { id: cord.id, name: 'the porch' },
			role: null
		});

		const accepted = expect_output(
			await call(fixture, guest, 'cord_invite_accept', { token: minted.token }),
			CordInviteAcceptOutput
		);
		assert.deepEqual(accepted, { cord: { ...cord, role: CORD_MEMBER }, joined: true });
		const got = expect_output(
			await call(fixture, guest, 'cord_get', { cord_id: cord.id }),
			CordGetOutput
		);
		assert.strictEqual(got.cord.role, CORD_MEMBER);

		// the member list, as the new member sees it
		const members = expect_output(
			await call(fixture, guest, 'cord_member_list', { cord_id: cord.id }),
			CordMemberListOutput
		).members;
		assert.deepEqual(
			members.map((m) => [m.actor_id, m.username, m.role]),
			[
				[fixture.actor.id, fixture.account.username, CORD_OWNER],
				[guest.actor.id, 'guest', CORD_MEMBER]
			]
		);

		// accepting again changes nothing and spends no use
		const again = expect_output(
			await call(fixture, guest, 'cord_invite_accept', { token: minted.token }),
			CordInviteAcceptOutput
		);
		assert.deepEqual(again, { cord: { ...cord, role: CORD_MEMBER }, joined: false });
		const invites = expect_output(
			await call(fixture, fixture, 'cord_invite_list', { cord_id: cord.id }),
			CordInviteListOutput
		).invites;
		assert.deepEqual(
			invites.map((i) => [i.id, i.use_count, i.status]),
			[[minted.invite.id, 1, 'active']]
		);
		assert.ok(!JSON.stringify(invites).includes(minted.token), 'the list never carries the token');

		// audited as the spine's grant event plus cord's own; no event
		// carries the token
		const grants = (await audit_events(fixture, 'role_grant_create')).filter(
			(e) => e.target_actor_id === guest.actor.id
		);
		assert.strictEqual(grants.length, 1);
		assert.deepInclude(grants[0]!.metadata, {
			role: CORD_MEMBER,
			scope_kind: CORD_SCOPE_KIND,
			scope_id: cord.id,
			source_invite_id: minted.invite.id
		});
		const accepts = await audit_events(fixture, 'cord_invite_accept');
		assert.deepEqual(
			accepts.map((e) => e.metadata),
			[
				{
					cord_id: cord.id,
					invite_id: minted.invite.id,
					role_grant_id: (grants[0]!.metadata as { role_grant_id: string }).role_grant_id,
					redemption_id: null,
					claimed_signup_invite_id: null
				}
			]
		);
		const creates = await audit_events(fixture, 'cord_invite_create');
		assert.strictEqual(creates.length, 1);
		assert.deepInclude(creates[0]!.metadata, { cord_id: cord.id, invite_id: minted.invite.id });
		assert.ok(!JSON.stringify(creates).includes(minted.token));
	});

	test('accepting takes a cookie session; a bearer or daemon token is refused', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const guest = await fixture.create_account({ username: 'guest' });
		const { token } = await mint(fixture, fixture, cord.id);

		const bearer = await cross_rpc_call(
			fixture.fresh_transport({ origin: null }),
			rpc_path,
			'cord_invite_accept',
			{ token },
			guest.create_bearer_headers()
		);
		assert_refused(bearer, ERROR_CREDENTIAL_TYPE_REQUIRED);
		const list = await call(fixture, guest, 'cord_list', {});
		assert.deepEqual(expect_output(list, CordListOutput).cords, [], 'nothing was granted');

		// the daemon token acts as the keeper; the gate refuses it before the
		// handler runs, so no use is spent either
		const daemon = await cross_rpc_call(
			fixture.fresh_transport({ origin: null }),
			rpc_path,
			'cord_invite_accept',
			{ token },
			fixture.create_daemon_token_headers()
		);
		assert_refused(daemon, ERROR_CREDENTIAL_TYPE_REQUIRED);
		const invites = expect_output(
			await call(fixture, fixture, 'cord_invite_list', { cord_id: cord.id }),
			CordInviteListOutput
		).invites;
		assert.deepEqual(
			invites.map((i) => i.use_count),
			[0]
		);

		// preview reads with any credential
		const preview = await cross_rpc_call(
			fixture.fresh_transport({ origin: null }),
			rpc_path,
			'cord_invite_preview',
			{ token },
			guest.create_bearer_headers()
		);
		assert.strictEqual(expect_output(preview, CordInvitePreviewOutput).status, 'active');
	});

	test("the verbs that confer or strip a role or mint a link refuse the owner's tokens", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const guest = await fixture.create_account({ username: 'guest' });
		const { token } = await mint(fixture, fixture, cord.id);
		assert.ok((await call(fixture, guest, 'cord_invite_accept', { token })).ok, 'the guest joins');

		const calls = [
			['cord_invite_create', { cord_id: cord.id }],
			['cord_member_role_set', { cord_id: cord.id, actor_id: guest.actor.id, role: CORD_STEWARD }],
			['cord_member_remove', { cord_id: cord.id, actor_id: guest.actor.id }]
		] as const;
		for (const headers of [
			fixture.create_bearer_headers(),
			fixture.create_daemon_token_headers()
		]) {
			for (const [method, params] of calls) {
				const res = await cross_rpc_call(
					fixture.fresh_transport({ origin: null }),
					rpc_path,
					method,
					params,
					headers
				);
				assert_refused(res, ERROR_CREDENTIAL_TYPE_REQUIRED);
			}
		}

		// nothing changed: one link, and the guest still a plain member
		const invites = expect_output(
			await call(fixture, fixture, 'cord_invite_list', { cord_id: cord.id }),
			CordInviteListOutput
		).invites;
		assert.strictEqual(invites.length, 1);
		const members = expect_output(
			await call(fixture, fixture, 'cord_member_list', { cord_id: cord.id }),
			CordMemberListOutput
		).members;
		assert.strictEqual(members.find((m) => m.actor_id === guest.actor.id)?.role, CORD_MEMBER);
	});

	test('revoked, expired, and exhausted links are refused', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const first = await fixture.create_account({ username: 'first' });
		const late = await fixture.create_account({ username: 'late' });

		// exhausted
		const single = await mint(fixture, fixture, cord.id, { max_uses: 1 });
		expect_output(
			await call(fixture, first, 'cord_invite_accept', { token: single.token }),
			CordInviteAcceptOutput
		);
		assert_refused(
			await call(fixture, late, 'cord_invite_accept', { token: single.token }),
			ERROR_CORD_INVITE_EXHAUSTED,
			JSONRPC_ERROR_CODES.conflict
		);

		// revoked, and revoking again is a no-op
		const revokable = await mint(fixture, fixture, cord.id);
		const revoked = expect_output(
			await call(fixture, fixture, 'cord_invite_revoke', {
				cord_id: cord.id,
				invite_id: revokable.invite.id
			}),
			CordInviteRevokeOutput
		).invite;
		assert.strictEqual(revoked.status, 'revoked');
		assert.ok(revoked.revoked_at);
		const revoked_again = expect_output(
			await call(fixture, fixture, 'cord_invite_revoke', {
				cord_id: cord.id,
				invite_id: revokable.invite.id
			}),
			CordInviteRevokeOutput
		).invite;
		assert.deepEqual(revoked_again, revoked);
		assert.strictEqual((await audit_events(fixture, 'cord_invite_revoke')).length, 1);
		assert_refused(
			await call(fixture, late, 'cord_invite_accept', { token: revokable.token }),
			ERROR_CORD_INVITE_REVOKED,
			JSONRPC_ERROR_CODES.conflict
		);

		// expired, through the test binary's backdating seam
		const expiring = await mint(fixture, fixture, cord.id, { expires_in_seconds: 60 });
		const expire = await cross_rpc_call(
			fixture.fresh_transport({ origin: null }),
			rpc_path,
			'_testing_cord_invite_expire',
			{ invite_id: expiring.invite.id },
			fixture.create_daemon_token_headers()
		);
		assert.ok(expire.ok, JSON.stringify(expire.error));
		assert_refused(
			await call(fixture, late, 'cord_invite_accept', { token: expiring.token }),
			ERROR_CORD_INVITE_EXPIRED,
			JSONRPC_ERROR_CODES.conflict
		);

		// a dead link shows its status but not its cord to someone outside it
		for (const [token, status] of [
			[single.token, 'exhausted'],
			[revokable.token, 'revoked'],
			[expiring.token, 'expired']
		] as const) {
			const preview = expect_output(
				await call(fixture, late, 'cord_invite_preview', { token }),
				CordInvitePreviewOutput
			);
			assert.deepEqual(preview, {
				status,
				admits_newcomers: false,
				newcomers_open: false,
				cord: null,
				role: null
			});
		}
		// a member sees their cord and role, whatever the link's state
		const member_preview = expect_output(
			await call(fixture, first, 'cord_invite_preview', { token: single.token }),
			CordInvitePreviewOutput
		);
		assert.deepEqual(member_preview, {
			status: 'exhausted',
			admits_newcomers: false,
			newcomers_open: false,
			cord: { id: cord.id, name: 'the porch' },
			role: CORD_MEMBER
		});

		assert.deepEqual(
			await roster(fixture, fixture, cord.id),
			[
				[fixture.actor.id, CORD_OWNER],
				[first.actor.id, CORD_MEMBER]
			],
			'no dead link let anyone in'
		);
		const statuses = expect_output(
			await call(fixture, fixture, 'cord_invite_list', { cord_id: cord.id }),
			CordInviteListOutput
		).invites.map((i) => i.status);
		assert.deepEqual(statuses, ['expired', 'revoked', 'exhausted']);
	});

	test('an unknown token gets one answer', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const guest = await fixture.create_account({ username: 'guest' });
		const { token } = await mint(fixture, fixture, cord.id);
		const in_bounds = ['nope', token.slice(0, -1), 'x'.repeat(CORD_INVITE_TOKEN_LENGTH_MAX)];
		for (const unknown of in_bounds) {
			for (const method of ['cord_invite_preview', 'cord_invite_accept']) {
				assert_refused(
					await call(fixture, guest, method, { token: unknown }),
					ERROR_CORD_INVITE_NOT_FOUND,
					JSONRPC_ERROR_CODES.not_found
				);
			}
		}
		// out of the schema's bounds: refused as params, as the spec refuses them
		for (const malformed of ['', 'x'.repeat(CORD_INVITE_TOKEN_LENGTH_MAX + 1)]) {
			for (const method of ['cord_invite_preview', 'cord_invite_accept']) {
				assert_invalid_params(
					await call(fixture, guest, method, { token: malformed }),
					`${method} with a ${malformed.length}-char token`
				);
			}
		}
	});

	test('only the owner and stewards manage links', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const steward = await fixture.create_account({ username: 'cord_steward' });
		const member = await fixture.create_account({ username: 'member' });
		await join_as(fixture, cord.id, steward, CORD_STEWARD);
		await join_as(fixture, cord.id, member);

		const by_steward = await mint(fixture, steward, cord.id);
		assert.strictEqual(by_steward.invite.created_by, steward.actor.id);
		expect_output(
			await call(fixture, steward, 'cord_invite_list', { cord_id: cord.id }),
			CordInviteListOutput
		);

		for (const [method, params] of [
			['cord_invite_create', { cord_id: cord.id }],
			['cord_invite_list', { cord_id: cord.id }],
			['cord_invite_revoke', { cord_id: cord.id, invite_id: by_steward.invite.id }]
		] as const) {
			assert_refused(
				await call(fixture, member, method, params),
				ERROR_CORD_INVITE_FORBIDDEN,
				JSONRPC_ERROR_CODES.forbidden
			);
		}

		// an id from another cord, or none at all, isn't this cord's link
		const other = await create_cord(fixture, 'the stoop');
		const elsewhere = await mint(fixture, fixture, other.id);
		for (const invite_id of [elsewhere.invite.id, crypto.randomUUID()]) {
			assert_refused(
				await call(fixture, steward, 'cord_invite_revoke', { cord_id: cord.id, invite_id }),
				ERROR_CORD_INVITE_NOT_FOUND
			);
		}

		// a steward who loses the role loses link management with it: demoted,
		// then removed, their next create and revoke are refused
		const minted_before = await mint(fixture, fixture, cord.id);
		const links = async () =>
			expect_output(
				await call(fixture, fixture, 'cord_invite_list', { cord_id: cord.id }),
				CordInviteListOutput
			).invites.map((i) => [i.id, i.status]);
		const links_before = await links();
		const manage = (caller: Caller) =>
			Promise.all([
				call(fixture, caller, 'cord_invite_create', { cord_id: cord.id }),
				call(fixture, caller, 'cord_invite_revoke', {
					cord_id: cord.id,
					invite_id: minted_before.invite.id
				})
			]);
		expect_output(
			await call(fixture, fixture, 'cord_member_role_set', {
				cord_id: cord.id,
				actor_id: steward.actor.id,
				role: CORD_MEMBER
			}),
			CordMemberRoleSetOutput
		);
		for (const res of await manage(steward)) {
			assert_refused(res, ERROR_CORD_INVITE_FORBIDDEN, JSONRPC_ERROR_CODES.forbidden);
		}
		expect_output(
			await call(fixture, fixture, 'cord_member_remove', {
				cord_id: cord.id,
				actor_id: steward.actor.id
			}),
			CordMemberRemoveOutput
		);
		for (const res of await manage(steward)) {
			assert_refused(res, ERROR_CORD_NOT_FOUND, JSONRPC_ERROR_CODES.not_found);
		}
		// nothing minted or revoked by them; the demotion ended their own link
		assert.deepEqual(
			await links(),
			links_before.map(([id, status]) => [id, id === by_steward.invite.id ? 'revoked' : status])
		);
	});

	test('removing a steward ends the links they minted on the cord', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const steward = await fixture.create_account({ username: 'cord_steward' });
		const guest = await fixture.create_account({ username: 'guest' });
		await join_as(fixture, cord.id, steward, CORD_STEWARD);
		const by_steward = await mint(fixture, steward, cord.id);
		const by_owner = await mint(fixture, fixture, cord.id);

		expect_output(
			await call(fixture, fixture, 'cord_member_remove', {
				cord_id: cord.id,
				actor_id: steward.actor.id
			}),
			CordMemberRemoveOutput
		);
		const statuses = new Map(
			expect_output(
				await call(fixture, fixture, 'cord_invite_list', { cord_id: cord.id }),
				CordInviteListOutput
			).invites.map((i) => [i.id, i.status])
		);
		assert.strictEqual(statuses.get(by_steward.invite.id), 'revoked');
		assert.strictEqual(statuses.get(by_owner.invite.id), 'active');
		assert_refused(
			await call(fixture, guest, 'cord_invite_accept', { token: by_steward.token }),
			ERROR_CORD_INVITE_REVOKED,
			JSONRPC_ERROR_CODES.conflict
		);
		const ended = (await audit_events(fixture, 'cord_invite_revoke')).filter(
			(e) => (e.metadata as { invite_id?: string }).invite_id === by_steward.invite.id
		);
		assert.strictEqual(ended.length, 1);
		assert.strictEqual(ended[0]!.actor_id, fixture.actor.id);
		assert.deepInclude(ended[0]!.metadata, { cord_id: cord.id, reason: 'minter_removed' });
		expect_output(
			await call(fixture, guest, 'cord_invite_accept', { token: by_owner.token }),
			CordInviteAcceptOutput
		);
	});

	test('limits are bounded', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const outsider = await fixture.create_account({ username: 'outsider' });
		for (const limits of [
			{ expires_in_seconds: 59 },
			{ expires_in_seconds: 365 * 24 * 60 * 60 + 1 },
			{ max_uses: 0 },
			{ max_uses: 1001 }
		]) {
			// refused as params, as the spec refuses them, ahead of the manager
			// gate, so an outsider gets the same answer and not `cord_not_found`
			for (const [label, caller] of [
				['owner', fixture],
				['outsider', outsider]
			] as const) {
				assert_invalid_params(
					await call(fixture, caller, 'cord_invite_create', { cord_id: cord.id, ...limits }),
					`${label} ${JSON.stringify(limits)}`
				);
			}
		}
		// in bounds, the outsider still gets the IDOR mask
		assert_refused(
			await call(fixture, outsider, 'cord_invite_create', { cord_id: cord.id, max_uses: 1 }),
			ERROR_CORD_NOT_FOUND,
			JSONRPC_ERROR_CODES.not_found
		);
		for (const limits of [{ expires_in_seconds: null }, { max_uses: -1 }, { max_uses: 1.5 }]) {
			const res = await call(fixture, fixture, 'cord_invite_create', {
				cord_id: cord.id,
				...limits
			});
			assert.ok(!res.ok, JSON.stringify(limits));
			assert.strictEqual(res.error?.code, JSONRPC_ERROR_CODES.invalid_params);
		}
	});
});

describe('members', () => {
	test('role changes follow the permission tiers', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const steward = await fixture.create_account({ username: 'cord_steward' });
		const member = await fixture.create_account({ username: 'member' });
		const outsider = await fixture.create_account({ username: 'outsider' });
		await join_as(fixture, cord.id, steward);
		await join_as(fixture, cord.id, member);

		// the owner promotes
		const promoted = expect_output(
			await call(fixture, fixture, 'cord_member_role_set', {
				cord_id: cord.id,
				actor_id: steward.actor.id,
				role: CORD_STEWARD
			}),
			CordMemberRoleSetOutput
		).member;
		assert.deepEqual(promoted, {
			actor_id: steward.actor.id,
			username: 'cord_steward',
			display_name: 'cord_steward',
			role: CORD_STEWARD
		});
		// one role per (account, cord): the old grant is gone
		const status = await fixture.fresh_transport()('/api/account/status', {
			method: 'GET',
			headers: steward.create_session_headers()
		});
		const grants = (
			(await status.json()) as { role_grants: Array<{ role: string; scope_id: string | null }> }
		).role_grants
			.filter((g) => g.scope_id === cord.id)
			.map((g) => g.role);
		assert.deepEqual(grants, [CORD_STEWARD]);
		const revokes = (await audit_events(fixture, 'role_grant_revoke')).filter(
			(e) => e.target_actor_id === steward.actor.id
		);
		assert.deepEqual(
			revokes.map((e) => {
				const m = e.metadata as { role: string; scope_id: string; reason: string };
				return [m.role, m.scope_id, m.reason];
			}),
			[[CORD_MEMBER, cord.id, 'cord_member_role_set']]
		);

		// stewards and members can't set roles; the owner can't set an outsider's
		for (const caller of [steward, member]) {
			assert_refused(
				await call(fixture, caller, 'cord_member_role_set', {
					cord_id: cord.id,
					actor_id: member.actor.id,
					role: CORD_STEWARD
				}),
				ERROR_CORD_MEMBER_FORBIDDEN,
				JSONRPC_ERROR_CODES.forbidden
			);
		}
		assert_refused(
			await call(fixture, fixture, 'cord_member_role_set', {
				cord_id: cord.id,
				actor_id: outsider.actor.id,
				role: CORD_MEMBER
			}),
			ERROR_CORD_MEMBER_NOT_FOUND,
			JSONRPC_ERROR_CODES.not_found
		);
		// the spine's role names aren't cord roles
		const builtin = await call(fixture, fixture, 'cord_member_role_set', {
			cord_id: cord.id,
			actor_id: member.actor.id,
			role: ROLE_ADMIN
		});
		assert.strictEqual(builtin.error?.code, JSONRPC_ERROR_CODES.invalid_params);

		assert.deepEqual(await roster(fixture, member, cord.id), [
			[fixture.actor.id, CORD_OWNER],
			[steward.actor.id, CORD_STEWARD],
			[member.actor.id, CORD_MEMBER]
		]);
	});

	test('a cord always keeps an owner', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const second = await fixture.create_account({ username: 'second' });
		await join_as(fixture, cord.id, second);

		// the only owner can't leave, be removed, or step down
		assert_refused(
			await call(fixture, fixture, 'cord_leave', { cord_id: cord.id }),
			ERROR_CORD_LAST_OWNER,
			JSONRPC_ERROR_CODES.conflict
		);
		// removing yourself is leaving, which the remove verb refuses outright
		assert_refused(
			await call(fixture, fixture, 'cord_member_remove', {
				cord_id: cord.id,
				actor_id: fixture.actor.id
			}),
			ERROR_CORD_MEMBER_REMOVE_SELF,
			JSONRPC_ERROR_CODES.invalid_params
		);
		assert_refused(
			await call(fixture, fixture, 'cord_member_role_set', {
				cord_id: cord.id,
				actor_id: fixture.actor.id,
				role: CORD_STEWARD
			}),
			ERROR_CORD_LAST_OWNER
		);

		// with a second owner, the first may step down
		expect_output(
			await call(fixture, fixture, 'cord_member_role_set', {
				cord_id: cord.id,
				actor_id: second.actor.id,
				role: CORD_OWNER
			}),
			CordMemberRoleSetOutput
		);
		expect_output(
			await call(fixture, fixture, 'cord_member_role_set', {
				cord_id: cord.id,
				actor_id: fixture.actor.id,
				role: CORD_MEMBER
			}),
			CordMemberRoleSetOutput
		);
		assert.deepEqual(await roster(fixture, fixture, cord.id), [
			[second.actor.id, CORD_OWNER],
			[fixture.actor.id, CORD_MEMBER]
		]);
		// and has no owner power left
		assert_refused(
			await call(fixture, fixture, 'cord_member_role_set', {
				cord_id: cord.id,
				actor_id: fixture.actor.id,
				role: CORD_OWNER
			}),
			ERROR_CORD_MEMBER_FORBIDDEN
		);
		// the new owner is now the last one
		assert_refused(
			await call(fixture, second, 'cord_leave', { cord_id: cord.id }),
			ERROR_CORD_LAST_OWNER
		);
	});

	test('removal follows the permission tiers', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const steward = await fixture.create_account({ username: 'cord_steward' });
		const other_steward = await fixture.create_account({ username: 'other_steward' });
		const member = await fixture.create_account({ username: 'member' });
		const other = await fixture.create_account({ username: 'other' });
		await join_as(fixture, cord.id, steward, CORD_STEWARD);
		await join_as(fixture, cord.id, other_steward, CORD_STEWARD);
		await join_as(fixture, cord.id, member);
		await join_as(fixture, cord.id, other);

		const remove = (caller: Caller, target: { actor: { id: string } }) =>
			call(fixture, caller, 'cord_member_remove', { cord_id: cord.id, actor_id: target.actor.id });

		// a member removes no one; a steward removes no owner or steward
		assert_refused(await remove(member, other), ERROR_CORD_MEMBER_FORBIDDEN);
		assert_refused(await remove(steward, fixture), ERROR_CORD_MEMBER_FORBIDDEN);
		assert_refused(await remove(steward, other_steward), ERROR_CORD_MEMBER_FORBIDDEN);
		const stranger = await fixture.create_account({ username: 'stranger' });
		assert_refused(await remove(steward, stranger), ERROR_CORD_MEMBER_NOT_FOUND);
		// nobody removes themself, whatever their role; they leave instead
		for (const caller of [fixture, steward, member]) {
			assert_refused(
				await remove(caller, caller),
				ERROR_CORD_MEMBER_REMOVE_SELF,
				JSONRPC_ERROR_CODES.invalid_params
			);
		}

		// a steward removes a member; the owner removes a steward
		expect_output(await remove(steward, member), CordMemberRemoveOutput);
		expect_output(await remove(fixture, other_steward), CordMemberRemoveOutput);
		assert.deepEqual(await roster(fixture, fixture, cord.id), [
			[fixture.actor.id, CORD_OWNER],
			[steward.actor.id, CORD_STEWARD],
			[other.actor.id, CORD_MEMBER]
		]);
		const reasons = (await audit_events(fixture, 'role_grant_revoke'))
			.filter((e) => (e.metadata as { reason?: string }).reason === 'cord_member_remove')
			.map((e) => e.target_actor_id);
		assert.deepEqual(reasons, [member.actor.id, other_steward.actor.id]);

		// the removed member is out: the cord is gone from their view
		assert_refused(
			await call(fixture, member, 'cord_get', { cord_id: cord.id }),
			ERROR_CORD_NOT_FOUND
		);
		const list = await call(fixture, member, 'cord_list', {});
		assert.deepEqual(expect_output(list, CordListOutput).cords, []);
		// and a fresh link brings them back
		await join_as(fixture, cord.id, member);
		assert.strictEqual(
			expect_output(await call(fixture, member, 'cord_get', { cord_id: cord.id }), CordGetOutput)
				.cord.role,
			CORD_MEMBER
		);
	});

	test('any member but the last owner may leave', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const steward = await fixture.create_account({ username: 'cord_steward' });
		const member = await fixture.create_account({ username: 'member' });
		await join_as(fixture, cord.id, steward, CORD_STEWARD);
		await join_as(fixture, cord.id, member);

		for (const leaver of [member, steward]) {
			expect_output(
				await call(fixture, leaver, 'cord_leave', { cord_id: cord.id }),
				CordLeaveOutput
			);
			assert_refused(
				await call(fixture, leaver, 'cord_get', { cord_id: cord.id }),
				ERROR_CORD_NOT_FOUND
			);
			// leaving twice is the same as never having been in
			assert_refused(
				await call(fixture, leaver, 'cord_leave', { cord_id: cord.id }),
				ERROR_CORD_NOT_FOUND
			);
		}
		assert.deepEqual(await roster(fixture, fixture, cord.id), [[fixture.actor.id, CORD_OWNER]]);
		const leaves = (await audit_events(fixture, 'role_grant_revoke')).filter(
			(e) => (e.metadata as { reason?: string }).reason === 'cord_leave'
		);
		assert.deepEqual(
			leaves.map((e) => [e.actor_id, e.target_actor_id]),
			[
				[member.actor.id, member.actor.id],
				[steward.actor.id, steward.actor.id]
			]
		);
	});
});

describe('bans', () => {
	test('a ban removes a member and refuses their links until it is lifted', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const guest = await fixture.create_account({ username: 'guest' });
		await join_as(fixture, cord.id, guest);
		const { token } = await mint(fixture, fixture, cord.id);

		const banned = expect_output(
			await call(fixture, fixture, 'cord_member_ban', {
				cord_id: cord.id,
				actor_id: guest.actor.id
			}),
			CordMemberBanOutput
		);
		assert.strictEqual(banned.ban.actor_id, guest.actor.id);
		assert.strictEqual(banned.ban.created_by, fixture.actor.id);
		assert.strictEqual(banned.ban.banned_as, CORD_OWNER);
		assert.deepEqual(await roster(fixture, fixture, cord.id), [[fixture.actor.id, CORD_OWNER]]);
		assert_refused(
			await call(fixture, guest, 'cord_invite_accept', { token }),
			ERROR_CORD_BANNED,
			JSONRPC_ERROR_CODES.forbidden
		);
		const listed = expect_output(
			await call(fixture, fixture, 'cord_ban_list', { cord_id: cord.id }),
			CordBanListOutput
		).bans;
		assert.deepEqual(
			listed.map((b) => [b.actor_id, b.username]),
			[[guest.actor.id, 'guest']]
		);
		const bans = await audit_events(fixture, 'cord_member_ban');
		assert.strictEqual(bans.length, 1);
		assert.deepInclude(bans[0]!.metadata, { cord_id: cord.id, actor_id: guest.actor.id });

		const lifted = expect_output(
			await call(fixture, fixture, 'cord_ban_delete', {
				cord_id: cord.id,
				actor_id: guest.actor.id
			}),
			CordBanDeleteOutput
		);
		assert.isTrue(lifted.deleted);
		expect_output(
			await call(fixture, guest, 'cord_invite_accept', { token }),
			CordInviteAcceptOutput
		);
		assert.strictEqual((await audit_events(fixture, 'cord_ban_delete')).length, 1);
	});

	test("a steward lifts no owner's ban", async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const steward = await fixture.create_account({ username: 'cord_steward' });
		const guest = await fixture.create_account({ username: 'guest' });
		await join_as(fixture, cord.id, steward, CORD_STEWARD);
		await join_as(fixture, cord.id, guest);
		expect_output(
			await call(fixture, fixture, 'cord_member_ban', {
				cord_id: cord.id,
				actor_id: guest.actor.id
			}),
			CordMemberBanOutput
		);
		assert_refused(
			await call(fixture, steward, 'cord_ban_delete', {
				cord_id: cord.id,
				actor_id: guest.actor.id
			}),
			ERROR_CORD_MEMBER_FORBIDDEN,
			JSONRPC_ERROR_CODES.forbidden
		);
		assert.isTrue(
			expect_output(
				await call(fixture, fixture, 'cord_ban_delete', {
					cord_id: cord.id,
					actor_id: guest.actor.id
				}),
				CordBanDeleteOutput
			).deleted
		);
	});

	test('the former members are who left, by their last role, until banned', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const steward = await fixture.create_account({ username: 'cord_steward' });
		const leaver = await fixture.create_account({ username: 'leaver' });
		const former_steward = await fixture.create_account({ username: 'former_steward' });
		const stays = await fixture.create_account({ username: 'stays' });
		await join_as(fixture, cord.id, steward, CORD_STEWARD);
		await join_as(fixture, cord.id, leaver);
		await join_as(fixture, cord.id, former_steward, CORD_STEWARD);
		await join_as(fixture, cord.id, stays);
		expect_output(await call(fixture, leaver, 'cord_leave', { cord_id: cord.id }), CordLeaveOutput);
		expect_output(
			await call(fixture, fixture, 'cord_member_remove', {
				cord_id: cord.id,
				actor_id: former_steward.actor.id
			}),
			CordMemberRemoveOutput
		);
		const former_members = async (caller: Caller) =>
			expect_output(
				await call(fixture, caller, 'cord_former_member_list', { cord_id: cord.id }),
				CordFormerMemberListOutput
			).former_members;

		// the removal came last, so it leads
		const listed = await former_members(steward);
		assert.deepEqual(
			listed.map((f) => [f.actor_id, f.username, f.role]),
			[
				[former_steward.actor.id, 'former_steward', CORD_STEWARD],
				[leaver.actor.id, 'leaver', CORD_MEMBER]
			]
		);
		assert.ok(listed.every((f) => !Number.isNaN(Date.parse(f.left_at))));
		// a steward bans the former plain member, not the former steward
		assert_refused(
			await call(fixture, steward, 'cord_member_ban', {
				cord_id: cord.id,
				actor_id: former_steward.actor.id
			}),
			ERROR_CORD_MEMBER_FORBIDDEN,
			JSONRPC_ERROR_CODES.forbidden
		);
		expect_output(
			await call(fixture, steward, 'cord_member_ban', {
				cord_id: cord.id,
				actor_id: leaver.actor.id
			}),
			CordMemberBanOutput
		);
		assert.deepEqual(
			(await former_members(fixture)).map((f) => f.actor_id),
			[former_steward.actor.id]
		);
		// a plain member lists none
		assert_refused(
			await call(fixture, stays, 'cord_former_member_list', { cord_id: cord.id }),
			ERROR_CORD_MEMBER_FORBIDDEN,
			JSONRPC_ERROR_CODES.forbidden
		);
	});

	test('a plain member neither bans nor lists bans, and nobody bans themself', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const member = await fixture.create_account({ username: 'member' });
		const other = await fixture.create_account({ username: 'other' });
		await join_as(fixture, cord.id, member);
		await join_as(fixture, cord.id, other);
		assert_refused(
			await call(fixture, member, 'cord_member_ban', {
				cord_id: cord.id,
				actor_id: other.actor.id
			}),
			ERROR_CORD_MEMBER_FORBIDDEN,
			JSONRPC_ERROR_CODES.forbidden
		);
		assert_refused(
			await call(fixture, member, 'cord_ban_list', { cord_id: cord.id }),
			ERROR_CORD_MEMBER_FORBIDDEN,
			JSONRPC_ERROR_CODES.forbidden
		);
		assert_refused(
			await call(fixture, fixture, 'cord_member_ban', {
				cord_id: cord.id,
				actor_id: fixture.actor.id
			}),
			ERROR_CORD_MEMBER_BAN_SELF,
			JSONRPC_ERROR_CODES.invalid_params
		);
	});
});

describe('the IDOR mask', () => {
	test('outside a cord, every verb that names it answers as for no cord at all', async () => {
		const fixture = await setup_test();
		const cord = await create_cord(fixture);
		const member = await fixture.create_account({ username: 'member' });
		await join_as(fixture, cord.id, member);
		const { invite } = await mint(fixture, fixture, cord.id);

		// a plain account, and a second instance admin who isn't in the cord
		const stranger = await fixture.create_account({ username: 'stranger' });
		const steward = await fixture.create_account({ username: 'second_admin', roles: [ROLE_ADMIN] });

		for (const caller of [stranger, steward]) {
			for (const cord_id of [cord.id, crypto.randomUUID()]) {
				for (const [method, params] of [
					['cord_invite_create', { cord_id }],
					['cord_invite_list', { cord_id }],
					['cord_invite_revoke', { cord_id, invite_id: invite.id }],
					['cord_member_list', { cord_id }],
					['cord_member_role_set', { cord_id, actor_id: member.actor.id, role: CORD_OWNER }],
					['cord_member_remove', { cord_id, actor_id: member.actor.id }],
					['cord_leave', { cord_id }]
				] as const) {
					assert_refused(
						await call(fixture, caller, method, params),
						ERROR_CORD_NOT_FOUND,
						JSONRPC_ERROR_CODES.not_found
					);
				}
			}
		}
		// nothing changed
		assert.deepEqual(await roster(fixture, fixture, cord.id), [
			[fixture.actor.id, CORD_OWNER],
			[member.actor.id, CORD_MEMBER]
		]);
		const listed = expect_output(
			await call(fixture, fixture, 'cord_invite_list', { cord_id: cord.id }),
			CordInviteListOutput
		).invites;
		assert.ok(listed.every((i) => i.revoked_at === null));
	});
});
