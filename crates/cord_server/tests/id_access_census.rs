//! The id-access census over the action specs `cordd` mounts
//! (`cord_server_action_specs`): every id field a spec takes declares how its
//! access is checked. The TS in-process census holds cord's declared surface
//! to the same rule, and the manifest parity test holds the two columns equal.

use fuz_testing::assert_id_access_census;

use crate::common::detached_specs;

#[test]
fn cord_passes_the_id_access_census() {
    assert_id_access_census(&detached_specs());
}
