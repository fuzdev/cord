//! `cord_server`'s integration tests, one binary: each file beside this one is a
//! module of it, declared here (`cargo xtask check-release` refuses one that
//! isn't). A binary a file would link the spine and pglet once each. One file's
//! tests run by its module: `cargo test -p cord_server --test suite columns::`.

mod columns;
mod common;
mod cord_approval;
mod cord_attachments;
mod cord_chat;
mod cord_forum;
mod cord_forum_read;
mod cord_invites;
mod cord_kinds;
mod cord_lines;
mod cord_members;
mod cord_newcomers;
mod cord_roster;
mod cord_rpc;
mod cord_sets;
mod cord_spaces;
mod cordd_args;
mod cords;
mod find_paging_census;
mod id_access_census;
mod id_seeding;
mod kind_schemas;
mod pool_census;
mod rate_limit_census;
mod request_reads_census;
mod schema_description;
mod schema_ready;
mod transaction_isolation;
