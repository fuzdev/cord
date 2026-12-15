//! Every cord verb through the assembled router: `build_router`'s live
//! branch (migrations, the `compose_stack` groups, the credential gate, and
//! the spine's JSON-RPC dispatcher), driven with `POST /api/rpc`.
//!
//! The other suites call the query functions, and each action module's unit
//! tests call its params parser directly, so neither shows that a verb is
//! mounted with the auth spec it declares or that its handler reaches the
//! right parser. Here each verb is sent malformed params twice: anonymously,
//! refused `authentication_required` ahead of the params unless its spec
//! admits anyone, and as the instance admin who owns the cord, refused
//! `invalid_params` with the reason the field declares, or none, before the
//! handler answers anything of its own. A declared reason pins the verb's own
//! parser; a reasonless refusal shows only that some strict parser runs first,
//! so each family's admitted call also pins its result's keys. Each family
//! then answers a caller it admits and masks the cord from one outside it,
//! and the instance-admin and session-only gates refuse who they should.
//! The WebSocket-only verbs (the spine's presence verbs over the cords'
//! sets) answer as a method no server mounts, for anyone; the socket suites
//! drive them. Every refusal pins its HTTP status, its JSON-RPC code, and
//! its whole `data`.
//!
//! One test over one database (`common::DB`, bare: the boot migrates it,
//! every kind mounted).

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

mod common;

use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use common::{DB, create_cord, mint};
use cord_server::cord_actions::{ERROR_CORD_NAME_INVALID, ERROR_CORD_NOT_FOUND, cord_action_specs};
use cord_server::cord_chat_actions::{
    ERROR_CORD_CHAT_ATTACHMENT_INVALID, ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
    ERROR_CORD_CHAT_MESSAGE_NOT_FOUND,
};
use cord_server::cord_chat_queries::{CordChatMessageDraft, query_cord_chat_message_create};
use cord_server::cord_forum_actions::{
    ERROR_CORD_FORUM_POST_BODY_INVALID, ERROR_CORD_FORUM_POST_NOT_FOUND,
    ERROR_CORD_FORUM_THREAD_NOT_FOUND, ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
};
use cord_server::cord_forum_queries::{CordForumThreadDraft, query_cord_forum_thread_create};
use cord_server::cord_hold_actions::ERROR_CORD_HOLD_NOT_FOUND;
use cord_server::cord_space_actions::{ERROR_CORD_SPACE_NAME_INVALID, ERROR_CORD_SPACE_NOT_FOUND};
use cord_server::cord_space_counter_queries::{CordCountedKind, query_cord_space_counter_create};
use cord_server::cord_space_queries::{CordSpaceAudience, CordSpaceKind, query_cord_space_create};
use cord_server::cord_space_write::CordSpaceWriter;
use cord_server::invite::actions::{
    ERROR_CORD_INVITE_USERNAME_INVALID, ERROR_CORD_INVITE_USERNAME_UNAVAILABLE,
};
use cord_server::invite::redemption_queries::CORD_INVITE_REDEMPTION_HOLD_SECONDS;
use cord_server::invite::sweep::CORD_INVITE_REDEMPTION_EXPIRE_AUDIT_EVENT;
use cord_server::router::{BuiltRouter, CORD_SESSION_COOKIE_NAME, build_router};
use fuz_actions::server::SpineBackendOptions;
use fuz_auth::{ROLE_ADMIN, TokenScopeDocument};
use fuz_http::GatedRouter;
use fuz_testing::{
    TESTING_ALLOWED_ORIGIN, TestDir, TestingDbOptions, fresh_test_db, grant_role, in_tx,
    mint_api_token, mint_session_cookie, seed_account_actor, testing_keyring,
};
use serde_json::{Value, json};

/// Who sends a request.
#[derive(Clone, Copy, Debug)]
enum Caller {
    /// No credential.
    Anonymous,
    /// An instance admin who owns the cord, over a session cookie.
    Admin,
    /// The instance admin's account over an API token, with no `Origin`, as a bearer
    /// request must be.
    AdminToken,
    /// An account with no role anywhere, over a session cookie.
    Outsider,
}

/// Whom a verb's auth spec admits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Admits {
    /// An authenticated actor only.
    Actors,
    /// Anyone (`optional_identity` or `public`).
    Anyone,
}

/// What a request owes.
#[derive(Debug)]
enum Expect {
    /// `200` with a `result` holding exactly these keys, sorted, which tell
    /// the verb's own handler from another's.
    Ok(&'static [&'static str]),
    /// The HTTP status, the JSON-RPC code, and the whole `error.data`
    /// (`None` when there is none).
    Refused(StatusCode, i64, Option<Value>),
}

const UNAUTHENTICATED: i64 = -32001;
const FORBIDDEN: i64 = -32002;
const NOT_FOUND: i64 = -32003;
const INVALID_PARAMS: i64 = -32602;
const METHOD_NOT_FOUND: i64 = -32601;

fn invalid_params(reason: Option<&str>) -> Expect {
    let data = reason.map(|reason| json!({ "reason": reason }));
    Expect::Refused(StatusCode::BAD_REQUEST, INVALID_PARAMS, data)
}

/// The instance-admin role gate's refusal.
fn not_an_instance_admin() -> Expect {
    let data = json!({ "reason": "insufficient_permissions", "required_roles": [ROLE_ADMIN] });
    Expect::Refused(StatusCode::FORBIDDEN, FORBIDDEN, Some(data))
}

/// The credential gate's refusal of an API token on a session-only verb.
fn session_required() -> Expect {
    let data = json!({
        "reason": "credential_type_required",
        "required_credential_types": ["session"],
    });
    Expect::Refused(StatusCode::FORBIDDEN, FORBIDDEN, Some(data))
}

/// The IDOR mask: anyone outside the cord, as for a missing one.
fn cord_not_found() -> Expect {
    let data = json!({ "reason": ERROR_CORD_NOT_FOUND });
    Expect::Refused(StatusCode::NOT_FOUND, NOT_FOUND, Some(data))
}

