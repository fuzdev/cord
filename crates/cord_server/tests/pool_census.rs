//! The pool census over the action specs `cordd` mounts
//! (`cord_server_action_specs`), built over a backend whose pool holds one
//! client: each spec answers with the dispatcher holding that client and its
//! caller silent, so none waits on a second client of the pool it captured
//! before its first answer. The spine's specs take
//! `fuz_testing::SPINE_POOL_CENSUS_INPUTS`, cord's the `inputs` below.

use std::sync::Arc;

use cord_server::cord_kinds::CordKinds;
use cord_server::cord_sets::CordSets;
use cord_server::cord_space_queries::CordKindMounts;
use cord_server::router::{cord_backend_spec, cord_server_action_specs};
use fuz_testing::{PoolCensusOptions, TestEngine, TestingDbOptions};

/// Cord's own specs that wait on the pool's one client, `(method, reason)`.
/// Empty: every one answers.
const CORD_POOL_CENSUS_EXEMPTIONS: &[(&str, &str)] = &[];

/// A well-formed v4 UUID no row holds.
const ABSENT_ID: &str = "00000000-0000-4000-8000-000000000000";

/// The params that carry each cord verb past its input checks, the
/// presence verbs, and the room verbs that read cord's database. Ids name
/// nothing, so a verb answers from its lookup or its membership gate.
fn inputs() -> Vec<(&'static str, serde_json::Value)> {
    use serde_json::json;
    let id = ABSENT_ID;
    let token = "pool_census_token";
    vec![
        ("cord_create", json!({"name": "pool census"})),
        ("cord_get", json!({"cord_id": id})),
        ("cord_update", json!({"cord_id": id, "name": "pool census"})),
        ("cord_invite_create", json!({"cord_id": id})),
        ("cord_invite_list", json!({"cord_id": id})),
        (
            "cord_invite_revoke",
            json!({"cord_id": id, "invite_id": id}),
        ),
        ("cord_invite_preview", json!({"token": token})),
        (
            "cord_invite_redeem",
            json!({"token": token, "username": "pool_census"}),
        ),
        ("cord_invite_accept", json!({"token": token})),
        ("cord_member_list", json!({"cord_id": id})),
        (
            "cord_member_role_set",
            json!({"cord_id": id, "actor_id": id, "role": "cord_member"}),
        ),
        ("cord_member_remove", json!({"cord_id": id, "actor_id": id})),
        ("cord_leave", json!({"cord_id": id})),
        ("cord_member_ban", json!({"cord_id": id, "actor_id": id})),
        ("cord_ban_list", json!({"cord_id": id})),
        ("cord_former_member_list", json!({"cord_id": id})),
        ("cord_ban_delete", json!({"cord_id": id, "actor_id": id})),
        ("cord_space_list", json!({"cord_id": id})),
        (
            "cord_approval_set",
            json!({"cord_id": id, "approval_required": false}),
        ),
        (
            "cord_space_approval_set",
            json!({"cord_id": id, "space_id": id, "approval": "cord"}),
        ),
        ("cord_hold_list", json!({"cord_id": id})),
        (
            "cord_hold_context_list",
            json!({"cord_id": id, "hold_ids": [id]}),
        ),
        (
            "cord_hold_approve",
            json!({"cord_id": id, "space_id": id, "hold_id": id, "revision": 0}),
        ),
        (
            "cord_hold_refuse",
            json!({"cord_id": id, "space_id": id, "hold_id": id, "revision": 0}),
        ),
        (
            "cord_hold_withdraw",
            json!({"cord_id": id, "space_id": id, "hold_id": id}),
        ),
        (
            "cord_hold_update",
            json!({"cord_id": id, "space_id": id, "hold_id": id, "body": "pool census"}),
        ),
        (
            "cord_space_create",
            json!({"cord_id": id, "kind": "line", "name": "pool census"}),
        ),
        (
            "cord_space_update",
            json!({"cord_id": id, "space_id": id, "name": "pool census"}),
        ),
        ("cord_space_delete", json!({"cord_id": id, "space_id": id})),
        (
            "cord_space_member_add",
            json!({"cord_id": id, "space_id": id, "actor_ids": [id]}),
        ),
        (
            "cord_space_member_remove",
            json!({"cord_id": id, "space_id": id, "actor_ids": [id]}),
        ),
        (
            "cord_space_member_list",
            json!({"cord_id": id, "space_id": id}),
        ),
        (
            "cord_chat_message_create",
            json!({"cord_id": id, "space_id": id, "body": "pool census", "nonce": "pool_census"}),
        ),
        (
            "cord_chat_message_list",
            json!({"cord_id": id, "space_id": id}),
        ),
        (
            "cord_chat_message_update",
            json!({"cord_id": id, "space_id": id, "message_id": id, "body": "pool census"}),
        ),
        (
            "cord_chat_message_delete",
            json!({"cord_id": id, "space_id": id, "message_id": id}),
        ),
        (
            "cord_chat_reaction_add",
            json!({"cord_id": id, "space_id": id, "message_id": id, "emoji": "\u{1F44D}"}),
        ),
        (
            "cord_chat_reaction_remove",
            json!({"cord_id": id, "space_id": id, "message_id": id, "emoji": "\u{1F44D}"}),
        ),
        (
            "cord_chat_read_set",
            json!({"cord_id": id, "space_id": id, "seq": 1}),
        ),
        ("cord_chat_unread_list", json!({"cord_id": id})),
        (
            "cord_forum_thread_create",
            json!({"cord_id": id, "space_id": id, "title": "pool census", "body": "pool census", "nonce": "pool_census"}),
        ),
        (
            "cord_forum_thread_list",
            json!({"cord_id": id, "space_id": id, "order": "activity"}),
        ),
        (
            "cord_forum_post_create",
            json!({"cord_id": id, "space_id": id, "parent_id": id, "body": "pool census", "nonce": "pool_census"}),
        ),
        (
            "cord_forum_post_list",
            json!({"cord_id": id, "space_id": id, "thread_id": id}),
        ),
        (
            "cord_forum_post_update",
            json!({"cord_id": id, "space_id": id, "post_id": id, "body": "pool census", "title": "pool census"}),
        ),
        (
            "cord_forum_post_delete",
            json!({"cord_id": id, "space_id": id, "post_id": id}),
        ),
        (
            "cord_forum_thread_update",
            json!({"cord_id": id, "space_id": id, "thread_id": id, "pinned": true}),
        ),
        (
            "cord_forum_thread_change_list",
            json!({"cord_id": id, "space_id": id, "after_changed_seq": 0}),
        ),
        (
            "cord_forum_post_change_list",
            json!({"cord_id": id, "space_id": id, "thread_id": id, "after_changed_seq": 0}),
        ),
        (
            "cord_forum_read_set",
            json!({"cord_id": id, "space_id": id, "thread_id": id, "seqs": [1]}),
        ),
        (
            "cord_forum_read_through",
            json!({"cord_id": id, "space_id": id, "seq": 1}),
        ),
        (
            "cord_forum_thread_read_through",
            json!({"cord_id": id, "space_id": id, "thread_id": id, "seq": 1}),
        ),
        ("cord_forum_unread_list", json!({"cord_id": id})),
        // the presence verbs over the cords' sets, a cord's id, so cord's
        // authorizer reads the database on a watch and a hold
        ("presence_watch", json!({"set_ids": [id]})),
        ("presence_unwatch", json!({"set_ids": [id]})),
        ("presence_hold", json!({"set_ids": [id]})),
        ("presence_release", json!({"set_ids": [id]})),
        // the roster's setting
        ("cord_presence_get", json!({})),
        (
            "cord_presence_set",
            json!({"visible": true, "cords": [{"cord_id": id, "visible": true}]}),
        ),
        // a space id, so cord's line authorizer reads the database (the
        // spine's rows name a key it denies unread)
        ("room_join", json!({"room_id": id})),
        ("room_watch", json!({"room_id": id})),
    ]
}

#[tokio::test]
async fn cord_passes_the_pool_census() {
    let spec = cord_backend_spec(&CordKindMounts::ALL.schemas()).expect("the spec builds");
    let db = TestingDbOptions {
        suite: "cord_pool_census",
        migrations: spec.migration_namespaces,
        setup_sql: None,
        engine: TestEngine::Any,
    }
    .open()
    .await;
    let backend = fuz_testing::census_app_backend(&spec, &db);
    let inputs = inputs();
    fuz_testing::assert_pool_census(
        &backend,
        |backend| {
            let sets = CordSets::new(Arc::clone(&backend.realtime));
            let kinds = CordKinds::new(
                CordKindMounts::ALL,
                Arc::clone(&backend.realtime),
                fuz_actions::room::IceEnv::default(),
                &sets,
            );
            cord_server_action_specs(
                Arc::clone(&backend.audit_emitter),
                backend.connection_closer(),
                None,
                &kinds,
                &sets,
            )
            .expect("the specs build")
        },
        &PoolCensusOptions {
            exemptions: CORD_POOL_CENSUS_EXEMPTIONS,
            inputs: &inputs,
            unexercised: &[],
        },
    )
    .await;
}
