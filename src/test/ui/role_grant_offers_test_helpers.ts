/**
 * Helpers for the pages that list the role-grant offers made to the signed-in account, rendered on
 * the server, where a component's own fetch never settles in time to show.
 *
 * @module
 */

import { vi } from 'vitest';
import type { RoleGrantOfferJson } from '@fuzdev/fuz_app/auth/role_grant_offer_schema.ts';
import {
	RoleGrantOffersState,
	role_grant_offers_state_context
} from '@fuzdev/fuz_app/ui/role_grant_offers_state.svelte.ts';

import type { CordAuthState } from '#lib/ui/cord_auth_state.svelte.ts';

/** An offer state whose fetch has settled on what `find` answers. */
export const create_fetched_offers = async (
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

/** Has the page rendered next use `offers`, already fetched, in place of the state it would create. */
export const stand_in_offers = (offers: RoleGrantOffersState): void => {
	const set = role_grant_offers_state_context.set;
	vi.spyOn(role_grant_offers_state_context, 'set').mockImplementation(() => set(offers));
	// the caller has run it
	vi.spyOn(offers, 'fetch').mockResolvedValue();
};

/** The text a reader sees, with the markup and its whitespace collapsed. */
export const to_text = (html: string): string =>
	html
		.replace(/<!--[\s\S]*?-->/g, '')
		.replace(/<[^>]*>/g, '')
		.replace(/\s+/g, ' ');
