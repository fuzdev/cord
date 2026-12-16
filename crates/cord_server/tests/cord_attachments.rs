//! Chat attachments through the assembled router: `build_router`'s live
//! branch over a database of its own, its facts under a directory of its own,
//! driven with `POST /api/attachments`, `POST /api/rpc`, and `GET
//! /api/attachments/…` (`cord_server::cord_chat_attachment_routes`,
//! `cord_server::cord_chat_attachment_queries`).
//!
//! The upload's gate (the content type, the query, the credential, the chat
//! gate, and the cap by header and by stream), possession on create (another
//! actor's file, a missing one), a create carrying files (a blank body, the
//! most a message carries, a nonce repeat), an edit's blank body, a delete's
//! tombstone, and the read's one masked refusal, its headers, and its `304`.
//! Then the fact store's orphan sweep against cord's references: told of
//! them, it keeps an attached file; not told, it fails on the `RESTRICT`
//! rather than delete one; and, on PostgreSQL, it skips a file a create in
//! flight holds. Last, cord's own sweep (`cord_server::cord_chat_attachment_sweep`):
//! a deleted message's file, an upload never sent, and a leftover row's file
//! erased past the grace, bytes and disk file both, and kept within it; an
//! attached file kept, with chat mounted or not; a database with no chat
//! table swept by the cells alone; and, on PostgreSQL, a file a create in
//! flight holds skipped. A held post's files wait with it: kept from the
//! sweep, read over the held-file path to its author and the cord's owner
//! alone, written on approval, and erased once refused.

#![expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

mod common;

use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use common::{DB, add_member, create_cord};
use cord_server::cord_attachments::CordAttachmentDraft;
use cord_server::cord_attachments::{CORD_ATTACHMENT_MAX, CORD_ATTACHMENT_SIZE_MAX};
use cord_server::cord_authz::CordRole;
use cord_server::cord_chat_attachment_routes::CORD_ATTACHMENT_UPLOAD_RATE_LIMIT;
use cord_server::cord_chat_attachment_sweep::{
    CORD_CHAT_ATTACHMENT_FACT_REFERENCE, CORD_CHAT_ATTACHMENT_SWEEP_GRACE, CordChatAttachmentSwept,
    cord_chat_attachment_sweep_pass,
};
use cord_server::cord_chat_queries::{CordChatMessageDraft, query_cord_chat_message_create};
use cord_server::cord_hold_queries::CORD_HOLD_REFUSED_KEEP_SECONDS;
use cord_server::cord_space_counter_queries::{CordCountedKind, query_cord_space_counter_create};
use cord_server::cord_space_queries::{
    CordKindMounts, CordSpaceAudience, CordSpaceKind, query_cord_space_create,
};
use cord_server::cord_space_write::CordSpaceWriter;
use cord_server::router::{BuiltRouter, CORD_SESSION_COOKIE_NAME, build_router};
use cord_server::runtime::CordFactsDir;
use futures::StreamExt as _;
use fuz_actions::server::SpineBackendOptions;
use fuz_auth::{ROLE_ADMIN, TokenScopeDocument};
use fuz_http::GatedRouter;
use fuz_testing::{
    TESTING_ALLOWED_ORIGIN, TestDb, TestDir, TestEngine, TestingDbOptions, fresh_test_db,
    grant_role, in_tx, mint_api_token, mint_session_cookie, narrowed_scope, seed_account_actor,
    testing_keyring,
};
use serde_json::{Value, json};
use uuid::Uuid;

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n not really a png";
const SVG: &[u8] = b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>";

/// How a request is authenticated.
#[derive(Clone, Copy, Debug)]
enum As<'a> {
    Anonymous,
    /// A session cookie, from the allowed origin.
    Cookie(&'a str),
    /// An API token, with no `Origin`.
    Token(&'a str),
}

/// A booted router over a fresh database, a cord with an open chat space
/// and a restricted one nobody is listed on, and its people.
struct World {
    db: TestDb,
    router: GatedRouter,
    cord: Uuid,
    /// An open chat space.
    table: Uuid,
    /// A restricted chat space nobody is listed on: its managers' alone.
    nook: Uuid,
    owner_cookie: String,
    member: Uuid,
    member_cookie: String,
    member_token: String,
    member_narrowed_token: String,
    /// An instance admin outside the cord.
    outsider_cookie: String,
    /// Another cord's owner, with a chat space of their own.
    other_cord: Uuid,
    other_table: Uuid,
    other_cookie: String,
    /// Where the fact store keeps the files past its embedded threshold; the
    /// last field, so it's removed once the router and the database are gone.
    facts_dir: TestDir,
}

/// A fresh directory for the facts.
fn facts_dir() -> TestDir {
    TestDir::new("cord_attachments_facts")
}

async fn chat_space(db: &TestDb, cord: Uuid, by: Uuid, audience: CordSpaceAudience) -> Uuid {
    in_tx!(db, |tx| async {
        let space =
            query_cord_space_create(&tx, cord, by, CordSpaceKind::Chat, "a space", &audience)
                .await?;
        query_cord_space_counter_create(&tx, CordCountedKind::Chat, space.id).await?;
        Ok::<_, Box<dyn std::error::Error + Send + Sync>>(space.id)
    })
    .expect("a chat space")
}

impl World {
    async fn new() -> Self {
        Self::over(TestEngine::Any).await
    }

    async fn over(engine: TestEngine) -> Self {
        Self::build(engine, fuz_auth::RateLimiterMode::DisabledForTesting).await
    }

    /// A world over `engine`, its limiters built through `rate_limiters`.
    async fn build(engine: TestEngine, rate_limiters: fuz_auth::RateLimiterMode) -> Self {
        // bare: the boot under test runs the chain
        let db = fresh_test_db(TestingDbOptions {
            migrations: &[],
            engine,
            ..DB
        })
        .await;
        let url = db.url().to_owned();
        let env = fuz_http::BaseServerEnv::from_vars(&|k| match k {
            "DATABASE_URL" => Some(url.clone()),
            "SECRET_FUZ_COOKIE_KEYS" => Some("k".repeat(fuz_auth::keyring::MIN_KEY_LENGTH)),
            "FUZ_ALLOWED_ORIGINS" => Some(TESTING_ALLOWED_ORIGIN.to_owned()),
            "FUZ_TRUSTED_PROXIES" => Some(",".to_owned()),
            _ => None,
        })
        .expect("the env reads");
        let options = SpineBackendOptions {
            rate_limiters,
            ..SpineBackendOptions::production(
                Arc::new(fuz_testing::TestingArgon2idHasher::new()),
                fuz_auth::AuthCleanupSchedule::Off,
            )
        };
        let facts_dir = facts_dir();
        let built = build_router(
            &env,
            CordKindMounts::ALL,
            fuz_actions::room::IceEnv::default(),
            &CordFactsDir::At(facts_dir.path().to_path_buf()),
            options,
            None,
            None,
        )
        .await
        .expect("the router builds");
        let BuiltRouter::Live { router, .. } = built else {
            panic!("a database URL builds the live router");
        };

        let (owner_account, owner) = seed_account_actor(&db, "owner").await;
        let (member_account, member) = seed_account_actor(&db, "member").await;
        let (outsider_account, outsider) = seed_account_actor(&db, "outsider").await;
        grant_role(&db, outsider, ROLE_ADMIN).await;
        let (other_account, other) = seed_account_actor(&db, "other").await;
        let cord = create_cord(&db, "the cord", owner).await.id;
        add_member(&db, cord, member, CordRole::Member).await;
        let table = chat_space(&db, cord, owner, CordSpaceAudience::Everyone).await;
        let nook = chat_space(&db, cord, owner, CordSpaceAudience::Restricted(Vec::new())).await;
        let other_cord = create_cord(&db, "another cord", other).await.id;
        let other_table = chat_space(&db, other_cord, other, CordSpaceAudience::Everyone).await;

        let keyring = testing_keyring();
        let cookie =
            |account| mint_session_cookie(&db, &keyring, account, CORD_SESSION_COOKIE_NAME);
        let owner_cookie = cookie(owner_account).await;
        let member_cookie = cookie(member_account).await;
        let outsider_cookie = cookie(outsider_account).await;
        let other_cookie = cookie(other_account).await;
        let member_token = mint_api_token(&db, member_account, &TokenScopeDocument::full())
            .await
            .token;
        let member_narrowed_token = mint_api_token(
            &db,
            member_account,
            &narrowed_scope(&["cord_chat_message_list"]),
        )
        .await
        .token;
        Self {
            db,
            router,
            cord,
            table,
            nook,
            owner_cookie,
            member,
            member_cookie,
            member_token,
            member_narrowed_token,
            outsider_cookie,
            other_cord,
            other_table,
            other_cookie,
            facts_dir,
        }
    }

    /// Send `req` as `who`, answering the status, the headers, and the body.
    async fn send(
        &self,
        builder: axum::http::request::Builder,
        who: As<'_>,
        body: Body,
    ) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        let builder = match who {
            As::Anonymous => builder.header("origin", TESTING_ALLOWED_ORIGIN),
            As::Cookie(cookie) => builder
                .header("origin", TESTING_ALLOWED_ORIGIN)
                .header("cookie", cookie),
            As::Token(token) => builder.header("authorization", format!("Bearer {token}")),
        };
        let res = self
            .router
            .clone()
            .send_for_testing(
                builder.body(body).expect("request builds"),
                fuz_http::TEST_PEER,
            )
            .await;
        (res.status(), res.headers().clone(), res.body().to_vec())
    }

    /// Upload `bytes` to `space` of `cord` as `who`, named `name`, declared
    /// `content_type`, answering the status and the JSON body.
    async fn upload_to(
        &self,
        who: As<'_>,
        cord: Uuid,
        space: Uuid,
        name: &str,
        content_type: &str,
        bytes: &[u8],
    ) -> (StatusCode, Value) {
        let uri = format!(
            "/api/attachments?cord_id={cord}&space_id={space}&name={name}&content_type={content_type}",
            name = encode(name),
            content_type = encode(content_type),
        );
        let builder = Request::builder()
            .method("POST")
            .uri(uri)
            .header("content-type", "application/octet-stream")
            .header("content-length", bytes.len().to_string());
        let (status, _, body) = self.send(builder, who, Body::from(bytes.to_vec())).await;
        (status, serde_json::from_slice(&body).expect("a JSON body"))
    }

    /// Upload `bytes` as `who` to the open chat space, answering the hash.
    async fn upload(&self, who: As<'_>, name: &str, content_type: &str, bytes: &[u8]) -> String {
        let (status, body) = self
            .upload_to(who, self.cord, self.table, name, content_type, bytes)
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["size"], bytes.len(), "{body}");
        body["hash"].as_str().expect("a hash").to_owned()
    }

    /// Call `method` with `params` as `who` over `/api/rpc`.
    async fn rpc(&self, who: As<'_>, method: &str, params: Value) -> (StatusCode, Value) {
        let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let builder = Request::builder()
            .method("POST")
            .uri("/api/rpc")
            .header("content-type", "application/json");
        let (status, _, body) = self
            .send(builder, who, Body::from(request.to_string()))
            .await;
        (
            status,
            serde_json::from_slice(&body).expect("a JSON-RPC body"),
        )
    }

    /// Create a message in the open space as `who`, answering the response.
    async fn create(&self, who: As<'_>, body: &str, nonce: &str, attachments: Value) -> Value {
        let mut params = json!({
            "cord_id": self.cord,
            "space_id": self.table,
            "body": body,
            "nonce": nonce,
        });
        if !attachments.is_null() {
            params["attachments"] = attachments;
        }
        self.rpc(who, "cord_chat_message_create", params).await.1
    }

    /// `GET` a message's file as `who`.
    async fn read(
        &self,
        who: As<'_>,
        path: &str,
        if_none_match: Option<&str>,
    ) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
        let mut builder = Request::builder().method("GET").uri(path);
        if let Some(etag) = if_none_match {
            builder = builder.header(header::IF_NONE_MATCH, etag);
        }
        self.send(builder, who, Body::empty()).await
    }

    fn path(&self, message: &Value, ordinal: usize) -> String {
        file_path(self.cord, self.table, message, ordinal)
    }

    /// How many attachment rows the database holds.
    async fn attachment_rows(&self) -> i64 {
        self.db
            .get()
            .await
            .expect("pool.get")
            .query_one("SELECT count(*) FROM cord_chat_attachment", &[])
            .await
            .expect("count")
            .get(0)
    }
}

