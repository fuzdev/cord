/**
 * fuz_app's shipped spine suites against `testing_cordd` — one
 * `describe_spine_cross_suites` call. Each suite gates its cases on the
 * capabilities `cord_backend_config.ts` states, so a mount cord gains or drops
 * changes what runs here, and a suite fuz_app adds reaches cord without a new
 * file. The suites cord can't run are excluded with their reasons; the
 * override adds cord's own testing backdoor to the backdoor suite's
 * credential-gate rows.
 *
 * @module
 */

import { ROLE_ADMIN, ROLE_KEEPER } from '@fuzdev/fuz_app/auth/role_schema.ts';
import { declare_skips } from '@fuzdev/fuz_app/testing/cross_backend/declared_skips.ts';
import { inject_backend_handle } from '@fuzdev/fuz_app/testing/cross_backend/provided_context.ts';
import {
	describe_spine_cross_suites,
	type SuiteOverrides
} from '@fuzdev/fuz_app/testing/cross_backend/spine_suites.ts';

import { CORD_SESSION_COOKIE_NAME } from './cord_backend_config.ts';
import { CORD_ID_ACCESS_EXEMPTIONS, CORD_ID_ACCESS_OVERRIDES } from './cord_id_access_tables.ts';
import { CORD_ID_SEEDERS } from './cord_id_seeders.ts';
import { cord_roles, cord_rpc_endpoints, cord_surface_source } from './cord_surface_spec.ts';

const handle = inject_backend_handle();

const overrides: SuiteOverrides = {
	// cord's own daemon-token seam, held to the spine backdoors' credential gate;
	// the gate refuses before the handler, so any well-formed id serves
	testing_backdoor: {
		extra_methods: [
			{
				method: '_testing_cord_invite_expire',
				params: { invite_id: '00000000-0000-4000-8000-000000000000' }
			}
		]
	}
};

// the gated skips this backend owes, each by what it lacks — a skip nobody
// listed here fails the run (`check_declared_skips`)
const NO_CELL_VERBS =
	"cord mounts its own verbs over cells, not the spine's cell verbs (cell_crud, cell_relations, cell_gated_create)";
const NO_FACT_STORE = 'cord runs no fact store (fact_serving)';
const NO_ROOMS = 'testing_cordd mounts no room verbs yet (rooms)';
const NO_ROLE_GATED_WS =
	'testing_cordd mounts no role-gated WS endpoint beside /api/ws (ws_role_gated)';
const CONFERRAL_IS_ADMIN =
	"cord's own roles have no grant path, so the conferral role is admin: global-only (no scoped case) and the audit stream's own gate (no other role to revoke)";

