//! Shared setup for the Postgres-backed integration tests: a freshly
//! migrated database, seeded actors, the dispatcher over `cordd`'s specs
//! ([`CordDispatcher`]), the cord and invite-link steps the suites take, each
//! run in its own transaction as the actions do, and what a race test holds a
//! transaction open with ([`held_tx!`], [`commit_once_waited_on`],
//! [`purge_first`], [`purge_second`]).
//!
//! Each test opens a database of its own (`DB.open()`, or
//! `DB.postgres_only().open()` for a test of what only PostgreSQL has;
//! `full_chain_db` and `postgres_full_chain_db` for the full chain),
//! through the spine's `fuz_testing::fresh_test_db`: an in-process pglet
//! server by default, a created and dropped PostgreSQL database under
//! `FUZ_TEST_POSTGRES_URL`. That, the identity seeding, the lock-wait
//! observers, and `in_tx!` are the spine's shared ones in `fuz_testing`; the
//! cord steps are this module's.

#![expect(
    clippy::expect_used,
    clippy::panic,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::http::header::{AUTHORIZATION, COOKIE, ORIGIN};
use axum::http::{Request, Response, StatusCode};
use cord_server::app::CordApp;
use cord_server::cord_approval::query_cord_approval_set;
use cord_server::cord_authz::CordRole;
use cord_server::cord_kinds::CordKinds;
use cord_server::cord_queries::{CordRow, query_cord_create};
use cord_server::cord_sets::CordSets;
use cord_server::cord_space_queries::CordKindMounts;
use cord_server::invite::queries::{
    CordInviteAccepted, CordInviteError, CordInviteStatus, generate_cord_invite_token,
    hash_cord_invite_token, query_cord_invite_accept, query_cord_invite_by_token_hash,
    query_cord_invite_create,
};
use cord_server::invite::redemption_queries::{
    CORD_INVITE_REDEMPTION_COLUMNS, CordInviteRedeemed, CordInviteRedemptionRow,
    query_cord_invite_redeem,
};
use cord_server::roles::{CORD_SCOPE_KIND, cord_role_registry};
use cord_server::router::{
    BuiltRouter, build_router, cord_backend_spec, cord_base_migration_namespaces,
    cord_migration_namespaces, cord_server_action_specs,
};
use cord_server::runtime::{CordFactsDir, CordStartupError};
use fuz_actions::ActionSpec;
use fuz_actions::perform_action::PerformActionOptions;
use fuz_actions::room::IceEnv;
use fuz_actions::server::AppBackend;
use fuz_auth::actor_queries::query_role_grant_find_active_for_actor;
use fuz_auth::{CredentialType, RateLimiterMode};
use fuz_cell::cell_access_sql::CellCaller;
use fuz_cell::cell_queries::{CellFindParams, query_cell_find};
use fuz_db::{Pool, col, iso8601_timestamp_expr, qualify_columns};
use fuz_http::{BaseServerEnv, GatedRouter};
use fuz_realtime::{
    ConnectionId, ConnectionIdentity, ConnectionReceiver, ConnectionRegistry, SignalToken,
    connection_channel,
};
use fuz_testing::{
    RpcCall, RpcResult, TESTING_ALLOWED_ORIGIN, TestDb, TestDir, TestEngine, TestingDbOptions,
    grant_scoped_role, in_tx, perform_call, query_scalar, response_json, rpc_request, seed_actor,
    testing_boot_options, testing_server_vars, until_blocked_by,
};
use serde_json::Value;
use tokio::task::JoinHandle;
use uuid::Uuid;

/// The suites' database: the base chain every mount set runs, no scratch
/// DDL. It is the whole chain `cordd` runs while no space kind has tables of
/// its own.
pub const DB: TestingDbOptions<'static> = TestingDbOptions {
    suite: "cord_server",
    migrations: &cord_base_migration_namespaces(),
    setup_sql: None,
    engine: TestEngine::Any,
};

/// A database over the full chain `cordd` runs, every kind mounted: the
/// base chain and each kind's own namespace ([`DB`] is the base alone), for
/// a suite that reads a kind's tables or guards every table.
pub async fn full_chain_db() -> TestDb {
    open_full_chain(TestEngine::Any).await
}