fn file_path(cord: Uuid, space: Uuid, message: &Value, ordinal: usize) -> String {
    format!(
        "/api/attachments/{cord}/{space}/{}/{ordinal}",
        message["id"].as_str().expect("a message id")
    )
}

/// Percent-encode a query value.
fn encode(value: &str) -> String {
    use std::fmt::Write as _;
    value.bytes().fold(String::new(), |mut out, b| {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            out.push(char::from(b));
        } else {
            let _ = write!(out, "%{b:02X}");
        }
        out
    })
}

fn file(hash: &str, name: &str, content_type: &str) -> Value {
    json!({ "hash": hash, "name": name, "content_type": content_type })
}

/// The JSON-RPC error's reason.
fn reason(response: &Value) -> &Value {
    &response["error"]["data"]["reason"]
}

#[tokio::test]
async fn the_upload_refuses_whom_and_what_it_should_before_reading() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    // anonymous, a token, then the chat gate's masks
    let (status, body) = w
        .upload_to(As::Anonymous, w.cord, w.table, "a.png", "image/png", PNG)
        .await;
    assert_eq!(
        (status, &body),
        (
            StatusCode::UNAUTHORIZED,
            &json!({ "error": "authentication_required" })
        )
    );
    let (status, body) = w
        .upload_to(
            As::Token(&w.member_token),
            w.cord,
            w.table,
            "a.png",
            "image/png",
            PNG,
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(body["error"], "credential_type_required");
    assert_eq!(body["required_credential_types"], json!(["session"]));
    for (who, cord, space, error) in [
        // an instance admin outside the cord: no implicit access
        (
            As::Cookie(&w.outsider_cookie),
            w.cord,
            w.table,
            "cord_not_found",
        ),
        // another cord's space, named under this one
        (member, w.cord, w.other_table, "cord_space_not_found"),
        // another cord, which the member isn't in
        (member, w.other_cord, w.other_table, "cord_not_found"),
        // a restricted space the member isn't listed on
        (member, w.cord, w.nook, "cord_space_not_found"),
        // no such space
        (member, w.cord, Uuid::new_v4(), "cord_space_not_found"),
    ] {
        let (status, body) = w
            .upload_to(who, cord, space, "a.png", "image/png", PNG)
            .await;
        assert_eq!(
            (status, &body),
            (StatusCode::NOT_FOUND, &json!({ "error": error })),
            "{cord} {space}"
        );
    }
    // the owner sees the restricted space
    let (status, _) = w
        .upload_to(
            As::Cookie(&w.owner_cookie),
            w.cord,
            w.nook,
            "a.png",
            "image/png",
            PNG,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    // a name or type a create would refuse
    for (name, content_type) in [
        ("", "image/png"),
        ("a\u{202E}b.png", "image/png"),
        ("a.png", "Image/PNG"),
        ("a.png", "image/png; q=1"),
    ] {
        let (status, body) = w
            .upload_to(member, w.cord, w.table, name, content_type, PNG)
            .await;
        assert_eq!(
            (status, &body),
            (
                StatusCode::BAD_REQUEST,
                &json!({ "error": "cord_chat_attachment_invalid" })
            ),
            "{name:?} {content_type:?}"
        );
    }
    // the query's shape: an unknown key, a missing one, a malformed id
    for query in [
        format!(
            "cord_id={}&space_id={}&name=a&content_type=a/b&extra=1",
            w.cord, w.table
        ),
        format!("cord_id={}&name=a&content_type=a/b", w.cord),
        format!("cord_id=nope&space_id={}&name=a&content_type=a/b", w.table),
    ] {
        let builder = Request::builder()
            .method("POST")
            .uri(format!("/api/attachments?{query}"))
            .header("content-type", "application/octet-stream");
        let (status, _, body) = w.send(builder, member, Body::from(PNG)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{query}");
        assert_eq!(body, br#"{"error":"invalid_query_params"}"#, "{query}");
    }
    // only octet-stream bodies: a browser's simple types and any other
    let query = format!(
        "/api/attachments?cord_id={}&space_id={}&name=a.png&content_type=image/png",
        w.cord, w.table
    );
    for content_type in [
        None,
        Some("text/plain"),
        Some("multipart/form-data; boundary=x"),
        Some("application/json"),
        Some("image/png"),
    ] {
        let mut builder = Request::builder().method("POST").uri(&query);
        if let Some(content_type) = content_type {
            builder = builder.header("content-type", content_type);
        }
        let (status, _, body) = w.send(builder, member, Body::from(PNG)).await;
        assert_eq!(
            status,
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "{content_type:?}"
        );
        assert_eq!(body, br#"{"error":"unsupported_content_type"}"#);
    }
    // a foreign page, at the stack
    let builder = Request::builder()
        .method("POST")
        .uri(&query)
        .header("content-type", "application/octet-stream")
        .header("origin", "https://elsewhere.example")
        .header("cookie", &w.member_cookie);
    let res = w
        .router
        .clone()
        .send_for_testing(
            builder.body(Body::from(PNG)).expect("request builds"),
            fuz_http::TEST_PEER,
        )
        .await;
    assert_eq!(res.status(), StatusCode::FORBIDDEN);
    assert_eq!(res.body().as_ref(), br#"{"error":"forbidden_origin"}"#);
    // nothing was stored by any refusal but the owner's one upload
    let facts: i64 =
        w.db.get()
            .await
            .expect("pool.get")
            .query_one("SELECT count(*) FROM fact", &[])
            .await
            .expect("count")
            .get(0);
    assert_eq!(facts, 1);
}

#[tokio::test]
async fn the_upload_caps_a_file_by_its_declared_length_and_as_it_streams() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let query = format!(
        "/api/attachments?cord_id={}&space_id={}&name=big.bin&content_type=application/octet-stream",
        w.cord, w.table
    );
    let request = || {
        Request::builder()
            .method("POST")
            .uri(&query)
            .header("content-type", "application/octet-stream")
    };
    // declared past the cap: refused before a byte is read
    let (status, _, body) = w
        .send(
            request().header("content-length", (CORD_ATTACHMENT_SIZE_MAX + 1).to_string()),
            member,
            Body::from("short"),
        )
        .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(body, br#"{"error":"payload_too_large"}"#);
    // undeclared, and past the cap as it streams
    let over = vec![7_u8; CORD_ATTACHMENT_SIZE_MAX + 1];
    let (status, _, body) = w.send(request(), member, Body::from(over)).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(body, br#"{"error":"payload_too_large"}"#);
    // exactly the cap is stored
    let at_cap = vec![7_u8; CORD_ATTACHMENT_SIZE_MAX];
    let (status, _, body) = w.send(request(), member, Body::from(at_cap)).await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let body: Value = serde_json::from_slice(&body).expect("JSON");
    assert_eq!(body["size"], CORD_ATTACHMENT_SIZE_MAX);
}

#[tokio::test]
async fn a_message_names_only_files_its_author_holds() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let owner = As::Cookie(&w.owner_cookie);
    let owners = w.upload(owner, "owner.png", "image/png", PNG).await;
    // another actor's file, and one the store never had, read the same
    let missing = format!("blake3:{}", "0".repeat(64));
    for hash in [&owners, &missing] {
        let response = w
            .create(
                member,
                "look",
                "n1",
                json!([file(hash, "x.png", "image/png")]),
            )
            .await;
        assert_eq!(
            reason(&response),
            "cord_chat_attachment_not_held",
            "{response}"
        );
        assert_eq!(response["error"]["code"], -32002, "{response}");
    }
    assert_eq!(w.attachment_rows().await, 0);
    // bringing the same bytes is possession
    let mine = w.upload(member, "mine.png", "image/png", PNG).await;
    assert_eq!(mine, owners);
    let response = w
        .create(
            member,
            "look",
            "n1",
            json!([file(&mine, "x.png", "image/png")]),
        )
        .await;
    assert_eq!(
        response["result"]["message"]["attachments"],
        json!([{ "ordinal": 0, "name": "x.png", "content_type": "image/png", "size": PNG.len() }]),
        "{response}"
    );
}

#[tokio::test]
async fn a_message_carries_files_with_or_without_words() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let png = w.upload(member, "a.png", "image/png", PNG).await;
    let pdf = w
        .upload(member, "b.pdf", "application/pdf", b"%PDF-1.4")
        .await;
    // a blank body with files is stored empty
    let response = w
        .create(
            member,
            " \u{200B} ",
            "files-only",
            json!([
                file(&png, "  holiday.png ", "image/png"),
                file(&pdf, "notes.pdf", "application/pdf"),
            ]),
        )
        .await;
    let message = &response["result"]["message"];
    assert_eq!(message["body"], "", "{response}");
    assert_eq!(
        message["attachments"],
        json!([
            { "ordinal": 0, "name": "holiday.png", "content_type": "image/png", "size": PNG.len() },
            { "ordinal": 1, "name": "notes.pdf", "content_type": "application/pdf", "size": 8 },
        ])
    );
    // a nonce repeat answers the first message, whatever files it names
    let repeat = w
        .create(
            member,
            "other words",
            "files-only",
            json!([file(&pdf, "z.pdf", "a/b")]),
        )
        .await;
    assert_eq!(repeat["result"]["message"], *message);
    // a blank body without files is refused
    let response = w.create(member, " ", "no-files", Value::Null).await;
    assert_eq!(
        reason(&response),
        "cord_chat_message_body_invalid",
        "{response}"
    );
    // the most files a message carries, and one more
    let full: Vec<Value> = (0..CORD_ATTACHMENT_MAX)
        .map(|i| file(&png, &format!("{i}.png"), "image/png"))
        .collect();
    let response = w.create(member, "", "full", json!(full)).await;
    let attachments = response["result"]["message"]["attachments"]
        .as_array()
        .expect("files");
    assert_eq!(attachments.len(), CORD_ATTACHMENT_MAX);
    assert_eq!(attachments[9]["ordinal"], 9);
    let mut over = full.clone();
    over.push(file(&png, "x.png", "image/png"));
    for attachments in [
        json!(over),
        json!([]),
        json!([file("blake3:nope", "x.png", "image/png")]),
        json!([file(&png, "", "image/png")]),
        json!([file(&png, "x.png", "image/PNG")]),
    ] {
        let response = w.create(member, "x", "bad-files", attachments).await;
        assert_eq!(
            reason(&response),
            "cord_chat_attachment_invalid",
            "{response}"
        );
    }
    // the list answers them, as the create did
    let (_, listed) = w
        .rpc(
            member,
            "cord_chat_message_list",
            json!({ "cord_id": w.cord, "space_id": w.table }),
        )
        .await;
    let listed = listed["result"]["messages"].as_array().expect("messages");
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[1], *message);
    assert_eq!(w.attachment_rows().await, 12);
}

#[tokio::test]
async fn an_edit_blanks_a_body_only_beside_a_file_and_never_changes_the_files() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let png = w.upload(member, "a.png", "image/png", PNG).await;
    let with = w
        .create(
            member,
            "words",
            "with",
            json!([file(&png, "a.png", "image/png")]),
        )
        .await["result"]["message"]
        .clone();
    let without =
        w.create(member, "words", "without", Value::Null).await["result"]["message"].clone();
    let edit = |message: &Value, body: &str| {
        json!({
            "cord_id": w.cord,
            "space_id": w.table,
            "message_id": message["id"],
            "body": body,
        })
    };
    let (_, edited) = w
        .rpc(member, "cord_chat_message_update", edit(&with, " \n "))
        .await;
    let edited = &edited["result"]["message"];
    assert_eq!(edited["body"], "");
    assert_eq!(edited["revision"], 1);
    assert_eq!(edited["attachments"], with["attachments"]);
    let (status, refused) = w
        .rpc(member, "cord_chat_message_update", edit(&without, " "))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    assert_eq!(reason(&refused), "cord_chat_message_body_invalid");
    // an unknown key on the edit: no way in for files
    let mut params = edit(&with, "new");
    params["attachments"] = json!([]);
    let (status, _) = w.rpc(member, "cord_chat_message_update", params).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // held for approval, an edit's words may go blank beside the message's
    // file, and only there
    let (status, body) = w
        .rpc(
            As::Cookie(&w.owner_cookie),
            "cord_approval_set",
            json!({ "cord_id": w.cord, "approval_required": true }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    for (message, blank_ok) in [(&with, true), (&without, false)] {
        let (_, held) = w
            .rpc(
                member,
                "cord_chat_message_update",
                edit(message, "held words"),
            )
            .await;
        let hold = &held["result"]["hold"];
        assert_eq!(hold["act"], "edit", "{held}");
        let (status, updated) = w
            .rpc(
                member,
                "cord_hold_update",
                json!({ "cord_id": w.cord, "space_id": w.table, "hold_id": hold["id"], "body": " " }),
            )
            .await;
        if blank_ok {
            assert_eq!(status, StatusCode::OK, "{updated}");
            assert_eq!(updated["result"]["hold"]["body"], "");
        } else {
            assert_eq!(status, StatusCode::BAD_REQUEST, "{updated}");
            assert_eq!(reason(&updated), "cord_chat_message_body_invalid");
        }
    }
}

#[tokio::test]
async fn the_read_serves_a_file_to_who_may_see_it_and_masks_every_refusal_alike() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let png = w.upload(member, "a.png", "image/png", PNG).await;
    let svg = w.upload(member, "b.svg", "image/svg+xml", SVG).await;
    let message = w
        .create(
            member,
            "",
            "two",
            json!([
                file(&png, "photo 1.png", "image/png"),
                file(&svg, "drawing.svg", "image/svg+xml"),
            ]),
        )
        .await["result"]["message"]
        .clone();

    // a raster image inline, as itself
    let (status, headers, body) = w.read(member, &w.path(&message, 0), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, PNG);
    assert_eq!(headers[header::CONTENT_TYPE], "image/png");
    assert_eq!(
        headers[header::CONTENT_DISPOSITION],
        "inline; filename*=UTF-8''photo%201.png"
    );
    assert_eq!(headers[header::CONTENT_LENGTH], PNG.len().to_string());
    assert_eq!(headers["x-content-type-options"], "nosniff");
    assert_eq!(
        headers["content-security-policy"],
        "default-src 'none'; sandbox"
    );
    assert_eq!(headers[header::CACHE_CONTROL], "private, no-cache");
    let etag = headers[header::ETAG].to_str().expect("an etag").to_owned();
    assert_eq!(etag, format!("\"{}\"", png.trim_start_matches("blake3:")));
    // an SVG is a download, never itself
    let (status, headers, body) = w.read(member, &w.path(&message, 1), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, SVG);
    assert_eq!(headers[header::CONTENT_TYPE], "application/octet-stream");
    assert_eq!(
        headers[header::CONTENT_DISPOSITION],
        "attachment; filename*=UTF-8''drawing.svg"
    );
    assert_eq!(headers["x-content-type-options"], "nosniff");
    // a reader with the bytes revalidates
    let (status, headers, body) = w.read(member, &w.path(&message, 0), Some(&etag)).await;
    assert_eq!(status, StatusCode::NOT_MODIFIED);
    assert!(body.is_empty());
    assert_eq!(headers[header::ETAG], etag.as_str());
    let (status, ..) = w
        .read(member, &w.path(&message, 0), Some("\"other\""))
        .await;
    assert_eq!(status, StatusCode::OK);
    // any credential the list takes: the owner, a full token
    for who in [As::Cookie(&w.owner_cookie), As::Token(&w.member_token)] {
        let (status, _, body) = w.read(who, &w.path(&message, 0), None).await;
        assert_eq!(status, StatusCode::OK, "{who:?}");
        assert_eq!(body, PNG);
    }
    // anonymous is a 401, a narrowed token the surface refusal
    let (status, ..) = w.read(As::Anonymous, &w.path(&message, 0), None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, body) = w
        .read(
            As::Token(&w.member_narrowed_token),
            &w.path(&message, 0),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        body,
        br#"{"error":"token_scope_required","required_scope":"surface:cord_attachments"}"#
    );

    // a file in the restricted space, which only its managers see
    let owner = As::Cookie(&w.owner_cookie);
    let hidden = w.upload(owner, "h.png", "image/png", b"hidden").await;
    let (_, hidden_message) = w
        .rpc(
            owner,
            "cord_chat_message_create",
            json!({
                "cord_id": w.cord,
                "space_id": w.nook,
                "body": "",
                "nonce": "hidden",
                "attachments": [file(&hidden, "h.png", "image/png")],
            }),
        )
        .await;
    let hidden_message = &hidden_message["result"]["message"];
    let hidden_path = file_path(w.cord, w.nook, hidden_message, 0);
    let (status, _, body) = w.read(owner, &hidden_path, None).await;
    assert_eq!((status, body.as_slice()), (StatusCode::OK, &b"hidden"[..]));

    let id = message["id"].as_str().expect("an id");
    let refusals = [
        // the restricted space's message, named under an open space the member sees
        (member, file_path(w.cord, w.table, hidden_message, 0)),
        // the restricted space, to a member not listed
        (member, hidden_path.clone()),
        // an instance admin outside the cord
        (As::Cookie(&w.outsider_cookie), w.path(&message, 0)),
        // another cord's owner
        (As::Cookie(&w.other_cookie), w.path(&message, 0)),
        // no file at that place
        (member, w.path(&message, 2)),
        (member, w.path(&message, 9)),
        // past the most a message carries, or not a place
        (member, w.path(&message, 10)),
        (
            member,
            format!("/api/attachments/{}/{}/{id}/01", w.cord, w.table),
        ),
        (
            member,
            format!("/api/attachments/{}/{}/{id}/x", w.cord, w.table),
        ),
        // the message under another space, or another cord
        (
            member,
            format!("/api/attachments/{}/{}/{id}/0", w.cord, w.nook),
        ),
        (
            member,
            format!("/api/attachments/{}/{}/{id}/0", w.other_cord, w.other_table),
        ),
        // no such message, and a malformed id
        (
            member,
            format!(
                "/api/attachments/{}/{}/{}/0",
                w.cord,
                w.table,
                Uuid::new_v4()
            ),
        ),
        (
            member,
            format!("/api/attachments/{}/{}/nope/0", w.cord, w.table),
        ),
    ];
    for (who, path) in &refusals {
        let (status, headers, body) = w.read(*who, path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
        assert_eq!(
            body, br#"{"error":"cord_chat_attachment_not_found"}"#,
            "{path}"
        );
        assert!(headers.get(header::ETAG).is_none(), "{path}");
    }

    // a delete stops the file at once, and drops its rows
    let (_, deleted) = w
        .rpc(
            member,
            "cord_chat_message_delete",
            json!({ "cord_id": w.cord, "space_id": w.table, "message_id": id }),
        )
        .await;
    let tombstone = &deleted["result"]["message"];
    assert_eq!(tombstone["attachments"], json!([]), "{deleted}");
    assert_eq!(tombstone["body"], "");
    for ordinal in [0, 1] {
        let (status, _, body) = w
            .read(member, &w.path(&message, ordinal), Some(&etag))
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body, br#"{"error":"cord_chat_attachment_not_found"}"#);
    }
    // the hidden message's row stays
    assert_eq!(w.attachment_rows().await, 1);
    // the bytes stay in the store, unreachable through cord
    let facts: i64 =
        w.db.get()
            .await
            .expect("pool.get")
            .query_one("SELECT count(*) FROM fact", &[])
            .await
            .expect("count")
            .get(0);
    assert_eq!(facts, 3);
}

/// The fact store's orphan sweep keeps a file a message carries when it's
/// told of cord's references, and fails on the `RESTRICT` when it isn't,
/// deleting nothing; a file no message carries goes either way.
#[tokio::test]
async fn the_orphan_sweep_keeps_attached_files_or_fails_loudly() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let attached = w.upload(member, "a.png", "image/png", PNG).await;
    let loose = w.upload(member, "b.png", "image/png", b"loose").await;
    w.create(
        member,
        "",
        "one",
        json!([file(&attached, "a.png", "image/png")]),
    )
    .await;
    let references = [CORD_CHAT_ATTACHMENT_FACT_REFERENCE];
    let far = "2999-01-01T00:00:00Z";

    // not told: the delete fails on the constraint, as one statement
    let mut client = w.db.get().await.expect("pool.get");
    let tx = client.transaction().await.expect("begin");
    let error = fuz_fact::query_orphan_facts_delete(&tx, &[], far)
        .await
        .expect_err("the RESTRICT refuses");
    assert!(
        matches!(&error, fuz_fact::FactError::Db(e) if e.code() == Some(&fuz_db::tokio_postgres::error::SqlState::RESTRICT_VIOLATION)),
        "{error:?}"
    );
    drop(tx);
    // told: the loose file goes, the attached one stays
    let tx = client.transaction().await.expect("begin");
    let swept = fuz_fact::query_orphan_facts_delete(&tx, &references, far)
        .await
        .expect("the sweep runs");
    tx.commit().await.expect("commit");
    assert_eq!(
        swept.iter().map(|f| f.hash.as_str()).collect::<Vec<_>>(),
        [loose.as_str()]
    );
    let (_, listed) = w
        .rpc(
            member,
            "cord_chat_message_list",
            json!({ "cord_id": w.cord, "space_id": w.table }),
        )
        .await;
    let message = &listed["result"]["messages"][0];
    let (status, _, body) = w.read(member, &w.path(message, 0), None).await;
    assert_eq!((status, body.as_slice()), (StatusCode::OK, PNG));
}

/// A create holding a file's fact makes the sweep skip it, so the sweep
/// never deletes a file a message is being written with. The create is held
/// at the space's counter, after its possession check and before its insert,
/// so the only lock on the fact is the create's own explicit one: the
/// insert's foreign key hasn't taken it yet.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn the_orphan_sweep_skips_a_file_a_create_in_flight_holds() {
    let w = World::over(TestEngine::Postgres).await;
    let member = As::Cookie(&w.member_cookie);
    let hash = w.upload(member, "a.png", "image/png", PNG).await;
    let pool: &fuz_db::Pool = &w.db;
    let member_account: Uuid = pool
        .get()
        .await
        .expect("pool.get")
        .query_one("SELECT account_id FROM actor WHERE id = $1", &[&w.member])
        .await
        .expect("the account")
        .get(0);

    // hold the space's counter, so the create stops there
    let mut counter_client = pool.get().await.expect("pool.get");
    let counter = counter_client.transaction().await.expect("begin");
    counter
        .execute(
            "SELECT 1 FROM cord_chat_space WHERE space_id = $1 FOR UPDATE",
            &[&w.table],
        )
        .await
        .expect("lock the counter");
    let counter_pid = fuz_testing::backend_pid(&counter).await;
    let (cord, space, author) = (w.cord, w.table, w.member);
    let create = tokio::spawn({
        let pool = pool.clone();
        let hash = hash.clone();
        async move {
            let attachments = [CordAttachmentDraft {
                hash,
                name: "a.png".to_owned(),
                content_type: "image/png".to_owned(),
            }];
            in_tx!(pool, |tx| query_cord_chat_message_create(
                &tx,
                &CordChatMessageDraft {
                    writer: CordSpaceWriter {
                        cord_id: cord,
                        space_id: space,
                        actor_id: author,
                        account_id: member_account
                    },
                    body: "",
                    nonce: "in-flight",
                    attachments: &attachments,
                },
            ))
        }
    });
    fuz_testing::until_blocked_by(pool, counter_pid, "the create waits at the counter").await;

    // not even told of cord's references, the sweep skips the held fact
    let mut sweep_client = pool.get().await.expect("pool.get");
    let sweep = sweep_client.transaction().await.expect("begin");
    let swept = fuz_fact::query_orphan_facts_delete(&sweep, &[], "2999-01-01T00:00:00Z")
        .await
        .expect("the sweep runs");
    assert!(swept.is_empty(), "{swept:?}");
    sweep.commit().await.expect("commit");
    counter.rollback().await.expect("release the counter");
    let created = create.await.expect("the task").expect("the create commits");
    assert_eq!(
        created
            .written()
            .expect("written")
            .message
            .attachments
            .len(),
        1
    );
    assert_eq!(w.attachment_rows().await, 1);
}

/// Rows an older release left on a message it deleted (it drops none) reach
/// no one: the list answers the tombstone with no files, and the read is the
/// one refusal.
#[tokio::test]
async fn a_deleted_messages_leftover_files_reach_no_one() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let hash = w.upload(member, "a.png", "image/png", PNG).await;
    let message = w
        .create(
            member,
            "",
            "left",
            json!([file(&hash, "a.png", "image/png")]),
        )
        .await["result"]["message"]
        .clone();
    let path = w.path(&message, 0);
    let (_, deleted) = w
        .rpc(
            member,
            "cord_chat_message_delete",
            json!({ "cord_id": w.cord, "space_id": w.table, "message_id": message["id"] }),
        )
        .await;
    assert_eq!(deleted["result"]["message"]["attachments"], json!([]));
    assert_eq!(w.attachment_rows().await, 0);
    // as an older release leaves it
    let message_id: Uuid = message["id"]
        .as_str()
        .expect("an id")
        .parse()
        .expect("a uuid");
    w.db.get()
        .await
        .expect("pool.get")
        .execute(
            "INSERT INTO cord_chat_attachment (message_id, ordinal, hash, name, content_type, size) \
             VALUES ($1, 0, $2, 'a.png', 'image/png', $3)",
            &[&message_id, &hash, &i64::try_from(PNG.len()).expect("small")],
        )
        .await
        .expect("a leftover row");
    let (_, listed) = w
        .rpc(
            member,
            "cord_chat_message_list",
            json!({ "cord_id": w.cord, "space_id": w.table }),
        )
        .await;
    let listed = &listed["result"]["messages"][0];
    assert_eq!(listed["id"], message["id"]);
    assert_eq!(listed["attachments"], json!([]), "{listed}");
    let (status, _, body) = w.read(member, &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body, br#"{"error":"cord_chat_attachment_not_found"}"#);
}

/// A body that breaks off (the client gone) is the client's quiet `400`,
/// storing nothing, and the account can upload again at once.
#[tokio::test]
async fn an_upload_that_breaks_off_is_refused_and_frees_its_slot() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let chunks: Vec<Result<&'static [u8], std::io::Error>> = vec![
        Ok(b"the first part"),
        Err(std::io::Error::from(std::io::ErrorKind::ConnectionReset)),
    ];
    let builder = Request::builder()
        .method("POST")
        .uri(format!(
            "/api/attachments?cord_id={}&space_id={}&name=a.bin&content_type=application/octet-stream",
            w.cord, w.table
        ))
        .header("content-type", "application/octet-stream");
    let (status, _, body) = w
        .send(
            builder,
            member,
            Body::from_stream(futures::stream::iter(chunks)),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        body,
        br#"{"error":"cord_chat_attachment_upload_incomplete"}"#
    );
    let facts: i64 =
        w.db.get()
            .await
            .expect("pool.get")
            .query_one("SELECT count(*) FROM fact", &[])
            .await
            .expect("count")
            .get(0);
    assert_eq!(facts, 0);
    w.upload(member, "a.png", "image/png", PNG).await;
}

