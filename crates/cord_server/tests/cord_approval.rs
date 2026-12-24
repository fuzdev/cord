//! Database tests for approval (`cord_server::cord_approval`), what waits
//! (`cord_server::cord_hold_queries`), and their verbs
//! (`cord_server::cord_approval_actions`, `cord_server::cord_hold_actions`),
//! through the spine's dispatcher over the specs `cordd` mounts, chat
//! routed.
//!
//! The switches: who flips each, what each answers and audits, and that a
//! cord made before approval existed reads as on; a space's `posts_wait`,
//! per reader. Then what waits: a member's create and edit held, an owner's
//! and a steward's written; a nonce's repeat answering its hold, and its
//! retry after a refusal or a withdrawal answering `cord_post_not_approved`;
//! a refusal keeping the words for its author and deciders, sent again under
//! the cap, approved after all, or dismissed; the list's readers, never an
//! author outside the cord; the masks; approval writing as the author, at the
//! revision its decider read, and refused for an author who can no longer
//! post there or who decides; an account's other actor deciding none of its
//! posts; the author's own changes, never blank where the message has no
//! file; the cap; and the drops (leave, a ban, a space's
//! delete, a message's delete, an edit written over a held one, a purge).
//!
//! The forum routed the same way: its thread, reply, and edit held for a
//! member and written for an owner and a steward, `posts_wait` in a forum
//! space; each nonce's repeat while waiting, refused, or withdrawn, and a
//! nonce kept to its shape across a held thread and a held reply; approval
//! writing each as the author, refused in a thread locked since or left with
//! no post (the hold kept), written below a parent deleted since; a delete or
//! a written edit dropping a held edit; the author's retitling of a held
//! thread or opening post's edit, and its refusal elsewhere; the cap across
//! the kinds, and leaving and a space's delete dropping forum holds; a held
//! post mentioning no one until its approval resolves its names against the
//! cord as it then stands, and an edit that waits judged by its words alone.
//!
//! What a hold is about (`cord_hold_context_list`): a held chat edit's
//! message, a held reply's parent and thread, a held edit of a reply and of
//! an opening post, a new message and a held thread left out, alike for the
//! author and the deciders; a deleted parent and an emptied thread as they
//! stand; and every mask, alone and mixed in one batch: another member's,
//! another cord's, withdrawn, approved, in a deleted space, of an author
//! whose account is deleted, and a reader who left. An expired one's is in
//! `cord_attachments`.
//!
//! On PostgreSQL, the races: approval against an edit of what waits and
//! against its author's leaving, in both orders; against a purge of its
//! author, the purge first; and holding the counter against the space's
//! delete.

#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use crate::common::{
    CordDispatcher, Remover, account_of, add_member, commit_once_waited_on, create_cord_approving,
    full_chain_db, held_tx, postgres_full_chain_db,
};
use axum::http::StatusCode;
use cord_server::cord_actions::ERROR_CORD_NOT_FOUND;
use cord_server::cord_approval::{
    CordApprovalSwitches, CordSpaceApproval, query_cord_approval_switches,
};
use cord_server::cord_approval_actions::ERROR_CORD_APPROVAL_FORBIDDEN;
use cord_server::cord_authz::CordRole;
use cord_server::cord_chat_actions::ERROR_CORD_CHAT_MESSAGE_BODY_INVALID;
use cord_server::cord_chat_queries::{CordChatMessageTarget, query_cord_chat_message_update};
use cord_server::cord_forum_actions::{
    ERROR_CORD_FORUM_POST_BODY_INVALID, ERROR_CORD_FORUM_THREAD_LOCKED,
    ERROR_CORD_FORUM_THREAD_NOT_FOUND, ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
};
use cord_server::cord_hold_actions::{
    ERROR_CORD_HOLD_AUTHOR_CANNOT_POST, ERROR_CORD_HOLD_CHANGED, ERROR_CORD_HOLD_LIMIT_REACHED,
    ERROR_CORD_HOLD_NOT_FOUND, ERROR_CORD_HOLD_OWN, ERROR_CORD_POST_NOT_APPROVED,
};
use cord_server::cord_hold_queries::{CORD_HOLD_PER_AUTHOR_MAX, query_cord_hold_lock};
use cord_server::cord_member_queries::{cord_offer_check, query_cord_leave};
use cord_server::cord_space_actions::ERROR_CORD_SPACE_NOT_FOUND;
use cord_server::cord_space_write::CordSpaceWriter;
use fuz_db::Pool;
use fuz_testing::{
    RpcResult, assert_rpc_err, assert_rpc_ok, execute_sql, query_scalar, seed_account_actor,
    seed_extra_actor, until_blocked_by, until_lock_waiters,
};
use serde_json::{Value, json};
use uuid::Uuid;

/// A cord whose approval is on, as a new one's is, its people, and a chat
/// space everyone sees.
struct Porch {
    d: CordDispatcher,
    cord: Uuid,
    owner: Uuid,
    steward: Uuid,
    member: Uuid,
    other: Uuid,
    chat: Uuid,
}

impl Porch {
    async fn new(pool: Pool) -> Self {
        let d = CordDispatcher::new(pool.clone());
        let owner = seed_account_actor(&pool, "porch_owner").await.1;
        let steward = seed_account_actor(&pool, "porch_steward").await.1;
        let member = seed_account_actor(&pool, "porch_member").await.1;
        let other = seed_account_actor(&pool, "porch_other").await.1;
        let cord = create_cord_approving(&pool, "the porch", owner).await.id;
        add_member(&pool, cord, steward, CordRole::Steward).await;
        add_member(&pool, cord, member, CordRole::Member).await;
        add_member(&pool, cord, other, CordRole::Member).await;
        let chat = d
            .create_space(
                owner,
                json!({ "cord_id": cord, "kind": "chat", "name": "the table" }),
            )
            .await;
        Self {
            d,
            cord,
            owner,
            steward,
            member,
            other,
            chat,
        }
    }

    const fn pool(&self) -> &Pool {
        &self.d.pool
    }

    async fn send_in(&self, actor: Uuid, space: Uuid, body: &str, nonce: &str) -> Value {
        self.d
            .ok(
                actor,
                "cord_chat_message_create",
                json!({ "cord_id": self.cord, "space_id": space, "body": body, "nonce": nonce }),
            )
            .await
    }

    /// Send `body` to the chat space as `actor` under `nonce`.
    async fn send(&self, actor: Uuid, body: &str, nonce: &str) -> Value {
        self.send_in(actor, self.chat, body, nonce).await
    }

    /// Send as `actor`, expecting it to wait, and answer the hold.
    async fn hold(&self, actor: Uuid, body: &str, nonce: &str) -> Value {
        let sent = self.send(actor, body, nonce).await;
        assert_eq!(sent["outcome"], "waiting", "{sent}");
        sent["hold"].clone()
    }

    fn hold_params(&self, hold: &Value) -> Value {
        json!({ "cord_id": self.cord, "space_id": hold["space_id"], "hold_id": hold["id"] })
    }

    async fn approve(&self, actor: Uuid, hold: &Value) -> RpcResult {
        let mut params = self.hold_params(hold);
        params["revision"] = hold["revision"].clone();
        self.d.call(actor, "cord_hold_approve", params).await
    }

    /// Refuse `hold` as `actor`, at the revision `hold` carries.
    async fn refuse(&self, actor: Uuid, hold: &Value) -> RpcResult {
        let mut params = self.hold_params(hold);
        params["revision"] = hold["revision"].clone();
        self.d.call(actor, "cord_hold_refuse", params).await
    }

    /// Refuse `hold` as `actor`, expecting it refused, and answer the hold.
    async fn refused(&self, actor: Uuid, hold: &Value) -> Value {
        assert_rpc_ok(self.refuse(actor, hold).await)["hold"].clone()
    }

    /// The ids of the holds `actor` lists in the cord.
    async fn listed(&self, actor: Uuid) -> Vec<Value> {
        let listed = self
            .d
            .ok(actor, "cord_hold_list", json!({ "cord_id": self.cord }))
            .await;
        listed["holds"]
            .as_array()
            .expect("a list")
            .iter()
            .map(|hold| hold["id"].clone())
            .collect()
    }

    /// The bodies of the chat space's messages, oldest first.
    async fn bodies(&self) -> Vec<String> {
        let listed = self
            .d
            .ok(
                self.owner,
                "cord_chat_message_list",
                json!({ "cord_id": self.cord, "space_id": self.chat }),
            )
            .await;
        let mut messages: Vec<(i64, String)> = listed["messages"]
            .as_array()
            .expect("a list")
            .iter()
            .map(|m| {
                (
                    m["seq"].as_i64().expect("a seq"),
                    m["body"].as_str().expect("a body").to_owned(),
                )
            })
            .collect();
        messages.sort();
        messages.into_iter().map(|(_, body)| body).collect()
    }

    async fn hold_rows(&self) -> i64 {
        query_scalar(self.pool(), "SELECT count(*) FROM cord_hold", &[]).await
    }
}

