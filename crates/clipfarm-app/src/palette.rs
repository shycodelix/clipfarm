//! The command palette's filter.
//!
//! Typing `⌘K` should get you anywhere without learning a menu: every word of
//! the query has to be the start of a word in the label or the hint, ignoring
//! case, so `rend`, `every clip` and `UPD` all match and `queue` does not. The
//! rule is pure, which is why it lives here with its own tests rather than in
//! the drawing code.

/// Does `query` select the entry labelled `label` with `hint`?
pub fn matches(query: &str, label: &str, hint: &str) -> bool {
    let haystack = format!("{label} {hint}").to_ascii_lowercase();
    query.split_whitespace().all(|word| {
        let word = word.to_ascii_lowercase();
        haystack
            .split(|ch: char| !ch.is_alphanumeric())
            .any(|token| token.starts_with(&word))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_word_has_to_start_a_word() {
        assert!(matches("rend", "Render every clip", "the whole harvest"));
        assert!(matches("every clip", "Render every clip", ""));
        assert!(matches("UPD", "Update yt-dlp", "SHA-256 verified"));
        assert!(!matches("queue", "Render every clip", "the whole harvest"));
    }

    #[test]
    fn an_empty_query_matches_everything() {
        assert!(matches("", "Anything", ""));
        assert!(matches("   ", "Anything", ""));
    }

    #[test]
    fn hints_are_searchable_too() {
        assert!(matches("bin", "Copy the found tools", "into <data>/bin"));
    }
}