/// A busy refusal costs the account none of its upload budget: with one
/// upload streaming, a budget's worth of busy attempts and one more are all
/// told busy, never `rate_limit_exceeded`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_busy_refusal_spends_none_of_the_upload_budget() {
    let w = World::build(TestEngine::Any, fuz_auth::RateLimiterMode::Enforced).await;
    let member = As::Cookie(&w.member_cookie);
    let uri = format!(
        "/api/attachments?cord_id={}&space_id={}&name=a.bin&content_type=application/octet-stream",
        w.cord, w.table
    );
    let request = || {
        Request::builder()
            .method("POST")
            .uri(&uri)
            .header("content-type", "application/octet-stream")
    };
    // an upload whose body starts and never ends, holding the account's slot
    // from the moment the store reads it
    let reading = Arc::new(tokio::sync::Notify::new());
    let body = futures::stream::unfold(Some(Arc::clone(&reading)), |reading| async move {
        let reading = reading?;
        reading.notify_one();
        Some((Ok::<_, std::io::Error>(&b"the first part"[..]), None))
    })
    .chain(futures::stream::pending());
    let held = tokio::spawn({
        let router = w.router.clone();
        let req = request()
            .header("origin", TESTING_ALLOWED_ORIGIN)
            .header("cookie", &w.member_cookie)
            .body(Body::from_stream(body))
            .expect("request builds");
        async move { router.send_for_testing(req, fuz_http::TEST_PEER).await }
    });
    reading.notified().await;

    for attempt in 0..=CORD_ATTACHMENT_UPLOAD_RATE_LIMIT.max_attempts {
        let (status, _, body) = w.send(request(), member, Body::from(PNG)).await;
        assert_eq!(
            (status, body.as_slice()),
            (
                StatusCode::TOO_MANY_REQUESTS,
                &br#"{"error":"cord_chat_attachment_upload_busy"}"#[..]
            ),
            "attempt {attempt}: {}",
            String::from_utf8_lossy(&body)
        );
    }
    held.abort();
}

