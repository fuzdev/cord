/**
 * What `/admin`'s gate shows an account without the admin role, and the role-grant offers it
 * can answer there.
 *
 * The layout renders on the server around a real `CordAuthState`, the root layout's contexts
 * stood in for. A server render runs no effect and can't click: what an accept does is in
 * `role_grant_offers.test.ts`.
 *
 * @module
 */

import { afterEach, assert, describe, test, vi } from 'vitest';
import { createRawSnippet } from 'svelte';
import { render } from 'svelte/server';
import { create_stub_api } from '@fuzdev/fuz_app/testing/stub_api.ts';
import type { ThrowingApi } from '@fuzdev/fuz_app/actions/rpc_client.ts';
import type { RoleGrantOfferJson } from '@fuzdev/fuz_app/auth/role_grant_offer_schema.ts';
import { BackendProbe } from '@fuzdev/fuz_app/ui/backend_probe.svelte.ts';
import {
	RoleGrantOffersState,
	role_grant_offers_state_context
} from '@fuzdev/fuz_app/ui/role_grant_offers_state.svelte.ts';

import AdminLayout from '#routes/admin/+layout.svelte';
import type { FrontendActionsApi } from '#lib/action_metatypes.ts';
import { CordAuthState, cord_auth_state_context } from '#lib/ui/cord_auth_state.svelte.ts';
import { cord_rpc_context, type CordRpc } from '#lib/ui/rpc.ts';

import { create_role_grant_offer, to_account_status } from './cord_fixtures.ts';

// the layout probes the backend only in a browser (`esm-env`'s `BROWSER`, no seam)
vi.mock('esm-env', () => ({ BROWSER: true, DEV: true, NODE: true }));
// the nav's links read SvelteKit's page, which has no parameter to pass
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/admin') } }));

const ADMIN_CONTENT = 'the admin page';
const ADMIN_NAV = 'aria-label="admin"';
const ADMIN_REFUSAL =
	"You're signed in as ada, which isn't an admin account. An admin can grant it the admin role.";
const OFFERS_HEADING = 'Pending Offers';

type Api = ThrowingApi<FrontendActionsApi>;

/** How often the layout asked for the offers itself. */
let offer_finds = 0;

afterEach(() => {
	offer_finds = 0;
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** Ada's session, its first check settled. */
const create_auth_state = async (options: { admin: boolean }): Promise<CordAuthState> => {
	vi.stubGlobal('fetch', () => Promise.resolve(Response.json(to_account_status(options))));
	const auth_state = new CordAuthState();
	await auth_state.check_session();
	return auth_state;
};

/** Renders the layout, the backend up, with `offers` in place of the state it would create. */
const render_admin = (auth_state: CordAuthState, offers?: RoleGrantOffersState): string => {
	vi.spyOn(cord_auth_state_context, 'get').mockReturnValue(auth_state);
	const api = create_stub_api<Api>({
		role_grant_offer_find: () => {
			offer_finds++;
			return Promise.resolve({ offers: [] });
		}
	});
	// the layout reads the handle's `api` alone
	vi.spyOn(cord_rpc_context, 'get').mockReturnValue({ api } as CordRpc);
	vi.spyOn(BackendProbe.prototype, 'probe').mockImplementation(async function (this: BackendProbe) {
		this.reachable = true;
		return true;
	});
	if (offers) {
		const set = role_grant_offers_state_context.set;
		vi.spyOn(role_grant_offers_state_context, 'set').mockImplementation(() => set(offers));
		// the caller has run it
		vi.spyOn(offers, 'fetch').mockResolvedValue();
	}
	return render(AdminLayout, {
		props: { children: createRawSnippet(() => ({ render: () => `<p>${ADMIN_CONTENT}</p>` })) }
	}).body;
};

/** An offer state whose fetch has settled on what `find` answers. */
const create_fetched_offers = async (
	auth_state: CordAuthState,
	find: () => Promise<{ offers: Array<RoleGrantOfferJson> }>
): Promise<RoleGrantOffersState> => {
	const unused = (): Promise<never> => Promise.reject(new Error('unexpected call'));
	const offers = new RoleGrantOffersState({
		rpc: {
			find,
			history: unused,
			create: unused,
			accept: unused,
			decline: unused,
			retract: unused
		},
		account_id: () => auth_state.account?.id ?? null,
		actor_id: () => auth_state.actor?.id ?? null
	});
	await offers.fetch();
	return offers;
};

/** The text a reader sees, with the markup and its whitespace collapsed. */
const to_text = (html: string): string =>
	html
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/<[^>]*>/g, '')
		.replace(/\s+/g, ' ');

describe('/admin', () => {
	test('an admin sees the page and no offers', async () => {
		const auth_state = await create_auth_state({ admin: true });
		const body = render_admin(auth_state);
		assert.include(body, ADMIN_NAV);
		assert.include(body, ADMIN_CONTENT);
		assert.notInclude(body, OFFERS_HEADING);
		assert.strictEqual(offer_finds, 0);
	});

	test('another account is told who it is and who can let it in', async () => {
		const body = render_admin(await create_auth_state({ admin: false }));
		assert.notInclude(body, ADMIN_NAV);
		assert.notInclude(body, ADMIN_CONTENT);
		assert.include(to_text(body), ADMIN_REFUSAL);
		assert.include(body, '<strong>ada</strong>');
	});

	test('the refusal asks for the offers made to the account', async () => {
		render_admin(await create_auth_state({ admin: false }));
		assert.strictEqual(offer_finds, 1);
	});

	test('the refusal lists each pending offer with its two answers', async () => {
		const auth_state = await create_auth_state({ admin: false });
		const offers = await create_fetched_offers(auth_state, () =>
			Promise.resolve({
				offers: [
					create_role_grant_offer(1, { message: 'welcome' }),
					create_role_grant_offer(2, { message: 'again' })
				]
			})
		);
		const text = to_text(render_admin(auth_state, offers));
		assert.match(text, new RegExp(`the admin role\\..*${OFFERS_HEADING}.*welcome.*again`));
		assert.lengthOf(text.match(/\baccept\b/g) ?? [], 2);
		assert.lengthOf(text.match(/\bdecline\b/g) ?? [], 2);
	});

	test('the refusal says nothing of offers when there are none', async () => {
		const auth_state = await create_auth_state({ admin: false });
		const offers = await create_fetched_offers(auth_state, () => Promise.resolve({ offers: [] }));
		const text = to_text(render_admin(auth_state, offers));
		assert.include(text, ADMIN_REFUSAL);
		assert.notMatch(text, /offer/i);
	});

	test('the refusal says why its offers did not load', async () => {
		const auth_state = await create_auth_state({ admin: false });
		const offers = await create_fetched_offers(auth_state, () =>
			Promise.reject(new Error('the find failed'))
		);
		const text = to_text(render_admin(auth_state, offers));
		assert.include(text, OFFERS_HEADING);
		assert.include(text, 'Something went wrong.');
		assert.notInclude(text, 'No pending offers.');
	});
});