/// The metadata of every `event` audited, the oldest first.
async fn audits(pool: &Pool, event: &str) -> Vec<Value> {
    pool.get()
        .await
        .expect("pool.get")
        .query(
            "SELECT metadata::text FROM audit_log WHERE event_type = $1 ORDER BY seq",
            &[&event],
        )
        .await
        .expect("read the audit log")
        .iter()
        .map(|row| serde_json::from_str(&row.get::<_, String>(0)).expect("metadata"))
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_switches_are_their_owners_and_say_who_waits() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let outsider = seed_account_actor(p.pool(), "porch_outsider").await.1;

    // a new cord's switch is on, and a member's posts there wait
    let cord =
        p.d.ok(p.member, "cord_get", json!({ "cord_id": p.cord }))
            .await;
    assert_eq!(cord["cord"]["approval_required"], true);
    let waits = |listed: &Value, name: &str| {
        listed["spaces"]
            .as_array()
            .expect("a list")
            .iter()
            .find(|space| space["name"] == name)
            .map(|space| (space["approval"].clone(), space["posts_wait"].clone()))
            .expect("the space")
    };
    let line =
        p.d.create_space(
            p.owner,
            json!({ "cord_id": p.cord, "kind": "line", "name": "the den" }),
        )
        .await;
    let as_member =
        p.d.ok(p.member, "cord_space_list", json!({ "cord_id": p.cord }))
            .await;
    assert_eq!(waits(&as_member, "the table"), (json!("cord"), json!(true)));
    assert_eq!(waits(&as_member, "the den"), (json!("cord"), json!(false)));
    for exempt in [p.owner, p.steward] {
        let listed =
            p.d.ok(exempt, "cord_space_list", json!({ "cord_id": p.cord }))
                .await;
        assert_eq!(waits(&listed, "the table"), (json!("cord"), json!(false)));
    }

    // only an owner flips the cord's, or a space's
    let cord_off = json!({ "cord_id": p.cord, "approval_required": false });
    let space_always = json!({ "cord_id": p.cord, "space_id": p.chat, "approval": "always" });
    for (method, params) in [
        ("cord_approval_set", &cord_off),
        ("cord_space_approval_set", &space_always),
    ] {
        for refused in [p.steward, p.member] {
            assert_rpc_err(
                &p.d.call(refused, method, params.clone()).await,
                StatusCode::FORBIDDEN,
                ERROR_CORD_APPROVAL_FORBIDDEN,
            );
        }
        assert_rpc_err(
            &p.d.call(outsider, method, params.clone()).await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_NOT_FOUND,
        );
    }
    assert_rpc_err(
        &p.d.call(
            p.owner,
            "cord_space_approval_set",
            json!({ "cord_id": p.cord, "space_id": Uuid::new_v4(), "approval": "always" }),
        )
        .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_SPACE_NOT_FOUND,
    );
    let flipped = p.d.ok(p.owner, "cord_approval_set", cord_off.clone()).await;
    assert_eq!(flipped["cord"]["approval_required"], false);
    // the same again changes nothing, and audits nothing
    p.d.ok(p.owner, "cord_approval_set", cord_off.clone()).await;
    assert_eq!(
        audits(p.pool(), "cord_approval_set").await,
        [json!({ "cord_id": p.cord, "old": true, "new": false })]
    );
    let sent = p.send(p.member, "hello", "off").await;
    assert_eq!(sent["outcome"], "written", "{sent}");

    // a space that always asks: a member's posts wait whatever the cord's
    let flipped =
        p.d.ok(p.owner, "cord_space_approval_set", space_always.clone())
            .await;
    assert_eq!(flipped["space"]["approval"], "always");
    assert_eq!(
        audits(p.pool(), "cord_space_approval_set").await,
        [json!({ "cord_id": p.cord, "space_id": p.chat, "old": "cord", "new": "always" })]
    );
    p.hold(p.member, "wait", "always").await;
    let as_member =
        p.d.ok(p.member, "cord_space_list", json!({ "cord_id": p.cord }))
            .await;
    assert_eq!(
        waits(&as_member, "the table"),
        (json!("always"), json!(true))
    );
    // an owner's posts never wait
    assert_eq!(p.send(p.owner, "mine", "owner").await["outcome"], "written");
    p.d.ok(
        p.owner,
        "cord_space_approval_set",
        json!({ "cord_id": p.cord, "space_id": p.chat, "approval": "cord" }),
    )
    .await;

    assert_eq!(
        p.send(p.steward, "a steward's", "steward").await["outcome"],
        "written"
    );
    let _ = line;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cord_made_before_approval_reads_as_on() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    p.d.ok(
        p.owner,
        "cord_approval_set",
        json!({ "cord_id": p.cord, "approval_required": false }),
    )
    .await;
    // the cord's and the space's data as they stood before approval
    let client = p.pool().get().await.expect("pool.get");
    client
        .execute(
            "UPDATE cell SET data = $2::text::jsonb WHERE id = $1",
            &[&p.cord, &json!({ "name": "the porch" }).to_string()],
        )
        .await
        .expect("strip the cord's switch");
    client
        .execute(
            "UPDATE cell SET data = $2::text::jsonb WHERE id = $1",
            &[
                &p.chat,
                &json!({ "kind": "chat", "name": "the table", "restricted": false }).to_string(),
            ],
        )
        .await
        .expect("strip the space's switch");
    let cord =
        p.d.ok(p.member, "cord_get", json!({ "cord_id": p.cord }))
            .await;
    assert_eq!(cord["cord"]["approval_required"], true);
    let listed =
        p.d.ok(p.member, "cord_space_list", json!({ "cord_id": p.cord }))
            .await;
    assert_eq!(listed["spaces"][0]["approval"], "cord");
    assert_eq!(listed["spaces"][0]["posts_wait"], true);
    p.hold(p.member, "an old cord", "old").await;

    // a space gone reads as both switches on
    let gone = query_cord_approval_switches(&client, Uuid::new_v4())
        .await
        .expect("read the switches");
    assert_eq!(
        gone,
        CordApprovalSwitches {
            cord: true,
            space: CordSpaceApproval::Always,
        }
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_held_create_is_read_decided_and_written_as_its_author() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;

    let hold = p.hold(p.member, "hello @porch_other", "first").await;
    assert_eq!(
        (
            &hold["act"],
            &hold["state"],
            &hold["revision"],
            &hold["author_id"],
            &hold["nonce"]
        ),
        (
            &json!("create"),
            &json!("waiting"),
            &json!(0),
            &json!(p.member),
            &json!("first")
        )
    );
    assert!(p.bodies().await.is_empty(), "nothing is written");
    // the repeat answers the same hold, holding nothing more
    let again = p.hold(p.member, "hello again", "first").await;
    assert_eq!(again, hold);
    assert_eq!(p.hold_rows().await, 1);

    // read by its author and the deciders alone
    assert_eq!(p.listed(p.member).await, [hold["id"].clone()]);
    assert_eq!(p.listed(p.owner).await, [hold["id"].clone()]);
    assert_eq!(p.listed(p.steward).await, [hold["id"].clone()]);
    assert!(p.listed(p.other).await.is_empty());
    let scoped =
        p.d.ok(
            p.owner,
            "cord_hold_list",
            json!({ "cord_id": p.cord, "space_id": p.chat }),
        )
        .await;
    assert_eq!(scoped["holds"].as_array().map(Vec::len), Some(1));

    // another member: no such hold, as for a missing one
    assert_rpc_err(
        &p.refuse(p.other, &hold).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
    assert_rpc_err(
        &p.d.call(p.other, "cord_hold_withdraw", p.hold_params(&hold))
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
    assert_rpc_err(
        &p.approve(p.other, &hold).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
    // its author can't approve it, and a decider can't withdraw it
    assert_rpc_err(
        &p.approve(p.member, &hold).await,
        StatusCode::FORBIDDEN,
        ERROR_CORD_HOLD_OWN,
    );
    assert_rpc_err(
        &p.d.call(p.owner, "cord_hold_withdraw", p.hold_params(&hold))
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
    // a stale revision is refused
    let mut stale = hold.clone();
    stale["revision"] = json!(3);
    assert_rpc_err(
        &p.approve(p.steward, &stale).await,
        StatusCode::CONFLICT,
        ERROR_CORD_HOLD_CHANGED,
    );

    // a steward approves: written as the member, the nonce carried
    let approved = assert_rpc_ok(p.approve(p.steward, &hold).await);
    assert_eq!(approved["hold"]["state"], "approved");
    assert_eq!(approved["hold"]["body"], "");
    assert_eq!(p.bodies().await, ["hello @porch_other"]);
    let repeat = p.send(p.member, "hello", "first").await;
    assert_eq!(repeat["outcome"], "written", "{repeat}");
    let message = &repeat["message"];
    assert_eq!(
        (&message["author_id"], &message["nonce"]),
        (&json!(p.member), &json!("first"))
    );
    // the mention resolved afresh, as the author's write would
    assert_eq!(message["mentions"], json!([p.other]));
    assert_eq!(p.hold_rows().await, 0);
    assert!(p.listed(p.owner).await.is_empty());
    let audited = audits(p.pool(), "cord_hold_approve").await;
    assert_eq!(
        audited,
        [json!({
            "cord_id": p.cord,
            "space_id": p.chat,
            "hold_id": hold["id"],
            "author_id": p.member,
            "act": "create",
            "edits_id": null,
        })]
    );
    // decided once
    assert_rpc_err(
        &p.approve(p.owner, &hold).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refusal_keeps_the_words_for_its_author_and_deciders() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;

    let refused = p.hold(p.member, "the words", "refused").await;
    let closed = p.refused(p.owner, &refused).await;
    // a refusal is a change: the revision moves
    assert_eq!(
        (&closed["state"], &closed["body"], &closed["revision"]),
        (&json!("refused"), &json!("the words"), &json!(1))
    );
    let audited = audits(p.pool(), "cord_hold_refuse").await;
    assert_eq!(audited.len(), 1);
    assert!(
        !audited[0].to_string().contains("the words"),
        "never the words: {}",
        audited[0]
    );
    // read, marked, by its author and its deciders alone, and nothing of
    // who refused it
    for reader in [p.member, p.owner, p.steward] {
        let listed =
            p.d.ok(reader, "cord_hold_list", json!({ "cord_id": p.cord }))
                .await;
        assert_eq!(listed["holds"], json!([closed]), "{reader}");
    }
    assert!(p.listed(p.other).await.is_empty());
    assert!(!closed.to_string().contains(&p.owner.to_string()));
    // the stale retry, a second refusal, and the author's change after it
    assert_rpc_err(
        &p.d.call(
            p.member,
            "cord_chat_message_create",
            json!({ "cord_id": p.cord, "space_id": p.chat, "body": "again", "nonce": "refused" }),
        )
        .await,
        StatusCode::CONFLICT,
        ERROR_CORD_POST_NOT_APPROVED,
    );
    // a second decider's copy from before the refusal learns it changed;
    // refused already at the revision named, it's no hold to refuse
    assert_rpc_err(
        &p.refuse(p.steward, &refused).await,
        StatusCode::CONFLICT,
        ERROR_CORD_HOLD_CHANGED,
    );
    assert_rpc_err(
        &p.refuse(p.steward, &closed).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
    let mut params = p.hold_params(&refused);
    params["body"] = json!("the words, kinder");
    let sent_again = p.d.ok(p.member, "cord_hold_update", params).await;
    assert_eq!(
        (
            &sent_again["hold"]["state"],
            &sent_again["hold"]["revision"],
            &sent_again["hold"]["body"]
        ),
        (&json!("waiting"), &json!(2), &json!("the words, kinder"))
    );
    // a retry of the send answers it waiting again
    assert_eq!(p.hold(p.member, "again", "refused").await["revision"], 2);

    // a decider undoes a refusal by approving it at the refusal's revision;
    // an approval or a refusal naming the revision read before it learns it
    // changed, so neither overrules the refusal unseen
    let refused_again = p.refused(p.owner, &sent_again["hold"]).await;
    assert_eq!(refused_again["revision"], 3);
    assert_rpc_err(
        &p.approve(p.steward, &sent_again["hold"]).await,
        StatusCode::CONFLICT,
        ERROR_CORD_HOLD_CHANGED,
    );
    assert_rpc_err(
        &p.refuse(p.steward, &sent_again["hold"]).await,
        StatusCode::CONFLICT,
        ERROR_CORD_HOLD_CHANGED,
    );
    assert_eq!(audits(p.pool(), "cord_hold_refuse").await.len(), 2);
    let approved = assert_rpc_ok(p.approve(p.steward, &refused_again).await);
    assert_eq!(
        (&approved["hold"]["state"], &approved["hold"]["revision"]),
        (&json!("approved"), &json!(4))
    );
    assert_eq!(p.bodies().await, ["the words, kinder"]);

    // dismissed by its author, the words are erased at once, and the nonce
    // stays not approved
    let dismissed = p.hold(p.member, "never mind", "dismissed").await;
    p.refused(p.steward, &dismissed).await;
    let gone =
        p.d.ok(p.member, "cord_hold_withdraw", p.hold_params(&dismissed))
            .await;
    // held, refused, dismissed: each a change
    assert_eq!(
        (
            &gone["hold"]["state"],
            &gone["hold"]["body"],
            &gone["hold"]["revision"]
        ),
        (&json!("withdrawn"), &json!(""), &json!(2))
    );
    assert!(p.listed(p.member).await.is_empty());
    assert!(p.listed(p.owner).await.is_empty());
    assert_rpc_err(
        &p.approve(p.owner, &dismissed).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );

    // withdrawn while it waits, erased at once too
    let withdrawn = p.hold(p.member, "on second thought", "withdrawn").await;
    // a decider withdraws nothing of others'
    assert_rpc_err(
        &p.d.call(p.owner, "cord_hold_withdraw", p.hold_params(&withdrawn))
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
    let closed =
        p.d.ok(p.member, "cord_hold_withdraw", p.hold_params(&withdrawn))
            .await;
    assert_eq!(
        (&closed["hold"]["state"], &closed["hold"]["body"]),
        (&json!("withdrawn"), &json!(""))
    );
    for nonce in ["dismissed", "withdrawn"] {
        assert_rpc_err(
            &p.d.call(
                p.member,
                "cord_chat_message_create",
                json!({ "cord_id": p.cord, "space_id": p.chat, "body": "again", "nonce": nonce }),
            )
            .await,
            StatusCode::CONFLICT,
            ERROR_CORD_POST_NOT_APPROVED,
        );
    }
    let kept: Vec<(String, String)> = p
        .pool()
        .get()
        .await
        .expect("pool.get")
        .query("SELECT closed_as, body FROM cord_hold ORDER BY nonce", &[])
        .await
        .expect("read the holds")
        .iter()
        .map(|row| (row.get(0), row.get(1)))
        .collect();
    assert_eq!(
        kept,
        [
            ("withdrawn".to_owned(), String::new()),
            ("withdrawn".to_owned(), String::new())
        ]
    );
    assert_eq!(audits(p.pool(), "cord_hold_refuse").await.len(), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refusal_of_words_changed_since_they_were_read_changes_nothing() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;

    let read = p.hold(p.member, "the first words", "changed").await;
    let mut params = p.hold_params(&read);
    params["body"] = json!("the second words");
    let changed = p.d.ok(p.member, "cord_hold_update", params).await["hold"].clone();
    assert_eq!(changed["revision"], 1);
    // the decider read the first words: their refusal is refused, and
    // nothing is refused, audited, or changed
    assert_rpc_err(
        &p.refuse(p.owner, &read).await,
        StatusCode::CONFLICT,
        ERROR_CORD_HOLD_CHANGED,
    );
    assert!(audits(p.pool(), "cord_hold_refuse").await.is_empty());
    let listed =
        p.d.ok(p.member, "cord_hold_list", json!({ "cord_id": p.cord }))
            .await;
    assert_eq!(listed["holds"], json!([changed]));
    // at the revision they read now, it's refused
    assert_eq!(p.refused(p.owner, &changed).await["revision"], 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refusal_is_sent_again_only_under_the_cap() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let refused = p.hold(p.member, "first", "first").await;
    p.refused(p.owner, &refused).await;
    // a refused one doesn't count
    for n in 0..CORD_HOLD_PER_AUTHOR_MAX {
        p.hold(p.member, "one more", &format!("n{n}")).await;
    }
    let mut params = p.hold_params(&refused);
    params["body"] = json!("first, again");
    assert_rpc_err(
        &p.d.call(p.member, "cord_hold_update", params.clone()).await,
        StatusCode::CONFLICT,
        ERROR_CORD_HOLD_LIMIT_REACHED,
    );
    // still refused, its words kept
    let listed =
        p.d.ok(p.member, "cord_hold_list", json!({ "cord_id": p.cord }))
            .await;
    assert_eq!(
        (&listed["holds"][0]["state"], &listed["holds"][0]["body"]),
        (&json!("refused"), &json!("first"))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_list_reads_no_hold_of_an_author_outside_the_cord() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let outsider = seed_account_actor(p.pool(), "porch_outsider").await.1;
    let kept = p.hold(p.member, "mine", "mine").await;
    // a row no verb writes: its author holds no grant in the cord
    execute_sql(
        p.pool(),
        "INSERT INTO cord_hold (cord_id, space_id, author_id, act, body, nonce)
             VALUES ($1, $2, $3, 'create', 'stray', 'stray')",
        &[&p.cord, &p.chat, &outsider],
    )
    .await;
    assert_eq!(p.hold_rows().await, 2);
    for reader in [p.owner, p.steward] {
        assert_eq!(p.listed(reader).await, [kept["id"].clone()]);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_author_changes_what_waits_and_nobody_decides_their_own() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;

    let hold = p.hold(p.member, "first words", "changing").await;
    let update = |body: &str| {
        let mut params = p.hold_params(&hold);
        params["body"] = json!(body);
        params
    };
    let changed =
        p.d.ok(p.member, "cord_hold_update", update("  second words "))
            .await;
    assert_eq!(
        (&changed["hold"]["body"], &changed["hold"]["revision"]),
        (&json!("second words"), &json!(1))
    );
    // the same words change nothing
    let same =
        p.d.ok(p.member, "cord_hold_update", update("second words"))
            .await;
    assert_eq!(same["hold"]["revision"], 1);
    assert_rpc_err(
        &p.d.call(p.member, "cord_hold_update", update("  ")).await,
        StatusCode::BAD_REQUEST,
        ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
    );
    for someone in [p.other, p.owner] {
        assert_rpc_err(
            &p.d.call(someone, "cord_hold_update", update("theirs"))
                .await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_HOLD_NOT_FOUND,
        );
    }
    // the decider read revision 0: refused; read again, approved
    assert_rpc_err(
        &p.approve(p.owner, &hold).await,
        StatusCode::CONFLICT,
        ERROR_CORD_HOLD_CHANGED,
    );
    assert_rpc_ok(p.approve(p.owner, &changed["hold"]).await);
    assert_eq!(p.bodies().await, ["second words"]);

    // a member made steward still waits on what they held before, and
    // decides none of it
    let mine = p.hold(p.member, "before", "before-promotion").await;
    p.d.ok(
        p.owner,
        "cord_member_role_set",
        json!({ "cord_id": p.cord, "actor_id": p.member, "role": "cord_steward" }),
    )
    .await;
    assert_rpc_err(
        &p.approve(p.member, &mine).await,
        StatusCode::FORBIDDEN,
        ERROR_CORD_HOLD_OWN,
    );
    assert_rpc_err(
        &p.refuse(p.member, &mine).await,
        StatusCode::FORBIDDEN,
        ERROR_CORD_HOLD_OWN,
    );
    // and their posts no longer wait
    assert_eq!(
        p.send(p.member, "now", "after-promotion").await["outcome"],
        "written"
    );
    assert_rpc_ok(p.approve(p.steward, &mine).await);
}

/// "Their own" is the account's: a steward who is another actor of the
/// author's account approves and refuses none of its posts. Withdrawing
/// stays the author's alone, and another account still decides.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_account_decides_no_post_of_its_other_actor() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let first = p.hold(p.member, "one", "alt-one").await;
    let second = p.hold(p.member, "two", "alt-two").await;
    let third = p.hold(p.member, "three", "alt-three").await;
    let account = account_of(p.pool(), p.member).await;
    let alt = seed_extra_actor(p.pool(), account, "porch member alt").await;
    add_member(p.pool(), p.cord, alt, CordRole::Steward).await;
    // an account with two actors names which one acts
    let call = |actor: Uuid, method: &'static str, hold: &Value, extra: Value| {
        let mut params = crate::common::with_params(p.hold_params(hold), extra);
        params["acting"] = json!(actor);
        p.d.call(actor, method, params)
    };

    for method in ["cord_hold_approve", "cord_hold_refuse"] {
        assert_rpc_err(
            &call(alt, method, &first, json!({ "revision": 0 })).await,
            StatusCode::FORBIDDEN,
            ERROR_CORD_HOLD_OWN,
        );
    }
    assert_eq!(p.hold_rows().await, 3);
    assert!(p.bodies().await.is_empty());

    assert_rpc_err(
        &call(alt, "cord_hold_withdraw", &first, json!({})).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
    let withdrawn = assert_rpc_ok(call(p.member, "cord_hold_withdraw", &first, json!({})).await);
    assert_eq!(withdrawn["hold"]["state"], "withdrawn");

    assert_rpc_ok(p.approve(p.steward, &second).await);
    assert_eq!(p.bodies().await, ["two"]);
    assert_eq!(p.refused(p.steward, &third).await["state"], "refused");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_edit_waits_beside_the_message_it_would_change() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    p.d.ok(
        p.owner,
        "cord_approval_set",
        json!({ "cord_id": p.cord, "approval_required": false }),
    )
    .await;
    let written = p.send(p.member, "as written", "edited").await;
    let message = written["message"].clone();
    p.d.ok(
        p.owner,
        "cord_approval_set",
        json!({ "cord_id": p.cord, "approval_required": true }),
    )
    .await;
    let edit = |body: &str| json!({ "cord_id": p.cord, "space_id": p.chat, "message_id": message["id"], "body": body });
    let first =
        p.d.ok(p.member, "cord_chat_message_update", edit("changed once"))
            .await;
    assert_eq!(first["outcome"], "waiting", "{first}");
    let hold = first["hold"].clone();
    assert_eq!(
        (
            &hold["act"],
            &hold["edits_id"],
            &hold["edits_revision"],
            &hold["nonce"]
        ),
        (
            &json!("edit"),
            &message["id"],
            &message["revision"],
            &json!(null)
        )
    );
    assert_eq!(message["revision"], 0);
    assert_eq!(p.bodies().await, ["as written"]);
    // another edit replaces the words waiting
    let second =
        p.d.ok(p.member, "cord_chat_message_update", edit("changed twice"))
            .await;
    assert_eq!(
        (
            &second["hold"]["id"],
            &second["hold"]["revision"],
            &second["hold"]["body"],
            &second["hold"]["edits_revision"]
        ),
        (&hold["id"], &json!(1), &json!("changed twice"), &json!(0))
    );
    // the written words again, with an edit waiting: nothing is left to
    // approve, so the edit is withdrawn and the message answered as it stands
    let same =
        p.d.ok(p.member, "cord_chat_message_update", edit("as written"))
            .await;
    assert_eq!(
        (&same["outcome"], &same["message"]["revision"]),
        (&json!("written"), &json!(0)),
        "{same}"
    );
    assert_eq!(p.hold_rows().await, 0);
    assert_rpc_err(
        &p.approve(p.owner, &second["hold"]).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
    let same =
        p.d.ok(p.member, "cord_chat_message_update", edit("changed twice"))
            .await;
    assert_ne!(same["hold"]["id"], hold["id"]);
    assert_eq!(same["hold"]["revision"], 0);
    let approved = assert_rpc_ok(p.approve(p.owner, &same["hold"]).await);
    assert_eq!(approved["hold"]["state"], "approved");
    let listed =
        p.d.ok(
            p.member,
            "cord_chat_message_list",
            json!({ "cord_id": p.cord, "space_id": p.chat }),
        )
        .await;
    assert_eq!(
        (
            &listed["messages"][0]["body"],
            &listed["messages"][0]["revision"]
        ),
        (&json!("changed twice"), &json!(1))
    );

    // a delete drops the edit waiting on it
    let waiting =
        p.d.ok(p.member, "cord_chat_message_update", edit("never shown"))
            .await;
    assert_eq!(waiting["outcome"], "waiting");
    // held over the approved edit's revision, which a client tells it by
    assert_eq!(waiting["hold"]["edits_revision"], 1);
    p.d.ok(
        p.member,
        "cord_chat_message_delete",
        json!({ "cord_id": p.cord, "space_id": p.chat, "message_id": message["id"] }),
    )
    .await;
    assert_eq!(p.hold_rows().await, 0);
    assert_rpc_err(
        &p.approve(p.owner, &waiting["hold"]).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_edit_written_drops_the_one_held_so_older_words_never_win() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let approval = |on: bool| json!({ "cord_id": p.cord, "approval_required": on });
    p.d.ok(p.owner, "cord_approval_set", approval(false)).await;
    let message = p.send(p.member, "v0", "versions").await["message"].clone();
    p.d.ok(p.owner, "cord_approval_set", approval(true)).await;
    let edit = |body: &str| json!({ "cord_id": p.cord, "space_id": p.chat, "message_id": message["id"], "body": body });

    // an edit back to the written words, with none waiting, waits for nothing
    let same =
        p.d.ok(p.member, "cord_chat_message_update", edit("v0"))
            .await;
    assert_eq!(same["outcome"], "written", "{same}");
    assert_eq!(same["message"]["revision"], 0);
    assert_eq!(p.hold_rows().await, 0);
    // a blank edit of a message with no file is refused, sent or held
    assert_rpc_err(
        &p.d.call(p.member, "cord_chat_message_update", edit("  "))
            .await,
        StatusCode::BAD_REQUEST,
        ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
    );
    let v1 =
        p.d.ok(p.member, "cord_chat_message_update", edit("v1"))
            .await["hold"]
            .clone();
    let mut blank = p.hold_params(&v1);
    blank["body"] = json!("  ");
    assert_rpc_err(
        &p.d.call(p.member, "cord_hold_update", blank).await,
        StatusCode::BAD_REQUEST,
        ERROR_CORD_CHAT_MESSAGE_BODY_INVALID,
    );

    // approval turned off, the author's next edit is written, and the one
    // waiting goes, so approving it can't put the older words back
    p.d.ok(p.owner, "cord_approval_set", approval(false)).await;
    let v2 =
        p.d.ok(p.member, "cord_chat_message_update", edit("v2"))
            .await;
    assert_eq!(v2["outcome"], "written", "{v2}");
    assert_eq!(p.hold_rows().await, 0);
    assert_rpc_err(
        &p.approve(p.owner, &v1).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
    assert_eq!(p.bodies().await, ["v2"]);

    // a refused edit goes the same way, even for an edit that changes
    // nothing
    p.d.ok(p.owner, "cord_approval_set", approval(true)).await;
    let v3 =
        p.d.ok(p.member, "cord_chat_message_update", edit("v3"))
            .await["hold"]
            .clone();
    p.refused(p.owner, &v3).await;
    // edited again while approval is asked, the refused edit is sent again
    let v4 =
        p.d.ok(p.member, "cord_chat_message_update", edit("v4"))
            .await["hold"]
            .clone();
    assert_eq!(
        (&v4["id"], &v4["state"], &v4["revision"]),
        // held, refused, sent again: each a change
        (&v3["id"], &json!("waiting"), &json!(2))
    );
    // held over the written v2, sent again over it too
    assert_eq!(
        (
            &v1["edits_revision"],
            &v3["edits_revision"],
            &v4["edits_revision"]
        ),
        (&json!(0), &json!(1), &json!(1))
    );
    p.refused(p.owner, &v4).await;
    p.d.ok(p.owner, "cord_approval_set", approval(false)).await;
    let unchanged =
        p.d.ok(p.member, "cord_chat_message_update", edit("v2"))
            .await;
    assert_eq!(unchanged["message"]["revision"], 1);
    assert_eq!(p.hold_rows().await, 0);
    assert_rpc_err(
        &p.approve(p.owner, &v4).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
    assert_eq!(p.bodies().await, ["v2"]);

    // an author made steward, whose edits no longer wait, drops theirs too
    p.d.ok(p.owner, "cord_approval_set", approval(true)).await;
    let v5 =
        p.d.ok(p.member, "cord_chat_message_update", edit("v5"))
            .await["hold"]
            .clone();
    p.d.ok(
        p.owner,
        "cord_member_role_set",
        json!({ "cord_id": p.cord, "actor_id": p.member, "role": "cord_steward" }),
    )
    .await;
    assert_eq!(
        p.d.ok(p.member, "cord_chat_message_update", edit("v6"))
            .await["outcome"],
        "written"
    );
    assert_rpc_err(
        &p.approve(p.owner, &v5).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
    assert_eq!(p.bodies().await, ["v6"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_author_holds_no_more_than_the_cap() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let other_chat =
        p.d.create_space(
            p.owner,
            json!({ "cord_id": p.cord, "kind": "chat", "name": "the side table" }),
        )
        .await;
    for n in 0..CORD_HOLD_PER_AUTHOR_MAX {
        // the cap counts across the cord's spaces
        let space = if n % 2 == 0 { p.chat } else { other_chat };
        let sent = p
            .send_in(p.member, space, "one more", &format!("n{n}"))
            .await;
        assert_eq!(sent["outcome"], "waiting", "{sent}");
    }
    let past =
        p.d.call(
            p.member,
            "cord_chat_message_create",
            json!({ "cord_id": p.cord, "space_id": p.chat, "body": "past it", "nonce": "past" }),
        )
        .await;
    assert_rpc_err(&past, StatusCode::CONFLICT, ERROR_CORD_HOLD_LIMIT_REACHED);
    // a repeat of one held still answers it
    p.hold(p.member, "one more", "n0").await;
    // another member's are their own
    p.hold(p.other, "mine", "other").await;
    // one decided frees a place
    let first =
        p.d.ok(p.member, "cord_hold_list", json!({ "cord_id": p.cord }))
            .await["holds"][0]
            .clone();
    p.d.ok(p.member, "cord_hold_withdraw", p.hold_params(&first))
        .await;
    p.hold(p.member, "now it fits", "fits").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn leaving_a_ban_a_space_delete_and_a_purge_drop_what_waits() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let banned = seed_account_actor(p.pool(), "porch_banned").await.1;
    add_member(p.pool(), p.cord, banned, CordRole::Member).await;
    let purged = seed_account_actor(p.pool(), "porch_purged").await.1;
    add_member(p.pool(), p.cord, purged, CordRole::Member).await;
    let side =
        p.d.create_space(
            p.owner,
            json!({ "cord_id": p.cord, "kind": "chat", "name": "the side table" }),
        )
        .await;

    let left = p.hold(p.member, "leaving", "left").await;
    let ban = p.hold(banned, "banned", "banned").await;
    let gone = p.hold(purged, "purged", "purged").await;
    let in_side = p.send_in(p.other, side, "aside", "side").await["hold"].clone();
    let kept = p.hold(p.other, "kept", "kept").await;
    assert_eq!(p.hold_rows().await, 5);

    p.d.ok(p.member, "cord_leave", json!({ "cord_id": p.cord }))
        .await;
    p.d.ok(
        p.owner,
        "cord_member_ban",
        json!({ "cord_id": p.cord, "actor_id": banned }),
    )
    .await;
    p.d.ok(
        p.owner,
        "cord_space_delete",
        json!({ "cord_id": p.cord, "space_id": side }),
    )
    .await;
    Remover::seed(p.pool())
        .await
        .purge(p.pool(), account_of(p.pool(), purged).await)
        .await
        .expect("the purge commits");
    assert_eq!(p.hold_rows().await, 1);
    assert_eq!(p.listed(p.owner).await, [kept["id"].clone()]);
    for hold in [&left, &ban, &gone] {
        assert_rpc_err(
            &p.approve(p.owner, hold).await,
            StatusCode::NOT_FOUND,
            ERROR_CORD_HOLD_NOT_FOUND,
        );
    }
    assert_rpc_err(
        &p.approve(p.owner, &in_side).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_SPACE_NOT_FOUND,
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_author_who_can_no_longer_post_there_is_never_written_for() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let nook =
        p.d.create_space(
            p.owner,
            json!({
                "cord_id": p.cord,
                "kind": "chat",
                "name": "the nook",
                "restricted": true,
                "actor_ids": [p.member],
            }),
        )
        .await;
    let hold = p.send_in(p.member, nook, "in the nook", "nook").await["hold"].clone();
    // the author sees it until they're taken off the space's list
    assert_eq!(p.listed(p.member).await, [hold["id"].clone()]);
    p.d.ok(
        p.owner,
        "cord_space_member_remove",
        json!({ "cord_id": p.cord, "space_id": nook, "actor_ids": [p.member] }),
    )
    .await;
    assert!(p.listed(p.member).await.is_empty());
    assert_eq!(p.listed(p.owner).await, [hold["id"].clone()]);
    assert_rpc_err(
        &p.approve(p.owner, &hold).await,
        StatusCode::CONFLICT,
        ERROR_CORD_HOLD_AUTHOR_CANNOT_POST,
    );
    // refused instead
    p.refused(p.owner, &hold).await;
}

/// A held edit of `message` by its author `writer`, in a transaction the
/// caller holds: the counter and the message's row, then the hold's.
async fn edit_in(
    tx: &deadpool_postgres::Transaction<'_>,
    writer: CordSpaceWriter,
    message: Uuid,
    body: &str,
) {
    let sent = query_cord_chat_message_update(
        tx,
        &CordChatMessageTarget {
            writer,
            message_id: message,
        },
        body,
    )
    .await
    .expect("the edit");
    assert!(sent.waiting().is_some(), "the edit waits");
}

/// Lock the hold `hold` names `FOR UPDATE` in `tx`: where an approval's
/// last step waits, holding everything before it.
async fn block_at_hold(tx: &deadpool_postgres::Transaction<'_>, hold: &Value) {
    query_cord_hold_lock(
        tx,
        serde_json::from_value(hold["space_id"].clone()).expect("a space id"),
        serde_json::from_value(hold["id"].clone()).expect("a hold id"),
    )
    .await
    .expect("the lock")
    .expect("the hold");
}

/// Approval racing an edit of the edit it would write: an edit holding the
/// message's row first, the approval waits on it and finds the words
/// changed; an approval holding it first, the edit waits, then holds anew
/// over the written words.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: waits on row locks"]
async fn approval_and_an_edit_of_what_waits_meet_at_the_message() {
    let db = postgres_full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let pool = p.pool();
    p.d.ok(
        p.owner,
        "cord_approval_set",
        json!({ "cord_id": p.cord, "approval_required": false }),
    )
    .await;
    let message: Uuid = serde_json::from_value(
        p.send(p.member, "as written", "raced").await["message"]["id"].clone(),
    )
    .expect("an id");
    p.d.ok(
        p.owner,
        "cord_approval_set",
        json!({ "cord_id": p.cord, "approval_required": true }),
    )
    .await;
    let writer = CordSpaceWriter {
        cord_id: p.cord,
        space_id: p.chat,
        actor_id: p.member,
        account_id: account_of(pool, p.member).await,
    };
    let edit = |body: &str| json!({ "cord_id": p.cord, "space_id": p.chat, "message_id": message, "body": body });
    let hold =
        p.d.ok(p.member, "cord_chat_message_update", edit("first"))
            .await["hold"]
            .clone();

    // the edit first: the approval read revision 0, the edit makes it 1
    held_tx!(pool, editing);
    edit_in(&editing, writer, message, "second").await;
    let approving = p.d.spawn_call(p.owner, "cord_hold_approve", {
        let mut params = p.hold_params(&hold);
        params["revision"] = json!(0);
        params
    });
    let approved =
        commit_once_waited_on(pool, editing, approving, "the approval waits on the edit").await;
    assert_rpc_err(&approved, StatusCode::CONFLICT, ERROR_CORD_HOLD_CHANGED);
    assert_eq!(p.bodies().await, ["as written"]);

    // the approval first, holding the message's row: the edit waits on it,
    // then holds anew over what's written
    held_tx!(pool, blocker, blocker_pid);
    block_at_hold(&blocker, &hold).await;
    let approving = p.d.spawn_call(p.owner, "cord_hold_approve", {
        let mut params = p.hold_params(&hold);
        params["revision"] = json!(1);
        params
    });
    until_blocked_by(pool, blocker_pid, "the approval waits at the hold").await;
    let editing =
        p.d.spawn_call(p.member, "cord_chat_message_update", edit("third"));
    until_lock_waiters(pool, 2, "the edit waits on the approval").await;
    blocker.commit().await.expect("the blocker commits");
    assert_rpc_ok(approving.await.expect("the approval task"));
    let edited = assert_rpc_ok(editing.await.expect("the edit task"));
    assert_eq!(edited["outcome"], "waiting", "{edited}");
    assert_ne!(edited["hold"]["id"], hold["id"]);
    assert_eq!(
        (&edited["hold"]["revision"], &edited["hold"]["body"]),
        (&json!(0), &json!("third"))
    );
    assert_eq!(p.bodies().await, ["second"]);
}

/// Approval racing a purge of the hold's author: the purge first, the
/// approval waits on the author's account and finds the hold gone with
/// them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: waits on row locks"]
async fn approval_waits_out_a_purge_of_the_author() {
    let db = postgres_full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let hold = p.hold(p.member, "before the purge", "purged").await;
    let pool = p.pool();
    let account = account_of(pool, p.member).await;
    let remover = Remover::seed(pool).await;
    held_tx!(pool, purge, purge_pid);
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's locks");
    let approving = p.d.spawn_call(p.owner, "cord_hold_approve", {
        let mut params = p.hold_params(&hold);
        params["revision"] = json!(0);
        params
    });
    until_blocked_by(pool, purge_pid, "the approval waits on the purge").await;
    remover
        .cascade(&purge, account)
        .await
        .expect("the purge's cascade");
    purge.commit().await.expect("the purge commits");
    let approved = approving.await.expect("the approval task");
    assert_rpc_err(&approved, StatusCode::NOT_FOUND, ERROR_CORD_HOLD_NOT_FOUND);
    assert!(p.bodies().await.is_empty());
    assert_eq!(p.hold_rows().await, 0);
}

/// Approval racing the author's leaving: the leave first, the approval waits
/// at the hold it dropped and writes nothing; the approval first, the leave
/// waits at the hold, then commits after what was written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: waits on row locks"]
async fn approval_and_a_leave_meet_at_the_hold() {
    let db = postgres_full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let pool = p.pool();

    let hold = p.hold(p.member, "before leaving", "leaving").await;
    held_tx!(pool, leaving);
    let db = fuz_db::ActionDb::Tx(&leaving);
    let check = cord_offer_check(&db);
    query_cord_leave(&leaving, &check, p.cord, p.member)
        .await
        .expect("the leave");
    let approving = p.d.spawn_call(p.owner, "cord_hold_approve", {
        let mut params = p.hold_params(&hold);
        params["revision"] = json!(0);
        params
    });
    let approved =
        commit_once_waited_on(pool, leaving, approving, "the approval waits on the leave").await;
    assert_rpc_err(&approved, StatusCode::NOT_FOUND, ERROR_CORD_HOLD_NOT_FOUND);
    assert!(p.bodies().await.is_empty());

    let hold = p.hold(p.other, "before leaving", "leaving").await;
    held_tx!(pool, blocker, blocker_pid);
    block_at_hold(&blocker, &hold).await;
    let approving = p.d.spawn_call(p.owner, "cord_hold_approve", {
        let mut params = p.hold_params(&hold);
        params["revision"] = json!(0);
        params
    });
    until_blocked_by(pool, blocker_pid, "the approval waits at the hold").await;
    let leaving =
        p.d.spawn_call(p.other, "cord_leave", json!({ "cord_id": p.cord }));
    until_lock_waiters(pool, 2, "the leave waits at the hold").await;
    blocker.commit().await.expect("the blocker commits");
    assert_rpc_ok(approving.await.expect("the approval task"));
    assert_rpc_ok(leaving.await.expect("the leave task"));
    assert_eq!(p.bodies().await, ["before leaving"]);
    assert_eq!(p.hold_rows().await, 0);
}

/// Approval racing the space's delete: the approval holding the counter
/// first, the delete waits on it and drops the space after what was
/// written; the delete first, the approval finds no space.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "postgres-only: waits on row locks"]
async fn approval_and_a_space_delete_meet_at_the_counter() {
    let db = postgres_full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let pool = p.pool();

    let first = p.hold(p.member, "just in time", "in-time").await;
    let late = p.hold(p.other, "too late", "late").await;
    held_tx!(pool, blocker, blocker_pid);
    block_at_hold(&blocker, &first).await;
    let approving = p.d.spawn_call(p.owner, "cord_hold_approve", {
        let mut params = p.hold_params(&first);
        params["revision"] = json!(0);
        params
    });
    until_blocked_by(pool, blocker_pid, "the approval waits at the hold").await;
    let deleting = p.d.spawn_call(
        p.owner,
        "cord_space_delete",
        json!({ "cord_id": p.cord, "space_id": p.chat }),
    );
    until_lock_waiters(pool, 2, "the delete waits on the approval").await;
    blocker.commit().await.expect("the blocker commits");
    assert_rpc_ok(approving.await.expect("the approval task"));
    assert_rpc_ok(deleting.await.expect("the delete task"));
    assert_eq!(p.hold_rows().await, 0);
    let approved = p.approve(p.owner, &late).await;
    assert_rpc_err(&approved, StatusCode::NOT_FOUND, ERROR_CORD_SPACE_NOT_FOUND);
}

// -- The forum ----------------------------------------------------------------

/// A forum space on the porch, everyone's, and the forum's calls on it.
struct Board<'a> {
    p: &'a Porch,
    space: Uuid,
}

impl<'a> Board<'a> {
    async fn new(p: &'a Porch, name: &str) -> Self {
        let space =
            p.d.create_space(
                p.owner,
                json!({ "cord_id": p.cord, "kind": "forum", "name": name }),
            )
            .await;
        Self { p, space }
    }

    fn params(&self, extra: Value) -> Value {
        crate::common::with_params(
            json!({ "cord_id": self.p.cord, "space_id": self.space }),
            extra,
        )
    }

    async fn thread_call(&self, actor: Uuid, title: &str, nonce: &str) -> RpcResult {
        self.p
            .d
            .call(
                actor,
                "cord_forum_thread_create",
                self.params(json!({ "title": title, "body": title, "nonce": nonce })),
            )
            .await
    }

    async fn thread(&self, actor: Uuid, title: &str, nonce: &str) -> Value {
        assert_rpc_ok(self.thread_call(actor, title, nonce).await)
    }

    async fn reply_call(&self, actor: Uuid, parent: &Value, body: &str, nonce: &str) -> RpcResult {
        self.p
            .d
            .call(
                actor,
                "cord_forum_post_create",
                self.params(json!({ "parent_id": parent, "body": body, "nonce": nonce })),
            )
            .await
    }

    async fn reply(&self, actor: Uuid, parent: &Value, body: &str, nonce: &str) -> Value {
        assert_rpc_ok(self.reply_call(actor, parent, body, nonce).await)
    }

    async fn edit(&self, actor: Uuid, post: &Value, body: &str, title: Option<&str>) -> Value {
        let mut params = self.params(json!({ "post_id": post, "body": body }));
        if let Some(title) = title {
            params["title"] = json!(title);
        }
        self.p.d.ok(actor, "cord_forum_post_update", params).await
    }

    async fn delete(&self, actor: Uuid, post: &Value) -> Value {
        self.p
            .d
            .ok(
                actor,
                "cord_forum_post_delete",
                self.params(json!({ "post_id": post })),
            )
            .await
    }

    async fn flags(&self, thread: &Value, flags: Value) {
        self.p
            .d
            .ok(
                self.p.owner,
                "cord_forum_thread_update",
                self.params(crate::common::with_params(
                    json!({ "thread_id": thread }),
                    flags,
                )),
            )
            .await;
    }

    /// A thread the owner starts, written: its thread and opening post ids.
    async fn opened(&self, title: &str, nonce: &str) -> (Value, Value) {
        let sent = self.thread(self.p.owner, title, nonce).await;
        assert_eq!(sent["outcome"], "written", "{sent}");
        (sent["thread"]["id"].clone(), sent["post"]["id"].clone())
    }

    /// The thread's posts, oldest first, as `(author, body)`.
    async fn posts(&self, thread: &Value) -> Vec<(Value, String)> {
        let listed = self
            .p
            .d
            .ok(
                self.p.owner,
                "cord_forum_post_list",
                self.params(json!({ "thread_id": thread })),
            )
            .await;
        listed["posts"]
            .as_array()
            .expect("a list")
            .iter()
            .map(|post| {
                (
                    post["author_id"].clone(),
                    post["body"].as_str().expect("a body").to_owned(),
                )
            })
            .collect()
    }

    /// The titles of the threads listed, newest first.
    async fn titles(&self) -> Vec<String> {
        let listed = self
            .p
            .d
            .ok(
                self.p.owner,
                "cord_forum_thread_list",
                self.params(json!({ "order": "new" })),
            )
            .await;
        listed["threads"]
            .as_array()
            .expect("a list")
            .iter()
            .map(|thread| thread["title"].as_str().expect("a title").to_owned())
            .collect()
    }
}

/// The answer's hold, failing unless it waits.
fn waiting(sent: &Value) -> Value {
    assert_eq!(sent["outcome"], "waiting", "{sent}");
    sent["hold"].clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_forum_thread_reply_and_edit_wait_for_a_member_and_are_written_as_them() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let b = Board::new(&p, "the board").await;

    // a member's posts wait in a forum, an owner's and a steward's never
    let posts_wait = |listed: &Value| {
        listed["spaces"]
            .as_array()
            .expect("a list")
            .iter()
            .find(|space| space["id"] == json!(b.space))
            .map(|space| space["posts_wait"].clone())
            .expect("the board")
    };
    for (actor, waits) in [(p.member, true), (p.owner, false), (p.steward, false)] {
        let listed =
            p.d.ok(actor, "cord_space_list", json!({ "cord_id": p.cord }))
                .await;
        assert_eq!(posts_wait(&listed), json!(waits));
    }
    let (thread, opening) = b.opened("the plan", "plan").await;
    let stewards = b.reply(p.steward, &opening, "a steward's", "s1").await;
    assert_eq!(stewards["outcome"], "written", "{stewards}");

    // a member's thread waits, with its title and words, numbered nothing
    let held_thread = waiting(&b.thread(p.member, "a question", "q").await);
    assert_eq!(
        (
            &held_thread["act"],
            &held_thread["title"],
            &held_thread["body"],
            &held_thread["parent_id"],
            &held_thread["thread_id"],
            &held_thread["nonce"],
        ),
        (
            &json!("create"),
            &json!("a question"),
            &json!("a question"),
            &Value::Null,
            &Value::Null,
            &json!("q"),
        )
    );
    assert_eq!(b.titles().await, ["the plan"]);
    // a member's reply waits, under its parent and thread
    let held_reply = waiting(&b.reply(p.member, &opening, "me too", "r").await);
    assert_eq!(
        (
            &held_reply["parent_id"],
            &held_reply["thread_id"],
            &held_reply["title"]
        ),
        (&opening, &thread, &Value::Null)
    );
    assert_eq!(b.posts(&thread).await.len(), 2);
    assert_eq!(p.hold_rows().await, 2);
    assert_eq!(p.listed(p.steward).await.len(), 2);
    assert!(p.listed(p.other).await.is_empty());

    // approved: written as the member, the nonces carried, numbered then
    let approved = assert_rpc_ok(p.approve(p.owner, &held_thread).await);
    assert_eq!(approved["hold"]["state"], "approved");
    assert_eq!(b.titles().await, ["a question", "the plan"]);
    assert_rpc_ok(p.approve(p.steward, &held_reply).await);
    assert_eq!(
        b.posts(&thread).await,
        [
            (json!(p.owner), "the plan".to_owned()),
            (json!(p.steward), "a steward's".to_owned()),
            (json!(p.member), "me too".to_owned()),
        ]
    );
    let repeat = b.thread(p.member, "a question", "q").await;
    assert_eq!(
        (
            &repeat["outcome"],
            &repeat["post"]["author_id"],
            &repeat["post"]["nonce"]
        ),
        (&json!("written"), &json!(p.member), &json!("q"))
    );
    let repeat = b.reply(p.member, &opening, "me too", "r").await;
    assert_eq!(
        (&repeat["outcome"], &repeat["post"]["nonce"]),
        (&json!("written"), &json!("r"))
    );
    assert_eq!(p.hold_rows().await, 0);
    let audited = audits(p.pool(), "cord_hold_approve").await;
    assert_eq!(audited.len(), 2);
    assert_eq!(audited[0]["act"], "create");

    // a member's edit of their own opening post waits beside it, titled
    let opened = &repeat;
    let member_thread = b.thread(p.member, "a question", "q").await;
    let member_opening = member_thread["post"]["id"].clone();
    let member_thread_id = member_thread["thread"]["id"].clone();
    let held_edit = waiting(
        &b.edit(
            p.member,
            &member_opening,
            "a better question",
            Some("better"),
        )
        .await,
    );
    assert_eq!(
        (
            &held_edit["act"],
            &held_edit["edits_id"],
            &held_edit["thread_id"],
            &held_edit["title"],
            &held_edit["nonce"],
            &held_edit["edits_revision"],
        ),
        (
            &json!("edit"),
            &member_opening,
            &member_thread_id,
            &json!("better"),
            &Value::Null,
            &member_thread["post"]["revision"],
        )
    );
    assert_eq!(b.titles().await, ["a question", "the plan"]);
    assert_eq!(
        b.posts(&member_thread_id).await,
        [(json!(p.member), "a question".to_owned())]
    );
    // another edit replaces the words held, and keeps the title only if given
    let replaced = waiting(
        &b.edit(p.member, &member_opening, "better still", None)
            .await,
    );
    assert_eq!(
        (&replaced["id"], &replaced["revision"], &replaced["title"]),
        (&held_edit["id"], &json!(1), &Value::Null)
    );
    let titled = waiting(
        &b.edit(p.member, &member_opening, "better still", Some("best"))
            .await,
    );
    assert_eq!(
        (&titled["revision"], &titled["edits_revision"]),
        (&json!(2), &member_thread["post"]["revision"])
    );
    assert_rpc_ok(p.approve(p.owner, &titled).await);
    assert_eq!(b.titles().await, ["best", "the plan"]);
    assert_eq!(
        b.posts(&member_thread_id).await,
        [(json!(p.member), "better still".to_owned())]
    );
    let _ = opened;
}

/// A held thread, reply, and edit mention no one while they wait: their
/// bodies' names are resolved only as approval writes them, against the cord
/// as it then stands, a member who joined meanwhile reached and one who left
/// not. Where an edit waits, its words alone decide: the same words reaching
/// someone new hold nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_held_forum_post_mentions_whom_its_approval_finds() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let b = Board::new(&p, "the notices").await;
    let (thread, opening) = b.opened("the plan", "plan").await;
    let mention_rows = || async {
        query_scalar::<i64>(p.pool(), "SELECT count(*) FROM cord_forum_mention", &[]).await
    };
    let named = "hey @porch_other and @porch_late";
    let held_thread = waiting(&assert_rpc_ok(
        p.d.call(
            p.member,
            "cord_forum_thread_create",
            b.params(json!({ "title": "@porch_steward", "body": named, "nonce": "t" })),
        )
        .await,
    ));
    let held_reply = waiting(&b.reply(p.member, &opening, named, "r").await);
    assert_eq!(mention_rows().await, 0, "nothing waiting mentions anyone");

    // meanwhile one named joins and another leaves
    let late = seed_account_actor(p.pool(), "porch_late").await.1;
    add_member(p.pool(), p.cord, late, CordRole::Member).await;
    p.d.ok(p.other, "cord_leave", json!({ "cord_id": p.cord }))
        .await;
    assert_rpc_ok(p.approve(p.owner, &held_thread).await);
    assert_rpc_ok(p.approve(p.owner, &held_reply).await);
    let thread_repeat = assert_rpc_ok(
        p.d.call(
            p.member,
            "cord_forum_thread_create",
            b.params(json!({ "title": "@porch_steward", "body": named, "nonce": "t" })),
        )
        .await,
    );
    // the title never mentions
    assert_eq!(thread_repeat["post"]["mentions"], json!([late]));
    let reply_repeat = b.reply(p.member, &opening, named, "r").await;
    assert_eq!(reply_repeat["post"]["mentions"], json!([late]));
    assert_eq!(mention_rows().await, 2);

    // a held edit resolves as approval writes it too, a name no member has
    // reaching no one
    let member_post = reply_repeat["post"]["id"].clone();
    let words = "only @porch_steward and @porch_new";
    let held_edit = waiting(&b.edit(p.member, &member_post, words, None).await);
    assert_eq!(mention_rows().await, 2, "the post stands as written");
    assert_rpc_ok(p.approve(p.owner, &held_edit).await);
    let reply_of = || async {
        let listed =
            p.d.ok(
                p.owner,
                "cord_forum_post_list",
                b.params(json!({ "thread_id": thread })),
            )
            .await;
        listed["posts"]
            .as_array()
            .expect("a list")
            .iter()
            .find(|post| post["id"] == member_post)
            .expect("the reply")
            .clone()
    };
    let edited = reply_of().await;
    assert_eq!(
        (&edited["body"], &edited["mentions"]),
        (&json!(words), &json!([p.steward]))
    );

    // where an edit waits, the words alone decide: the same words, now
    // reaching someone who joined since, hold nothing, and the post stands
    let newcomer = seed_account_actor(p.pool(), "porch_new").await.1;
    add_member(p.pool(), p.cord, newcomer, CordRole::Member).await;
    let same = b.edit(p.member, &member_post, words, None).await;
    assert_eq!(same["outcome"], "written", "{same}");
    assert_eq!(p.hold_rows().await, 0);
    assert_eq!(reply_of().await, edited);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_forum_nonce_answers_its_hold_and_keeps_its_shape() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let b = Board::new(&p, "the board").await;
    let (_, opening) = b.opened("the plan", "plan").await;
    let other_kind = |result: RpcResult| {
        let refused = result.expect_err("refused");
        assert_eq!(refused.code, fuz_http::JsonrpcErrorCode::InvalidParams);
        assert_eq!(refused.data, None);
    };

    // waiting: the same hold again, whatever else it names
    let thread = waiting(&b.thread(p.member, "a question", "t").await);
    assert_eq!(waiting(&b.thread(p.member, "another", "t").await), thread);
    let reply = waiting(&b.reply(p.member, &opening, "me too", "r").await);
    assert_eq!(
        waiting(&b.reply(p.member, &opening, "again", "r").await),
        reply
    );
    assert_eq!(p.hold_rows().await, 2);
    // a held thread's nonce for a reply, and a held reply's for a thread
    other_kind(b.reply_call(p.member, &opening, "x", "t").await);
    other_kind(b.thread_call(p.member, "x", "r").await);

    // refused, then withdrawn: not approved, each still its own shape
    p.refused(p.owner, &reply).await;
    assert_rpc_err(
        &b.reply_call(p.member, &opening, "me too", "r").await,
        StatusCode::CONFLICT,
        ERROR_CORD_POST_NOT_APPROVED,
    );
    p.d.ok(p.member, "cord_hold_withdraw", p.hold_params(&thread))
        .await;
    assert_rpc_err(
        &b.thread_call(p.member, "a question", "t").await,
        StatusCode::CONFLICT,
        ERROR_CORD_POST_NOT_APPROVED,
    );
    other_kind(b.reply_call(p.member, &opening, "x", "t").await);
    other_kind(b.thread_call(p.member, "x", "r").await);

    // written first: the written post answers, never a hold
    let mine = b.thread(p.member, "mine", "w").await;
    let mine = waiting(&mine);
    assert_rpc_ok(p.approve(p.owner, &mine).await);
    let again = b.thread(p.member, "mine", "w").await;
    assert_eq!(again["outcome"], "written", "{again}");
    other_kind(b.reply_call(p.member, &opening, "x", "w").await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn approving_in_a_forum_meets_its_rules_as_they_stand() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let b = Board::new(&p, "the board").await;

    // a thread locked since: refused as locked, the reply and the edit left
    // waiting, until it's unlocked
    let (locked, locked_opening) = b.opened("locked later", "l").await;
    let reply = waiting(&b.reply(p.member, &locked_opening, "in time", "lr").await);
    let own = waiting(&b.thread(p.member, "mine", "mine").await);
    assert_rpc_ok(p.approve(p.owner, &own).await);
    let mine = b.thread(p.member, "mine", "mine").await;
    let (mine_thread, mine_opening) = (mine["thread"]["id"].clone(), mine["post"]["id"].clone());
    let edit = waiting(&b.edit(p.member, &mine_opening, "changed", None).await);
    b.flags(&locked, json!({ "locked": true })).await;
    b.flags(&mine_thread, json!({ "locked": true })).await;
    for hold in [&reply, &edit] {
        assert_rpc_err(
            &p.approve(p.owner, hold).await,
            StatusCode::FORBIDDEN,
            ERROR_CORD_FORUM_THREAD_LOCKED,
        );
    }
    assert_eq!(p.listed(p.owner).await.len(), 2);
    assert_eq!(p.hold_rows().await, 2);
    b.flags(&locked, json!({ "locked": false })).await;
    assert_rpc_ok(p.approve(p.owner, &reply).await);
    // a member promoted since writes in a locked thread, as they could
    p.d.ok(
        p.owner,
        "cord_member_role_set",
        json!({ "cord_id": p.cord, "actor_id": p.member, "role": "cord_steward" }),
    )
    .await;
    assert_rpc_ok(p.approve(p.owner, &edit).await);
    assert_eq!(
        b.posts(&mine_thread).await,
        [(json!(p.member), "changed".to_owned())]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn approving_a_reply_meets_its_thread_and_parent_as_they_stand() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let b = Board::new(&p, "the board").await;

    // a thread with no post left: not found, the hold left waiting
    let (gone, gone_opening) = b.opened("gone", "g").await;
    let orphan = waiting(&b.reply(p.member, &gone_opening, "anyone?", "o").await);
    assert_eq!(orphan["thread_id"], gone);
    b.delete(p.owner, &gone_opening).await;
    assert_rpc_err(
        &p.approve(p.owner, &orphan).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_FORUM_THREAD_NOT_FOUND,
    );
    let listed =
        p.d.ok(p.member, "cord_hold_list", json!({ "cord_id": p.cord }))
            .await;
    assert_eq!(
        (
            &listed["holds"][0]["state"],
            &listed["holds"][0]["thread_id"]
        ),
        (&json!("waiting"), &gone)
    );
    p.refused(p.owner, &orphan).await;

    // a parent deleted while its thread lives: written below it
    let (lives, lives_opening) = b.opened("lives", "lv").await;
    let parent = b.reply(p.steward, &lives_opening, "soon gone", "sg").await;
    let parent = parent["post"]["id"].clone();
    let below = waiting(&b.reply(p.member, &parent, "below it", "b").await);
    b.delete(p.steward, &parent).await;
    assert_rpc_ok(p.approve(p.owner, &below).await);
    assert_eq!(
        b.posts(&lives).await,
        [
            (json!(p.owner), "lives".to_owned()),
            (json!(p.steward), String::new()),
            (json!(p.member), "below it".to_owned()),
        ]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_forum_delete_or_a_written_edit_drops_the_held_edit() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let b = Board::new(&p, "the board").await;
    let held = waiting(&b.thread(p.member, "mine", "m").await);
    assert_rpc_ok(p.approve(p.owner, &held).await);
    let mine = b.thread(p.member, "mine", "m").await;
    let (thread, opening) = (mine["thread"]["id"].clone(), mine["post"]["id"].clone());
    let reply = b.reply(p.owner, &opening, "the owner's", "o").await;
    let _ = reply;
    let held = waiting(&b.reply(p.member, &opening, "a reply", "mr").await);
    assert_rpc_ok(p.approve(p.owner, &held).await);
    let my_reply = b.reply(p.member, &opening, "a reply", "mr").await["post"]["id"].clone();

    // the post's delete drops its held edit: approving it finds nothing
    let edit = waiting(&b.edit(p.member, &my_reply, "a better reply", None).await);
    b.delete(p.member, &my_reply).await;
    assert_rpc_err(
        &p.approve(p.owner, &edit).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );

    // an edit written over a held one (approval off since) drops it
    let edit = waiting(&b.edit(p.member, &opening, "held words", None).await);
    p.d.ok(
        p.owner,
        "cord_approval_set",
        json!({ "cord_id": p.cord, "approval_required": false }),
    )
    .await;
    let written = b.edit(p.member, &opening, "newer words", None).await;
    assert_eq!(written["outcome"], "written", "{written}");
    assert_eq!(p.hold_rows().await, 0);
    assert_rpc_err(
        &p.approve(p.owner, &edit).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );
    assert_eq!(b.posts(&thread).await[0].1, "newer words");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_author_retitles_a_held_thread_and_nothing_else() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let b = Board::new(&p, "the board").await;
    let (_, opening) = b.opened("the plan", "plan").await;
    let update = |hold: &Value, body: &str, title: Option<&str>| {
        let mut params = p.hold_params(hold);
        params["body"] = json!(body);
        if let Some(title) = title {
            params["title"] = json!(title);
        }
        p.d.call(p.member, "cord_hold_update", params)
    };

    // a held thread: its title and words change, the title kept when absent
    let thread = waiting(&b.thread(p.member, "a qestion", "t").await);
    let retitled = assert_rpc_ok(update(&thread, "the words", Some("  a question ")).await);
    assert_eq!(
        (
            &retitled["hold"]["title"],
            &retitled["hold"]["body"],
            &retitled["hold"]["revision"]
        ),
        (&json!("a question"), &json!("the words"), &json!(1))
    );
    let kept = assert_rpc_ok(update(&thread, "more words", None).await);
    assert_eq!(kept["hold"]["title"], "a question");
    assert_rpc_err(
        &update(&thread, "x", Some("")).await,
        StatusCode::BAD_REQUEST,
        ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
    );
    assert_rpc_err(
        &update(&thread, "  ", None).await,
        StatusCode::BAD_REQUEST,
        ERROR_CORD_FORUM_POST_BODY_INVALID,
    );
    assert_rpc_ok(p.approve(p.owner, &kept["hold"]).await);
    assert_eq!(b.titles().await, ["a question", "the plan"]);

    // a reply carries none, refused or waiting; nor does a chat message
    let reply = waiting(&b.reply(p.member, &opening, "me too", "r").await);
    assert_rpc_err(
        &update(&reply, "me too", Some("a title")).await,
        StatusCode::BAD_REQUEST,
        ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
    );
    p.refused(p.owner, &reply).await;
    assert_rpc_err(
        &update(&reply, "me too", Some("a title")).await,
        StatusCode::BAD_REQUEST,
        ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
    );
    // reopened by its words alone
    let reopened = assert_rpc_ok(update(&reply, "me three", None).await);
    assert_eq!(reopened["hold"]["state"], "waiting");
    let chat = p.hold(p.member, "hello", "c").await;
    assert_rpc_err(
        &update(&chat, "hello", Some("a title")).await,
        StatusCode::BAD_REQUEST,
        ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
    );

    // an edit: of an opening post titled, of a reply not
    let mine = b.thread(p.member, "a question", "t").await;
    let mine = mine["post"]["id"].clone();
    let edit = waiting(&b.edit(p.member, &mine, "new words", None).await);
    let retitled = assert_rpc_ok(update(&edit, "new words", Some("retitled")).await);
    assert_eq!(retitled["hold"]["title"], "retitled");
    assert_rpc_ok(p.approve(p.owner, &reopened["hold"]).await);
    let my_reply = b.reply(p.member, &opening, "me three", "r").await["post"]["id"].clone();
    let reply_edit = waiting(&b.edit(p.member, &my_reply, "me four", None).await);
    assert_rpc_err(
        &update(&reply_edit, "me four", Some("a title")).await,
        StatusCode::BAD_REQUEST,
        ERROR_CORD_FORUM_THREAD_TITLE_INVALID,
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn forum_holds_count_toward_the_cap_and_go_with_their_author() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let b = Board::new(&p, "the board").await;
    let (_, opening) = b.opened("the plan", "plan").await;

    // the cap counts chat's and the forum's together
    p.hold(p.member, "in chat", "c").await;
    for n in 1..CORD_HOLD_PER_AUTHOR_MAX {
        if n % 2 == 0 {
            waiting(&b.thread(p.member, "a thread", &format!("t{n}")).await);
        } else {
            waiting(
                &b.reply(p.member, &opening, "a reply", &format!("r{n}"))
                    .await,
            );
        }
    }
    assert_rpc_err(
        &b.thread_call(p.member, "past it", "past").await,
        StatusCode::CONFLICT,
        ERROR_CORD_HOLD_LIMIT_REACHED,
    );
    assert_rpc_err(
        &b.reply_call(p.member, &opening, "past it", "past").await,
        StatusCode::CONFLICT,
        ERROR_CORD_HOLD_LIMIT_REACHED,
    );

    // leaving drops every one; another member's stay
    let kept = waiting(&b.thread(p.other, "kept", "k").await);
    p.d.ok(p.member, "cord_leave", json!({ "cord_id": p.cord }))
        .await;
    assert_eq!(p.hold_rows().await, 1);
    assert_eq!(p.listed(p.owner).await, [kept["id"].clone()]);
    // and the space's delete drops the rest
    p.d.ok(
        p.owner,
        "cord_space_delete",
        json!({ "cord_id": p.cord, "space_id": b.space }),
    )
    .await;
    assert_eq!(p.hold_rows().await, 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_edit_back_to_the_written_words_withdraws_the_held_one() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let approval = |on: bool| json!({ "cord_id": p.cord, "approval_required": on });
    p.d.ok(p.owner, "cord_approval_set", approval(false)).await;
    let message = p.send(p.member, "as written", "back").await["message"].clone();
    p.d.ok(p.owner, "cord_approval_set", approval(true)).await;
    let edit = |body: &str| json!({ "cord_id": p.cord, "space_id": p.chat, "message_id": message["id"], "body": body });
    let held = |body: &str| p.d.ok(p.member, "cord_chat_message_update", edit(body));
    let update = |hold: &Value, body: &str| {
        let mut params = p.hold_params(hold);
        params["body"] = json!(body);
        p.d.ok(p.member, "cord_hold_update", params)
    };

    // through the edit: answered written, as the message stands, the held edit
    // withdrawn, so approving it can't write the same words over again
    let first = waiting(&held("changed").await);
    let back =
        p.d.ok(p.member, "cord_chat_message_update", edit("as written"))
            .await;
    assert_eq!(
        (&back["outcome"], &back["message"]["revision"]),
        (&json!("written"), &json!(0)),
        "{back}"
    );
    assert_eq!(p.hold_rows().await, 0);
    assert_rpc_err(
        &p.approve(p.owner, &first).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_HOLD_NOT_FOUND,
    );

    // through the hold's own change: answered withdrawn, its words erased
    let second = waiting(&held("changed").await);
    let withdrawn = update(&second, " as written ").await;
    // the withdrawal is a change, its deleted row's copy one revision on
    assert_eq!(
        (
            &withdrawn["hold"]["id"],
            &withdrawn["hold"]["state"],
            &withdrawn["hold"]["body"],
            &withdrawn["hold"]["revision"]
        ),
        (&second["id"], &json!("withdrawn"), &json!(""), &json!(1))
    );
    assert_eq!(p.hold_rows().await, 0);

    // a refused one goes the same way, by either path
    let third = waiting(&held("changed").await);
    p.refused(p.owner, &third).await;
    assert_eq!(
        update(&third, "as written").await["hold"]["state"],
        "withdrawn"
    );
    let fourth = waiting(&held("changed").await);
    p.refused(p.owner, &fourth).await;
    let back =
        p.d.ok(p.member, "cord_chat_message_update", edit("as written"))
            .await;
    assert_eq!(back["outcome"], "written", "{back}");
    assert_eq!(p.hold_rows().await, 0);

    // nothing was written: the message's revision never moved
    let listed =
        p.d.ok(
            p.member,
            "cord_chat_message_list",
            json!({ "cord_id": p.cord, "space_id": p.chat }),
        )
        .await;
    assert_eq!(
        (
            &listed["messages"][0]["body"],
            &listed["messages"][0]["revision"]
        ),
        (&json!("as written"), &json!(0))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_opening_post_edit_is_back_only_with_its_title_too() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let b = Board::new(&p, "the board").await;
    let approval = |on: bool| json!({ "cord_id": p.cord, "approval_required": on });
    p.d.ok(p.owner, "cord_approval_set", approval(false)).await;
    let sent = b.thread(p.member, "a question", "q").await;
    assert_eq!(sent["outcome"], "written", "{sent}");
    let opening = sent["post"]["id"].clone();
    p.d.ok(p.owner, "cord_approval_set", approval(true)).await;
    let update = |hold: &Value, body: &str, title: Option<&str>| {
        let mut params = p.hold_params(hold);
        params["body"] = json!(body);
        if let Some(title) = title {
            params["title"] = json!(title);
        }
        p.d.ok(p.member, "cord_hold_update", params)
    };

    // the body back, the title kept: withdrawn
    waiting(&b.edit(p.member, &opening, "better", None).await);
    let back = b.edit(p.member, &opening, "a question", None).await;
    assert_eq!(back["outcome"], "written", "{back}");
    assert_eq!(p.hold_rows().await, 0);
    // the body back, the title the thread's own: withdrawn too
    waiting(&b.edit(p.member, &opening, "better", None).await);
    let back = b
        .edit(p.member, &opening, "a question", Some("a question"))
        .await;
    assert_eq!(back["outcome"], "written", "{back}");
    assert_eq!(p.hold_rows().await, 0);

    // a new title alone still waits
    let retitled = waiting(
        &b.edit(p.member, &opening, "a question", Some("a better question"))
            .await,
    );
    // the hold changed back to the thread's title: withdrawn
    let withdrawn = update(&retitled, "a question", Some("a question")).await;
    assert_eq!(withdrawn["hold"]["state"], "withdrawn");
    assert_eq!(p.hold_rows().await, 0);
    // naming no title keeps the held one, so the words alone aren't back
    let retitled = waiting(
        &b.edit(p.member, &opening, "a question", Some("a better question"))
            .await,
    );
    let kept = update(&retitled, "a question", None).await;
    assert_eq!(
        (&kept["hold"]["state"], &kept["hold"]["title"]),
        (&json!("waiting"), &json!("a better question"))
    );
    assert_eq!(b.titles().await, ["a question"]);
}

// -- What a hold is about -----------------------------------------------------

impl Porch {
    /// Turn the cord's approval on or off, as its owner.
    async fn approval(&self, on: bool) {
        self.d
            .ok(
                self.owner,
                "cord_approval_set",
                json!({ "cord_id": self.cord, "approval_required": on }),
            )
            .await;
    }

    /// What `actor` reads `holds` are about, by hold id.
    async fn contexts(&self, actor: Uuid, holds: &[&Value]) -> Vec<(String, Value)> {
        let ids: Vec<&Value> = holds.iter().map(|hold| &hold["id"]).collect();
        let read = self
            .d
            .ok(
                actor,
                "cord_hold_context_list",
                json!({ "cord_id": self.cord, "hold_ids": ids }),
            )
            .await;
        let mut contexts: Vec<(String, Value)> = read["contexts"]
            .as_array()
            .expect("a list")
            .iter()
            .map(|context| {
                (
                    context["hold_id"].as_str().expect("an id").to_owned(),
                    context.clone(),
                )
            })
            .collect();
        contexts.sort_by(|a, b| a.0.cmp(&b.0));
        contexts
    }
}

/// `holds`' contexts as `expected` lists them, sorted as `Porch::contexts`
/// answers.
fn contexts_of(expected: &[(&Value, Value)]) -> Vec<(String, Value)> {
    let mut contexts: Vec<(String, Value)> = expected
        .iter()
        .map(|(hold, rest)| {
            let id = hold["id"].as_str().expect("an id").to_owned();
            let mut context =
                json!({ "hold_id": id, "thread_title": null, "replaces": null, "answers": null });
            for (key, value) in rest.as_object().expect("an object") {
                context[key] = value.clone();
            }
            (id, context)
        })
        .collect();
    contexts.sort_by(|a, b| a.0.cmp(&b.0));
    contexts
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_held_edit_and_reply_read_what_theyre_about_in_each_kind() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let b = Board::new(&p, "the board").await;

    // written while approval is off: a message, a reply, and a thread of the member's
    let (_, question_post) = b.opened("the question", "question").await;
    p.approval(false).await;
    let message = p.send(p.member, "as written", "written").await["message"].clone();
    let answer = b
        .reply(p.member, &question_post, "my answer", "answer")
        .await;
    assert_eq!(answer["outcome"], "written", "{answer}");
    let topic = b.thread(p.member, "my topic", "topic").await;
    assert_eq!(topic["outcome"], "written", "{topic}");
    p.approval(true).await;

    // then each act waits
    let chat_edit = waiting(
        &p.d.ok(
            p.member,
            "cord_chat_message_update",
            json!({ "cord_id": p.cord, "space_id": p.chat, "message_id": message["id"], "body": "changed" }),
        )
        .await,
    );
    let chat_create = p.hold(p.member, "a new message", "new").await;
    let reply = waiting(&b.reply(p.member, &question_post, "a reply", "reply").await);
    let reply_edit = waiting(
        &b.edit(p.member, &answer["post"]["id"], "my answer, changed", None)
            .await,
    );
    let opening_edit = waiting(
        &b.edit(
            p.member,
            &topic["post"]["id"],
            "a new body",
            Some("a new topic"),
        )
        .await,
    );
    let held_thread = waiting(&b.thread(p.member, "held", "held").await);
    let all = [
        &chat_edit,
        &chat_create,
        &reply,
        &reply_edit,
        &opening_edit,
        &held_thread,
    ];

    // a new message and a held thread are about nothing written, and are left out
    let expected = contexts_of(&[
        (
            &chat_edit,
            json!({ "replaces": { "title": null, "body": "as written", "attachment_count": 0 } }),
        ),
        (
            &reply,
            json!({
                "thread_title": "the question",
                "answers": {
                    "post_id": question_post,
                    "author_id": p.owner,
                    "body": "the question",
                    "deleted": false,
                },
            }),
        ),
        (
            &reply_edit,
            json!({
                "thread_title": "the question",
                "replaces": { "title": null, "body": "my answer", "attachment_count": 0 },
            }),
        ),
        (
            &opening_edit,
            json!({
                "thread_title": "my topic",
                "replaces": { "title": "my topic", "body": "my topic", "attachment_count": 0 },
            }),
        ),
    ]);
    // its author and its deciders read it alike
    for reader in [p.owner, p.steward, p.member] {
        assert_eq!(p.contexts(reader, &all).await, expected);
    }
    // another member reads nothing of someone else's
    assert_eq!(p.contexts(p.other, &all).await, Vec::new());

    // the post a reply answers is read as it stands: deleted, it says so, and
    // with the opening post gone the thread has no title, nor any post left
    b.delete(p.owner, &question_post).await;
    assert!(
        !b.titles().await.contains(&"the question".to_owned()),
        "the thread is gone"
    );
    assert_eq!(
        p.contexts(p.owner, &[&reply]).await,
        contexts_of(&[(
            &reply,
            json!({
                "answers": {
                    "post_id": question_post,
                    "author_id": p.owner,
                    "body": "",
                    "deleted": true,
                },
            }),
        )])
    );
    // and the held edit of a reply in that thread keeps its words, its title gone
    assert_eq!(
        p.contexts(p.owner, &[&reply_edit]).await,
        contexts_of(&[(
            &reply_edit,
            json!({ "replaces": { "title": null, "body": "my answer", "attachment_count": 0 } }),
        )])
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_contexts_leave_out_every_hold_the_reader_may_not_read_alike() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let b = Board::new(&p, "the board").await;
    let (_, opening) = b.opened("the question", "question").await;
    let readable = waiting(&b.reply(p.member, &opening, "kept", "kept").await);
    let withdrawn = waiting(&b.reply(p.member, &opening, "withdrawn", "withdrawn").await);
    let approved = waiting(&b.reply(p.member, &opening, "approved", "approved").await);
    let others = waiting(&b.reply(p.other, &opening, "the other's", "other").await);
    // an author whose account is deleted keeps their grant, but is no member
    let faded = seed_account_actor(p.pool(), "porch_faded").await.1;
    add_member(p.pool(), p.cord, faded, CordRole::Member).await;
    let faded_reply = waiting(&b.reply(faded, &opening, "faded", "faded").await);
    let doomed_board = Board::new(&p, "the doomed board").await;
    let (_, doomed_opening) = doomed_board.opened("doomed", "doomed").await;
    let in_deleted = waiting(
        &doomed_board
            .reply(p.member, &doomed_opening, "deleted with it", "deleted")
            .await,
    );

    // another cord's hold, which the member also has
    let elsewhere = create_cord_approving(p.pool(), "elsewhere", p.member)
        .await
        .id;
    let elsewhere_owner = p.member;
    let far_board =
        p.d.create_space(
            elsewhere_owner,
            json!({ "cord_id": elsewhere, "kind": "forum", "name": "far" }),
        )
        .await;
    let far_thread =
        p.d.ok(
            elsewhere_owner,
            "cord_forum_thread_create",
            json!({ "cord_id": elsewhere, "space_id": far_board, "title": "far", "body": "far", "nonce": "far" }),
        )
        .await;
    add_member(p.pool(), elsewhere, p.other, CordRole::Member).await;
    let far = waiting(
        &p.d.ok(
            p.other,
            "cord_forum_post_create",
            json!({ "cord_id": elsewhere, "space_id": far_board, "parent_id": far_thread["post"]["id"], "body": "far reply", "nonce": "far-reply" }),
        )
        .await,
    );

    assert_rpc_ok(
        p.d.call(p.member, "cord_hold_withdraw", p.hold_params(&withdrawn))
            .await,
    );
    assert_rpc_ok(p.approve(p.owner, &approved).await);
    {
        let mut client = p.pool().get().await.expect("pool.get");
        let tx = client.transaction().await.expect("a transaction");
        Remover::seed(p.pool())
            .await
            .delete(&tx, account_of(p.pool(), faded).await)
            .await
            .expect("the delete applies");
        tx.commit().await.expect("the delete commits");
    }
    p.d.ok(
        p.owner,
        "cord_space_delete",
        json!({ "cord_id": p.cord, "space_id": doomed_board.space }),
    )
    .await;

    // a batch of every kind of mask answers only what's readable, as a
    // batch naming it alone does
    let batch = [
        &readable,
        &withdrawn,
        &approved,
        &others,
        &in_deleted,
        &far,
        &faded_reply,
    ];
    let answer = |hold: &Value| {
        contexts_of(&[(
            hold,
            json!({
                "thread_title": "the question",
                "answers": { "post_id": opening, "author_id": p.owner, "body": "the question", "deleted": false },
            }),
        )])
    };
    assert_eq!(p.contexts(p.member, &batch).await, answer(&readable));
    assert_eq!(p.contexts(p.member, &[&readable]).await, answer(&readable));
    for gone in [
        &withdrawn,
        &approved,
        &others,
        &in_deleted,
        &far,
        &faded_reply,
    ] {
        assert_eq!(p.contexts(p.member, &[gone]).await, Vec::new(), "{gone}");
    }
    // a decider reads every one of the cord's, and still nothing of another cord's
    let mut managed = answer(&readable);
    managed.extend(answer(&others));
    managed.sort_by(|a, b| a.0.cmp(&b.0));
    assert_eq!(p.contexts(p.owner, &batch).await, managed);

    // outside the cord, the cord itself is masked
    let outsider = seed_account_actor(p.pool(), "porch_outsider").await.1;
    let ids = json!({ "cord_id": p.cord, "hold_ids": [readable["id"]] });
    assert_rpc_err(
        &p.d.call(outsider, "cord_hold_context_list", ids.clone())
            .await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_NOT_FOUND,
    );
    // and someone who left reads nothing, not even their own
    p.d.ok(p.other, "cord_leave", json!({ "cord_id": p.cord }))
        .await;
    assert_rpc_err(
        &p.d.call(p.other, "cord_hold_context_list", ids).await,
        StatusCode::NOT_FOUND,
        ERROR_CORD_NOT_FOUND,
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_context_pairs_with_its_own_hold_oldest_first() {
    let db = full_chain_db().await;
    let p = Porch::new(db.pool().clone()).await;
    let b = Board::new(&p, "the board").await;
    let (_, opening) = b.opened("the question", "question").await;

    // written while approval is off: two messages and a reply of the member's
    p.approval(false).await;
    let first = p.send(p.member, "the first", "first").await["message"].clone();
    let second = p.send(p.member, "the second", "second").await["message"].clone();
    let answer = b.reply(p.member, &opening, "an answer", "answer").await;
    assert_eq!(answer["outcome"], "written", "{answer}");
    p.approval(true).await;

    // on PostgreSQL, the owner's written edit leaves the opening post's row after its replies'
    let retitled = b
        .edit(
            p.owner,
            &opening,
            "the question, reworded",
            Some("the question"),
        )
        .await;
    assert_eq!(retitled["outcome"], "written", "{retitled}");

    let update = |message: &Value, body: &str| json!({ "cord_id": p.cord, "space_id": p.chat, "message_id": message["id"], "body": body });
    let first_edit = waiting(
        &p.d.ok(
            p.member,
            "cord_chat_message_update",
            update(&first, "first, changed"),
        )
        .await,
    );
    let second_edit = waiting(
        &p.d.ok(
            p.member,
            "cord_chat_message_update",
            update(&second, "second, changed"),
        )
        .await,
    );
    let to_opening = waiting(&b.reply(p.member, &opening, "to the question", "r1").await);
    let to_answer = waiting(
        &b.reply(p.member, &answer["post"]["id"], "to the answer", "r2")
            .await,
    );

    // named newest first, answered oldest first, each with its own post
    let ids = json!([
        to_answer["id"],
        to_opening["id"],
        second_edit["id"],
        first_edit["id"]
    ]);
    let read =
        p.d.ok(
            p.owner,
            "cord_hold_context_list",
            json!({ "cord_id": p.cord, "hold_ids": ids }),
        )
        .await;
    let answered = |post: &Value, author: Uuid, body: &str| json!({ "post_id": post, "author_id": author, "body": body, "deleted": false });
    let replaced = |body: &str| json!({ "title": null, "body": body, "attachment_count": 0 });
    assert_eq!(
        read["contexts"],
        json!([
            { "hold_id": first_edit["id"], "thread_title": null, "replaces": replaced("the first"), "answers": null },
            { "hold_id": second_edit["id"], "thread_title": null, "replaces": replaced("the second"), "answers": null },
            {
                "hold_id": to_opening["id"],
                "thread_title": "the question",
                "replaces": null,
                "answers": answered(&opening, p.owner, "the question, reworded"),
            },
            {
                "hold_id": to_answer["id"],
                "thread_title": "the question",
                "replaces": null,
                "answers": answered(&answer["post"]["id"], p.member, "an answer"),
            },
        ])
    );
}
