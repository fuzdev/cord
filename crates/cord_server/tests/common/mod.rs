//! Shared setup for the Postgres-backed integration tests: a freshly
//! migrated database, seeded actors, and the cord and invite-link steps the
//! suites take, each run in its own transaction as the actions do.
//!
//! Each test opens a database of its own (`DB.open()`, or
//! `DB.postgres_only().open()` for a test of what only PostgreSQL has;
//! `full_chain_db` and `postgres_full_chain_db` for the full chain),
//! through the spine's `fuz_testing::fresh_test_db`: an in-process pglet
//! server by default, a created and dropped PostgreSQL database under
//! `FUZ_TEST_POSTGRES_URL`. That, the identity seeding, the lock-wait
//! observers, and `in_tx!` are the spine's shared ones in `fuz_testing`; the
//! cord steps are this module's.

// `allow`, not `expect`: this module is compiled into every test binary, and
// which helpers go unused differs from one binary to the next.
#![allow(dead_code, reason = "each test binary uses only part of this module")]
#![expect(
    clippy::expect_used,
    reason = "test helpers outside `#[test]` fns panic on a failed setup or check"
)]

use std::sync::Arc;

use cord_server::cord_authz::CordRole;
use cord_server::cord_kinds::CordKinds;
use cord_server::cord_queries::{CordRow, query_cord_create};
use cord_server::cord_rooms::CordRooms;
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
use cord_server::roles::CORD_SCOPE_KIND;
use cord_server::router::{cord_base_migration_namespaces, cord_migration_namespaces};
use fuz_actions::room::IceEnv;
use fuz_db::{Pool, col, iso8601_timestamp_expr, qualify_columns};
use fuz_realtime::ConnectionRegistry;
use fuz_testing::{
    TestDb, TestEngine, TestingDbOptions, grant_scoped_role, in_tx, seed_account_actor,
};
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

/// Assert `result` was refused with an error matching `pattern` (a variant).
// `allow`, not `expect`: as for `dead_code` above.
#[allow(
    unused_macros,
    reason = "each test binary uses only part of this module"
)]
macro_rules! assert_refused {
    ($result:expr, $pattern:pat $(,)?) => {
        match $result {
            Err($pattern) => {}
            other => panic!("expected {}, got {other:?}", stringify!($pattern)),
        }
    };
}

// `allow`, not `expect`: as for `dead_code` above; only some binaries call it.
#[allow(
    unused_imports,
    reason = "each test binary uses only part of this module"
)]
pub(crate) use assert_refused;

/// Every kind mounted and the cord rooms, over a registry no socket serves,
/// the lines answering no ICE servers: for a suite that needs only the
/// specs or the registries.
pub fn detached() -> (CordKinds, CordRooms) {
    kinds_over(CordKindMounts::ALL, Arc::new(ConnectionRegistry::new()))
}

/// The kinds in `mounts` and the cord rooms over `connections`, the lines
/// answering no ICE servers.
pub fn kinds_over(
    mounts: CordKindMounts,
    connections: Arc<ConnectionRegistry>,
) -> (CordKinds, CordRooms) {
    let rooms = CordRooms::new(Arc::clone(&connections));
    let kinds = CordKinds::new(mounts, connections, IceEnv::default(), &rooms);
    (kinds, rooms)
}

/// Create a cord owned by `owner`.
pub async fn create_cord(pool: &Pool, name: &str, owner: Uuid) -> CordRow {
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

/// Seed an account and its actor, returning the actor id.
pub async fn seed_actor(pool: &Pool, username: &str) -> Uuid {
    seed_account_actor(pool, username).await.1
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
    let client = pool.get().await.expect("pool.get");
    client
        .query_one("SELECT account_id FROM actor WHERE id = $1", &[&actor_id])
        .await
        .expect("the actor")
        .get(0)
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
    /// grants and nulls every `ON DELETE SET NULL` column naming them (a
    /// link's `created_by`).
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