/// [`full_chain_db`] on PostgreSQL alone, for a test of what only it has
/// (a lock wait seen through `pg_stat_activity`).
pub async fn postgres_full_chain_db() -> TestDb {
    open_full_chain(TestEngine::Postgres).await
}

async fn open_full_chain(engine: TestEngine) -> TestDb {
    let namespaces = cord_migration_namespaces(&CordKindMounts::ALL.schemas());
    TestingDbOptions {
        migrations: &namespaces,
        engine,
        ..DB
    }
    .open()
    .await
}

/// Boot `cordd`'s router on `db`, which runs its chain, with the kinds in
/// `mounts` and its facts under `facts_dir`.
pub async fn boot_cord(
    db: &TestDb,
    mounts: CordKindMounts,
    facts_dir: &TestDir,
    rate_limiters: RateLimiterMode,
) -> Result<(GatedRouter, CordApp), CordStartupError> {
    let env =
        BaseServerEnv::from_vars(&testing_server_vars(Some(db.url()))).expect("the env reads");
    let built = build_router(
        &env,
        mounts,
        IceEnv::default(),
        &CordFactsDir::At(facts_dir.path().to_path_buf()),
        testing_boot_options(rate_limiters),
        None,
        None,
    )
    .await?;
    let BuiltRouter::Live { router, app } = built else {
        panic!("a database URL builds the live router");
    };
    Ok((router, *app))
}

