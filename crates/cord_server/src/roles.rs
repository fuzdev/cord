//! Cord's roles: the three cord-scoped membership roles and the
//! [`RoleRegistry`] that declares them to the spine.
//!
//! Membership in a cord is a spine `role_grant` whose `scope_kind` is
//! [`CORD_SCOPE_KIND`] and whose `scope_id` is the cord's cell id. An actor
//! holds at most one of these roles per cord; Cord's verbs enforce that.
//!
//! The roles are registered with no grant paths, so the spine's generic
//! conferral surfaces (the instance admin's "+role" UI, `role_grant_assign`,
//! and the role-grant offer flow) refuse them. Only Cord's own verbs confer them,
//! through the spine's role-grant creation query.

use std::sync::{Arc, LazyLock};

use fuz_auth::{AdminOfferAuthorize, RoleRegistry, RoleSpec, ScopeKindRegistry, ScopeKindSpec};
use fuz_cell::CellScopeExists;

use crate::cord_queries::CORD_CELL_KIND;

/// The cord's owner: every power over the cord, including handing it on.
pub const CORD_OWNER: &str = "cord_owner";

/// A cord steward: manages the cord and its members, under the owner.
pub const CORD_STEWARD: &str = "cord_steward";

/// A cord member: sees and takes part in the cord.
pub const CORD_MEMBER: &str = "cord_member";

/// Every cord-scoped role, highest authority first.
pub const CORD_ROLES: [&str; 3] = [CORD_OWNER, CORD_STEWARD, CORD_MEMBER];

/// The `role_grant.scope_kind` of every cord-scoped grant. The spine's
/// `role_grant_scope_kind_paired` check requires a kind beside every
/// `scope_id`.
pub const CORD_SCOPE_KIND: &str = "cord";

/// Cord's role registry: the spine builtins plus the three cord roles.
///
/// None of the cord roles is conferrable through a spine grant path; each
/// applies at the [`CORD_SCOPE_KIND`] kind, whose scopes are live cord cells
/// ([`CellScopeExists`] over [`CORD_CELL_KIND`]).
///
/// # Panics
///
/// Never in practice: the cord role and kind names are statically valid and
/// distinct from the builtins, so [`RoleRegistry::with_scope_kinds`] can't
/// fail here.
#[must_use]
pub fn cord_role_registry() -> &'static Arc<RoleRegistry> {
    &CORD_ROLE_REGISTRY
}

/// The one registry instance, built on first use: the router's spec set and
/// the member verbs' grant revokes ([`crate::cord_member_queries::cord_offer_check`])
/// share it.
#[expect(
    clippy::expect_used,
    reason = "the cord role and kind names are statically valid and builtin-distinct"
)]
static CORD_ROLE_REGISTRY: LazyLock<Arc<RoleRegistry>> = LazyLock::new(|| {
    let scope_kinds = ScopeKindRegistry::new(vec![ScopeKindSpec::new(
        CORD_SCOPE_KIND,
        CellScopeExists::new(CORD_CELL_KIND),
    )])
    .expect("the cord scope kind name is statically valid");
    Arc::new(
        RoleRegistry::with_scope_kinds(
            CORD_ROLES
                .iter()
                .map(|role| {
                    RoleSpec::new(*role, Vec::new()).applicable_scope_kinds([CORD_SCOPE_KIND])
                })
                .collect(),
            scope_kinds,
        )
        .expect("the cord role names are statically valid and builtin-distinct"),
    )
});

/// The offer policy Cord mounts: the spine's admin-only check.
///
/// A global admin offers; the spine refuses a scoped builtin role before it
/// runs. The router's spec set and
/// [`crate::cord_member_queries::cord_offer_check`] share it.
pub const CORD_OFFER_AUTHORIZE: AdminOfferAuthorize = AdminOfferAuthorize;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_knows_the_cord_roles_but_grants_none_of_them() {
        let registry = cord_role_registry();
        let names = registry.role_names();
        for role in CORD_ROLES {
            assert!(names.iter().any(|n| n == role), "{role} is registered");
            assert!(
                !registry.is_admin_grantable(role),
                "{role} must not be admin-grantable"
            );
        }
        // the builtins keep their paths
        assert_eq!(registry.list_admin_grantable(), vec!["admin".to_owned()]);
        for role in CORD_ROLES {
            assert!(
                registry.scope_kind_applies(role, Some(CORD_SCOPE_KIND)),
                "{role}"
            );
        }
        assert!(!registry.scope_kind_applies("admin", Some(CORD_SCOPE_KIND)));
    }
}
