use crate::model::{Caption, Word};

/// Group word timestamps into readable, caption-safe lines.
pub fn build_captions(
    words: &[Word],
    max_chars: usize,
    max_seconds: f64,
    max_gap: f64,
) -> Vec<Caption> {
    let mut captions = Vec::new();
    let mut current: Vec<Word> = Vec::new();
    let mut char_count = 0usize;

    let flush = |captions: &mut Vec<Caption>, current: &mut Vec<Word>| {
        if current.is_empty() {
            return;
        }
        let start = current.first().map(|word| word.start).unwrap_or(0.0);
        let end = current.last().map(|word| word.end).unwrap_or(start);
        let text = current
            .iter()
            .map(|word| word.text.as_str())
            .collect::<Vec<_>>()
            .join(" ")
            .replace("  ", " ");
        captions.push(Caption {
            start,
            end,
            text,
            words: current.clone(),
        });
        current.clear();
    };

    for word in words {
        let cleaned = word.text.trim();
        if cleaned.is_empty() {
            continue;
        }
        let extra = cleaned.len() + usize::from(!current.is_empty());
        let too_long = char_count + extra > max_chars;
        let too_slow = current
            .last()
            .map(|last| word.start - last.end > max_gap)
            .unwrap_or(false);
        let too_tall = current
            .first()
            .map(|first| word.end - first.start > max_seconds)
            .unwrap_or(false);
        if !current.is_empty() && (too_long || too_slow || too_tall) {
            flush(&mut captions, &mut current);
            char_count = 0;
        }
        let mut word = word.clone();
        word.text = cleaned.to_string();
        char_count += word.text.len() + usize::from(!current.is_empty());
        // Sentence-ending punctuation always ends a caption.
        let ends_sentence =
            word.text.ends_with('.') || word.text.ends_with('?') || word.text.ends_with('!');
        current.push(word);
        if ends_sentence {
            flush(&mut captions, &mut current);
            char_count = 0;
        }
    }
    flush(&mut captions, &mut current);
    captions
}

/// Rebuild captions after words changed (for example filler removal).
pub fn rebuild(words: &[Word]) -> Vec<Caption> {
    build_captions(words, 42, 3.6, 0.5)
}

/// Remove disfluencies from the transcript used for captions. The video itself
/// keeps its original audio; this only cleans the words we display and the text
/// we score.
pub fn remove_fillers(words: &[Word]) -> Vec<Word> {
    const FILLERS: [&str; 8] = ["um", "uh", "erm", "uhh", "umm", "hmm", "mm", "er"];
    words
        .iter()
        .filter(|word| {
            let cleaned = word
                .text
                .trim()
                .trim_matches(|c: char| !c.is_alphanumeric())
                .to_ascii_lowercase();
            !FILLERS.contains(&cleaned.as_str())
        })
        .cloned()
        .collect()
}

/// Render an SRT for a clip. Captions are stored in source time; `offset` is the
/// clip start, so exported subtitles begin at zero.
pub fn to_srt(captions: &[Caption], offset: f64) -> String {
    let mut out = String::new();
    for (index, caption) in captions.iter().enumerate() {
        let start = (caption.start - offset).max(0.0);
        let end = (caption.end - offset).max(start + 0.2);
        out.push_str(&format!(
            "{}\n{} --> {}\n{}\n\n",
            index + 1,
            timestamp(start),
            timestamp(end),
            caption.text
        ));
    }
    out
}

