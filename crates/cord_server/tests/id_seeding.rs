//! The spine's seeded-foreign runner over the action specs `cordd` mounts
//! (`cord_server_action_specs`), on the pool census's backend: each masked id
//! field of a cord verb answers another cord's row as it answers a nil id,
//! and the owner's own cord otherwise. Twin of
//! `src/test/cross_backend/cord_id_seeders.ts`.
//!
//! One world per call, a cord owned by an invited non-admin: an instance admin
//! creates it, brings the owner in through a link and makes them `cord_owner`,
//! then adds a member, a banned former member, a line, a chat space with a
//! message of the owner's, a forum space with a thread of the owner's, an
//! unredeemed link, a file the owner holds, and a message and a forum reply
//! of the member's waiting for approval, whose author calls the author's hold
//! verbs. The admin stays in the cord, which is no reach of the owner's: an
//! instance admin has no implicit cord access, and the runner calls as the
//! owner.

#![expect(
    clippy::panic,
    reason = "test helpers outside `#[test]` fns panic on a failed seeding step"
)]

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use cord_server::cord_kinds::CordKinds;
use cord_server::cord_sets::CordSets;
use cord_server::cord_space_queries::CordKindMounts;
use cord_server::roles::{CORD_OWNER, CORD_STEWARD};
use cord_server::router::{cord_backend_spec, cord_server_action_specs};
use fuz_testing::{
    IdSeededWorld, IdSeeder, IdSeedingAccount, IdSeedingContext, IdSeedingOptions, TestEngine,
    TestingDbOptions,
};
use serde_json::{Value, json};

type World<'c> = Pin<Box<dyn Future<Output = IdSeededWorld> + Send + 'c>>;

fn text(value: &Value, pointer: &str) -> String {
    value
        .pointer(pointer)
        .and_then(Value::as_str)
        .unwrap_or_else(|| panic!("id seeding: no {pointer} in {value}"))
        .to_owned()
}

/// Bring `account` into `cord_id` through a fresh link `minter` mints.
async fn join(
    ctx: &IdSeedingContext<'_>,
    minter: &IdSeedingAccount,
    cord_id: &str,
    account: &IdSeedingAccount,
) {
    let minted = ctx
        .call(minter, "cord_invite_create", json!({"cord_id": cord_id}))
        .await;
    ctx.call(
        account,
        "cord_invite_accept",
        json!({"token": text(&minted, "/token")}),
    )
    .await;
}

/// A cord owned by a fresh non-admin, with a member, a banned former member,
/// a line, a chat space with a message of the owner's and one of the
/// member's waiting for approval, a forum space with a thread of the
/// owner's and a reply of the member's waiting, an unredeemed link, and a
/// file the owner holds; the owner calls.
fn cord_world<'c>(ctx: &'c IdSeedingContext<'c>) -> World<'c> {
    seeded_world(ctx, false)
}

/// [`cord_world`], the member calling: the author of the post that waits.
fn hold_author_world<'c>(ctx: &'c IdSeedingContext<'c>) -> World<'c> {
    seeded_world(ctx, true)
}