/// A file past the fact store's embedded threshold, so its bytes land on
/// disk; `seed` makes each one distinct.
fn disk_file(seed: u8) -> Vec<u8> {
    let mut bytes = vec![seed; fuz_fact::FACT_EMBEDDED_THRESHOLD_DEFAULT + 1];
    bytes[0] = b'x';
    bytes
}

/// Run cord's sweep over `pool` and `facts_dir` with the production grace.
async fn sweep(pool: &fuz_db::Pool, facts_dir: &std::path::Path) -> CordChatAttachmentSwept {
    cord_chat_attachment_sweep_pass(pool, facts_dir, CORD_CHAT_ATTACHMENT_SWEEP_GRACE)
        .await
        .expect("the sweep passes")
}

fn swept_hashes(swept: &CordChatAttachmentSwept) -> Vec<&str> {
    swept.facts.iter().map(|f| f.hash.as_str()).collect()
}

/// Set the refused `hold`'s refusal `seconds` back.
async fn age_refusal(pool: &fuz_db::Pool, hold: &Value, seconds: u32) {
    let id: Uuid = hold["id"]
        .as_str()
        .expect("a hold id")
        .parse()
        .expect("a uuid");
    let aged = pool
        .get()
        .await
        .expect("pool.get")
        .execute(
            "UPDATE cord_hold SET updated_at = NOW() - make_interval(secs => $2)
             WHERE id = $1 AND closed_as = 'refused'",
            &[&id, &f64::from(seconds)],
        )
        .await
        .expect("age the refusal");
    assert_eq!(aged, 1);
}

