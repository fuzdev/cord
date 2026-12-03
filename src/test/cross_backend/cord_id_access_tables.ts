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
