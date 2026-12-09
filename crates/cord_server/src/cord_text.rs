//! The rules for text a member writes: where it's trimmed, how its length
//! counts, and when it's blank.
//!
//! A line's text (sent client to client, never through this server) and a
//! chat message ([`crate::cord_chat_queries`]) follow the same rules, so a
//! text that one accepts the other does too. The TS twin is
//! `src/lib/cord_text.ts`; a TS test reads [`CORD_TEXT_INVISIBLE_CHAR_RANGES`]
//! out of this file and holds the two lists identical.
//!
//! - **Trim**: white space (`char::is_whitespace`, Unicode `White_Space`) and
//!   U+FEFF, the byte order mark, at either end. Rust's `str::trim` keeps
//!   U+FEFF and JS's `String.prototype.trim` keeps U+0085, so both twins trim
//!   by this rule instead, and agree exactly.
//! - **Length**: code points, as Rust's `chars` and JS's string iterator
//!   count them, never UTF-16 units or bytes.
//! - **Blank**: nothing but white space and invisible characters
//!   ([`CORD_TEXT_INVISIBLE_CHAR_RANGES`]), so a text of zero-width spaces
//!   or joiners alone has nothing to show.
//! - **Mentions**: an `@username` in a text names an account
//!   ([`cord_text_mention_usernames`]); the text stays plain, and what a
//!   mention reaches is the reader's to decide (a chat message's are
//!   resolved against its cord's members as it's written).
//!
//! ## Mentions
//!
//! A mention is an `@` that starts the text or follows a character that
//! can't sit beside a username: anything but an ASCII letter, digit, `_`, or
//! `-`, a Unicode letter, mark, or digit
//! ([`crate::cord_text_word_chars`]), or a `/`. So the `@` of
//! `ada@example.com` or `café@ada.com` starts none, and neither does a
//! profile link's (`https://mastodon.social/@ada`). The name is the longest
//! run of username characters after it, less any `_` and `-` at its end
//! (`@ada_` and `@ada-` name `ada`, as a sentence's punctuation would leave
//! it), lowercased, since usernames are stored lowercase. A run followed by a
//! Unicode letter, mark, or digit is part of a longer word and no mention
//! (`@josé`, and `@jose` with a combining accent, name nobody, not `jos` or
//! `jose`), and one followed by an `@` is another server's handle and no
//! mention either (`@ada@mastodon.social`). A run that isn't a username by
//! the spine's creation rules (3 to 39 characters, a letter first, a letter
//! or digit last) is no mention, never cut down to one: `@ab`, `@1ada`, and
//! an `@` and forty letters name nobody. The twin is `cord_text_mentions` in
//! `cord_text.ts`, whose test replays this module's `MENTION_CASES`.

use fuz_auth::{USERNAME_LENGTH_MAX, USERNAME_LENGTH_MIN};

use crate::cord_text_word_chars::CORD_TEXT_WORD_CHAR_RANGES;

/// The invisible characters: Unicode's `Default_Ignorable_Code_Point`, as of
/// Unicode 17, as inclusive ranges.
///
/// Every character Unicode says to render invisibly when unsupported:
/// zero-width spaces and joiners, bidi marks, overrides and isolates,
/// fillers, variation selectors, tags, the byte order mark, and the
/// unassigned default-ignorables. A text of only these and white space is
/// blank ([`cord_text_is_blank`]).
///
/// Listed explicitly because std has no Unicode property lookup, and so the
/// twins can't drift with the JS engine's Unicode version. The TS twin is
/// `CORD_TEXT_INVISIBLE_CHAR_RANGES` in `cord_text.ts`; a TS test checks the
/// two lists are identical and derives the set from the property in both
/// directions.
pub const CORD_TEXT_INVISIBLE_CHAR_RANGES: [(char, char); 17] = [
    ('\u{00AD}', '\u{00AD}'),   // soft hyphen
    ('\u{034F}', '\u{034F}'),   // combining grapheme joiner
    ('\u{061C}', '\u{061C}'),   // Arabic letter mark
    ('\u{115F}', '\u{1160}'),   // Hangul choseong and jungseong fillers
    ('\u{17B4}', '\u{17B5}'),   // Khmer inherent vowels
    ('\u{180B}', '\u{180F}'),   // Mongolian variation selectors and vowel separator
    ('\u{200B}', '\u{200F}'),   // zero-width space, joiners, and directional marks
    ('\u{202A}', '\u{202E}'),   // bidirectional embeddings and overrides
    ('\u{2060}', '\u{206F}'),   // word joiner, invisible operators, bidi isolates
    ('\u{3164}', '\u{3164}'),   // Hangul filler
    ('\u{FE00}', '\u{FE0F}'),   // variation selectors
    ('\u{FEFF}', '\u{FEFF}'),   // byte order mark
    ('\u{FFA0}', '\u{FFA0}'),   // halfwidth Hangul filler
    ('\u{FFF0}', '\u{FFF8}'),   // unassigned, default-ignorable
    ('\u{1BCA0}', '\u{1BCA3}'), // shorthand format controls
    ('\u{1D173}', '\u{1D17A}'), // musical symbol format controls
    ('\u{E0000}', '\u{E0FFF}'), // tags and supplementary variation selectors
];