/// Set a fact's put, and every holder's, `hours` back.
async fn age_fact(pool: &fuz_db::Pool, hash: &str, hours: i32) {
    let client = pool.get().await.expect("pool.get");
    for table in ["fact", "fact_holder"] {
        client
            .execute(
                &format!(
                    "UPDATE {table} SET created_at = NOW() - make_interval(hours => $2) WHERE hash = $1"
                ),
                &[&hash, &hours],
            )
            .await
            .expect("age the put");
    }
}

/// Whether a `fact` row holds `hash`.
async fn fact_exists(pool: &fuz_db::Pool, hash: &str) -> bool {
    pool.get()
        .await
        .expect("pool.get")
        .query_one(
            "SELECT EXISTS (SELECT 1 FROM fact WHERE hash = $1)",
            &[&hash],
        )
        .await
        .expect("read the fact")
        .get(0)
}

/// The disk file a fact's bytes are in under `facts_dir`, by the store's
/// layout, whether or not it exists.
fn disk_path(facts_dir: &std::path::Path, hash: &str) -> PathBuf {
    let hash = fuz_crypto::ContentHash::parse_fact_hash(hash).expect("a fact hash");
    let url = fuz_fact::mint_fact_file_url(&hash).expect("a blake3 hash");
    fuz_fact::fact_disk_join(
        facts_dir,
        &fuz_fact::parse_fact_file_url(&url).expect("a canonical url"),
    )
}

