//! The rules a file a member attaches follows, whatever the space kind.
//!
//! Its size, how many one message carries, its name, its declared content
//! type, and whether it's served inline; and possession, the check a write
//! naming files makes. Where a kind keeps its files, and the routes that
//! move their bytes, are its own (chat's, `crate::cord_chat_attachment_queries`
//! and `crate::cord_chat_attachment_routes`).
//!
//! **Possession.** A write may name only files its author holds
//! (`query_cord_attachments_admit`): the author's actor put those bytes
//! itself (a `fact_holder` row, the spine's possession record). Without it,
//! a member who saw a hash in one space could attach it in another, wider
//! one, and widen who can read the file. A hash with no stored fact reads
//! the same as one the author never put, so the refusal says nothing about
//! what the store holds.
//!
//! **Locks.** The check takes the named `fact` rows `FOR KEY SHARE` in hash
//! order (`fuz_fact::query_fact_lock_key_share`), then reads possession. The
//! fact chain's orphan sweep is the only writer that takes a `fact` row any
//! stronger, `FOR UPDATE SKIP LOCKED`, so it skips a fact a write holds; a
//! write reaching a fact the sweep holds waits, then finds the fact and its
//! holders gone and is refused as for an unheld one. A purge of the author,
//! whose cascade drops their holds, is waited out before that, at the
//! author's account, the first lock a write takes
//! ([`crate::cord_space_write`]).

use deadpool_postgres::GenericClient;
use uuid::Uuid;

use crate::cord_queries::{CordNameError, validate_name_under_cord_rules};

/// The largest file a message may carry, in bytes (25 MiB). The upload route
/// refuses a body past it. The TS twin is `CORD_ATTACHMENT_SIZE_MAX` in
/// `cord_action_specs.ts`.
pub const CORD_ATTACHMENT_SIZE_MAX: usize = 25 * 1024 * 1024;

/// The most files one message carries. The TS twin is
/// `CORD_ATTACHMENT_MAX` in `cord_action_specs.ts`; chat's table's CHECK
/// holds its `ordinal` below it.
pub const CORD_ATTACHMENT_MAX: usize = 10;

/// The longest file name, in characters, under the cord name rules. The TS
/// twin is `CORD_ATTACHMENT_NAME_MAX` in `cord_action_specs.ts`.
pub const CORD_ATTACHMENT_NAME_MAX: usize = 255;

/// The longest declared content type, in characters. The TS twin is
/// `CORD_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX` in `cord_action_specs.ts`.
pub const CORD_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX: usize = 255;

/// The content types served inline, as themselves.
///
/// Raster images a browser shows and runs nothing in. Every other type, SVG
/// included, is served as `application/octet-stream`, a download. The TS
/// twin is `CORD_ATTACHMENT_INLINE_CONTENT_TYPES` in
/// `cord_action_specs.ts`.
pub const CORD_ATTACHMENT_INLINE_CONTENT_TYPES: [&str; 5] = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
];

/// A file a written post or a held one carries, as its readers see it. Its
/// URL is the kind's serve route's, by the post and the ordinal; the hash
/// isn't on the wire.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordAttachment {
    /// Its place in the post, from `0`.
    pub ordinal: i32,
    pub name: String,
    pub content_type: String,
    /// The stored bytes' length.
    pub size: i64,
}

/// A file a write names.
///
/// Its fact's hash, the stored `blake3:<hex>` form, and what its author's
/// client declares of it, each validated ([`validate_cord_attachment_name`],
/// [`is_cord_attachment_content_type`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordAttachmentDraft {
    pub hash: String,
    pub name: String,
    pub content_type: String,
}

/// A file a serve route answers: what it is and where its bytes are.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CordAttachmentFile {
    /// The stored `blake3:<hex>` form.
    pub hash: String,
    pub name: String,
    pub content_type: String,
    pub size: i64,
}

/// Validate and normalize a file name.
///
/// The cord name rules (`crate::cord_queries::validate_name_under_cord_rules`),
/// at most [`CORD_ATTACHMENT_NAME_MAX`] characters. The TS twin is
/// `CordAttachmentName` in `cord_action_specs.ts`.
///
/// # Errors
///
/// [`CordNameError`] naming the first rule the name breaks.
pub fn validate_cord_attachment_name(name: &str) -> Result<String, CordNameError> {
    validate_name_under_cord_rules(name, CORD_ATTACHMENT_NAME_MAX)
}