/// The credentials the callers present.
struct Credentials {
    admin_cookie: String,
    admin_token: String,
    outsider_cookie: String,
}

/// POST one JSON-RPC request as `caller` and check it against `expect`,
/// returning a description of the mismatch, if any.
async fn check(
    router: &GatedRouter,
    credentials: &Credentials,
    (method, caller, params, expect): (&str, Caller, &Value, &Expect),
) -> Option<String> {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let builder = Request::builder()
        .method("POST")
        .uri("/api/rpc")
        .header("content-type", "application/json");
    let builder = match caller {
        Caller::Anonymous => builder.header("origin", TESTING_ALLOWED_ORIGIN),
        Caller::Admin => builder
            .header("origin", TESTING_ALLOWED_ORIGIN)
            .header("cookie", &credentials.admin_cookie),
        Caller::AdminToken => builder.header(
            "authorization",
            format!("Bearer {}", credentials.admin_token),
        ),
        Caller::Outsider => builder
            .header("origin", TESTING_ALLOWED_ORIGIN)
            .header("cookie", &credentials.outsider_cookie),
    };
    let req = builder
        .body(Body::from(body.to_string()))
        .expect("request builds");
    let res = router
        .clone()
        .send_for_testing(req, fuz_http::TEST_PEER)
        .await;
    let status = res.status();
    let body: Value = serde_json::from_slice(res.body()).expect("a JSON-RPC response");
    let held = body["id"] == 1
        && match expect {
            Expect::Ok(keys) => {
                let mut got: Vec<&str> =
                    body["result"].as_object().map_or_else(Vec::new, |result| {
                        result.keys().map(String::as_str).collect()
                    });
                got.sort_unstable();
                status == StatusCode::OK && got == *keys
            }
            Expect::Refused(want_status, code, data) => {
                status == *want_status
                    && body["error"]["code"] == *code
                    && body["error"].get("data") == data.as_ref()
            }
        };
    (!held).then(|| {
        format!("{method} as {caller:?} with {params}: expected {expect:?}, got {status} {body}")
    })
}