/// Past the grace, a deleted message's file goes, its fact row and its disk
/// file both; within it, it stays.
#[tokio::test]
async fn the_sweep_erases_a_deleted_messages_file_past_the_grace() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let hash = w
        .upload(member, "a.bin", "application/octet-stream", &disk_file(1))
        .await;
    let path = disk_path(w.facts_dir.path(), &hash);
    assert!(path.is_file(), "the bytes land on disk");
    let message = w
        .create(
            member,
            "",
            "gone",
            json!([file(&hash, "a.bin", "application/octet-stream")]),
        )
        .await["result"]["message"]
        .clone();
    let (_, deleted) = w
        .rpc(
            member,
            "cord_chat_message_delete",
            json!({ "cord_id": w.cord, "space_id": w.table, "message_id": message["id"] }),
        )
        .await;
    assert_eq!(deleted["result"]["message"]["attachments"], json!([]));

    // fresh, and then a day less an hour old: within the grace
    assert!(sweep(&w.db, w.facts_dir.path()).await.facts.is_empty());
    age_fact(&w.db, &hash, 23).await;
    assert!(sweep(&w.db, w.facts_dir.path()).await.facts.is_empty());
    assert!(fact_exists(&w.db, &hash).await);
    assert!(path.is_file());

    // past it
    age_fact(&w.db, &hash, 25).await;
    let swept = sweep(&w.db, w.facts_dir.path()).await;
    assert_eq!(swept_hashes(&swept), [hash.as_str()]);
    assert_eq!(swept.leftover_rows, 0);
    assert_eq!(swept.files_unlinked, 1);
    assert_eq!(
        swept.bytes(),
        i64::try_from(disk_file(1).len()).expect("small")
    );
    assert!(!fact_exists(&w.db, &hash).await);
    assert!(!path.exists(), "the disk file is unlinked");
    // and nothing is left for the next pass
    assert!(sweep(&w.db, w.facts_dir.path()).await.facts.is_empty());
}

/// A file a live message carries stays however old it is, served as ever,
/// beside a loose one the same pass erases.
#[tokio::test]
async fn the_sweep_keeps_an_attached_file() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let bytes = disk_file(2);
    let hash = w
        .upload(member, "a.bin", "application/octet-stream", &bytes)
        .await;
    let loose = w.upload(member, "b.png", "image/png", PNG).await;
    let message = w
        .create(
            member,
            "",
            "kept",
            json!([file(&hash, "a.bin", "application/octet-stream")]),
        )
        .await["result"]["message"]
        .clone();
    age_fact(&w.db, &hash, 24 * 30).await;
    age_fact(&w.db, &loose, 24 * 30).await;

    let swept = sweep(&w.db, w.facts_dir.path()).await;
    // the loose one is embedded: its row held its bytes, no file to unlink
    assert_eq!(swept_hashes(&swept), [loose.as_str()]);
    assert_eq!(swept.files_unlinked, 0);
    assert!(fact_exists(&w.db, &hash).await);
    assert!(disk_path(w.facts_dir.path(), &hash).is_file());
    let (status, _, body) = w.read(member, &w.path(&message, 0), None).await;
    assert_eq!((status, body.len()), (StatusCode::OK, bytes.len()));
}

/// An upload never sent stays within the grace, so it can still be sent,
/// and goes past it; a message naming it then is refused as for a file
/// never put.
#[tokio::test]
async fn the_sweep_erases_an_upload_never_sent_past_the_grace() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let hash = w
        .upload(member, "a.bin", "application/octet-stream", &disk_file(3))
        .await;
    let path = disk_path(w.facts_dir.path(), &hash);
    age_fact(&w.db, &hash, 23).await;
    assert!(sweep(&w.db, w.facts_dir.path()).await.facts.is_empty());
    assert!(path.is_file());

    age_fact(&w.db, &hash, 25).await;
    let swept = sweep(&w.db, w.facts_dir.path()).await;
    assert_eq!(swept_hashes(&swept), [hash.as_str()]);
    assert_eq!(swept.files_unlinked, 1);
    assert!(!path.exists());
    let created = w
        .create(
            member,
            "",
            "late",
            json!([file(&hash, "a.bin", "application/octet-stream")]),
        )
        .await;
    assert_eq!(
        reason(&created),
        "cord_chat_attachment_not_held",
        "{created}"
    );
}

/// A put again within the grace keeps an old orphan: the holder's put is
/// what the grace reads.
#[tokio::test]
async fn a_file_put_again_stays_a_grace_longer() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let bytes = disk_file(4);
    let hash = w
        .upload(member, "a.bin", "application/octet-stream", &bytes)
        .await;
    age_fact(&w.db, &hash, 25).await;
    // the same bytes, put again: the store's row keeps its age, the hold is new
    assert_eq!(
        w.upload(member, "a.bin", "application/octet-stream", &bytes)
            .await,
        hash
    );
    assert!(sweep(&w.db, w.facts_dir.path()).await.facts.is_empty());
    assert!(disk_path(w.facts_dir.path(), &hash).is_file());
}

/// Rows a binary from before a delete dropped them left on a deleted
/// message are dropped, and their file erased once past the grace; a live
/// message's rows are left alone.
#[tokio::test]
async fn the_sweep_drops_leftover_rows_and_erases_their_file() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let hash = w
        .upload(member, "a.bin", "application/octet-stream", &disk_file(5))
        .await;
    let live = w.upload(member, "b.png", "image/png", PNG).await;
    let message = w
        .create(
            member,
            "",
            "left",
            json!([file(&hash, "a.bin", "application/octet-stream")]),
        )
        .await["result"]["message"]
        .clone();
    w.create(
        member,
        "",
        "live",
        json!([file(&live, "b.png", "image/png")]),
    )
    .await;
    w.rpc(
        member,
        "cord_chat_message_delete",
        json!({ "cord_id": w.cord, "space_id": w.table, "message_id": message["id"] }),
    )
    .await;
    // as an older binary's delete leaves it
    let message_id: Uuid = message["id"]
        .as_str()
        .expect("an id")
        .parse()
        .expect("a uuid");
    w.db.get()
        .await
        .expect("pool.get")
        .execute(
            "INSERT INTO cord_chat_attachment (message_id, ordinal, hash, name, content_type, size) \
             VALUES ($1, 0, $2, 'a.bin', 'application/octet-stream', 1)",
            &[&message_id, &hash],
        )
        .await
        .expect("a leftover row");
    assert_eq!(w.attachment_rows().await, 2);

    // within the grace the row goes and the file waits
    let swept = sweep(&w.db, w.facts_dir.path()).await;
    assert_eq!(swept.leftover_rows, 1);
    assert!(swept.facts.is_empty());
    assert_eq!(w.attachment_rows().await, 1);
    assert!(fact_exists(&w.db, &hash).await);

    age_fact(&w.db, &hash, 25).await;
    age_fact(&w.db, &live, 25).await;
    let swept = sweep(&w.db, w.facts_dir.path()).await;
    assert_eq!(swept.leftover_rows, 0);
    assert_eq!(swept_hashes(&swept), [hash.as_str()]);
    assert!(!disk_path(w.facts_dir.path(), &hash).exists());
    assert!(fact_exists(&w.db, &live).await);
    assert_eq!(w.attachment_rows().await, 1);
}

