/**
 * cord's id-access census tables, shared by the in-process census
 * (`id_access_census.test.ts`) and the `describe_spine_cross_suites` call.
 *
 * @module
 */

import type { IdAccessOverride } from '@fuzdev/fuz_app/id_access.ts';
import { DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES } from '@fuzdev/fuz_app/testing/cross_backend/id_access_census.ts';

/** cord's own id fields that declare no access, `method.field` → why. Empty: every one is a reference. */
export const CORD_ID_ACCESS_EXEMPTIONS: Readonly<Record<string, string>> = {};

/**
 * The kinds cord's mounting gives the spine's `delegated` fields: it keeps the
 * default offer predicate, and registers no scoped admin-grantable role, so a
 * non-null `scope_id` is refused before the predicate runs.
 */
export const CORD_ID_ACCESS_OVERRIDES: Readonly<Record<string, IdAccessOverride>> =
	DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES;

/**
 * The kinds cord's line authorizer gives the room verbs' `delegated` room ids:
 * a room id is a line's space id, and the authorizer admits a live member of
 * the space's live cord. The room verbs are WebSocket-only, off the RPC
 * surface the cross call's census reads, so only the in-process census
 * (`id_access_census.test.ts`) takes these.
 */
export const CORD_LINE_ID_ACCESS_OVERRIDES: Readonly<Record<string, IdAccessOverride>> = {
	'room_join.room_id': {
		access: { kind: 'member' },
		reason:
			"cord's line authorizer admits a live member of the line's live cord who may see the line"
	},
	'room_watch.room_id': {
		access: { kind: 'member' },
		reason:
			"cord's line authorizer admits a live member of the line's live cord who may see the line"
	}
};

/**
 * The kinds cord's presence authorizer gives the presence verbs' `delegated`
 * set ids: a set id is a cord's id, and the authorizer admits a live member
 * of the live cord (a hold, one shown there too). The presence verbs are
 * WebSocket-only, off the RPC surface the cross call's census reads, so only
 * the in-process census (`id_access_census.test.ts`) takes these.
 */
export const CORD_PRESENCE_ID_ACCESS_OVERRIDES: Readonly<Record<string, IdAccessOverride>> = {
	'presence_watch.set_ids[]': {
		access: { kind: 'member' },
		reason: "cord's presence authorizer admits a live member of the live cord the set id names"
	},
	'presence_hold.set_ids[]': {
		access: { kind: 'member' },
		reason:
			"cord's presence authorizer admits a live member of the live cord the set id names, shown there"
	}
};
