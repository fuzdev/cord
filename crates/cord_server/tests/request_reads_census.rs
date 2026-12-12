//! The request-reads census over this workspace: a cord handler reads its
//! query and its path params only through the spine's strict readers —
//! `fuz_http::read_query_pairs` over axum's `RawQuery`, and
//! `fuz_http::RouteParams`. The checks are the spine's shared
//! request-reads census in `fuz_testing`, expanded here by its
//! `request_reads_census!` macro (what each check pins, and what it cannot
//! see, is its crate doc § The request-reads census); this file holds this
//! workspace's input, its positive controls, which the macro lists as this
//! file's suppressions. No other file here suppresses the disallows.
//!
//! The positive controls below use each disallowed axum type under an
//! `#[expect]`, so a path that stops resolving under this workspace's
//! `clippy.toml` (an axum upgrade moving it) leaves the expectation unfulfilled
//! — an error under `-D warnings`. The two disallowed methods live in `url` and
//! its `form_urlencoded`, which no crate here depends on directly, so they have
//! no control in this workspace; the spine's `fuz_storage` holds theirs.

// Positive controls: each uses one disallowed type, so the `#[expect]` is
// fulfilled only while clippy resolves that entry. One item per type — a
// shared expectation is fulfilled by any one of them.

#[expect(
    dead_code,
    clippy::disallowed_types,
    reason = "positive control: unfulfilled once `axum::extract::Path` stops resolving"
)]
const fn path_control(_: &axum::extract::Path<String>) {}

#[expect(
    dead_code,
    clippy::disallowed_types,
    reason = "positive control: unfulfilled once `axum::extract::RawPathParams` stops resolving"
)]
const fn raw_path_params_control(_: &axum::extract::RawPathParams) {}

#[expect(
    dead_code,
    clippy::disallowed_types,
    reason = "positive control: unfulfilled once `axum::extract::Query` stops resolving"
)]
const fn query_control(_: &axum::extract::Query<Vec<(String, String)>>) {}

#[expect(
    dead_code,
    clippy::disallowed_types,
    reason = "positive control: unfulfilled once `axum::extract::Form` stops resolving"
)]
const fn form_control(_: &axum::extract::Form<Vec<(String, String)>>) {}

fuz_testing::request_reads_census!(control_sites: 4);