#[tokio::test]
async fn every_verb_answers_its_auth_spec_and_params_through_the_router() {
    let facts_dir = TestDir::new("cord_rpc_facts");
    // bare: the boot under test runs the chain
    let db = fresh_test_db(TestingDbOptions {
        migrations: &[],
        ..DB
    })
    .await;
    let url = db.url().to_owned();
    let env = fuz_http::BaseServerEnv::from_vars(&|k| match k {
        "DATABASE_URL" => Some(url.clone()),
        // the fixture key `testing_keyring` signs with
        "SECRET_FUZ_COOKIE_KEYS" => Some("k".repeat(fuz_auth::keyring::MIN_KEY_LENGTH)),
        "FUZ_ALLOWED_ORIGINS" => Some(TESTING_ALLOWED_ORIGIN.to_owned()),
        // no trusted proxies: the test peer is the client
        "FUZ_TRUSTED_PROXIES" => Some(",".to_owned()),
        _ => None,
    })
    .expect("the env reads");
    let options = SpineBackendOptions {
        // so no limiter, redeem's own included, answers in a gate's place
        rate_limiters: fuz_auth::RateLimiterMode::DisabledForTesting,
        ..SpineBackendOptions::production(
            Arc::new(fuz_testing::TestingArgon2idHasher::new()),
            fuz_auth::AuthCleanupSchedule::Off,
        )
    };
    let built = build_router(
        &env,
        cord_server::cord_space_queries::CordKindMounts::ALL,
        fuz_actions::room::IceEnv::default(),
        &cord_server::runtime::CordFactsDir::At(facts_dir.path().to_path_buf()),
        options,
        None,
        None,
    )
    .await
    .expect("the router builds");
    let BuiltRouter::Live { router, .. } = built else {
        panic!("a database URL builds the live router");
    };

    let (admin_account, admin) = seed_account_actor(&db, "admin").await;
    grant_role(&db, admin, ROLE_ADMIN).await;
    let (outsider_account, _) = seed_account_actor(&db, "outsider").await;
    let cord = create_cord(&db, "the cord", admin).await.id;
    let (token, _) = mint(&db, cord, admin, None, None, false).await;
    // a chat space, as `cord_space_create` makes one: its cell and its counter
    let chat = in_tx!(db, |tx| async {
        let space = query_cord_space_create(
            &tx,
            cord,
            admin,
            CordSpaceKind::Chat,
            "the table",
            &CordSpaceAudience::Everyone,
        )
        .await?;
        query_cord_space_counter_create(&tx, CordCountedKind::Chat, space.id).await?;
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(space.id)
    })
    .expect("a chat space");
    // a message of the admin's in it, which the edit and delete cases name
    let message = in_tx!(db, |tx| query_cord_chat_message_create(
        &tx,
        &CordChatMessageDraft {
            writer: CordSpaceWriter {
                cord_id: cord,
                space_id: chat,
                actor_id: admin,
                account_id: admin_account
            },
            body: "to be changed",
            nonce: "to-be-changed",
            attachments: &[],
        }
    ))
    .expect("a message")
    .written()
    .expect("an admin's message is written")
    .message
    .id
    .to_string();
    let chat = chat.to_string();
    // a forum space, as `cord_space_create` makes one, and a thread of the
    // admin's in it, which the reply and post-list cases name
    let forum = in_tx!(db, |tx| async {
        let space = query_cord_space_create(
            &tx,
            cord,
            admin,
            CordSpaceKind::Forum,
            "the board",
            &CordSpaceAudience::Everyone,
        )
        .await?;
        query_cord_space_counter_create(&tx, CordCountedKind::Forum, space.id).await?;
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(space.id)
    })
    .expect("a forum space");
    let thread = in_tx!(db, |tx| query_cord_forum_thread_create(
        &tx,
        &CordForumThreadDraft {
            writer: CordSpaceWriter {
                cord_id: cord,
                space_id: forum,
                actor_id: admin,
                account_id: admin_account
            },
            title: "the plan",
            body: "to be answered",
            nonce: "to-be-answered",
        }
    ))
    .expect("a thread")
    .written()
    .expect("an owner's thread is written");
    let (thread_id, post_id) = (thread.thread.id.to_string(), thread.post.id.to_string());
    let forum = forum.to_string();
    let keyring = testing_keyring();
    let cookie = |account| mint_session_cookie(&db, &keyring, account, CORD_SESSION_COOKIE_NAME);
    let credentials = Credentials {
        admin_cookie: cookie(admin_account).await,
        admin_token: mint_api_token(&db, admin_account, &TokenScopeDocument::full())
            .await
            .token,
        outsider_cookie: cookie(outsider_account).await,
    };

    let id = cord.to_string();
    let other = "11111111-1111-4111-8111-111111111111";
    let mut failures = Vec::new();

    // Each verb, malformed: anonymously, then as the instance admin who owns the cord.
    let verbs = [
        // cords (`cord_actions.rs`)
        (
            "cord_create",
            Admits::Actors,
            json!({ "name": "" }),
            Some(ERROR_CORD_NAME_INVALID),
        ),
        ("cord_list", Admits::Actors, json!({ "extra": 1 }), None),
        (
            "cord_get",
            Admits::Actors,
            json!({ "cord_id": "not-a-uuid" }),
            None,
        ),
        (
            "cord_update",
            Admits::Actors,
            json!({ "cord_id": id, "name": " " }),
            Some(ERROR_CORD_NAME_INVALID),
        ),
        (
            "cord_admin_list",
            Admits::Actors,
            json!({ "extra": 1 }),
            None,
        ),
        // members (`cord_member_actions.rs`)
        ("cord_member_list", Admits::Actors, json!({}), None),
        (
            "cord_member_role_set",
            Admits::Actors,
            json!({ "cord_id": id, "actor_id": other, "role": "king" }),
            None,
        ),
        (
            "cord_member_remove",
            Admits::Actors,
            json!({ "cord_id": id }),
            None,
        ),
        ("cord_leave", Admits::Actors, json!({ "cord_id": 7 }), None),
        (
            "cord_member_ban",
            Admits::Actors,
            json!({ "cord_id": id }),
            None,
        ),
        (
            "cord_ban_list",
            Admits::Actors,
            json!({ "cord_id": id, "extra": 1 }),
            None,
        ),
        (
            "cord_former_member_list",
            Admits::Actors,
            json!({ "cord_id": id, "extra": 1 }),
            None,
        ),
        (
            "cord_ban_delete",
            Admits::Actors,
            json!({ "cord_id": id, "actor_id": "not-a-uuid" }),
            None,
        ),
        // invite links (`invite/actions.rs`)
        (
            "cord_invite_create",
            Admits::Actors,
            json!({ "cord_id": id, "max_uses": 0 }),
            None,
        ),
        (
            "cord_invite_list",
            Admits::Actors,
            json!({ "cord_id": id, "extra": 1 }),
            None,
        ),
        (
            "cord_invite_revoke",
            Admits::Actors,
            json!({ "cord_id": id }),
            None,
        ),
        (
            "cord_invite_preview",
            Admits::Anyone,
            json!({ "token": "" }),
            None,
        ),
        (
            "cord_invite_redeem",
            Admits::Anyone,
            json!({ "token": token, "username": "1nope" }),
            Some(ERROR_CORD_INVITE_USERNAME_INVALID),
        ),
        (
            "cord_invite_accept",
            Admits::Actors,
            json!({ "token": "" }),
            None,
        ),
        // spaces (`cord_space_actions.rs`)
        (
            "cord_space_list",
            Admits::Actors,
            json!({ "cord_id": id, "extra": 1 }),
            None,
        ),
        (
            "cord_space_create",
            Admits::Actors,
            json!({ "cord_id": id, "kind": "line", "name": "" }),
            Some(ERROR_CORD_SPACE_NAME_INVALID),
        ),
        (
            "cord_space_update",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": other, "name": "" }),
            Some(ERROR_CORD_SPACE_NAME_INVALID),
        ),
        (
            "cord_space_delete",
            Admits::Actors,
            json!({ "cord_id": id }),
            None,
        ),
        (
            "cord_space_member_add",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "actor_ids": [] }),
            None,
        ),
        (
            "cord_space_member_remove",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat }),
            None,
        ),
        (
            "cord_space_member_list",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "extra": 1 }),
            None,
        ),
        // chat (`cord_chat_actions.rs`)
        (
            "cord_chat_message_create",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "body": 7 }),
            Some(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID),
        ),
        (
            "cord_chat_message_create",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "body": " ", "nonce": "n" }),
            Some(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID),
        ),
        (
            "cord_chat_message_create",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "body": "x", "nonce": "n", "attachments": [] }),
            Some(ERROR_CORD_CHAT_ATTACHMENT_INVALID),
        ),
        (
            "cord_chat_message_list",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "limit": 0 }),
            None,
        ),
        (
            "cord_chat_message_update",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "message_id": message, "body": "" }),
            Some(ERROR_CORD_CHAT_MESSAGE_BODY_INVALID),
        ),
        (
            "cord_chat_message_delete",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat }),
            None,
        ),
        (
            "cord_chat_reaction_add",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "message_id": message, "emoji": "+1" }),
            None,
        ),
        (
            "cord_chat_reaction_remove",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "message_id": message, "emoji": "\u{2764}" }),
            None,
        ),
        (
            "cord_chat_read_set",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "seq": -1 }),
            None,
        ),
        (
            "cord_chat_unread_list",
            Admits::Actors,
            json!({ "cord_id": "not-a-uuid" }),
            None,
        ),
        // the forum (`cord_forum_actions.rs`)
        (
            "cord_forum_thread_create",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum, "title": "", "body": "x", "nonce": "n" }),
            Some(ERROR_CORD_FORUM_THREAD_TITLE_INVALID),
        ),
        (
            "cord_forum_thread_create",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum, "title": "t", "body": " ", "nonce": "n" }),
            Some(ERROR_CORD_FORUM_POST_BODY_INVALID),
        ),
        (
            "cord_forum_thread_list",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum, "order": "top" }),
            None,
        ),
        (
            "cord_forum_post_create",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum, "parent_id": post_id, "body": 7 }),
            Some(ERROR_CORD_FORUM_POST_BODY_INVALID),
        ),
        (
            "cord_forum_post_list",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id, "limit": 0 }),
            None,
        ),
        (
            "cord_forum_post_update",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum, "post_id": post_id, "body": " " }),
            Some(ERROR_CORD_FORUM_POST_BODY_INVALID),
        ),
        (
            "cord_forum_post_update",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum, "post_id": post_id, "body": "b", "title": null }),
            Some(ERROR_CORD_FORUM_THREAD_TITLE_INVALID),
        ),
        (
            "cord_forum_post_delete",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum }),
            None,
        ),
        (
            "cord_forum_thread_update",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id }),
            None,
        ),
        (
            "cord_forum_thread_change_list",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum }),
            None,
        ),
        (
            "cord_forum_post_change_list",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id, "after_changed_seq": -1 }),
            None,
        ),
        (
            "cord_forum_read_set",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id, "seqs": [] }),
            None,
        ),
        (
            "cord_forum_read_through",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum }),
            None,
        ),
        // a thread named to the forum's verb is refused, never ignored
        (
            "cord_forum_read_through",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id, "seq": 1 }),
            None,
        ),
        (
            "cord_forum_thread_read_through",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": forum, "seq": 1 }),
            None,
        ),
        (
            "cord_forum_unread_list",
            Admits::Actors,
            json!({ "cord_id": "not-a-uuid" }),
            None,
        ),
        // approval's switches (`cord_approval_actions.rs`)
        (
            "cord_approval_set",
            Admits::Actors,
            json!({ "cord_id": id, "approval_required": "no" }),
            None,
        ),
        (
            "cord_space_approval_set",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "approval": "never" }),
            None,
        ),
        (
            "cord_setting_get",
            Admits::Actors,
            json!({ "extra": 1 }),
            None,
        ),
        (
            "cord_setting_update",
            Admits::Actors,
            json!({ "approval_required": null }),
            None,
        ),
        // what waits for approval (`cord_hold_actions.rs`)
        (
            "cord_hold_list",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": "not-a-uuid" }),
            None,
        ),
        (
            "cord_hold_approve",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "hold_id": other, "revision": -1 }),
            None,
        ),
        (
            "cord_hold_refuse",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat }),
            None,
        ),
        (
            "cord_hold_withdraw",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "hold_id": other, "body": "x" }),
            None,
        ),
        (
            "cord_hold_update",
            Admits::Actors,
            json!({ "cord_id": id, "space_id": chat, "hold_id": other, "body": 7 }),
            None,
        ),
        // the roster setting (`cord_presence_actions.rs`)
        (
            "cord_presence_get",
            Admits::Actors,
            json!({ "extra": 1 }),
            None,
        ),
        (
            "cord_presence_set",
            Admits::Actors,
            json!({ "cords": [{ "cord_id": id }] }),
            None,
        ),
    ];
    for (method, admits, params, reason) in &verbs {
        let refused = invalid_params(*reason);
        // the pre-authorization 401 comes ahead of the params
        let anonymous = match admits {
            Admits::Actors => Expect::Refused(
                StatusCode::UNAUTHORIZED,
                UNAUTHENTICATED,
                Some(json!({ "reason": "authentication_required" })),
            ),
            Admits::Anyone => invalid_params(*reason),
        };
        for (caller, expect) in [(Caller::Anonymous, &anonymous), (Caller::Admin, &refused)] {
            let case = (*method, caller, params, expect);
            failures.extend(check(&router, &credentials, case).await);
        }
    }
    // the spine's presence verbs over the cords' sets (`cord_sets.rs`),
    // WebSocket-only: over HTTP, the answer of a method no server mounts,
    // ahead of auth and params, for anyone
    let ws_only = [
        "presence_watch",
        "presence_unwatch",
        "presence_hold",
        "presence_release",
    ];
    for method in ws_only {
        let unmounted = Expect::Refused(StatusCode::NOT_FOUND, METHOD_NOT_FOUND, None);
        let params = json!({ "set_ids": [id] });
        for caller in [Caller::Anonymous, Caller::Admin, Caller::AdminToken] {
            failures
                .extend(check(&router, &credentials, (method, caller, &params, &unmounted)).await);
        }
    }
    // every mounted cord verb has its row, the kinds' own included
    let (kinds, rooms) = common::detached();
    let kind_specs = kinds.action_specs().expect("the kinds' verbs build");
    let cord_specs = cord_action_specs(&kinds, &rooms).into_iter().chain(
        kind_specs
            .into_iter()
            .filter(|spec| spec.method.starts_with("cord_")),
    );
    for spec in cord_specs {
        if spec.ws_only {
            if !ws_only.contains(&spec.method) {
                failures.push(format!("{} has no WebSocket-only row", spec.method));
            }
            continue;
        }
        let Some((_, admits, ..)) = verbs.iter().find(|(m, ..)| *m == spec.method) else {
            failures.push(format!("{} has no row", spec.method));
            continue;
        };
        let required = spec.auth.account_required();
        if required != (*admits == Admits::Actors) {
            failures.push(format!("{}: account_required is {required}", spec.method));
        }
    }

    // Each family: a caller it admits, one outside the cord, and the gates.
    let cases = [
        // cords
        (
            "cord_create",
            Caller::Admin,
            json!({ "name": "another cord" }),
            Expect::Ok(&["cord"]),
        ),
        // the instance-admin role gate, ahead of the params
        (
            "cord_create",
            Caller::Outsider,
            json!({ "name": "" }),
            not_an_instance_admin(),
        ),
        (
            "cord_admin_list",
            Caller::Admin,
            json!({}),
            Expect::Ok(&["cords"]),
        ),
        (
            "cord_admin_list",
            Caller::Outsider,
            json!({}),
            not_an_instance_admin(),
        ),
        (
            "cord_list",
            Caller::Outsider,
            json!({}),
            Expect::Ok(&["cords"]),
        ),
        (
            "cord_get",
            Caller::Admin,
            json!({ "cord_id": id }),
            Expect::Ok(&["cord"]),
        ),
        (
            "cord_get",
            Caller::Outsider,
            json!({ "cord_id": id }),
            cord_not_found(),
        ),
        // members
        (
            "cord_member_list",
            Caller::Admin,
            json!({ "cord_id": id }),
            Expect::Ok(&["members"]),
        ),
        // session only: they confer or strip roles, so the instance admin's own API
        // token is refused, ahead of the params
        (
            "cord_member_role_set",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_member_remove",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        // bans: managers, over a cookie session only, and masked outside
        (
            "cord_ban_list",
            Caller::Admin,
            json!({ "cord_id": id }),
            Expect::Ok(&["bans"]),
        ),
        (
            "cord_ban_list",
            Caller::Outsider,
            json!({ "cord_id": id }),
            cord_not_found(),
        ),
        (
            "cord_former_member_list",
            Caller::Admin,
            json!({ "cord_id": id }),
            Expect::Ok(&["former_members"]),
        ),
        (
            "cord_former_member_list",
            Caller::Outsider,
            json!({ "cord_id": id }),
            cord_not_found(),
        ),
        (
            "cord_member_ban",
            Caller::Outsider,
            json!({ "cord_id": id, "actor_id": other }),
            cord_not_found(),
        ),
        (
            "cord_ban_delete",
            Caller::Outsider,
            json!({ "cord_id": id, "actor_id": other }),
            cord_not_found(),
        ),
        (
            "cord_member_ban",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_ban_list",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_former_member_list",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_ban_delete",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_member_list",
            Caller::Outsider,
            json!({ "cord_id": id }),
            cord_not_found(),
        ),
        // invite links
        (
            "cord_invite_create",
            Caller::Admin,
            json!({ "cord_id": id }),
            Expect::Ok(&["invite", "token"]),
        ),
        (
            "cord_invite_create",
            Caller::Outsider,
            json!({ "cord_id": id }),
            cord_not_found(),
        ),
        (
            "cord_invite_preview",
            Caller::Anonymous,
            json!({ "token": token }),
            Expect::Ok(&[
                "admits_newcomers",
                "cord",
                "newcomers_open",
                "role",
                "status",
            ]),
        ),
        // session only: the instance admin's own API token is refused, ahead of the params
        (
            "cord_invite_create",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_invite_accept",
            Caller::AdminToken,
            json!({ "token": "" }),
            session_required(),
        ),
        // spaces
        (
            "cord_space_create",
            Caller::Admin,
            json!({ "cord_id": id, "kind": "line", "name": "the den" }),
            Expect::Ok(&["space"]),
        ),
        (
            "cord_space_list",
            Caller::AdminToken,
            json!({ "cord_id": id }),
            Expect::Ok(&["spaces"]),
        ),
        (
            "cord_space_list",
            Caller::Outsider,
            json!({ "cord_id": id }),
            cord_not_found(),
        ),
        (
            "cord_space_member_list",
            Caller::AdminToken,
            json!({ "cord_id": id, "space_id": chat }),
            Expect::Ok(&["actor_ids", "restricted"]),
        ),
        (
            "cord_space_member_list",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": chat }),
            cord_not_found(),
        ),
        (
            "cord_space_member_add",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": chat, "actor_ids": [admin] }),
            Expect::Ok(&["actor_ids", "restricted"]),
        ),
        (
            "cord_space_member_remove",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": chat, "actor_ids": [admin] }),
            cord_not_found(),
        ),
        // session only: every write to a cord's spaces, and the cord's
        // rename, so the instance admin's own API token is refused, ahead of
        // the params
        (
            "cord_update",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_space_delete",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_space_create",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_space_update",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_space_member_add",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_space_member_remove",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        // chat: members, writing over a cookie session only, and masked outside
        (
            "cord_chat_message_create",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": chat, "body": "hello", "nonce": "hello" }),
            Expect::Ok(&["message", "outcome"]),
        ),
        (
            "cord_chat_message_list",
            Caller::AdminToken,
            json!({ "cord_id": id, "space_id": chat }),
            Expect::Ok(&["has_more", "messages"]),
        ),
        (
            "cord_chat_message_create",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_chat_message_create",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": chat, "body": "hello", "nonce": "hello" }),
            cord_not_found(),
        ),
        (
            "cord_chat_message_list",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": chat }),
            cord_not_found(),
        ),
        // editing and deleting: the author, over a cookie session only, and
        // masked outside
        (
            "cord_chat_message_update",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": chat, "message_id": message, "body": "changed" }),
            Expect::Ok(&["message", "outcome"]),
        ),
        (
            "cord_chat_message_update",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_chat_message_delete",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_chat_message_update",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": chat, "message_id": message, "body": "changed" }),
            cord_not_found(),
        ),
        (
            "cord_chat_message_delete",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": chat, "message_id": message }),
            cord_not_found(),
        ),
        // reacting: any member, over a cookie session only, and masked
        // outside
        (
            "cord_chat_reaction_add",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": chat, "message_id": message, "emoji": "\u{1F44D}" }),
            Expect::Ok(&["message_id", "reaction_revision", "reactions", "seq"]),
        ),
        (
            "cord_chat_reaction_remove",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": chat, "message_id": message, "emoji": "\u{1F44D}" }),
            Expect::Ok(&["message_id", "reaction_revision", "reactions", "seq"]),
        ),
        (
            "cord_chat_reaction_add",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_chat_reaction_remove",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_chat_reaction_add",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": chat, "message_id": message, "emoji": "\u{1F44D}" }),
            cord_not_found(),
        ),
        (
            "cord_chat_reaction_remove",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": chat, "message_id": message, "emoji": "\u{1F44D}" }),
            cord_not_found(),
        ),
        (
            "cord_chat_reaction_add",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": chat, "message_id": other, "emoji": "\u{1F44D}" }),
            Expect::Refused(
                StatusCode::NOT_FOUND,
                NOT_FOUND,
                Some(json!({ "reason": ERROR_CORD_CHAT_MESSAGE_NOT_FOUND })),
            ),
        ),
        // a message the space doesn't hold
        (
            "cord_chat_message_delete",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": chat, "message_id": other }),
            Expect::Refused(
                StatusCode::NOT_FOUND,
                NOT_FOUND,
                Some(json!({ "reason": ERROR_CORD_CHAT_MESSAGE_NOT_FOUND })),
            ),
        ),
        (
            "cord_chat_message_delete",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": chat, "message_id": message }),
            Expect::Ok(&["message"]),
        ),
        // a member naming a space that isn't a chat space of the cord
        (
            "cord_chat_message_list",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": other }),
            Expect::Refused(
                StatusCode::NOT_FOUND,
                NOT_FOUND,
                Some(json!({ "reason": ERROR_CORD_SPACE_NOT_FOUND })),
            ),
        ),
        // read state: any credential, the caller's own, masked outside
        (
            "cord_chat_read_set",
            Caller::AdminToken,
            json!({ "cord_id": id, "space_id": chat, "seq": 1 }),
            Expect::Ok(&["read_seq"]),
        ),
        (
            "cord_chat_unread_list",
            Caller::AdminToken,
            json!({ "cord_id": id }),
            Expect::Ok(&["spaces"]),
        ),
        (
            "cord_chat_read_set",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": chat, "seq": 1 }),
            cord_not_found(),
        ),
        (
            "cord_chat_unread_list",
            Caller::Outsider,
            json!({ "cord_id": id }),
            cord_not_found(),
        ),
        (
            "cord_chat_read_set",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": other, "seq": 1 }),
            Expect::Refused(
                StatusCode::NOT_FOUND,
                NOT_FOUND,
                Some(json!({ "reason": ERROR_CORD_SPACE_NOT_FOUND })),
            ),
        ),
        // the forum: members, writing over a cookie session only, reading
        // over any credential, and masked outside
        (
            "cord_forum_thread_create",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": forum, "title": "another", "body": "b", "nonce": "another" }),
            Expect::Ok(&["outcome", "post", "thread"]),
        ),
        (
            "cord_forum_thread_list",
            Caller::AdminToken,
            json!({ "cord_id": id, "space_id": forum, "order": "activity" }),
            Expect::Ok(&["has_more", "last_change", "threads", "unread"]),
        ),
        (
            "cord_forum_post_create",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": forum, "parent_id": post_id, "body": "b", "nonce": "a-reply" }),
            Expect::Ok(&["outcome", "post"]),
        ),
        (
            "cord_forum_post_list",
            Caller::AdminToken,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id }),
            Expect::Ok(&["has_more", "last_change", "posts", "thread", "unread"]),
        ),
        (
            "cord_forum_thread_change_list",
            Caller::AdminToken,
            json!({ "cord_id": id, "space_id": forum, "after_changed_seq": 0 }),
            Expect::Ok(&["has_more", "last_change", "threads", "unread"]),
        ),
        (
            "cord_forum_post_change_list",
            Caller::AdminToken,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id, "after_changed_seq": 0 }),
            Expect::Ok(&["has_more", "last_change", "posts", "thread", "unread"]),
        ),
        (
            "cord_forum_post_update",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": forum, "post_id": post_id, "body": "b" }),
            Expect::Ok(&["outcome", "post", "thread"]),
        ),
        (
            "cord_forum_thread_update",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id, "pinned": true }),
            Expect::Ok(&["thread"]),
        ),
        (
            "cord_forum_post_delete",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": forum, "post_id": post_id }),
            Expect::Ok(&["post", "thread"]),
        ),
        (
            "cord_forum_post_update",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_forum_post_delete",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_forum_thread_update",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_forum_post_update",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": forum, "post_id": post_id, "body": "b" }),
            cord_not_found(),
        ),
        (
            "cord_forum_post_delete",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": forum, "post_id": post_id }),
            cord_not_found(),
        ),
        (
            "cord_forum_thread_update",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id, "pinned": true }),
            cord_not_found(),
        ),
        (
            "cord_forum_thread_change_list",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": forum, "after_changed_seq": 0 }),
            cord_not_found(),
        ),
        (
            "cord_forum_post_change_list",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id, "after_changed_seq": 0 }),
            cord_not_found(),
        ),
        // its read state: any credential, the caller's own, masked outside
        (
            "cord_forum_read_set",
            Caller::AdminToken,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id, "seqs": [1] }),
            Expect::Ok(&["ok"]),
        ),
        (
            "cord_forum_thread_read_through",
            Caller::AdminToken,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id, "seq": 1 }),
            Expect::Ok(&["read_seq"]),
        ),
        (
            "cord_forum_read_through",
            Caller::AdminToken,
            json!({ "cord_id": id, "space_id": forum, "seq": 1 }),
            Expect::Ok(&["read_seq"]),
        ),
        (
            "cord_forum_unread_list",
            Caller::AdminToken,
            json!({ "cord_id": id }),
            Expect::Ok(&["spaces"]),
        ),
        (
            "cord_forum_read_set",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id, "seqs": [1] }),
            cord_not_found(),
        ),
        (
            "cord_forum_thread_read_through",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id, "seq": 1 }),
            cord_not_found(),
        ),
        (
            "cord_forum_read_through",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": forum, "seq": 1 }),
            cord_not_found(),
        ),
        (
            "cord_forum_unread_list",
            Caller::Outsider,
            json!({ "cord_id": id }),
            cord_not_found(),
        ),
        (
            "cord_forum_thread_create",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_forum_post_create",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_forum_thread_create",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": forum, "title": "t", "body": "b", "nonce": "n" }),
            cord_not_found(),
        ),
        (
            "cord_forum_thread_list",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": forum, "order": "new" }),
            cord_not_found(),
        ),
        (
            "cord_forum_post_create",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": forum, "parent_id": post_id, "body": "b", "nonce": "n" }),
            cord_not_found(),
        ),
        (
            "cord_forum_post_list",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": forum, "thread_id": thread_id }),
            cord_not_found(),
        ),
        // a space that isn't a forum space of the cord, and a thread or post
        // the space doesn't hold
        (
            "cord_forum_thread_list",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": chat, "order": "new" }),
            Expect::Refused(
                StatusCode::NOT_FOUND,
                NOT_FOUND,
                Some(json!({ "reason": ERROR_CORD_SPACE_NOT_FOUND })),
            ),
        ),
        (
            "cord_forum_post_list",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": forum, "thread_id": other }),
            Expect::Refused(
                StatusCode::NOT_FOUND,
                NOT_FOUND,
                Some(json!({ "reason": ERROR_CORD_FORUM_THREAD_NOT_FOUND })),
            ),
        ),
        (
            "cord_forum_post_create",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": forum, "parent_id": other, "body": "b", "nonce": "orphan" }),
            Expect::Refused(
                StatusCode::NOT_FOUND,
                NOT_FOUND,
                Some(json!({ "reason": ERROR_CORD_FORUM_POST_NOT_FOUND })),
            ),
        ),
        // approval's switches: an owner's, or an instance admin's, over a
        // session only; masked outside the cord
        (
            "cord_approval_set",
            Caller::Admin,
            json!({ "cord_id": id, "approval_required": false }),
            Expect::Ok(&["cord"]),
        ),
        (
            "cord_space_approval_set",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": chat, "approval": "cord" }),
            Expect::Ok(&["space"]),
        ),
        (
            "cord_setting_get",
            Caller::Admin,
            json!({}),
            Expect::Ok(&["approval_required"]),
        ),
        (
            "cord_setting_update",
            Caller::Admin,
            json!({ "approval_required": false }),
            Expect::Ok(&["approval_required"]),
        ),
        (
            "cord_approval_set",
            Caller::Outsider,
            json!({ "cord_id": id, "approval_required": false }),
            cord_not_found(),
        ),
        (
            "cord_space_approval_set",
            Caller::Outsider,
            json!({ "cord_id": id, "space_id": chat, "approval": "always" }),
            cord_not_found(),
        ),
        (
            "cord_setting_get",
            Caller::Outsider,
            json!({}),
            not_an_instance_admin(),
        ),
        (
            "cord_setting_update",
            Caller::Outsider,
            json!({ "approval_required": true }),
            not_an_instance_admin(),
        ),
        (
            "cord_approval_set",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_space_approval_set",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_setting_get",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_setting_update",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_hold_list",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_hold_approve",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_hold_refuse",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_hold_withdraw",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_hold_update",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        // what waits: listed for a member, masked outside; a hold the space
        // doesn't hold is no hold
        (
            "cord_hold_list",
            Caller::Admin,
            json!({ "cord_id": id }),
            Expect::Ok(&["holds"]),
        ),
        (
            "cord_hold_list",
            Caller::Outsider,
            json!({ "cord_id": id }),
            cord_not_found(),
        ),
        (
            "cord_hold_refuse",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": chat, "hold_id": other }),
            Expect::Refused(
                StatusCode::NOT_FOUND,
                NOT_FOUND,
                Some(json!({ "reason": ERROR_CORD_HOLD_NOT_FOUND })),
            ),
        ),
        (
            "cord_hold_approve",
            Caller::Admin,
            json!({ "cord_id": id, "space_id": forum, "hold_id": other, "revision": 0 }),
            Expect::Refused(
                StatusCode::NOT_FOUND,
                NOT_FOUND,
                Some(json!({ "reason": ERROR_CORD_HOLD_NOT_FOUND })),
            ),
        ),
        // the roster setting: the get any credential, the set a session
        // only, since it shows the caller in their name; masked outside
        (
            "cord_presence_get",
            Caller::AdminToken,
            json!({}),
            Expect::Ok(&["cords", "visible"]),
        ),
        (
            "cord_presence_set",
            Caller::Admin,
            json!({ "visible": true, "cords": [{ "cord_id": id, "visible": false }] }),
            Expect::Ok(&["cords", "visible"]),
        ),
        (
            "cord_presence_set",
            Caller::AdminToken,
            json!({}),
            session_required(),
        ),
        (
            "cord_presence_set",
            Caller::Outsider,
            json!({ "cords": [{ "cord_id": id, "visible": true }] }),
            cord_not_found(),
        ),
    ];
    for (method, caller, params, expect) in &cases {
        let case = (*method, *caller, params, expect);
        failures.extend(check(&router, &credentials, case).await);
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));

    redeem_past_the_hold_audits_the_release(&router, &db, cord, admin).await;
    a_refused_redeem_rolls_its_release_back(&router, &db, cord, admin).await;
}

