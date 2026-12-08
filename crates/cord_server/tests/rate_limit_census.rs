//! The rate census over the action specs `cordd` mounts
//! (`cord_server_action_specs`): every spec with side effects or callable
//! without an account carries a rate class or an exemption with its reason.
//! The cross-backend call runs the same census over `testing_cordd`'s live
//! manifest, with the same exemptions.

use std::sync::Arc;

use cord_server::cord_lines::CordLines;
use cord_server::router::cord_server_action_specs;
use fuz_auth::{AuditEmitter, ConnectionCloser, NoopConnectionCloser};
use fuz_realtime::ConnectionRegistry;
use fuz_testing::{assert_rate_limit_census, unreachable_pool};

/// Cord's own side-effecting or anonymously callable specs that carry no rate
/// class, `(method, reason)`. Empty: every one is classed.
const CORD_RATE_LIMIT_EXEMPTIONS: &[(&str, &str)] = &[];

#[test]
fn cord_passes_the_rate_census() {
    let audit = Arc::new(AuditEmitter::new(unreachable_pool(), Arc::default()));
    let closer: Arc<dyn ConnectionCloser> = Arc::new(NoopConnectionCloser);
    let lines = CordLines::new(
        Arc::new(ConnectionRegistry::new()),
        fuz_actions::room::IceEnv::default(),
    );
    assert_rate_limit_census(
        &cord_server_action_specs(audit, closer, None, &lines).expect("the specs build"),
        CORD_RATE_LIMIT_EXEMPTIONS,
    );
}