/// How a request through the router is authenticated.
#[derive(Clone, Copy, Debug)]
pub enum As<'a> {
    /// No credential, from the allowed origin.
    Anonymous,
    /// A session cookie, from the allowed origin.
    Cookie(&'a str),
    /// An API token, with no `Origin`, as a bearer request must be.
    Token(&'a str),
}

/// Send `request` to `router` as `who`.
pub async fn send_as(
    router: &GatedRouter,
    who: As<'_>,
    mut request: Request<Body>,
) -> Response<Bytes> {
    let header = |value: &str| value.parse().expect("a header value");
    let headers = request.headers_mut();
    match who {
        As::Anonymous => {}
        As::Cookie(cookie) => {
            headers.insert(COOKIE, header(cookie));
        }
        As::Token(token) => {
            headers.insert(AUTHORIZATION, header(&format!("Bearer {token}")));
        }
    }
    if !matches!(who, As::Token(_)) {
        headers.insert(ORIGIN, header(TESTING_ALLOWED_ORIGIN));
    }
    router
        .clone()
        .send_for_testing(request, fuz_http::TEST_PEER)
        .await
}

/// Call `method` with `params` over `router`'s `/api/rpc` as `who`.
pub async fn rpc_as(
    router: &GatedRouter,
    who: As<'_>,
    method: &str,
    params: &Value,
) -> (StatusCode, Value) {
    response_json(send_as(router, who, rpc_request(&[], method, params)).await).await
}

/// Assert `result` was refused with an error matching `pattern` (a variant).
macro_rules! assert_refused {
    ($result:expr, $pattern:pat $(,)?) => {
        match $result {
            Err($pattern) => {}
            other => panic!("expected {}, got {other:?}", stringify!($pattern)),
        }
    };
}

pub(crate) use assert_refused;

/// Every kind mounted and the cord sets, over a registry no socket serves,
/// the lines answering no ICE servers: for a suite that needs only the
/// specs or the registries.
pub fn detached() -> (CordKinds, CordSets) {
    kinds_over(CordKindMounts::ALL, Arc::new(ConnectionRegistry::new()))
}

/// The kinds in `mounts` and the cord sets over `connections`, the lines
/// answering no ICE servers.
pub fn kinds_over(
    mounts: CordKindMounts,
    connections: Arc<ConnectionRegistry>,
) -> (CordKinds, CordSets) {
    let sets = CordSets::new(Arc::clone(&connections));
    let kinds = CordKinds::new(mounts, connections, IceEnv::default(), &sets);
    (kinds, sets)
}

/// The dispatcher over `cordd`'s specs on `pool`, and what they're built
/// over: the kinds, the cord sets, and the registry its connections are in.
///
/// A suite with verbs of its own wraps one in a `World` that derefs to it.
pub struct CordDispatcher {
    pub pool: Pool,
    pub connections: Arc<ConnectionRegistry>,
    pub kinds: CordKinds,
    pub sets: CordSets,
    pub options: Arc<PerformActionOptions>,
}

impl CordDispatcher {
    /// Every kind mounted.
    pub fn new(pool: Pool) -> Self {
        Self::mounting(pool, CordKindMounts::ALL)
    }

    /// The kinds in `mounts` mounted.
    pub fn mounting(pool: Pool, mounts: CordKindMounts) -> Self {
        let connections = Arc::new(ConnectionRegistry::new());
        let (kinds, sets) = kinds_over(mounts, Arc::clone(&connections));
        let specs = specs_over(&pool, &kinds, &sets);
        Self {
            options: Arc::new(fuz_testing::dispatch_options(&pool, specs)),
            pool,
            connections,
            kinds,
            sets,
        }
    }

    /// A fresh connection, and the channel its frames land on.
    pub fn connect(&self) -> (ConnectionId, ConnectionReceiver) {
        let (sender, receiver) = connection_channel(1 << 20);
        let connection = self.connections.add_connection(
            sender,
            ConnectionIdentity::default(),
            SignalToken::new(),
        );
        (connection.id, receiver)
    }

    /// Dispatch `method` as `actor`'s account over `credential_type`, on
    /// `connection` as a socket's request is, or none, as HTTP's is.
    pub async fn perform(
        &self,
        actor: Uuid,
        credential_type: CredentialType,
        connection: Option<ConnectionId>,
        method: &str,
        params: Value,
    ) -> RpcResult {
        perform_on(
            &self.options,
            &self.pool,
            actor,
            credential_type,
            connection,
            method,
            params,
        )
        .await
    }

    /// Dispatch `method` as `actor`'s account, on a session over HTTP.
    pub async fn call(&self, actor: Uuid, method: &str, params: Value) -> RpcResult {
        self.perform(actor, CredentialType::Session, None, method, params)
            .await
    }

    /// [`Self::call`], expecting it to succeed.
    pub async fn ok(&self, actor: Uuid, method: &str, params: Value) -> Value {
        fuz_testing::assert_rpc_ok(self.call(actor, method, params).await)
    }

    /// [`Self::call`] in a task of its own, for a test that holds a lock the
    /// call waits on.
    pub fn spawn_call(
        &self,
        actor: Uuid,
        method: &'static str,
        params: Value,
    ) -> JoinHandle<RpcResult> {
        let options = Arc::clone(&self.options);
        let pool = self.pool.clone();
        tokio::spawn(async move {
            perform_on(
                &options,
                &pool,
                actor,
                CredentialType::Session,
                None,
                method,
                params,
            )
            .await
        })
    }

    /// Create a space as `owner` from `cord_space_create`'s `params`,
    /// returning its id.
    pub async fn create_space(&self, owner: Uuid, params: Value) -> Uuid {
        let created = self.ok(owner, "cord_space_create", params).await;
        serde_json::from_value(created["space"]["id"].clone()).expect("a space id")
    }
}

/// Dispatch one request as a transport does, on `connection` when given.
async fn perform_on(
    options: &PerformActionOptions,
    pool: &Pool,
    actor: Uuid,
    credential_type: CredentialType,
    connection: Option<ConnectionId>,
    method: &str,
    params: Value,
) -> RpcResult {
    let account = account_of(pool, actor).await;
    let auth = fuz_testing::resolve_test_credential(pool, account, credential_type).await;
    let call = RpcCall {
        connection_id: connection,
        ..RpcCall::new(method, params, Some(&auth))
    };
    perform_call(options, call).await
}

/// An inert spine core over `pool`: its audit emitter writes there, and no
/// connection is registered.
pub fn backend_over(pool: &Pool) -> AppBackend {
    let spec = cord_backend_spec(&CordKindMounts::ALL.schemas()).expect("the spec builds");
    AppBackend {
        pool: pool.clone(),
        audit_emitter: Arc::new(fuz_auth::AuditEmitter::new(pool.clone(), Arc::default())),
        ..fuz_testing::inert_app_backend(&spec, TESTING_ALLOWED_ORIGIN)
    }
}

/// `cordd`'s specs over `kinds` and `sets`.
pub fn specs_over(pool: &Pool, kinds: &CordKinds, sets: &CordSets) -> Vec<ActionSpec> {
    cord_server_action_specs(&backend_over(pool), kinds, sets).expect("the specs build")
}

/// `cordd`'s specs with every kind and the sets mounted, over an unreachable
/// pool: for a test that reads the specs and dispatches nothing.
pub fn detached_specs() -> Vec<ActionSpec> {
    let (kinds, sets) = detached();
    specs_over(&fuz_testing::unreachable_pool(), &kinds, &sets)
}

/// `cordd`'s specs with every kind and the sets mounted, over `backend`.
pub fn backend_specs(backend: &AppBackend) -> Vec<ActionSpec> {
    let sets = CordSets::new(Arc::clone(&backend.realtime));
    let kinds = CordKinds::new(
        CordKindMounts::ALL,
        Arc::clone(&backend.realtime),
        IceEnv::default(),
        &sets,
    );
    cord_server_action_specs(backend, &kinds, &sets).expect("the specs build")
}

/// Whether the spine's visibility-filtered `cell_find` shows `cell_id` to an
/// actor holding their active role grants.
pub async fn cell_find_shows(pool: &Pool, actor_id: Uuid, cell_id: Uuid) -> bool {
    let client = pool.get().await.expect("pool.get");
    let grants = query_role_grant_find_active_for_actor(&client, &actor_id)
        .await
        .expect("grants");
    let ids = [cell_id];
    let params = CellFindParams {
        ids: Some(&ids),
        caller: CellCaller::for_actor(
            actor_id,
            grants.iter().map(|g| (g.role.as_str(), g.scope_id)),
            cord_role_registry(),
        ),
        ..CellFindParams::new(10, 0)
    };
    !query_cell_find(&client, &params)
        .await
        .expect("cell_find")
        .is_empty()
}

/// Every frame queued on `receiver` so far, parsed.
pub fn frames(receiver: &mut ConnectionReceiver) -> Vec<Value> {
    let mut frames = Vec::new();
    while let Ok(frame) = receiver.try_recv() {
        frames.push(serde_json::from_str(frame.as_str()).expect("a JSON frame"));
    }
    frames
}

/// The actor ids of a post's `mentions`.
pub fn mentions(post: &Value) -> Vec<Uuid> {
    serde_json::from_value(post["mentions"].clone()).expect("mentions")
}

/// `ids`, sorted, as the server answers mentions.
pub fn sorted(mut ids: Vec<Uuid>) -> Vec<Uuid> {
    ids.sort_unstable();
    ids
}

/// `params` with `extra`'s fields over its own, both objects.
pub fn with_params(mut params: Value, extra: Value) -> Value {
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    params
}

/// Hold a transaction open on `$pool` as `$tx`, and its backend's pid as
/// `$pid` when named.
macro_rules! held_tx {
    ($pool:expr, $tx:ident) => {
        let mut client = $pool.get().await.expect("pool.get");
        let $tx = client.transaction().await.expect("begin");
    };
    ($pool:expr, $tx:ident, $pid:ident) => {
        $crate::common::held_tx!($pool, $tx);
        let $pid = fuz_testing::backend_pid(&$tx).await;
    };
}

pub(crate) use held_tx;

/// Wait until `waiting` waits on a lock `held` holds, commit `held`, and
/// answer what `waiting` then did. PostgreSQL only.
///
/// # Panics
///
/// Naming `what` when `waiting` never waits on `held`, and when `held`
/// doesn't commit.
pub async fn commit_once_waited_on<T>(
    pool: &Pool,
    held: deadpool_postgres::Transaction<'_>,
    waiting: JoinHandle<T>,
    what: &str,
) -> T {
    until_blocked_by(pool, fuz_testing::backend_pid(&held).await, what).await;
    held.commit().await.expect("the held transaction commits");
    waiting.await.expect("the waiting task")
}

/// A purge of `account` that holds its locks first: run `call` until it waits
/// on them, then cascade and commit, and answer what `call` then did.
/// PostgreSQL only.
///
/// # Panics
///
/// Naming `what` when `call` never waits on the purge, and when the purge
/// doesn't commit, which a deadlock between the two would show.
pub async fn purge_first<T: Send + 'static>(
    pool: &Pool,
    account: Uuid,
    what: &str,
    call: impl Future<Output = T> + Send + 'static,
) -> T {
    let remover = Remover::seed(pool).await;
    held_tx!(pool, purge, purge_pid);
    remover
        .lock(&purge, account)
        .await
        .expect("the purge's locks");
    let waiting = tokio::spawn(call);
    until_blocked_by(pool, purge_pid, what).await;
    let purged = match remover.cascade(&purge, account).await {
        Ok(()) => purge.commit().await.map_err(|e| e.to_string()),
        Err(e) => Err(e),
    };
    let answered = waiting.await.expect("the waiting task");
    assert!(purged.is_ok(), "the purge commits: {purged:?}");
    answered
}