describe_spine_cross_suites(handle, {
	surface_source: cord_surface_source,
	session_cookie_name: CORD_SESSION_COOKIE_NAME,
	rpc_endpoints: cord_rpc_endpoints,
	roles: cord_roles,
	// cord's own roles have no grant path: keeper for the role-shaped cell
	// grants (a suite that skips here, with no cell verbs), admin for the conferral
	suite_roles: { cell_grant: ROLE_KEEPER, conferral: ROLE_ADMIN },
	exclude: {
		actor_lookup: 'testing_cordd mounts no actor_lookup resolver',
		actor_search: 'testing_cordd mounts no actor_search resolver',
		self_service_role:
			"testing_cordd mounts no self_service_role_set, and registers none of the spine's self-service or revoked_with roles"
	},
	overrides,
	// every cord-owned side-effecting or public spec carries a rate class
	// (`crates/cord_server/tests/rate_limit_census.rs` holds the same table)
	rate_limit_exemptions: {},
	// `id_access_census.test.ts` runs the same census in-process
	id_access_exemptions: CORD_ID_ACCESS_EXEMPTIONS,
	id_access_overrides: CORD_ID_ACCESS_OVERRIDES,
	// cord's own masked verbs, each over a cord world (the spine's seeders
	// are inherited; cord mounts none of the spine's masked cell verbs)
	id_seeders: CORD_ID_SEEDERS,
	id_seeding_skips: {},
	expected_skips: {
		...declare_skips(NO_CELL_VERBS, [
			'cell CRUD parity > owner lifecycle: create → get → update → delete → list',
			'cell CRUD parity > refs are deduped and lexicographically sorted (deterministic, cross-impl-identical)',
			'cell CRUD parity > anon sees public cells only; private is 404',
			'cell CRUD parity > non-owner edit/read/delete of a private cell → 404 (IDOR mask)',
			'cell CRUD parity > admin (keeper) reaches another actor’s private cell',
			'cell CRUD parity > duplicate active path → 409 conflict',
			'cell CRUD parity > path write by non-admin → 403 (create and update)',
			'cell CRUD parity > cell_list pages: limit + offset honored; hidden rows never crowd visible ones out of a page',
			'cell CRUD parity > cell_get without id or path → invalid_params',
			'cell CRUD parity > null-auth cell_list with created_by → invalid_params',
			'cell CRUD parity > authz before input-shape: a non-editor update with kind-in-data → 404, not the kind error',
			'cell CRUD parity > authz before input-shape: a non-admin create with path + kind-in-data → 403, not the kind error',
			'cell CRUD parity > empty kind: rejected on create (cell_kind_empty); accepted as a filter that matches nothing',
			'cell CRUD parity > kind length cap: stored whole at the cap; one unit past it is invalid_params on create and list',
			'cell CRUD parity > mistyped data > cell_create and cell_update refuse it as invalid_params before any cell check',
			'cell CRUD parity > mistyped data > cell_clone refuses it in with_data_patch as invalid_params before any cell check',
			'cell CRUD parity > cell_list {ids: []} matches no cell, not every visible one',
			'cell_gated_create authorizer parity (directory model) > a non-admin is denied a `space` root (admin-only), admin succeeds',
			'cell_gated_create authorizer parity (directory model) > a contribution under a public space: unauthorized → 403, participant → allowed',
			'cell_gated_create authorizer parity (directory model) > the review state is set per `review_required` (post → pending, react → admitted), visibility as asked',
			'cell proposals (parity) > an edit needing review stages; a second amends; the live cell is untouched',
			"cell proposals (parity) > the root owner's and an admin's edits are direct and move the revision",
			'cell proposals (parity) > who sees a proposal: author and root owner list it; strangers are masked; review is the root owner’s',
			'cell proposals (parity) > admit replays every op and moves the revision once; stale revisions are refused',
			'cell proposals (parity) > an admit after the cell moved → 409 cell_proposal_base_stale; a reject still decides',
			'cell proposals (parity) > an op failing on replay rolls the review back → 409 cell_proposal_conflict, still open',
			'cell proposals (parity) > reject with a reason: the author reads it, not who decided; withdraw ends an open one',
			'cell proposals (parity) > an editor who loses its grant: the admit refuses 409 cell_proposal_author_forbidden; a reject still decides',
			'cell proposals (parity) > a verdict returns no cell its caller cannot read and names no reviewer: a reject on a narrowed post carries no cell; the owner sees no reviewer',
			'cell_review verb parity (root-authority-gated) > a root manager (admin) admits a pending post → admitted, visibility kept',
			'cell_review verb parity (root-authority-gated) > the author (non-manager) cannot review their own pending post → 403',
			'cell_review verb parity (root-authority-gated) > a non-viewer is 404-masked from reviewing a pending post',
			'cell_review verb parity (root-authority-gated) > a root manager rejects a pending post → rejected, stays private',
			'cell_review verb parity (root-authority-gated) > reviewing a cell with no governing root → 400 cell_not_a_contribution, after the view check',
			'cell_review verb parity (root-authority-gated) > a root owner shown a private admitted contribution cannot publish it → 400 cell_not_pending',
			'cell_review verb parity (root-authority-gated) > admission needs a pending post, rejection a pending or admitted one → else 400 cell_not_pending',
			'review gates reads (parity) > a pending post its author flips public stays hidden past the author and admins',
			'review gates reads (parity) > pending → rejected → public stays hidden past the author',
			'review gates reads (parity) > admitted → rejected stays hidden, and a grant made while admitted stops admitting',
			'review gates reads (parity) > review leaves visibility alone: an admitted-then-rejected public post is still public, and hidden',
			'review gates reads (parity) > an editor grant made while admitted admits no write once rejected; the author keeps the owner arm',
			'review gates reads (parity) > a pending post in a public collection is omitted from anon cell_item_list',
			'review gates reads (parity) > every relation list hides a pending end, and a rejected one from its grant holder',
			"review gates reads (parity) > a pending post's fact is 404 to anon, even flipped public; live once admitted",
			'the steward arm: a root owner reviews (parity) > a non-admin root owner reads the pending queue and the post, and reviews it',
			'the steward arm: a root owner reviews (parity) > the steward arm stops at the reviewer surfaces: clone and create-under are 404',
			'the steward arm: a root owner reviews (parity) > the steward arm keys on the governing root, not the parent: a rejected comment under an admitted post',
			"the steward arm: a root owner reviews (parity) > the root owner fetches a pending post's fact; anon 404",
			'cell_grant_create refuses an unadmitted contribution (parity) > a grant on a pending post → 403 cell_grant_unadmitted; non-manager 404; lands after admission',
			'cell_review binds to a revision, and records its decisions (parity) > a gated create keeps its requested visibility; the pending marker alone hides it',
			'cell_review binds to a revision, and records its decisions (parity) > an edit landing before the decision → 409 cell_review_stale, for admit and reject',
			"cell_review binds to a revision, and records its decisions (parity) > cell_review_list: the reviewer sees who decided, the author doesn't; reasons trimmed",
			'cell_review binds to a revision, and records its decisions (parity) > a non-admin root owner takes down an admitted post its author narrowed to private',
			'cell_gated_create authorizer parity (directory model) > a contribution under a hidden (private) space is 404-masked (not 403)',
			'cell_gated_create authorizer parity (directory model) > a deep contribution (comment under a post) resolves policy from the governing root, not the parent',
			'cell_gated_create authorizer parity (directory model) > a contribution under a soft-deleted root is 404 cell_not_found (the missing-parent shape)',
			'cell_gated_create authorizer parity (directory model) > cell root policy parity > a root takes a policy at create and through cell_policy_set, audited old and new',
			'cell_gated_create authorizer parity (directory model) > cell root policy parity > a policy is root-only and must pass the authorizer',
			"cell_gated_create authorizer parity (directory model) > cell root policy parity > an editor-grant holder can't change a root's policy, through the verb or through data",
			'cell_grant role-shaped parity > role grant admits a holder of the role and excludes a non-holder',
			"cell_grant role-shaped parity > cell_list shared_with:'me' admits through the role branch of the grant predicate",
			'cell_grant role-shaped parity > role-shaped grant for an unregistered role is rejected at create',
			'cell_grant role-shaped parity > editor-level role grant admits content edit',
			"cell_grant_steward revoke parity > the scope's steward revokes, audited steward: true",
			"cell_grant_steward revoke parity > another scope's steward gets the 404 mask",
			'cell_grant_steward revoke parity > a scopeless role grant never reaches the hook',
			'cell_clone runs the creation authorizer (parity) > a non-admin clone of a viewable `space` root → 403, admin clone succeeds',
			'cell relations parity > grant lifecycle: editor grant enables edit; grant_list is manage-tier; revoke drops it',
			'cell relations parity > a grant naming the owner is refused cell_grant_principal_is_owner, whatever the id case',
			"cell relations parity > cell_list shared_with: 'me' lists grant-admitted cells, excludes owned, enriches cell_grants",
			'cell relations parity > null-auth cell_list shared_with → cell_list_shared_with_requires_auth',
			"cell relations parity > cell_list shared_with other than 'me' → invalid_params",
			'cell relations parity > editor-grant holder cannot flip visibility → cell_visibility_manage_only',
			'cell relations parity > field set → forward + reverse list → idempotent delete',
			'cell relations parity > relation lists default to a capped page and honor limit, forward and reverse',
			'cell relations parity > a relation page is visible edges: hidden ends never crowd out a visible one',
			'cell relations parity > relation-list limit: out-of-range and mistyped values refused alike, forward and reverse',
			'cell relations parity > reverse relation lists read oldest edge first, so a page of one is the oldest',
			'cell relations parity > item insert → ordered forward + reverse list → move → idempotent delete',
			'cell relations parity > a taken item position → invalid_params cell_item_position_taken, on insert and on move',
			'cell relations parity > clone: shallow shares edges; deep clones children',
			'cell relations parity > audit_list is manage-tier: owner reads the timeline; viewer-grant gets 404',
			'cell relations parity > relation reads filter non-viewable targets (D8): anon sees only public children',
			'cell relations parity > relation reads filter non-viewable targets (D8): viewer-grant sees only independently-viewable children',
			'cell relations parity > clone D8: shallow drops edges to non-viewable children (no count leak)',
			'cell relations parity > clone D8: deep silently skips non-viewable children (no count leak)',
			'cell relations parity > cell mutation audit metadata omits a null kind and path',
			'cell relations parity > a grant to a missing or deleted actor is refused 404 actor not found, after the manage mask',
			'cell relations parity > audit_list pages by seq_before; out-of-range paging is invalid_params before the gate',
			'cell relations parity > item move reaches listed slots only: a hidden-child slot answers as an empty slot'
		]),
		...declare_skips(NO_FACT_STORE, [
			'cell ref admission parity (possession-gated refs) > create admits a new ref only for a holder; refusals are identical for stored and unstored hashes',
			'cell ref admission parity (possession-gated refs) > update keeps existing refs and refuses new unheld ones',
			'cell ref admission parity (possession-gated refs) > clone carries source refs per row without holding them',
			'cell ref admission parity (possession-gated refs) > a global admin is not gated on refs',
			'cell ref admission parity (possession-gated refs) > a revoked grantee cannot re-reference a fact it read',
			'cell ref admission parity (possession-gated refs) > a ref is a whole exact hash string — prose, markup, malformed, and uppercase are not refs',
			'cell ref admission parity (possession-gated refs) > ref admission answers after the 404 masks',
			'cell ref admission parity (possession-gated refs) > clone ref admission answers after the 404 mask',
			'fact serving parity (cell-scoped per-reference reads) > cell-scoped admit: anon reads a fact through a public referencing cell',
			'fact serving parity (cell-scoped per-reference reads) > cross-owner dedup does not leak: A’s private reference stays 404 while B publishes the same bytes',
			'fact serving parity (cell-scoped per-reference reads) > unviewable private cell: a referenced and an unreferenced hash answer alike',
			'fact serving parity (cell-scoped per-reference reads) > 404-mask: missing cell, missing edge, and edge-without-bytes all 404 alike',
			"fact serving parity (cell-scoped per-reference reads) > an external_url naming another fact's file is a masked 404 on the cell route",
			'fact serving parity (cell-scoped per-reference reads) > an external fact whose disk file is missing is a masked 404',
			"fact serving parity (cell-scoped per-reference reads) > an external_url naming another fact's file is a masked 404 on the bare-hash route",
			'fact serving parity (cell-scoped per-reference reads) > bare-hash route is admin-only',
			'fact serving parity (cell-scoped per-reference reads) > narrowed api token is treated as anonymous on the cell-scoped route',
			'fact serving parity (cell-scoped per-reference reads) > multi-actor caller is treated as anonymous (public-only) on the cell-scoped route',
			'query-shape parity (duplicate keys, unknown keys, phase order) > bare-hash facts: unknown query key → 400 invalid_query_params, even anonymous',
			'query-shape parity (duplicate keys, unknown keys, phase order) > bare-hash facts: duplicated acting takes the first occurrence; malformed acting → 400',
			'request target conformance on the wire > every request row requiring fact_serving_admin_hash answers as the table says',
			'request target conformance on the wire > every request row requiring fact_serving answers as the table says',
			'token scope non-RPC surface parity > a narrowed token is refused the bare-hash fact read (surface:fact_bare)',
			'token scope non-RPC surface parity > a full token is not refused by the scope gate on the same route',
			'token scope non-RPC surface parity > scope outranks role — a narrowed token lacking the role hears about its scope'
		]),
		...declare_skips(CONFERRAL_IS_ADMIN, [
			'role_grant_offer WS notifications (cross-process) > a scoped revoke delivers its scope_kind and scope_id to the revokee WS',
			'role-gated participation conferral (success paths) > admin assigns a scoped admin grant that round-trips scope_kind',
			"role-gated participation conferral (success paths) > a scope's delete revokes its admin grants and supersedes its offers (scope_destroyed)",
			'cross-process sse > a revoke of a global grant of another role leaves the stream open'
		]),
		...declare_skips(NO_ROOMS, [
			'rooms over the socket (cross-process) > members join, relay, set state, and leave, in seq order',
			'rooms over the socket (cross-process) > a watch sees the members without a seat',
			'rooms over the socket (cross-process) > refusals answer their codes and reasons',
			'rooms over the socket (cross-process) > a room past its cap is full, and the admin rule reads the grant',
			'rooms over the socket (cross-process) > a connection watches at most its maximum of rooms',
			'rooms over the socket (cross-process) > over HTTP the room verbs answer method_not_found',
			'rooms over the socket (cross-process) > one seat per actor: the newest admitted join moves the other',
			"rooms over the socket (cross-process) > a closed socket's seats leave as disconnected",
			'rooms over the socket (cross-process) > an eviction ends seats and watches alike',
			'rooms over the socket (cross-process) > the room limiter charges escaped bytes per connection; a watch and a leave still answer past it'
		]),
		...declare_skips(NO_ROLE_GATED_WS, [
			'role-gated websocket (cross-process) > revoking a global grant of a gating role closes the gated socket with WS_CLOSE_PERMISSION_REVOKED',
			'role-gated websocket (cross-process) > a scoped revoke of a gating role closes nothing'
		])
	}
});
