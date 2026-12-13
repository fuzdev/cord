//! The reaction palette: the emoji a member may react with, whatever the
//! space kind. Where a kind keeps its reactions is its own (chat's
//! `cord_chat_reaction`, `crate::cord_chat_queries` §Reactions).

/// The emoji a member may react to a message with.
///
/// In the order a message's reactions are answered. Each is compared as stored,
/// its variation selector included (the heart is U+2764 U+FE0F). The TS twin is
/// `CORD_REACTION_EMOJIS` in `cord_action_specs.ts`, which its test
/// reads out of this list, so keep each entry a string of `\u{…}` escapes
/// in uppercase hex.
pub const CORD_REACTION_EMOJIS: [&str; 7] = [
    "\u{1F44D}",        // thumbs up
    "\u{2764}\u{FE0F}", // red heart
    "\u{1F602}",        // tears of joy
    "\u{1F62E}",        // open mouth
    "\u{1F622}",        // crying
    "\u{1F389}",        // party popper
    "\u{1F440}",        // eyes
];

/// The palette's own copy of `emoji` ([`CORD_REACTION_EMOJIS`]), or
/// `None` when it isn't one of them.
#[must_use]
pub fn cord_reaction_emoji(emoji: &str) -> Option<&'static str> {
    CORD_REACTION_EMOJIS
        .iter()
        .copied()
        .find(|palette| *palette == emoji)
}