/// A purge of `account` that comes second: it waits on a lock `held` holds,
/// `held` commits, and the purge commits after it. PostgreSQL only.
///
/// # Panics
///
/// Naming `what` when the purge never waits on `held`, and when either
/// doesn't commit.
pub async fn purge_second(
    pool: &Pool,
    held: deadpool_postgres::Transaction<'_>,
    account: Uuid,
    what: &str,
) {
    let remover = Remover::seed(pool).await;
    let purging = tokio::spawn({
        let pool = pool.clone();
        async move { remover.purge(&pool, account).await }
    });
    commit_once_waited_on(pool, held, purging, what)
        .await
        .expect("the purge commits");
}

/// Create a cord owned by `owner`.
pub async fn create_cord(pool: &Pool, name: &str, owner: Uuid) -> CordRow {
    let cord = create_cord_approving(pool, name, owner).await;
    let mut client = pool.get().await.expect("pool.get");
    let tx = client.transaction().await.expect("begin");
    let (cord, _) = query_cord_approval_set(&tx, cord.id, owner, false)
        .await
        .expect("approval off");
    tx.commit().await.expect("commit");
    cord
}

/// Create a cord as [`create_cord`] does, leaving its approval switch on, as
/// a new cord's starts ([`cord_server::cord_approval`]): its members' posts
/// wait. `create_cord` turns it off, so the suites that aren't about
/// approval write as they did before it.
pub async fn create_cord_approving(pool: &Pool, name: &str, owner: Uuid) -> CordRow {
    let client = pool.get().await.expect("pool.get");
    query_cord_create(&client, name, owner)
        .await
        .expect("create cord")
        .cord
}