fn seeded_world<'c>(ctx: &'c IdSeedingContext<'c>, member_calls: bool) -> World<'c> {
    Box::pin(async move {
        let admin = ctx.account("seeded_admin", &[fuz_auth::ROLE_ADMIN]).await;
        let cord = ctx
            .call(&admin, "cord_create", json!({"name": "a seeded cord"}))
            .await;
        let cord_id = text(&cord, "/cord/id");
        let owner = ctx.account("seeded_owner", &[]).await;
        join(ctx, &admin, &cord_id, &owner).await;
        ctx.call(
            &admin,
            "cord_member_role_set",
            json!({"cord_id": cord_id, "actor_id": owner.actor_id, "role": CORD_OWNER}),
        )
        .await;
        let member = ctx.account("seeded_member", &[]).await;
        join(ctx, &admin, &cord_id, &member).await;
        let banned = ctx.account("seeded_banned", &[]).await;
        join(ctx, &admin, &cord_id, &banned).await;
        ctx.call(
            &admin,
            "cord_member_ban",
            json!({"cord_id": cord_id, "actor_id": banned.actor_id}),
        )
        .await;
        let space = ctx
            .call(
                &admin,
                "cord_space_create",
                json!({"cord_id": cord_id, "kind": "line", "name": "a seeded space"}),
            )
            .await;
        let chat = ctx
            .call(
                &admin,
                "cord_space_create",
                json!({"cord_id": cord_id, "kind": "chat", "name": "a seeded chat"}),
            )
            .await;
        let message = ctx
            .call(
                &owner,
                "cord_chat_message_create",
                json!({
                    "cord_id": cord_id,
                    "space_id": text(&chat, "/space/id"),
                    "body": "a seeded message",
                    "nonce": "a-seeded-message",
                }),
            )
            .await;
        // a new cord's posts wait, so the member's does
        let held = ctx
            .call(
                &member,
                "cord_chat_message_create",
                json!({
                    "cord_id": cord_id,
                    "space_id": text(&chat, "/space/id"),
                    "body": "a seeded held message",
                    "nonce": "a-seeded-held-message",
                }),
            )
            .await;
        let forum = ctx
            .call(
                &admin,
                "cord_space_create",
                json!({"cord_id": cord_id, "kind": "forum", "name": "a seeded forum"}),
            )
            .await;
        let thread = ctx
            .call(
                &owner,
                "cord_forum_thread_create",
                json!({
                    "cord_id": cord_id,
                    "space_id": text(&forum, "/space/id"),
                    "title": "a seeded thread",
                    "body": "a seeded post",
                    "nonce": "a-seeded-thread",
                }),
            )
            .await;
        // and so does the member's reply to it, which is about the post it answers
        let held_reply = ctx
            .call(
                &member,
                "cord_forum_post_create",
                json!({
                    "cord_id": cord_id,
                    "space_id": text(&forum, "/space/id"),
                    "parent_id": text(&thread, "/post/id"),
                    "body": "a seeded held reply",
                    "nonce": "a-seeded-held-reply",
                }),
            )
            .await;
        let invite = ctx
            .call(&admin, "cord_invite_create", json!({"cord_id": cord_id}))
            .await;
        let file = ctx
            .put_held_fact(&owner)
            .await
            .unwrap_or_else(|| panic!("id seeding: cord migrates the fact tables"));
        IdSeededWorld {
            rows: [
                ("cord_id", cord_id),
                ("member_actor_id", member.actor_id.to_string()),
                ("banned_actor_id", banned.actor_id.to_string()),
                ("space_id", text(&space, "/space/id")),
                ("chat_space_id", text(&chat, "/space/id")),
                ("chat_message_id", text(&message, "/message/id")),
                ("forum_space_id", text(&forum, "/space/id")),
                ("forum_thread_id", text(&thread, "/thread/id")),
                ("forum_post_id", text(&thread, "/post/id")),
                ("invite_id", text(&invite, "/invite/id")),
                ("chat_attachment_hash", file),
                ("hold_id", text(&held, "/hold/id")),
                ("forum_hold_id", text(&held_reply, "/hold/id")),
            ]
            .into_iter()
            .collect(),
            owner: if member_calls { member } else { owner },
        }
    })
}

macro_rules! seed {
    ($params:expr) => {
        IdSeeder::new(cord_world, $params)
    };
    (author: $params:expr) => {
        IdSeeder::new(hold_author_world, $params)
    };
}

