//! A tiny undo/redo stack for whole project snapshots.
//!
//! The app edits a project in place (refine, in-point, keep/reject, caption
//! style, typed titles), so the cheapest way back is the state *before* the edit.
//! A project is small JSON, so a snapshot cannot half-apply and no op log has to
//! be replayed. The stack is generic and pure, which is why it lives here with
//! its tests instead of inside the drawing code.

/// Snapshots taken before edits, newest last, plus the ones undone.
#[derive(Debug, Clone)]
pub struct Stack<T> {
    undo: Vec<(String, T)>,
    redo: Vec<(String, T)>,
    limit: usize,
}

impl<T> Default for Stack<T> {
    fn default() -> Self {
        Self::new(20)
    }
}

impl<T> Stack<T> {
    /// A stack that keeps at most `limit` steps back. A session cannot grow
    /// without bound.
    pub fn new(limit: usize) -> Self {
        Self {
            undo: Vec::new(),
            redo: Vec::new(),
            limit: limit.max(1),
        }
    }

    /// Record the state *before* an edit, under a label a person will read
    /// ("refine", "in-point", "keep"). A new edit discards the redo branch, and
    /// the oldest step is dropped once the limit is reached.
    pub fn push(&mut self, label: impl Into<String>, state: T) {
        self.undo.push((label.into(), state));
        while self.undo.len() > self.limit {
            self.undo.remove(0);
        }
        self.redo.clear();
    }

    /// Step back: hand back the label and the earlier state, and keep `current`
    /// for redo.
    pub fn undo(&mut self, current: T) -> Option<(String, T)> {
        let (label, previous) = self.undo.pop()?;
        self.redo.push((label.clone(), current));
        Some((label, previous))
    }

    /// Step forward again: hand back the label and the later state, and put
    /// `current` back on the undo side.
    pub fn redo(&mut self, current: T) -> Option<(String, T)> {
        let (label, next) = self.redo.pop()?;
        self.undo.push((label.clone(), current));
        while self.undo.len() > self.limit {
            self.undo.remove(0);
        }
        Some((label, next))
    }

    /// Drop the last snapshot: an edit that turned out to change nothing must
    /// not leave a step behind that undoes to the same state.
    pub fn discard_last(&mut self) {
        self.undo.pop();
    }

    pub fn can_undo(&self) -> bool {
        !self.undo.is_empty()
    }

    pub fn can_redo(&self) -> bool {
        !self.redo.is_empty()
    }

    /// What the next undo would say, for the palette and the header.
    pub fn undo_label(&self) -> Option<&str> {
        self.undo.last().map(|(label, _)| label.as_str())
    }

    pub fn redo_label(&self) -> Option<&str> {
        self.redo.last().map(|(label, _)| label.as_str())
    }

    pub fn clear(&mut self) {
        self.undo.clear();
        self.redo.clear();
    }

    /// How many steps back are held, for `clipfarm support` and tests.
    pub fn depth(&self) -> (usize, usize) {
        (self.undo.len(), self.redo.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stack() -> Stack<&'static str> {
        let mut stack = Stack::new(3);
        stack.push("refine", "plan");
        stack.push("in-point", "refined");
        stack
    }

    #[test]
    fn undo_steps_back_in_order_and_keeps_the_label() {
        let mut stack = stack();
        assert!(stack.can_undo());
        let (label, state) = stack.undo("current").expect("undo");
        assert_eq!(label, "in-point");
        assert_eq!(state, "refined");
        assert!(stack.can_redo());

        let (label, state) = stack.undo("refined").expect("undo again");
        assert_eq!(label, "refine");
        assert_eq!(state, "plan");
        assert!(!stack.can_undo());
        // Nothing left: a further undo is a no-op rather than a panic.
        assert!(stack.undo("plan").is_none());
    }

    #[test]
    fn redo_steps_forward_and_back() {
        let mut stack = stack();
        let (_, state) = stack.undo("current").expect("undo");
        assert_eq!(state, "refined");
        let (label, state) = stack.redo("current").expect("redo");
        assert_eq!(label, "in-point");
        assert_eq!(state, "current");
        assert!(stack.can_undo());
        assert!(!stack.can_redo());
        assert!(stack.redo("plan").is_none());
    }

    #[test]
    fn a_new_edit_discards_the_redo_branch() {
        let mut stack = stack();
        let _ = stack.undo("current").expect("undo");
        assert!(stack.can_redo());
        stack.push("captions", "current");
        assert!(!stack.can_redo());
        assert_eq!(stack.undo_label(), Some("captions"));
    }

    #[test]
    fn the_limit_drops_the_oldest_step() {
        let mut stack = Stack::new(2);
        stack.push("one", "a");
        stack.push("two", "b");
        stack.push("three", "c");
        let (label, state) = stack.undo("current").expect("undo");
        assert_eq!(label, "three");
        assert_eq!(state, "c");
        let (label, state) = stack.undo("c").expect("undo");
        assert_eq!(label, "two");
        assert_eq!(state, "b");
        // "one" was dropped by the cap.
        assert_eq!(stack.undo_label(), None);
        assert_eq!(stack.depth(), (0, 2));
    }

    #[test]
    fn a_no_op_edit_can_drop_its_snapshot() {
        let mut stack = stack();
        stack.push("refine", "refined");
        stack.discard_last();
        assert_eq!(stack.undo_label(), Some("in-point"));
    }

    #[test]
    fn clearing_forgets_both_sides() {
        let mut stack = stack();
        let _ = stack.undo("current").expect("undo");
        stack.clear();
        assert_eq!(stack.depth(), (0, 0));
        assert_eq!(stack.undo_label(), None);
        assert_eq!(stack.redo_label(), None);
    }
}