/// Give `actor_id` the cord role `role` on the cord `cord_id`, as a direct
/// grant rather than through Cord's verbs.
pub async fn add_member(pool: &Pool, cord_id: Uuid, actor_id: Uuid, role: CordRole) {
    grant_scoped_role(pool, actor_id, role.as_str(), CORD_SCOPE_KIND, cord_id).await;
}

/// Mint a link on the cord `cord_id` as `by`, returning its raw token and id.
pub async fn mint(
    pool: &Pool,
    cord_id: Uuid,
    by: Uuid,
    expires_in_seconds: Option<u32>,
    max_uses: Option<u32>,
    admits_newcomers: bool,
) -> (String, Uuid) {
    let client = pool.get().await.expect("pool.get");
    let minted = generate_cord_invite_token();
    let created = query_cord_invite_create(
        &client,
        cord_id,
        &minted.token_hash,
        by,
        expires_in_seconds,
        max_uses,
        admits_newcomers,
    )
    .await
    .expect("create invite");
    (minted.token, created.invite.id)
}

/// Accept `token` as `actor_id` in its own transaction, as the action does.
pub async fn accept(
    pool: &Pool,
    token: &str,
    actor_id: Uuid,
) -> Result<CordInviteAccepted, CordInviteError> {
    in_tx!(pool, |tx| query_cord_invite_accept(
        &tx,
        &hash_cord_invite_token(token),
        actor_id
    ))
}

