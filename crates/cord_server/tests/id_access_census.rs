//! The id-access census over the action specs `cordd` mounts
//! (`cord_server_action_specs`): every id field a spec takes declares how its
//! access is checked. The TS in-process census holds cord's declared surface
//! to the same rule, and the manifest parity test holds the two columns equal.

use std::sync::Arc;

use cord_server::cord_lines::CordLines;
use cord_server::router::cord_server_action_specs;
use fuz_auth::{AuditEmitter, ConnectionCloser, NoopConnectionCloser};
use fuz_realtime::ConnectionRegistry;
use fuz_testing::{assert_id_access_census, unreachable_pool};

#[test]
fn cord_passes_the_id_access_census() {
    let audit = Arc::new(AuditEmitter::new(unreachable_pool(), Arc::default()));
    let closer: Arc<dyn ConnectionCloser> = Arc::new(NoopConnectionCloser);
    let lines = CordLines::new(
        Arc::new(ConnectionRegistry::new()),
        fuz_actions::room::IceEnv::default(),
    );
    assert_id_access_census(
        &cord_server_action_specs(audit, closer, None, &lines).expect("the specs build"),
    );
}
