/**
 * The role-grant offers `/account` lists for the signed-in account.
 *
 * The page renders on the server around a real `CordAuthState`, the root layout's contexts stood in
 * for. What an accept does is in `role_grant_offers.test.ts`.
 *
 * @module
 */

import { afterEach, assert, describe, test, vi } from 'vitest';
import { render } from 'svelte/server';
import { create_stub_api } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import { auth_state_context } from '@fuzdev/fuz_app/ui/auth_state.svelte.ts';
import type { RoleGrantOffersState } from '@fuzdev/fuz_app/ui/role_grant_offers_state.svelte.ts';

import AccountPage from '#routes/account/+page.svelte';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
import { CordAuthState, cord_auth_state_context } from '#lib/ui/cord_auth_state.svelte.ts';
import {
	CordPresenceState,
	cord_presence_state_context
} from '#lib/ui/cord_presence_state.svelte.ts';
import { cord_rpc_context, type CordRpc } from '#lib/ui/rpc.ts';

import { create_role_grant_offer, to_account_status } from './cord_fixtures.ts';
import {
	create_fetched_offers,
	stand_in_offers,
	to_text
} from './role_grant_offers_test_helpers.ts';

const OFFERS_HEADING = 'Pending Offers';

/** How often the page asked for the offers itself. */
let offer_finds = 0;

afterEach(() => {
	offer_finds = 0;
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** Ada's session, or none, its first check settled. */
const create_auth_state = async (signed_in: boolean): Promise<CordAuthState> => {
	vi.stubGlobal('fetch', () =>
		Promise.resolve(
			signed_in
				? Response.json(to_account_status({ admin: false }))
				: new Response(null, { status: 401 })
		)
	);
	const auth_state = new CordAuthState();
	await auth_state.check_session();
	return auth_state;
};

/** Renders the page, with `offers` in place of the state it would create. */
const render_account = (auth_state: CordAuthState, offers?: RoleGrantOffersState): string => {
	const api = create_stub_api<ThrowingApi<FrontendActionsApi>>({
		role_grant_offer_find: () => {
			offer_finds++;
			return Promise.resolve({ offers: [] });
		},
		account_session_find: () => Promise.resolve({ sessions: [] })
	});
	vi.spyOn(cord_auth_state_context, 'get').mockReturnValue(auth_state);
	vi.spyOn(auth_state_context, 'get').mockReturnValue(auth_state);
	// the page reads the handle's `api` alone
	vi.spyOn(cord_rpc_context, 'get').mockReturnValue({ api } as CordRpc);
	vi.spyOn(cord_presence_state_context, 'get').mockReturnValue(new CordPresenceState({ api }));
	if (offers) stand_in_offers(offers);
	return to_text(render(AccountPage).body);
};

describe('/account', () => {
	test('lists each offer made to the account with its two answers', async () => {
		const auth_state = await create_auth_state(true);
		const offers = await create_fetched_offers(auth_state, () =>
			Promise.resolve({ offers: [create_role_grant_offer(1, { message: 'welcome' })] })
		);
		const text = render_account(auth_state, offers);
		assert.match(text, new RegExp(`Signed in as ada\\..*${OFFERS_HEADING}.*welcome`));
		assert.lengthOf(text.match(/\baccept\b/g) ?? [], 1);
		assert.lengthOf(text.match(/\bdecline\b/g) ?? [], 1);
	});

	test('asks for the offers once, and says nothing of them when there are none', async () => {
		const text = render_account(await create_auth_state(true));
		assert.strictEqual(offer_finds, 1);
		assert.include(text, 'Signed in as ada.');
		assert.notMatch(text, /offer/i);
	});

	test('asks for no offers signed out', async () => {
		const text = render_account(await create_auth_state(false));
		assert.strictEqual(offer_finds, 0);
		assert.include(text, "You're not signed in.");
	});
});