/// Redeem `token` for `username` in its own transaction, as the action does.
pub async fn redeem(
    pool: &Pool,
    token: &str,
    username: &str,
) -> Result<CordInviteRedeemed, CordInviteError> {
    in_tx!(pool, |tx| query_cord_invite_redeem(
        &tx,
        &hash_cord_invite_token(token),
        username
    ))
}

/// The status of the link `token` as a read reports it now.
pub async fn status_of(pool: &Pool, token: &str) -> CordInviteStatus {
    let client = pool.get().await.expect("pool.get");
    query_cord_invite_by_token_hash(&client, &hash_cord_invite_token(token))
        .await
        .expect("read")
        .expect("exists")
        .status()
}

/// Every redemption of the link `cord_invite_id`, oldest first. The server
/// never lists them (the link list carries counts), so the read lives here.
pub async fn redemption_list(pool: &Pool, cord_invite_id: Uuid) -> Vec<CordInviteRedemptionRow> {
    let columns = &CORD_INVITE_REDEMPTION_COLUMNS;
    let projection = qualify_columns(
        columns,
        "r",
        iso8601_timestamp_expr(columns, &["created_at", "accepted_at"], "r"),
    );
    let client = pool.get().await.expect("pool.get");
    client
        .query(
            &format!(
                "SELECT {projection} FROM cord_invite_redemption r
                 WHERE r.cord_invite_id = $1
                 ORDER BY r.created_at, r.id"
            ),
            &[&cord_invite_id],
        )
        .await
        .expect("list redemptions")
        .iter()
        .map(|row| CordInviteRedemptionRow {
            id: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "id")),
            cord_invite_id: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "cord_invite_id")),
            signup_invite_id: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "signup_invite_id")),
            username: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "username")),
            created_at: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "created_at")),
            accepted_by: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "accepted_by")),
            accepted_at: row.get(col!(CORD_INVITE_REDEMPTION_COLUMNS, "accepted_at")),
        })
        .collect()
}

/// The account `actor_id` belongs to.
pub async fn account_of(pool: &Pool, actor_id: Uuid) -> Uuid {
    query_scalar(
        pool,
        "SELECT account_id FROM actor WHERE id = $1",
        &[&actor_id],
    )
    .await
}

/// An instance admin running the spine's own removals through their exported
/// phases: `account_purge` in two ([`fuz_auth::account_purge_lock`],
/// [`fuz_auth::account_purge_cascade`]) a race test holds a transaction open
/// between, `account_delete`, and `role_grant_revoke`, so the scenarios race
/// the spine's removals, in its lock order, rather than a copy of their steps.
///
/// An admin of its own, so the last-admin guard never refuses a target that
/// is an instance admin: the remover is another.
pub struct Remover {
    auth: fuz_auth::RequestActorContext,
    audit: Arc<fuz_auth::AuditEmitter>,
}

impl Remover {
    /// Seed an instance admin to purge as, under a fresh username.
    pub async fn seed(pool: &Pool) -> Self {
        let username = format!("remover_{}", &Uuid::new_v4().simple().to_string()[..12]);
        let actor = seed_actor(pool, &username).await;
        fuz_testing::grant_role(pool, actor, fuz_auth::ROLE_ADMIN).await;
        let client = pool.get().await.expect("pool.get");
        Self {
            auth: fuz_testing::request_actor_context(&client, actor).await,
            audit: Arc::new(fuz_auth::AuditEmitter::new(pool.clone(), Arc::default())),
        }
    }

    /// The purge's first phase in `tx`: its advisory lock, the keeper and
    /// last-admin guards (the last locking every admin's account row), and
    /// `account`'s row `FOR UPDATE`, then the guards again.
    pub async fn lock(
        &self,
        tx: &deadpool_postgres::Transaction<'_>,
        account: Uuid,
    ) -> Result<(), String> {
        let ctx = fuz_testing::handler_context(&self.auth, &self.audit);
        fuz_auth::account_purge_lock(&ctx, tx, account)
            .await
            .map_err(|e| format!("{e:?}"))
    }

