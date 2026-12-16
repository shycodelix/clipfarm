//! The copy that travels with a clip: title, caption and hashtags.
//!
//! Platforms count differently, and a caption that is fine on TikTok is cut on a
//! Shorts card. This module holds the one set of budgets clipfarm assumes, so the
//! CLI, the app and anything else that prints copy agree. It never talks to a
//! network: it is a sheet to review, not a publisher.

use crate::model::Platform;

/// Character budgets clipfarm assumes for one platform's post fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Title characters kept before the rest is trimmed.
    pub title_chars: usize,
    /// Caption characters kept.
    pub caption_chars: usize,
    /// Hashtags kept, in the order the clip had them.
    pub hashtags: usize,
}

/// The budgets for a platform. These are clipfarm's own, deliberately
/// conservative numbers rather than a promise about a platform's current editor.
pub fn limits(platform: Platform) -> Limits {
    match platform {
        // A Shorts card shows one short line; the rest lives in the description.
        Platform::YoutubeShorts => Limits {
            title_chars: 100,
            caption_chars: 200,
            hashtags: 3,
        },
        Platform::TikTok => Limits {
            title_chars: 100,
            caption_chars: 150,
            hashtags: 5,
        },
        // Instagram cuts a feed caption at 125 characters behind "more".
        Platform::InstagramReels => Limits {
            title_chars: 125,
            caption_chars: 300,
            hashtags: 6,
        },
    }
}

/// A clip's copy, already trimmed to one platform's limits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PostCopy {
    /// The platform whose limits were applied.
    pub platform: Platform,
    /// The clip's title, trimmed.
    pub title: String,
    /// The clip's caption, trimmed.
    pub caption: String,
    /// Usable hashtags, without the leading `#`.
    pub hashtags: Vec<String>,
}

impl PostCopy {
    /// The tags as they are pasted: `#podcast #interview`.
    pub fn hashtag_line(&self) -> String {
        self.hashtags
            .iter()
            .map(|tag| format!("#{tag}"))
            .collect::<Vec<_>>()
            .join(" ")
    }

    /// Title, caption and tags on their own lines, with empty parts left out.
    pub fn text(&self) -> String {
        let tags = self.hashtag_line();
        [self.title.as_str(), self.caption.as_str(), tags.as_str()]
            .into_iter()
            .filter(|part| !part.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n")
    }
}

/// Compose a clip's copy for one platform: trim it to the platform's budgets and
/// drop tags that could never be pasted as one.
pub fn compose(platform: Platform, title: &str, caption: &str, hashtags: &[String]) -> PostCopy {
    let limits = limits(platform);
    let mut kept: Vec<String> = Vec::new();
    for raw in hashtags {
        let Some(tag) = clean_tag(raw) else { continue };
        if kept
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(&tag))
        {
            continue;
        }
        kept.push(tag);
        if kept.len() == limits.hashtags {
            break;
        }
    }
    PostCopy {
        platform,
        title: truncate_chars(title.trim(), limits.title_chars),
        caption: truncate_chars(caption.trim(), limits.caption_chars),
        hashtags: kept,
    }
}

/// Keep the first `max` characters, marking a cut with an ellipsis.
fn truncate_chars(text: &str, max: usize) -> String {
    if max == 0 {
        return String::new();
    }
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut kept: String = text.chars().take(max - 1).collect();
    kept.push('…');
    kept
}

/// A tag that can be pasted without editing: no `#`, no spaces, 1–30 characters.
fn clean_tag(raw: &str) -> Option<String> {
    let tag = raw.trim().trim_start_matches('#').trim();
    let usable =
        !tag.is_empty() && !tag.chars().any(char::is_whitespace) && tag.chars().count() <= 30;
    usable.then(|| tag.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_platform_has_usable_budgets() {
        for platform in Platform::ALL {
            let limits = limits(platform);
            assert!(limits.title_chars > 0, "{platform:?} has no title budget");
            assert!(
                limits.caption_chars > 0,
                "{platform:?} has no caption budget"
            );
            assert!(limits.hashtags >= 1, "{platform:?} keeps no tags");
        }
    }

    #[test]
    fn long_text_is_cut_with_an_ellipsis() {
        let long = "a".repeat(400);
        let copy = compose(Platform::TikTok, &long, &long, &[]);
        assert_eq!(copy.title.chars().count(), 100);
        assert!(copy.title.ends_with('…'));
        assert_eq!(copy.caption.chars().count(), 150);
        assert!(copy.caption.ends_with('…'));
    }

    #[test]
    fn text_that_already_fits_is_left_alone() {
        let copy = compose(Platform::YoutubeShorts, "the money part", "one line", &[]);
        assert_eq!(copy.title, "the money part");
        assert_eq!(copy.caption, "one line");
    }

    #[test]
    fn tags_are_cleaned_deduped_and_capped() {
        let tags = vec![
            "#Podcast".to_string(),
            "podcast".to_string(),
            "two words".to_string(),
            "  #interview  ".to_string(),
            "storytime".to_string(),
        ];
        let copy = compose(Platform::YoutubeShorts, "t", "c", &tags);
        assert_eq!(copy.hashtags, vec!["Podcast", "interview", "storytime"]);
        assert_eq!(copy.hashtag_line(), "#Podcast #interview #storytime");
    }

    #[test]
    fn post_text_skips_empty_parts() {
        let copy = compose(Platform::TikTok, "hook", "", &[]);
        assert_eq!(copy.text(), "hook");
    }

    #[test]
    fn budgets_are_fixed_per_platform() {
        let cases = [
            (Platform::YoutubeShorts, 100usize, 200usize, 3usize),
            (Platform::TikTok, 100, 150, 5),
            (Platform::InstagramReels, 125, 300, 6),
        ];
        for (platform, title, caption, tags) in cases {
            let limits = limits(platform);
            assert_eq!(limits.title_chars, title, "{platform:?} title budget");
            assert_eq!(limits.caption_chars, caption, "{platform:?} caption budget");
            assert_eq!(limits.hashtags, tags, "{platform:?} tag budget");
        }
    }

    #[test]
    fn the_sheet_keeps_its_shape() {
        let tags = vec!["podcast".to_string(), "interview".to_string()];
        let copy = compose(Platform::TikTok, "the money part", "One line.", &tags);
        assert_eq!(
            copy.text(),
            "the money part\nOne line.\n#podcast #interview"
        );
    }
}
