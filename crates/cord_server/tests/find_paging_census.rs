//! The find-paging census over the action specs `cordd` mounts
//! (`cord_server_action_specs`): every `*_find` verb of cord's own says how it
//! pages, so an unbounded one can't land silently.

use fuz_testing::{FindPagingEntry, FindPagingShape, assert_find_paging_census};

use crate::common::detached_specs;

const fn entry(shape: FindPagingShape, reason: &'static str) -> FindPagingEntry {
    FindPagingEntry {
        shape,
        reason,
        tags: &[],
    }
}

/// Cord's own finds and how each pages; the spine's are inherited.
const CORD_FIND_PAGING: &[(&str, FindPagingEntry)] = &[
    (
        "cord_admin_find",
        entry(FindPagingShape::Unbounded, "every cord on the instance"),
    ),
    (
        "cord_ban_find",
        entry(FindPagingShape::Unbounded, "every ban on the cord"),
    ),
    (
        "cord_chat_message_find",
        entry(
            FindPagingShape::NaturalKey,
            "a keyset on the message seq (before_seq, after_seq)",
        ),
    ),
    (
        "cord_chat_unread_find",
        entry(
            FindPagingShape::Bounded,
            "one row per live chat space the caller sees, at most CORD_SPACE_COUNT_MAX",
        ),
    ),
    (
        "cord_find",
        entry(FindPagingShape::Unbounded, "every cord the caller is in"),
    ),
    (
        "cord_former_member_find",
        entry(
            FindPagingShape::Capped,
            "the CORD_FORMER_MEMBER_FIND_MAX most recent leavers",
        ),
    ),
    (
        "cord_forum_post_change_find",
        entry(
            FindPagingShape::NaturalKey,
            "a keyset on the change number (after_changed_seq)",
        ),
    ),
    (
        "cord_forum_post_find",
        entry(
            FindPagingShape::NaturalKey,
            "a keyset on the post seq (after_seq)",
        ),
    ),
    (
        "cord_forum_thread_change_find",
        entry(
            FindPagingShape::NaturalKey,
            "a keyset on the change number (after_changed_seq)",
        ),
    ),
    (
        "cord_forum_thread_find",
        entry(
            FindPagingShape::NaturalKey,
            "a keyset per order (before_pinned with before_activity_seq, or before_seq)",
        ),
    ),
    (
        "cord_forum_unread_find",
        entry(
            FindPagingShape::Capped,
            "the CORD_FORUM_UNREAD_THREADS_MAX most recently active unread threads of each forum the caller sees",
        ),
    ),
    (
        "cord_hold_context_find",
        entry(
            FindPagingShape::Bounded,
            "at most CORD_HOLD_CONTEXT_IDS_MAX ids named by the caller",
        ),
    ),
    (
        "cord_hold_find",
        entry(
            FindPagingShape::Unbounded,
            "every waiting or refused hold the caller may read; waiting ones are capped per author, refused ones aren't",
        ),
    ),
    (
        "cord_invite_find",
        entry(FindPagingShape::Unbounded, "every invite link of the cord"),
    ),
    (
        "cord_member_find",
        entry(FindPagingShape::Unbounded, "every member of the cord"),
    ),
    (
        "cord_space_find",
        entry(
            FindPagingShape::Bounded,
            "the cord's live spaces the caller sees, at most CORD_SPACE_COUNT_MAX",
        ),
    ),
    (
        "cord_space_member_find",
        entry(
            FindPagingShape::Unbounded,
            "every member on the space's list",
        ),
    ),
];

#[test]
fn cord_passes_the_find_paging_census() {
    let specs = detached_specs();
    let methods: Vec<&str> = specs.iter().map(|spec| spec.method).collect();
    assert_find_paging_census(&methods, CORD_FIND_PAGING);
}