/// Whether `c` is one of [`CORD_TEXT_INVISIBLE_CHAR_RANGES`].
#[must_use]
pub fn is_cord_text_invisible_char(c: char) -> bool {
    CORD_TEXT_INVISIBLE_CHAR_RANGES
        .iter()
        .any(|(start, end)| (*start..=*end).contains(&c))
}

/// `text` without white space or U+FEFF at either end (module doc).
#[must_use]
pub fn cord_text_trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}')
}

/// `text`'s length in code points.
#[must_use]
pub fn cord_text_length(text: &str) -> usize {
    text.chars().count()
}

/// Whether `text` has nothing to show: only white space and invisible
/// characters, or nothing at all.
#[must_use]
pub fn cord_text_is_blank(text: &str) -> bool {
    text.chars()
        .all(|c| c.is_whitespace() || is_cord_text_invisible_char(c))
}

/// Whether `c` can be in a username: an ASCII letter, digit, `_`, or `-`.
const fn is_username_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// Whether `c` is a Unicode letter, mark, or digit beyond ASCII
/// ([`CORD_TEXT_WORD_CHAR_RANGES`]).
#[must_use]
pub fn is_cord_text_word_char(c: char) -> bool {
    !c.is_ascii()
        && CORD_TEXT_WORD_CHAR_RANGES
            .binary_search_by(|(start, end)| {
                if *end < c {
                    std::cmp::Ordering::Less
                } else if *start > c {
                    std::cmp::Ordering::Greater
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .is_ok()
}

/// Whether `c` keeps an `@` after it from starting a mention (module doc
/// §Mentions).
fn blocks_mention_start(c: char) -> bool {
    is_username_char(c) || is_cord_text_word_char(c) || c == '/'
}

/// The usernames `text` mentions, lowercased, in the order written, a name
/// written twice listed twice (module doc §Mentions).
#[must_use]
pub fn cord_text_mention_usernames(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut usernames = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] != '@' || (i > 0 && blocks_mention_start(chars[i - 1])) {
            i += 1;
            continue;
        }
        let start = i + 1;
        let mut end = start;
        while end < chars.len() && is_username_char(chars[end]) {
            end += 1;
        }
        let joined = chars
            .get(end)
            .is_some_and(|&next| next == '@' || is_cord_text_word_char(next));
        let run = &chars[start..end];
        let trimmed_len = run
            .iter()
            .rposition(char::is_ascii_alphanumeric)
            .map_or(0, |last| last + 1);
        let name = &run[..trimmed_len];
        if !joined
            && (USERNAME_LENGTH_MIN..=USERNAME_LENGTH_MAX).contains(&name.len())
            && name[0].is_ascii_alphabetic()
        {
            usernames.push(name.iter().collect::<String>().to_ascii_lowercase());
        }
        i = end.max(i + 1);
    }
    usernames
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Texts and the usernames [`cord_text_mention_usernames`] reads in
    /// each. The TS twin's test reads this table out of this file and holds
    /// `cord_text_mentions` to it, so keep each entry one
    /// `(input, &[names])` of plain string literals.
    const MENTION_CASES: &[(&str, &[&str])] = &[
        ("@ada look", &["ada"]),
        ("hi @Ada!", &["ada"]),
        ("@ada and @bea, @ada again", &["ada", "bea", "ada"]),
        ("(@ada)", &["ada"]),
        ("«@ada»", &["ada"]),
        ("@ada_ @bea- @cy-d", &["ada", "bea", "cy-d"]),
        ("@ada.", &["ada"]),
        ("@ada's", &["ada"]),
        ("@ada’s", &["ada"]),
        ("@ada…", &["ada"]),
        ("@ada🌊", &["ada"]),
        ("ada@example.com", &[]),
        ("x@ada", &[]),
        ("_@ada", &[]),
        ("-@ada", &[]),
        ("@@ada", &["ada"]),
        ("🌊@ada", &["ada"]),
        ("café@ada.com", &[]),
        ("cafe\u{301}@ada", &[]),
        ("日本@ada", &[]),
        ("٣@ada", &[]),
        ("a/@ada", &[]),
        ("https://mastodon.social/@ada", &[]),
        ("@ada@mastodon.social", &[]),
        ("@ada@bea", &[]),
        ("@ada@", &[]),
        ("@ab", &[]),
        ("@a_b", &["a_b"]),
        ("@1ada", &[]),
        ("@_ada", &[]),
        ("@", &[]),
        ("@ ada", &[]),
        ("@ada-__", &["ada"]),
        (
            "@a23456789012345678901234567890123456789",
            &["a23456789012345678901234567890123456789"],
        ),
        ("@a234567890123456789012345678901234567890", &[]),
        ("line\n@ada", &["ada"]),
        ("\u{200B}@ada", &["ada"]),
        ("@adé", &[]),
        ("@josé", &[]),
        ("@renée", &[]),
        ("@andré", &[]),
        ("@adáx", &[]),
        ("@ada\u{301}", &[]),
        ("@ada\u{FE0F}", &[]),
        ("@ada\u{200D}", &["ada"]),
        ("@ada❤\u{FE0F}", &["ada"]),
        ("@ada_é", &[]),
        ("@ada日本", &[]),
        ("@ada٣", &[]),
        ("@ada, @josé, @bea", &["ada", "bea"]),
    ];

    #[test]
    fn every_mention_case_holds() {
        for (text, names) in MENTION_CASES {
            assert_eq!(cord_text_mention_usernames(text), *names, "{text:?}");
        }
    }

    #[test]
    fn word_char_ranges_are_ordered_and_disjoint_and_past_ascii() {
        assert!(CORD_TEXT_WORD_CHAR_RANGES[0].0 > '\u{7F}');
        for pair in CORD_TEXT_WORD_CHAR_RANGES.windows(2) {
            assert!(pair[0].1 < pair[1].0, "{pair:?}");
        }
        for (start, end) in CORD_TEXT_WORD_CHAR_RANGES {
            assert!(start <= end);
            assert!(is_cord_text_word_char(start) && is_cord_text_word_char(end));
        }
        for c in ['a', '@', '/', ' ', '\u{200B}', '…', '🌊', '’'] {
            assert!(!is_cord_text_word_char(c), "{c:?}");
        }
        for c in ['é', '\u{301}', '日', '٣', 'ß'] {
            assert!(is_cord_text_word_char(c), "{c:?}");
        }
    }

    #[test]
    fn a_mentioned_name_is_a_username() {
        for (text, _) in MENTION_CASES {
            for name in cord_text_mention_usernames(text) {
                assert!(
                    fuz_auth::canonical_username_for_creation(&name).as_deref() == Some(&name),
                    "{name:?}"
                );
            }
        }
    }

    #[test]
    fn invisible_char_ranges_are_ordered_and_disjoint() {
        for pair in CORD_TEXT_INVISIBLE_CHAR_RANGES.windows(2) {
            assert!(pair[0].1 < pair[1].0, "{pair:?}");
        }
        for (start, end) in CORD_TEXT_INVISIBLE_CHAR_RANGES {
            assert!(start <= end);
        }
    }

    /// `char::is_whitespace` is exactly Unicode's `White_Space`, the set the
    /// TS twin reads as `\p{White_Space}` (its test pins the same list).
    #[test]
    fn white_space_is_the_unicode_property() {
        let white_space: Vec<u32> = (0..=u32::from(char::MAX))
            .filter_map(char::from_u32)
            .filter(|c| c.is_whitespace())
            .map(u32::from)
            .collect();
        assert_eq!(
            white_space,
            [
                0x9, 0xA, 0xB, 0xC, 0xD, 0x20, 0x85, 0xA0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003,
                0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200A, 0x2028, 0x2029, 0x202F,
                0x205F, 0x3000,
            ]
        );
    }

    #[test]
    fn trims_white_space_and_the_byte_order_mark() {
        assert_eq!(cord_text_trim("  hi there \n"), "hi there");
        assert_eq!(cord_text_trim("\u{FEFF}\u{85}hi\u{3000}\u{FEFF}"), "hi");
        // an invisible character that isn't white space stays
        assert_eq!(cord_text_trim("\u{200B}hi"), "\u{200B}hi");
        assert_eq!(cord_text_trim("a\n\nb"), "a\n\nb");
    }

    #[test]
    fn counts_code_points() {
        assert_eq!(cord_text_length("🌊🌊"), 2);
        assert_eq!(cord_text_length("é"), 1);
        assert_eq!(cord_text_length(""), 0);
    }

    #[test]
    fn blank_is_only_white_space_and_invisible_characters() {
        for blank in [
            "",
            " ",
            "\n\t",
            "\u{200B}\u{3000}\u{00AD}",
            "\u{FE0F}\u{200D}",
        ] {
            assert!(cord_text_is_blank(blank), "{blank:?}");
        }
        for shown in ["x", "\u{200B}x", "🌊", "\u{0600}", "."] {
            assert!(!cord_text_is_blank(shown), "{shown:?}");
        }
    }
}
