//! The rate census over the action specs `cordd` mounts
//! (`cord_server_action_specs`): every spec with side effects or callable
//! without an account carries a rate class or an exemption with its reason.
//! The cross-backend call runs the same census over `testing_cordd`'s live
//! manifest, with the same exemptions.

use fuz_testing::assert_rate_limit_census;

use crate::common::detached_specs;

/// Cord's own side-effecting or anonymously callable specs that carry no rate
/// class, `(method, reason)`. Empty: every one is classed.
const CORD_RATE_LIMIT_EXEMPTIONS: &[(&str, &str)] = &[];

#[test]
fn cord_passes_the_rate_census() {
    assert_rate_limit_census(&detached_specs(), CORD_RATE_LIMIT_EXEMPTIONS);
}