/// A redeem that releases a reservation past its hold and is then refused
/// rolls the release back with its transaction: the reservation's invite
/// stays, its use stays spent, and no expire event is written.
async fn a_refused_redeem_rolls_its_release_back(
    router: &GatedRouter,
    db: &fuz_db::Pool,
    cord: uuid::Uuid,
    admin: uuid::Uuid,
) {
    let (token, invite_id) = mint(db, cord, admin, Some(3600), Some(2), true).await;
    let redeem = |username: &'static str| {
        let token = token.clone();
        async move {
            let body = json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "cord_invite_redeem",
                "params": { "token": token, "username": username },
            });
            let req = Request::builder()
                .method("POST")
                .uri("/api/rpc")
                .header("content-type", "application/json")
                .header("origin", TESTING_ALLOWED_ORIGIN)
                .body(Body::from(body.to_string()))
                .expect("request builds");
            let res = router
                .clone()
                .send_for_testing(req, fuz_http::TEST_PEER)
                .await;
            serde_json::from_slice::<Value>(res.body()).expect("a JSON-RPC response")
        }
    };
    let held = redeem("rolled_back").await;
    assert_eq!(held["result"]["created"], json!(true), "{held}");
    let client = db.get().await.expect("pool.get");
    client
        .execute(
            "UPDATE cord_invite_redemption
             SET created_at = NOW() - $2::bigint * INTERVAL '1 second'
             WHERE cord_invite_id = $1",
            &[
                &invite_id,
                &(i64::from(CORD_INVITE_REDEMPTION_HOLD_SECONDS) + 1),
            ],
        )
        .await
        .expect("age the reservation past its hold");
    // an account has the name, so the redeem is refused after its release
    let refused = redeem("admin").await;
    assert_eq!(
        refused["error"]["data"]["reason"],
        json!(ERROR_CORD_INVITE_USERNAME_UNAVAILABLE),
        "{refused}"
    );
    let use_count: i32 = client
        .query_one(
            "SELECT use_count FROM cord_invite WHERE id = $1",
            &[&invite_id],
        )
        .await
        .expect("row")
        .get(0);
    assert_eq!(use_count, 1, "no refund survives the refusal");
    let still_reserved: i64 = client
        .query_one(
            "SELECT COUNT(*) FROM invite WHERE username = 'rolled_back' AND claimed_at IS NULL",
            &[],
        )
        .await
        .expect("count")
        .get(0);
    assert_eq!(still_reserved, 1, "the reservation's invite stays");
    let expired: i64 = client
        .query_one(
            "SELECT COUNT(*) FROM audit_log
             WHERE event_type = $1 AND metadata->>'invite_id' = $2",
            &[
                &CORD_INVITE_REDEMPTION_EXPIRE_AUDIT_EVENT,
                &invite_id.to_string(),
            ],
        )
        .await
        .expect("count")
        .get(0);
    assert_eq!(expired, 0, "no expire event for a rolled-back release");
}