/// Whether `content_type` is a declared content type a file may carry.
///
/// A lowercase `type/subtype`, each a token of ASCII letters, digits, and
/// `!#$&^_.+-` that starts with a letter or digit, no parameters, at most
/// [`CORD_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX`] characters. The TS twin
/// is `CordAttachmentContentType` in `cord_action_specs.ts`.
#[must_use]
pub fn is_cord_attachment_content_type(content_type: &str) -> bool {
    let token = |token: &str| {
        let mut bytes = token.bytes();
        bytes
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            && bytes
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"!#$&^_.+-".contains(&b))
    };
    content_type.len() <= CORD_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX
        && content_type
            .split_once('/')
            .is_some_and(|(kind, subtype)| token(kind) && token(subtype))
}

/// Whether a file declared as `content_type` is served inline as itself
/// ([`CORD_ATTACHMENT_INLINE_CONTENT_TYPES`]), exactly; else it's a
/// download.
#[must_use]
pub fn cord_attachment_is_inline(content_type: &str) -> bool {
    CORD_ATTACHMENT_INLINE_CONTENT_TYPES.contains(&content_type)
}

/// Lock the facts `hashes` name and answer whether the actor `author_id`
/// holds each (module doc §Possession, §Locks): `false` when the author
/// doesn't hold one, a missing fact included.
///
/// # Errors
///
/// [`fuz_fact::FactError`] on a driver failure.
pub(crate) async fn query_cord_attachments_admit<C: GenericClient + ?Sized>(
    client: &C,
    author_id: Uuid,
    mut hashes: Vec<String>,
) -> Result<bool, fuz_fact::FactError> {
    hashes.sort_unstable();
    hashes.dedup();
    fuz_fact::query_fact_lock_key_share(client, &hashes).await?;
    Ok(
        fuz_fact::query_fact_holder_unheld(client, author_id, &hashes)
            .await?
            .is_empty(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Content types and whether a file may carry each. The TS twin's test
    /// reads this table out of this file and holds
    /// `CordAttachmentContentType` to it, so keep each entry one
    /// `("…", bool)` of a plain string literal.
    const CONTENT_TYPE_CASES: &[(&str, bool)] = &[
        ("image/png", true),
        ("application/pdf", true),
        (
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            true,
        ),
        ("text/plain", true),
        ("image/svg+xml", true),
        ("application/x-7z-compressed", true),
        ("a/b", true),
        ("", false),
        ("image", false),
        ("image/", false),
        ("/png", false),
        ("Image/PNG", false),
        ("Image/png", false),
        ("image/Png", false),
        ("image/png; charset=utf-8", false),
        ("image/png ", false),
        (" image/png", false),
        ("image/png/x", false),
        ("image/.png", false),
        ("text/plain\n", false),
        ("tëxt/plain", false),
    ];

    #[test]
    fn every_content_type_case_holds() {
        for (content_type, ok) in CONTENT_TYPE_CASES {
            assert_eq!(
                is_cord_attachment_content_type(content_type),
                *ok,
                "{content_type:?}"
            );
        }
    }

    #[test]
    fn a_content_type_is_bounded() {
        let longest = format!(
            "a/{}",
            "b".repeat(CORD_ATTACHMENT_CONTENT_TYPE_LENGTH_MAX - 2)
        );
        assert!(is_cord_attachment_content_type(&longest));
        assert!(!is_cord_attachment_content_type(&format!("{longest}b")));
    }

    #[test]
    fn only_the_raster_images_are_inline() {
        for inline in CORD_ATTACHMENT_INLINE_CONTENT_TYPES {
            assert!(cord_attachment_is_inline(inline));
            assert!(is_cord_attachment_content_type(inline));
        }
        for download in ["image/svg+xml", "text/html", "image/bmp", "application/pdf"] {
            assert!(!cord_attachment_is_inline(download), "{download}");
        }
    }

    #[test]
    fn a_file_name_follows_the_cord_name_rules() {
        assert_eq!(
            validate_cord_attachment_name("  holiday photo.jpg ").unwrap(),
            "holiday photo.jpg"
        );
        let longest = "x".repeat(CORD_ATTACHMENT_NAME_MAX);
        assert_eq!(validate_cord_attachment_name(&longest).unwrap(), longest);
        for refused in [
            "",
            "  ",
            "a\u{0}b",
            "a\nb",
            "\u{202E}gpj.exe",
            &"x".repeat(CORD_ATTACHMENT_NAME_MAX + 1),
        ] {
            assert!(
                validate_cord_attachment_name(refused).is_err(),
                "{refused:?}"
            );
        }
    }
}
