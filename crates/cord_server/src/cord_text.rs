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

#[cfg(test)]
mod tests {
    use super::*;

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
