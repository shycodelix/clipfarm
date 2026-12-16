//! Every keyboard shortcut, in one place.
//!
//! Tuning lists them, `?` draws them as an overlay, and the README repeats them;
//! one table means a new shortcut cannot be missing from one of the three.

/// The shortcut and what it does, in the order a person learns them.
pub const SHORTCUTS: [(&str, &str); 14] = [
    ("⌘/Ctrl + K", "anything at all · command palette"),
    ("⌘/Ctrl + F", "search the clip grid"),
    ("/", "search the clip grid (no modifier)"),
    ("?", "this list"),
    ("K / R", "keep or reject the selected clip"),
    ("C", "copy the selected clip's post copy"),
    ("⌘/Ctrl + Z", "undo the last clip edit"),
    ("⇧⌘/Ctrl + Z", "redo it"),
    ("←/→", "walk the filtered clips"),
    ("Alt + ↑/↓", "move the selected clip in plan order"),
    ("⌘/Ctrl + 1…4", "switch rooms"),
    ("⌘/Ctrl + E", "render the selected clip"),
    ("⌘/Ctrl + N", "start a new harvest"),
    ("Esc", "stop the running job, or dismiss the toast"),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_shortcut_has_a_description_and_no_duplicates() {
        let mut seen: Vec<&str> = Vec::new();
        for (keys, action) in SHORTCUTS {
            assert!(!keys.trim().is_empty());
            assert!(!action.trim().is_empty());
            assert!(!seen.contains(&keys), "{keys} is listed twice");
            seen.push(keys);
        }
        assert_eq!(SHORTCUTS.len(), 14);
    }
}
