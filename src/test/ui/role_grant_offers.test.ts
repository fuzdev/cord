/**
 * The role-grant offers of an account without the admin role, over a stubbed API, around a real
 * `CordAuthState` whose `fetch` is stubbed.
 *
 * @module
 */

import { afterEach, assert, beforeEach, describe, test, vi } from 'vitest';
import { create_stub_api, rpc_error } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import {
	ERROR_ROLE_GRANT_OFFER_TERMINAL,
	type RoleGrantOfferAcceptOutput
} from '@fuzdev/fuz_app/auth/role_grant_offer_action_specs.ts';
import { ACCOUNT_STATUS_PATH } from '@fuzdev/fuz_app/ui/auth_state.svelte.ts';

import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
import { CordAuthState } from '#lib/ui/cord_auth_state.svelte.ts';
import { create_role_grant_offers_state } from '#lib/ui/role_grant_offers.ts';

import { create_role_grant_offer, to_account_status, to_row_id } from './cord_fixtures.ts';

const DECIDED_AT = '2026-01-02T00:00:00Z';
const offer = create_role_grant_offer(1);

/** What the server holds. */
let is_admin: boolean;
/** Whether the server refuses an accept, as it does once the offer was withdrawn. */
let refuses_accept: boolean;
/** Whether the server can't answer a status read. */
let fails_status: boolean;
/** Each request in order: `status`, or the RPC method. */
let calls: Array<string>;

beforeEach(() => {
	is_admin = false;
	refuses_accept = false;
	fails_status = false;
	calls = [];
	vi.stubGlobal('fetch', (input: string): Promise<Response> => {
		assert.strictEqual(input, ACCOUNT_STATUS_PATH);
		calls.push('status');
		return Promise.resolve(
			fails_status
				? new Response(null, { status: 502 })
				: Response.json(to_account_status({ admin: is_admin }))
		);
	});
});

afterEach(() => {
	vi.unstubAllGlobals();
});

const api = create_stub_api<ThrowingApi<FrontendActionsApi>>({
	role_grant_offer_find: () => {
		calls.push('role_grant_offer_find');
		return Promise.resolve({ offers: [offer] });
	},
	role_grant_offer_accept: (): Promise<RoleGrantOfferAcceptOutput> => {
		calls.push('role_grant_offer_accept');
		if (refuses_accept) return Promise.reject(rpc_error(ERROR_ROLE_GRANT_OFFER_TERMINAL));
		is_admin = true;
		const role_grant_id = to_row_id(9);
		return Promise.resolve({
			role_grant_id,
			offer: { ...offer, accepted_at: DECIDED_AT, resulting_role_grant_id: role_grant_id },
			superseded_offer_ids: []
		});
	},
	role_grant_offer_decline: () => {
		calls.push('role_grant_offer_decline');
		return Promise.resolve({ offer: { ...offer, declined_at: DECIDED_AT } });
	}
});

/** The offer state of a signed-in account, its offers fetched and the requests so far forgotten. */
const create_fetched_offers = async () => {
	const auth_state = new CordAuthState();
	await auth_state.check_session();
	const offers = create_role_grant_offers_state(api, auth_state);
	assert.deepEqual(calls, ['status'], 'nothing is fetched until asked');
	await offers.fetch();
	assert.isNull(offers.load.error);
	assert.isFalse(auth_state.is_admin);
	assert.deepEqual(
		offers.incoming.map((o) => o.id),
		[offer.id]
	);
	calls = [];
	return { auth_state, offers };
};

describe('create_role_grant_offers_state', () => {
	test('an accept rechecks the session, which makes the account an admin', async () => {
		const { auth_state, offers } = await create_fetched_offers();
		await offers.submit_accept(offer.id);
		assert.isNull(offers.accept.error(offer.id));
		assert.deepEqual(calls, ['role_grant_offer_accept', 'status']);
		assert.isTrue(auth_state.is_admin);
		assert.strictEqual(offers.incoming_count, 0);
	});

	test('a recheck that fails after an accept keeps the tab signed in and the offer listed', async () => {
		const { auth_state, offers } = await create_fetched_offers();
		fails_status = true;
		await offers.submit_accept(offer.id);
		assert.isTrue(auth_state.signed_in);
		assert.isFalse(auth_state.is_admin);
		assert.deepEqual(offers.accept.error(offer.id), { kind: 'connection', message: null });
		assert.strictEqual(offers.incoming_count, 1);

		// the server answers a second accept of the same offer with the same grant
		fails_status = false;
		await offers.submit_accept(offer.id);
		assert.isNull(offers.accept.error(offer.id));
		assert.isTrue(auth_state.is_admin);
		assert.strictEqual(offers.incoming_count, 0);
	});

	test('a refused accept keeps the offer and its reason, and rechecks nothing', async () => {
		const { auth_state, offers } = await create_fetched_offers();
		refuses_accept = true;
		await offers.submit_accept(offer.id);
		assert.include(offers.accept.error(offer.id), { code: ERROR_ROLE_GRANT_OFFER_TERMINAL });
		assert.deepEqual(calls, ['role_grant_offer_accept']);
		assert.isFalse(auth_state.is_admin);
		assert.strictEqual(offers.incoming_count, 1);
	});

	test('a decline removes the offer and rechecks nothing', async () => {
		const { auth_state, offers } = await create_fetched_offers();
		await offers.submit_decline(offer.id, null);
		assert.isNull(offers.decline.error(offer.id));
		assert.deepEqual(calls, ['role_grant_offer_decline']);
		assert.isFalse(auth_state.is_admin);
		assert.strictEqual(offers.incoming_count, 0);
	});
});