/// A database chat never migrated has no attachment table: the sweep reads
/// cells alone, erasing a loose file without a reference to a table that
/// isn't there.
#[tokio::test]
async fn the_sweep_without_a_chat_table_sweeps_by_the_cells_alone() {
    let db = DB.open().await;
    let client = db.get().await.expect("pool.get");
    let has_table: bool = client
        .query_one(
            "SELECT to_regclass('cord_chat_attachment') IS NOT NULL",
            &[],
        )
        .await
        .expect("probe")
        .get(0);
    assert!(!has_table, "the base chain has no chat tables");
    drop(client);
    let dir = facts_dir();
    let store = fuz_fact::PgFactStore::new((*db).clone()).with_disk_root(dir.path().to_path_buf());
    let (_, holder) = seed_account_actor(&db, "holder").await;
    let hash = fuz_fact::FactStore::put(
        &store,
        &disk_file(6),
        fuz_fact::PutOptions {
            content_type: None,
            refs: None,
            holder: Some(holder),
        },
    )
    .await
    .expect("the put")
    .to_prefixed();
    age_fact(&db, &hash, 25).await;

    let swept = sweep(&db, dir.path()).await;
    assert_eq!(swept_hashes(&swept), [hash.as_str()]);
    assert_eq!(swept.leftover_rows, 0);
    assert_eq!(swept.files_unlinked, 1);
    assert!(!disk_path(dir.path(), &hash).exists());
}

/// A binary that doesn't mount chat, over a database where chat migrated,
/// still names the table: an attached file stays, and the sweep doesn't
/// fail on the `RESTRICT`.
#[tokio::test]
async fn the_sweep_keeps_attached_files_with_chat_unmounted() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let hash = w
        .upload(member, "a.bin", "application/octet-stream", &disk_file(7))
        .await;
    let loose = w.upload(member, "b.png", "image/png", PNG).await;
    w.create(
        member,
        "",
        "kept",
        json!([file(&hash, "a.bin", "application/octet-stream")]),
    )
    .await;
    age_fact(&w.db, &hash, 25).await;
    age_fact(&w.db, &loose, 25).await;

    // the same database and facts, booted with no kinds
    let url = w.db.url().to_owned();
    let env = fuz_http::BaseServerEnv::from_vars(&|k| match k {
        "DATABASE_URL" => Some(url.clone()),
        "SECRET_FUZ_COOKIE_KEYS" => Some("k".repeat(fuz_auth::keyring::MIN_KEY_LENGTH)),
        "FUZ_ALLOWED_ORIGINS" => Some(TESTING_ALLOWED_ORIGIN.to_owned()),
        "FUZ_TRUSTED_PROXIES" => Some(",".to_owned()),
        _ => None,
    })
    .expect("the env reads");
    let built = build_router(
        &env,
        CordKindMounts {
            line: false,
            chat: false,
            forum: false,
        },
        fuz_actions::room::IceEnv::default(),
        &CordFactsDir::At(w.facts_dir.path().to_path_buf()),
        SpineBackendOptions::production(
            Arc::new(fuz_testing::TestingArgon2idHasher::new()),
            fuz_auth::AuthCleanupSchedule::Off,
        ),
        None,
        None,
    )
    .await
    .expect("the router builds");
    let BuiltRouter::Live { app, .. } = built else {
        panic!("a database URL builds the live router");
    };

    let swept = sweep(&app.backend.pool, &app.facts.dir).await;
    assert_eq!(swept_hashes(&swept), [loose.as_str()]);
    assert!(fact_exists(&w.db, &hash).await);
    assert!(disk_path(w.facts_dir.path(), &hash).is_file());
    assert_eq!(w.attachment_rows().await, 1);
}

/// A create holding an old orphan's fact, stopped at the space's counter
/// after its possession check, makes cord's sweep skip that fact; the
/// create then commits with its file, the bytes still on disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: lock waits observed through `pg_stat_activity`"]
async fn the_sweep_skips_a_file_a_create_in_flight_holds() {
    let w = World::over(TestEngine::Postgres).await;
    let member = As::Cookie(&w.member_cookie);
    let hash = w
        .upload(member, "a.bin", "application/octet-stream", &disk_file(8))
        .await;
    let pool: &fuz_db::Pool = &w.db;
    let member_account: Uuid = pool
        .get()
        .await
        .expect("pool.get")
        .query_one("SELECT account_id FROM actor WHERE id = $1", &[&w.member])
        .await
        .expect("the account")
        .get(0);

    let mut counter_client = pool.get().await.expect("pool.get");
    let counter = counter_client.transaction().await.expect("begin");
    counter
        .execute(
            "SELECT 1 FROM cord_chat_space WHERE space_id = $1 FOR UPDATE",
            &[&w.table],
        )
        .await
        .expect("lock the counter");
    let counter_pid = fuz_testing::backend_pid(&counter).await;
    let (cord, space, author) = (w.cord, w.table, w.member);
    let create = tokio::spawn({
        let pool = pool.clone();
        let hash = hash.clone();
        async move {
            let attachments = [CordAttachmentDraft {
                hash,
                name: "a.bin".to_owned(),
                content_type: "application/octet-stream".to_owned(),
            }];
            in_tx!(pool, |tx| query_cord_chat_message_create(
                &tx,
                &CordChatMessageDraft {
                    writer: CordSpaceWriter {
                        cord_id: cord,
                        space_id: space,
                        actor_id: author,
                        account_id: member_account
                    },
                    body: "",
                    nonce: "in-flight",
                    attachments: &attachments,
                },
            ))
        }
    });
    fuz_testing::until_blocked_by(pool, counter_pid, "the create waits at the counter").await;
    // past the grace, the create's possession already read
    age_fact(pool, &hash, 25).await;

    let swept = sweep(pool, w.facts_dir.path()).await;
    assert!(swept.facts.is_empty(), "{:?}", swept.facts);
    counter.rollback().await.expect("release the counter");
    let created = create.await.expect("the task").expect("the create commits");
    assert_eq!(
        created
            .written()
            .expect("written")
            .message
            .attachments
            .len(),
        1
    );
    assert!(disk_path(w.facts_dir.path(), &hash).is_file());
    assert!(sweep(pool, w.facts_dir.path()).await.facts.is_empty());
}

/// An orphan whose `external_url` names another fact's file (corruption, or
/// an injected row) has its row swept but no file unlinked: the attached
/// fact's file, which that URL names, stays.
#[tokio::test]
async fn the_sweep_never_unlinks_a_file_another_fact_owns() {
    let w = World::new().await;
    let member = As::Cookie(&w.member_cookie);
    let attached = w
        .upload(member, "a.bin", "application/octet-stream", &disk_file(10))
        .await;
    let orphan = w
        .upload(member, "b.bin", "application/octet-stream", &disk_file(11))
        .await;
    w.create(
        member,
        "",
        "kept",
        json!([file(&attached, "a.bin", "application/octet-stream")]),
    )
    .await;
    let client = w.db.get().await.expect("pool.get");
    let attached_url: String = client
        .query_one(
            "SELECT external_url FROM fact WHERE hash = $1",
            &[&attached],
        )
        .await
        .expect("the attached url")
        .get(0);
    client
        .execute(
            "UPDATE fact SET external_url = $2 WHERE hash = $1",
            &[&orphan, &attached_url],
        )
        .await
        .expect("point the orphan at the attached file");
    drop(client);
    age_fact(&w.db, &orphan, 25).await;

    let swept = sweep(&w.db, w.facts_dir.path()).await;
    assert_eq!(swept_hashes(&swept), [orphan.as_str()]);
    assert_eq!(swept.files_unlinked, 0);
    assert!(disk_path(w.facts_dir.path(), &attached).is_file());
    assert!(fact_exists(&w.db, &attached).await);
}