    /// The purge's second phase in `tx`, after [`Self::lock`]: the account's
    /// offers ended, its actors' unclaimed invites voided, its credentials
    /// revoked, and its row deleted, whose cascade deletes its actors and
    /// grants. A byline or stamp naming them (a link's `created_by`) keeps
    /// the id.
    pub async fn cascade(
        &self,
        tx: &deadpool_postgres::Transaction<'_>,
        account: Uuid,
    ) -> Result<(), String> {
        let ctx = fuz_testing::handler_context(&self.auth, &self.audit);
        fuz_auth::account_purge_cascade(&ctx, tx, account)
            .await
            .map_err(|e| format!("{e:?}"))
    }

    /// The spine's `account_delete` of `account` in `tx`, both phases
    /// ([`fuz_auth::account_delete_lock`], [`fuz_auth::account_delete_apply`]):
    /// the guards and the account's row, then the tombstones, the offer and
    /// invite cascades, and the credential revokes.
    pub async fn delete(
        &self,
        tx: &deadpool_postgres::Transaction<'_>,
        account: Uuid,
    ) -> Result<(), String> {
        let ctx = fuz_testing::handler_context(&self.auth, &self.audit);
        fuz_auth::account_delete_lock(&ctx, tx, account)
            .await
            .map_err(|e| format!("{e:?}"))?;
        fuz_auth::account_delete_apply(&ctx, tx, account)
            .await
            .map_err(|e| format!("{e:?}"))
    }

    /// The spine's `role_grant_revoke` of `actor`'s grant `role_grant_id` in
    /// `tx`, both phases ([`fuz_auth::role_grant_revoke_lock`],
    /// [`fuz_auth::role_grant_revoke_apply`]) under cord's grantor check.
    pub async fn revoke(
        &self,
        tx: &deadpool_postgres::Transaction<'_>,
        role_grant_id: Uuid,
        actor: Uuid,
    ) -> Result<(), String> {
        let ctx = fuz_testing::handler_context(&self.auth, &self.audit);
        let db = fuz_db::ActionDb::Tx(tx);
        let check = cord_server::cord_member_queries::cord_offer_check(&db);
        let locked = fuz_auth::role_grant_revoke_lock(&ctx, tx, &check, role_grant_id, actor)
            .await
            .map_err(|e| format!("{e:?}"))?;
        fuz_auth::role_grant_revoke_apply(&ctx, tx, &check, &locked, None)
            .await
            .map(|_| ())
            .map_err(|e| format!("{e:?}"))
    }

    /// Both purge phases in a transaction of its own, committed.
    pub async fn purge(&self, pool: &Pool, account: Uuid) -> Result<(), String> {
        let mut client = pool.get().await.map_err(|e| e.to_string())?;
        let tx = client.transaction().await.map_err(|e| e.to_string())?;
        self.lock(&tx, account).await?;
        self.cascade(&tx, account).await?;
        tx.commit().await.map_err(|e| e.to_string())
    }
}

/// The tables whose rows the sessions blocked by the backend `holder_pid`
/// wait on, sorted, one entry per waiter's row: where a wait is, which
/// `fuz_testing::until_blocked_by` (who blocks) doesn't say.
///
/// A session waiting for a row lock PostgreSQL's way holds
/// the heavyweight `tuple` lock on the row's relation while it waits on the
/// holder's transaction, so the waiters' `tuple` locks name the table.
/// PostgreSQL only.
///
/// # Panics
///
/// When the read fails.
pub async fn tables_waited_on(pool: &Pool, holder_pid: i32) -> Vec<String> {
    let rows = pool
        .get()
        .await
        .expect("tables_waited_on: pool.get")
        .query(
            "SELECT l.relation::regclass::text FROM pg_locks l
             WHERE l.locktype = 'tuple' AND $1 = ANY(pg_blocking_pids(l.pid))
             ORDER BY 1",
            &[&holder_pid],
        )
        .await
        .expect("tables_waited_on: read pg_locks");
    rows.iter().map(|row| row.get(0)).collect()
}
