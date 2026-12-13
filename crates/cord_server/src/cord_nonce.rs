//! The nonce rule, whatever the space kind.
//!
//! A nonce is the opaque key an author's client mints for each thing it
//! sends, so a send retried after a lost answer writes once. Where a kind
//! keeps it, and what a repeat answers, is its own (chat's,
//! `crate::cord_chat_queries` §The nonce).

/// The longest nonce, in characters. The TS twin is
/// `CORD_NONCE_LENGTH_MAX` in `cord_action_specs.ts`.
pub const CORD_NONCE_LENGTH_MAX: usize = 64;

/// Whether `nonce` is a nonce.
///
/// 1 to [`CORD_NONCE_LENGTH_MAX`] ASCII letters, digits, `-`,
/// and `_`, as a UUID or a base64url token is. The TS twin is
/// `CordNonce` in `cord_action_specs.ts`.
#[must_use]
pub fn is_cord_nonce(nonce: &str) -> bool {
    (1..=CORD_NONCE_LENGTH_MAX).contains(&nonce.len())
        && nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_nonce_is_a_short_url_safe_token() {
        for nonce in [
            "a",
            "01234567-89ab-4cde-8f01-23456789abcd",
            "AZaz09-_",
            &"x".repeat(CORD_NONCE_LENGTH_MAX),
        ] {
            assert!(is_cord_nonce(nonce), "{nonce:?}");
        }
        for nonce in [
            "",
            " ",
            "a b",
            "a.b",
            "é",
            "a\u{0}",
            &"x".repeat(CORD_NONCE_LENGTH_MAX + 1),
        ] {
            assert!(!is_cord_nonce(nonce), "{nonce:?}");
        }
    }
}