pub fn timestamp(seconds: f64) -> String {
    let total_ms = (seconds.max(0.0) * 1000.0).round() as u64;
    let ms = total_ms % 1000;
    let total_s = total_ms / 1000;
    let s = total_s % 60;
    let m = (total_s / 60) % 60;
    let h = total_s / 3600;
    format!("{h:02}:{m:02}:{s:02},{ms:03}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(items: &[(&str, f64, f64)]) -> Vec<Word> {
        items
            .iter()
            .map(|(text, start, end)| Word {
                text: text.to_string(),
                start: *start,
                end: *end,
                probability: 1.0,
            })
            .collect()
    }

    #[test]
    fn groups_words_into_short_lines() {
        let input = words(&[
            ("This", 0.0, 0.3),
            ("is", 0.3, 0.5),
            ("a", 0.5, 0.6),
            ("sentence.", 0.6, 1.1),
            ("And", 1.2, 1.4),
            ("another", 1.4, 1.8),
            ("one.", 1.8, 2.1),
        ]);
        let captions = build_captions(&input, 42, 3.6, 0.5);
        assert_eq!(captions.len(), 2);
        assert_eq!(captions[0].text, "This is a sentence.");
        assert_eq!(captions[1].text, "And another one.");
    }

    #[test]
    fn filler_removal_leaves_meaning_alone() {
        let input = words(&[
            ("Um", 0.0, 0.2),
            ("this", 0.2, 0.4),
            ("like", 0.4, 0.6),
            ("uh", 0.6, 0.8),
            ("works", 0.8, 1.0),
        ]);
        let cleaned = remove_fillers(&input);
        let text = cleaned
            .iter()
            .map(|word| word.text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        assert_eq!(text, "this like works");
    }

    #[test]
    fn srt_is_offset_and_monotonic() {
        let captions = vec![Caption {
            start: 10.0,
            end: 11.25,
            text: "hello".into(),
            words: vec![],
        }];
        let srt = to_srt(&captions, 10.0);
        assert!(srt.contains("00:00:00,000 --> 00:00:01,250"));
        assert!(srt.contains("hello"));
    }

    #[test]
    fn pop_lines_never_exceed_five_words() {
        let words: Vec<Word> = (0..12)
            .map(|i| Word {
                text: "x".into(),
                start: i as f64 * 0.3,
                end: i as f64 * 0.3 + 0.2,
                probability: 1.0,
            })
            .collect();
        let lines = pop_lines(&words, 5);
        assert!(lines.iter().all(|line| line.words.len() <= 5));
        assert_eq!(lines.len(), 3);
    }

    #[test]
    fn ass_carries_karaoke_timing_per_word() {
        let word = |text: &str, start: f64, end: f64| Word {
            text: text.into(),
            start,
            end,
            probability: 1.0,
        };
        let captions = vec![Caption {
            start: 10.0,
            end: 11.0,
            text: "one two".into(),
            words: vec![word("one", 10.0, 10.4), word("two", 10.5, 11.0)],
        }];
        let ass = to_ass(&captions, 10.0);
        assert!(ass.contains("{\\kf0} one"), "{ass}");
        assert!(ass.contains("0:00:00.00"));
        assert!(ass.contains("Style: Pop"));
    }

    #[test]
    fn safe_area_rejects_a_line_that_runs_under_chrome() {
        assert!(fits_safe_area("short line", 1080.0, 48.0));
        assert!(!fits_safe_area(
            "a very long caption line indeed yes",
            1080.0,
            48.0
        ));
    }
}

/// Word-synced caption layout for the burned render: at most `max_words`
/// (3–5) words per line, the current word highlighted. This is our own
/// renderer feeding libass ASS karaoke — no Remotion.
///
/// Mirrors `@avante/captions` `popLines` at the golden defaults: a line is
/// also broken before it would leave the 9:16 safe box at 1080×1920 /
/// 48px, so a legal five-word line wraps instead of running under chrome.
pub fn pop_lines(words: &[Word], max_words: usize) -> Vec<Caption> {
    pop_lines_in(words, max_words, Some(1080.0), Some(48.0))
}

/// [`pop_lines`] with an explicit safe box; `None` width/font size opts
/// out of the safe-area break and chunks by word count alone.
pub fn pop_lines_in(
    words: &[Word],
    max_words: usize,
    width: Option<f64>,
    font_size: Option<f64>,
) -> Vec<Caption> {
    let cap = max_words.clamp(1, 5);
    let mut out = Vec::new();
    let mut chunk: Vec<Word> = Vec::new();
    let mut flush = |chunk: &mut Vec<Word>, out: &mut Vec<Caption>| {
        if chunk.is_empty() {
            return;
        }
        out.push(Caption {
            start: chunk[0].start,
            end: chunk[chunk.len() - 1].end,
            text: chunk
                .iter()
                .map(|word| word.text.as_str())
                .collect::<Vec<_>>()
                .join(" "),
            words: chunk.clone(),
        });
        chunk.clear();
    };
    for word in words {
        if !chunk.is_empty() {
            let candidate = format!(
                "{} {}",
                chunk
                    .iter()
                    .map(|w| w.text.as_str())
                    .collect::<Vec<_>>()
                    .join(" "),
                word.text
            );
            let too_many = chunk.len() >= cap;
            let too_wide = match (width, font_size) {
                (Some(w), Some(fs)) => !fits_safe_area(&candidate, w, fs),
                _ => false,
            };
            if too_many || too_wide {
                flush(&mut chunk, &mut out);
            }
        }
        chunk.push(word.clone());
    }
    flush(&mut chunk, &mut out);
    out
}

/// ASS with karaoke timing (`{\kf}` per word, centiseconds) for one clip.
/// `offset` is the clip start; times become relative. Word text is escaped
/// for ASS (`\`, `{`, `}`).
pub fn to_ass(captions: &[Caption], offset: f64) -> String {
    let mut out = String::from(
        "[Script Info]\nTitle: clipfarm captions\nScriptType: v4.00+\nWrapStyle: 2\nScaledBorderAndShadow: yes\n\n\
         [V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n\
         Style: Pop,Helvetica,20,&H00FFFFFF,&H0000E5FF,&H99000000,&H66000000,-1,0,0,0,100,100,0,0,1,2,0,2,24,24,110,1\n\n\
         [Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n",
    );
    for caption in captions {
        let start = (caption.start - offset).max(0.0);
        let end = (caption.end - offset).max(start + 0.2);
        let mut text = String::new();
        let mut previous_end = start;
        for word in &caption.words {
            let word_start = (word.start - offset).max(previous_end).max(start);
            let centis = ((word_start - previous_end) * 100.0).round().max(0.0) as i64;
            text.push_str(&format!("{{\\kf{centis}}} {}", ass_escape(&word.text)));
            previous_end = (word.end - offset).max(word_start);
        }
        if caption.words.is_empty() {
            text = ass_escape(&caption.text);
        }
        out.push_str(&format!(
            "Dialogue: 0,{},{},Pop,,0,0,0,,{}\n",
            ass_time(start),
            ass_time(end),
            text.trim()
        ));
    }
    out
}

fn ass_escape(text: &str) -> String {
    text.replace('\\', "\\\\")
        .replace('{', "(")
        .replace('}', ")")
        .replace('\n', " ")
}

pub fn ass_time(seconds: f64) -> String {
    let total_cs = (seconds.max(0.0) * 100.0).round() as u64;
    let cs = total_cs % 100;
    let total_s = total_cs / 100;
    let s = total_s % 60;
    let m = (total_s / 60) % 60;
    let h = total_s / 3600;
    format!("{h}:{m:02}:{s:02}.{cs:02}")
}

/// Safe-area fractions for 9:16 (platform chrome): top, bottom, left, right.
pub const SAFE_916: (f64, f64, f64, f64) = (0.12, 0.24, 0.05, 0.14);

/// Does a caption line fit the safe box of a `width`×`height` frame at
/// `font_size` px, using a conservative 0.62em average glyph advance?
pub fn fits_safe_area(text: &str, width: f64, font_size: f64) -> bool {
    let (_, _, left, right) = SAFE_916;
    let box_width = width * (1.0 - left - right);
    let estimated = text.chars().count() as f64 * font_size * 0.62;
    estimated <= box_width
}

#[cfg(test)]
mod pop_tests {
    use super::*;

    fn w(text: &str, start: f64, end: f64) -> Word {
        Word {
            text: text.into(),
            start,
            end,
            probability: 1.0,
        }
    }

    #[test]
    fn pop_lines_never_exceed_five_words() {
        let words: Vec<Word> = (0..12)
            .map(|i| w("x", i as f64 * 0.3, i as f64 * 0.3 + 0.2))
            .collect();
        let lines = pop_lines(&words, 5);
        assert!(lines.iter().all(|line| line.words.len() <= 5));
        assert_eq!(lines.len(), 3);
    }

    #[test]
    fn pop_lines_break_before_the_safe_box() {
        // Mirror of @avante/captions popLines: a five-word line that would
        // leave the safe box wraps early, even under the word cap.
        let words: Vec<Word> = [
            "extraordinarily",
            "unbelievably",
            "long",
            "caption",
            "words",
        ]
        .iter()
        .enumerate()
        .map(|(i, t)| w(t, i as f64 * 0.4, i as f64 * 0.4 + 0.3))
        .collect();
        let lines = pop_lines(&words, 5);
        assert!(
            lines.iter().all(|l| fits_safe_area(&l.text, 1080.0, 48.0)),
            "{lines:?}"
        );
        assert!(lines.len() > 1, "the long line must wrap: {lines:?}");
        // Opting out of the safe box chunks by word count alone.
        let raw = pop_lines_in(&words, 5, None, None);
        assert_eq!(raw.len(), 1);
    }

    #[test]
    fn ass_carries_karaoke_timing_per_word() {
        let captions = vec![Caption {
            start: 10.0,
            end: 11.0,
            text: "one two".into(),
            words: vec![w("one", 10.0, 10.4), w("two", 10.5, 11.0)],
        }];
        let ass = to_ass(&captions, 10.0);
        assert!(ass.contains("{\\kf0} one"), "{ass}");
        assert!(ass.contains("0:00:00.00,0:00:01.00") || ass.contains("0:00:00.00"));
        assert!(ass.contains("Style: Pop"));
    }

    #[test]
    fn safe_area_rejects_a_line_that_runs_under_chrome() {
        assert!(fits_safe_area("short line", 1080.0, 48.0));
        assert!(!fits_safe_area(
            "a very long caption line indeed yes",
            1080.0,
            48.0
        ));
    }
}
