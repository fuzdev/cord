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

    /// Strings and whether each is a nonce. The TS twin's test reads this
    /// table out of this file and holds `CordNonce` to it, so keep each entry
    /// one `("…", bool)` of a plain string literal.
    const NONCE_CASES: &[(&str, bool)] = &[
        ("a", true),
        ("01234567-89ab-4cde-8f01-23456789abcd", true),
        ("AZaz09-_", true),
        ("", false),
        (" ", false),
        ("a b", false),
        ("a.b", false),
        ("é", false),
        ("a\u{0}", false),
    ];

    #[test]
    fn a_nonce_is_a_short_url_safe_token() {
        for (nonce, ok) in NONCE_CASES {
            assert_eq!(is_cord_nonce(nonce), *ok, "{nonce:?}");
        }
        assert!(is_cord_nonce(&"x".repeat(CORD_NONCE_LENGTH_MAX)));
        assert!(!is_cord_nonce(&"x".repeat(CORD_NONCE_LENGTH_MAX + 1)));
    }
}