/// A held post's files ([`cord_server::cord_hold_queries`]): its fact
/// outlives the sweep while it waits, its bytes read to its author and the
/// cord's owner over the held-file path and to no one else, and approving it
/// writes the message with them; a refused one's files go with its words, so
/// the sweep then erases them.
#[tokio::test]
async fn a_held_posts_files_wait_with_it() {
    let w = World::new().await;
    let owner = As::Cookie(&w.owner_cookie);
    let member = As::Cookie(&w.member_cookie);
    let (status, body) = w
        .rpc(
            owner,
            "cord_approval_set",
            json!({ "cord_id": w.cord, "approval_required": true }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    let bytes = disk_file(7);
    let hash = w
        .upload(member, "a.bin", "application/octet-stream", &bytes)
        .await;
    let sent = w
        .create(
            member,
            "",
            "held",
            json!([file(&hash, "a.bin", "application/octet-stream")]),
        )
        .await;
    assert_eq!(sent["result"]["outcome"], "waiting", "{sent}");
    let hold = sent["result"]["hold"].clone();
    assert_eq!(
        hold["attachments"],
        json!([{ "ordinal": 0, "name": "a.bin", "content_type": "application/octet-stream", "size": bytes.len() }])
    );
    assert_eq!(w.attachment_rows().await, 0, "nothing is written yet");
    age_fact(&w.db, &hash, 24 * 30).await;
    let swept = sweep(&w.db, w.facts_dir.path()).await;
    assert!(swept_hashes(&swept).is_empty(), "{swept:?}");
    assert!(disk_path(w.facts_dir.path(), &hash).is_file());

    let held_path = |hold: &Value| {
        format!(
            "/api/attachments/{}/{}/holds/{}/0",
            w.cord,
            w.table,
            hold["id"].as_str().expect("a hold id")
        )
    };
    for who in [member, owner] {
        let (status, _, body) = w.read(who, &held_path(&hold), None).await;
        assert_eq!((status, body.len()), (StatusCode::OK, bytes.len()));
    }
    for refused in [
        w.read(As::Cookie(&w.outsider_cookie), &held_path(&hold), None)
            .await,
        w.read(As::Cookie(&w.other_cookie), &held_path(&hold), None)
            .await,
        w.read(member, &held_path(&hold).replace("/0", "/1"), None)
            .await,
        w.read(As::Anonymous, &held_path(&hold), None).await,
        // what waits is read by session only
        w.read(As::Token(&w.member_token), &held_path(&hold), None)
            .await,
    ] {
        assert!(
            matches!(
                refused.0,
                StatusCode::NOT_FOUND | StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
            ),
            "{:?}",
            refused.0
        );
    }
    let (status, _, body) = w
        .read(As::Token(&w.member_token), &held_path(&hold), None)
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).expect("a json body")["error"],
        "credential_type_required"
    );

    let (status, approved) = w
        .rpc(
            owner,
            "cord_hold_approve",
            json!({ "cord_id": w.cord, "space_id": w.table, "hold_id": hold["id"], "revision": 0 }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{approved}");
    assert_eq!(approved["result"]["hold"]["state"], "approved");
    assert_eq!(w.attachment_rows().await, 1);
    let (status, ..) = w.read(member, &held_path(&hold), None).await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "a decided hold holds no file"
    );
    // the repeat of its nonce answers the written message, files and all
    let repeat = w
        .create(
            member,
            "",
            "held",
            json!([file(&hash, "a.bin", "application/octet-stream")]),
        )
        .await;
    assert_eq!(repeat["result"]["outcome"], "written", "{repeat}");
    let message = repeat["result"]["message"].clone();
    let (status, _, body) = w.read(owner, &w.path(&message, 0), None).await;
    assert_eq!((status, body.len()), (StatusCode::OK, bytes.len()));

    // refused, its files stay with its words, for its author and deciders,
    // until the refusal is kept past its time
    let other = disk_file(8);
    let other_hash = w
        .upload(member, "b.bin", "application/octet-stream", &other)
        .await;
    let sent = w
        .create(
            member,
            "",
            "refused",
            json!([file(&other_hash, "b.bin", "application/octet-stream")]),
        )
        .await;
    let refused_hold = sent["result"]["hold"].clone();
    let (status, body) = w
        .rpc(
            owner,
            "cord_hold_refuse",
            json!({ "cord_id": w.cord, "space_id": w.table, "hold_id": refused_hold["id"], "revision": refused_hold["revision"] }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(
        body["result"]["hold"]["attachments"],
        refused_hold["attachments"]
    );
    age_fact(&w.db, &other_hash, 24 * 30).await;
    assert!(swept_hashes(&sweep(&w.db, w.facts_dir.path()).await).is_empty());
    for who in [member, owner] {
        let (status, _, body) = w.read(who, &held_path(&refused_hold), None).await;
        assert_eq!((status, body.len()), (StatusCode::OK, other.len()));
    }
    let (status, ..) = w
        .read(As::Cookie(&w.other_cookie), &held_path(&refused_hold), None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // a day short of its time, kept; past it, erased, and its file swept
    age_refusal(
        &w.db,
        &refused_hold,
        CORD_HOLD_REFUSED_KEEP_SECONDS - 24 * 60 * 60,
    )
    .await;
    let swept = sweep(&w.db, w.facts_dir.path()).await;
    assert_eq!((swept.refused_expired, swept_hashes(&swept).len()), (0, 0));
    age_refusal(&w.db, &refused_hold, CORD_HOLD_REFUSED_KEEP_SECONDS + 60).await;
    let swept = sweep(&w.db, w.facts_dir.path()).await;
    assert_eq!(swept.refused_expired, 1);
    assert_eq!(swept_hashes(&swept), [other_hash.as_str()]);
    assert!(!disk_path(w.facts_dir.path(), &other_hash).is_file());
    let (status, ..) = w.read(member, &held_path(&refused_hold), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, listed) = w
        .rpc(member, "cord_hold_list", json!({ "cord_id": w.cord }))
        .await;
    assert_eq!(status, StatusCode::OK, "{listed}");
    assert_eq!(listed["result"]["holds"], json!([]));
    let (status, body) = w
        .rpc(
            owner,
            "cord_hold_approve",
            json!({ "cord_id": w.cord, "space_id": w.table, "hold_id": refused_hold["id"], "revision": 0 }),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let retried = w
        .create(
            member,
            "",
            "refused",
            json!([file(&hash, "a.bin", "application/octet-stream")]),
        )
        .await;
    assert_eq!(reason(&retried), "cord_post_not_approved", "{retried}");

    // a refused edit expires too, and leaves no row
    let (status, held) = w
        .rpc(
            member,
            "cord_chat_message_update",
            json!({ "cord_id": w.cord, "space_id": w.table, "message_id": message["id"], "body": "held words" }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{held}");
    let edit_hold = held["result"]["hold"].clone();
    assert_eq!(edit_hold["act"], "edit", "{held}");
    // what it's about counts the message's files, so the page knows its
    // words may be blank, for its author and its deciders alike
    for who in [member, owner] {
        let (status, read) = w
            .rpc(
                who,
                "cord_hold_context_list",
                json!({ "cord_id": w.cord, "hold_ids": [edit_hold["id"]] }),
            )
            .await;
        assert_eq!(status, StatusCode::OK, "{read}");
        assert_eq!(
            read["result"]["contexts"],
            json!([{
                "hold_id": edit_hold["id"],
                "thread_title": null,
                "replaces": { "title": null, "body": "", "attachment_count": 1 },
                "answers": null,
            }])
        );
    }
    let (status, body) = w
        .rpc(
            owner,
            "cord_hold_refuse",
            json!({ "cord_id": w.cord, "space_id": w.table, "hold_id": edit_hold["id"], "revision": edit_hold["revision"] }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    age_refusal(&w.db, &edit_hold, CORD_HOLD_REFUSED_KEEP_SECONDS + 60).await;
    let swept = sweep(&w.db, w.facts_dir.path()).await;
    assert_eq!(swept.refused_expired, 1);
    let edit_id: Uuid = edit_hold["id"]
        .as_str()
        .expect("a hold id")
        .parse()
        .expect("a uuid");
    let rows: i64 =
        w.db.get()
            .await
            .expect("pool.get")
            .query_one("SELECT count(*) FROM cord_hold WHERE id = $1", &[&edit_id])
            .await
            .expect("count")
            .get(0);
    assert_eq!(rows, 0, "an expired edit leaves no row");
    // and what an expired post was about is no one's to read
    let (status, read) = w
        .rpc(
            owner,
            "cord_hold_context_list",
            json!({ "cord_id": w.cord, "hold_ids": [refused_hold["id"], edit_hold["id"]] }),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{read}");
    assert_eq!(read["result"]["contexts"], json!([]));
}