/// A redeem through the router of a username whose reservation's hold has
/// run out: the redeem releases it, refunds its use, and reserves the name
/// afresh, audited as `cord_invite_redemption_expire` (anonymous: no actor,
/// the caller's IP, the uses refunded) beside the fresh `cord_invite_redeem`.
async fn redeem_past_the_hold_audits_the_release(
    router: &GatedRouter,
    db: &fuz_db::Pool,
    cord: uuid::Uuid,
    admin: uuid::Uuid,
) {
    let (token, invite_id) = mint(db, cord, admin, Some(3600), Some(1), true).await;
    let redeem = || async {
        let body = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "cord_invite_redeem",
            "params": { "token": token, "username": "lapsing" },
        });
        let req = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header("content-type", "application/json")
            .header("origin", TESTING_ALLOWED_ORIGIN)
            .body(Body::from(body.to_string()))
            .expect("request builds");
        let res = router
            .clone()
            .send_for_testing(req, fuz_http::TEST_PEER)
            .await;
        assert_eq!(res.status(), StatusCode::OK);
        let body: Value = serde_json::from_slice(res.body()).expect("a JSON-RPC response");
        body["result"]["created"].clone()
    };
    assert_eq!(redeem().await, json!(true));
    let client = db.get().await.expect("pool.get");
    client
        .execute(
            "UPDATE cord_invite_redemption
             SET created_at = NOW() - $2::bigint * INTERVAL '1 second'
             WHERE cord_invite_id = $1",
            &[
                &invite_id,
                &(i64::from(CORD_INVITE_REDEMPTION_HOLD_SECONDS) + 1),
            ],
        )
        .await
        .expect("age the reservation past its hold");
    // the link was used up by the lapsed reservation; the release frees it
    assert_eq!(redeem().await, json!(true));
    let events: Vec<(String, Option<uuid::Uuid>, Option<String>, Value)> = client
        .query(
            "SELECT event_type, actor_id, ip, metadata::text FROM audit_log
             WHERE metadata->>'invite_id' = $1
             ORDER BY seq",
            &[&invite_id.to_string()],
        )
        .await
        .expect("audit rows")
        .iter()
        .map(|row| {
            let metadata: String = row.get(3);
            (
                row.get(0),
                row.get(1),
                row.get(2),
                serde_json::from_str(&metadata).expect("metadata"),
            )
        })
        .collect();
    let kinds: Vec<&str> = events.iter().map(|e| e.0.as_str()).collect();
    assert_eq!(
        kinds,
        [
            "cord_invite_redeem",
            CORD_INVITE_REDEMPTION_EXPIRE_AUDIT_EVENT,
            "cord_invite_redeem",
        ],
        "{events:?}"
    );
    let (_, actor, ip, metadata) = &events[1];
    assert_eq!(*actor, None, "anonymous");
    assert!(ip.is_some(), "the caller's IP");
    assert_eq!(metadata["refunded"], json!(1));
    assert_eq!(
        metadata["released_signup_invite_ids"]
            .as_array()
            .map(Vec::len),
        Some(1)
    );
    let use_count: i32 = client
        .query_one(
            "SELECT use_count FROM cord_invite WHERE id = $1",
            &[&invite_id],
        )
        .await
        .expect("row")
        .get(0);
    assert_eq!(use_count, 1, "refunded, then spent afresh");
}