/// Cord's own masked methods, each over a cord world.
const CORD_ID_SEEDERS: &[(&str, IdSeeder)] = &[
    (
        "cord_get",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id")})]),
    ),
    (
        "cord_update",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id"), "name": "a renamed cord"})]),
    ),
    (
        "cord_leave",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id")})]),
    ),
    (
        "cord_invite_create",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id")})]),
    ),
    (
        "cord_invite_list",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id")})]),
    ),
    (
        "cord_invite_revoke",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id"), "invite_id": w.row("invite_id")})]),
    ),
    (
        "cord_member_list",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id")})]),
    ),
    (
        "cord_member_role_set",
        seed!(|w| vec![
            json!({"cord_id": w.row("cord_id"), "actor_id": w.row("member_actor_id"), "role": CORD_STEWARD})
        ]),
    ),
    (
        "cord_member_remove",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id"), "actor_id": w.row("member_actor_id")})]),
    ),
    (
        "cord_member_ban",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id"), "actor_id": w.row("member_actor_id")})]),
    ),
    (
        "cord_ban_list",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id")})]),
    ),
    (
        "cord_former_member_list",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id")})]),
    ),
    (
        "cord_ban_delete",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id"), "actor_id": w.row("banned_actor_id")})]),
    ),
    (
        "cord_space_list",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id")})]),
    ),
    (
        "cord_space_create",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "kind": "line",
            "name": "another space",
            "restricted": true,
            "actor_ids": [w.row("member_actor_id")],
        })]),
    ),
    (
        "cord_space_update",
        seed!(|w| vec![
            json!({"cord_id": w.row("cord_id"), "space_id": w.row("space_id"), "name": "a renamed space"})
        ]),
    ),
    (
        "cord_space_delete",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id"), "space_id": w.row("space_id")})]),
    ),
    (
        "cord_space_member_add",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("chat_space_id"),
            "actor_ids": [w.row("member_actor_id")],
        })]),
    ),
    (
        "cord_space_member_remove",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("chat_space_id"),
            "actor_ids": [w.row("member_actor_id")],
        })]),
    ),
    (
        "cord_space_member_list",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id"), "space_id": w.row("chat_space_id")})]),
    ),
    (
        "cord_chat_message_create",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("chat_space_id"),
            "body": "a seeded message",
            "nonce": "a-seeded-nonce",
            "attachments": [{
                "hash": w.row("chat_attachment_hash"),
                "name": "a seeded file.txt",
                "content_type": "text/plain",
            }],
        })]),
    ),
    (
        "cord_chat_message_list",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id"), "space_id": w.row("chat_space_id")})]),
    ),
    (
        "cord_chat_message_update",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("chat_space_id"),
            "message_id": w.row("chat_message_id"),
            "body": "an edited message",
        })]),
    ),
    (
        "cord_chat_message_delete",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("chat_space_id"),
            "message_id": w.row("chat_message_id"),
        })]),
    ),
    (
        "cord_chat_reaction_add",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("chat_space_id"),
            "message_id": w.row("chat_message_id"),
            "emoji": "\u{1F44D}",
        })]),
    ),
    (
        "cord_chat_reaction_remove",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("chat_space_id"),
            "message_id": w.row("chat_message_id"),
            "emoji": "\u{1F44D}",
        })]),
    ),
    (
        "cord_chat_read_set",
        seed!(|w| vec![
            json!({"cord_id": w.row("cord_id"), "space_id": w.row("chat_space_id"), "seq": 1})
        ]),
    ),
    (
        "cord_chat_unread_list",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id")})]),
    ),
    (
        "cord_forum_thread_create",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("forum_space_id"),
            "title": "another thread",
            "body": "another post",
            "nonce": "a-seeded-nonce",
        })]),
    ),
    (
        "cord_forum_thread_list",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("forum_space_id"),
            "order": "activity",
        })]),
    ),
    (
        "cord_forum_post_create",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("forum_space_id"),
            "parent_id": w.row("forum_post_id"),
            "body": "a seeded reply",
            "nonce": "a-seeded-nonce",
        })]),
    ),
    (
        "cord_forum_post_list",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("forum_space_id"),
            "thread_id": w.row("forum_thread_id"),
        })]),
    ),
    (
        "cord_forum_post_update",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("forum_space_id"),
            "post_id": w.row("forum_post_id"),
            "body": "an edited post",
        })]),
    ),
    (
        "cord_forum_post_delete",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("forum_space_id"),
            "post_id": w.row("forum_post_id"),
        })]),
    ),
    (
        "cord_forum_thread_update",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("forum_space_id"),
            "thread_id": w.row("forum_thread_id"),
            "pinned": true,
        })]),
    ),
    (
        "cord_forum_thread_change_list",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("forum_space_id"),
            "after_changed_seq": 0,
        })]),
    ),
    (
        "cord_forum_post_change_list",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("forum_space_id"),
            "thread_id": w.row("forum_thread_id"),
            "after_changed_seq": 0,
        })]),
    ),
    (
        "cord_forum_read_set",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("forum_space_id"),
            "thread_id": w.row("forum_thread_id"),
            "seqs": [1],
        })]),
    ),
    (
        "cord_forum_read_through",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("forum_space_id"),
            "seq": 1,
        })]),
    ),
    (
        "cord_forum_thread_read_through",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("forum_space_id"),
            "thread_id": w.row("forum_thread_id"),
            "seq": 1,
        })]),
    ),
    (
        "cord_forum_unread_list",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id")})]),
    ),
    (
        "cord_approval_set",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id"), "approval_required": false})]),
    ),
    (
        "cord_space_approval_set",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("chat_space_id"),
            "approval": "always",
        })]),
    ),
    (
        "cord_hold_list",
        seed!(|w| vec![json!({"cord_id": w.row("cord_id"), "space_id": w.row("chat_space_id")})]),
    ),
    (
        "cord_hold_approve",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("chat_space_id"),
            "hold_id": w.row("hold_id"),
            "revision": 0,
        })]),
    ),
    (
        "cord_hold_refuse",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("chat_space_id"),
            "hold_id": w.row("hold_id"),
            "revision": 0,
        })]),
    ),
    (
        "cord_hold_withdraw",
        seed!(author: |w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("chat_space_id"),
            "hold_id": w.row("hold_id"),
        })]),
    ),
    (
        "cord_hold_update",
        seed!(author: |w| vec![json!({
            "cord_id": w.row("cord_id"),
            "space_id": w.row("chat_space_id"),
            "hold_id": w.row("hold_id"),
            "body": "an edited held message",
        })]),
    ),
    (
        "cord_hold_context_list",
        seed!(|w| vec![json!({
            "cord_id": w.row("cord_id"),
            "hold_ids": [w.row("forum_hold_id")],
        })]),
    ),
    (
        "cord_presence_set",
        seed!(|w| vec![json!({"cords": [{"cord_id": w.row("cord_id"), "visible": true}]})]),
    ),
];

#[tokio::test]
async fn cord_passes_id_seeding() {
    let spec = cord_backend_spec(&CordKindMounts::ALL.schemas()).expect("the spec builds");
    let db = TestingDbOptions {
        suite: "cord_id_seeding",
        migrations: spec.migration_namespaces,
        setup_sql: None,
        engine: TestEngine::Any,
    }
    .open()
    .await;
    let backend = fuz_testing::census_app_backend(&spec, &db);
    fuz_testing::assert_id_seeding(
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
        &IdSeedingOptions {
            seeders: CORD_ID_SEEDERS,
            ..IdSeedingOptions::default()
        },
    )
    .await;
}
