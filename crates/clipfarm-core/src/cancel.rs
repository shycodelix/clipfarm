//! Cooperative cancellation for the one long job a UI runs at a time.
//!
//! The engine is synchronous, so "stop" is a request the running work notices at
//! its next checkpoint rather than a signal that unwinds it. One process-wide flag
//! is enough: the app runs a single media job, and a CLI invocation only ever has
//! one. Long loops ask [`check`] (or test [`is_cancelled`]) and end with
//! [`Cancelled`], which callers tell apart from a real failure with [`is_cancel`].

use std::process::{Child, ExitStatus};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

/// The sentence a stopped job shows. Kept here so the UI and the error agree.
pub const MESSAGE: &str = "Cancelled.";

/// A deliberate stop, not a failure that needs explaining.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cancelled;

impl std::fmt::Display for Cancelled {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(MESSAGE)
    }
}

impl std::error::Error for Cancelled {}

static CANCELLED: AtomicBool = AtomicBool::new(false);

/// Ask the running job to stop at its next checkpoint.
pub fn request() {
    CANCELLED.store(true, Ordering::SeqCst);
}

/// Forget an earlier request: the UI calls this before it starts the next job.
pub fn reset() {
    CANCELLED.store(false, Ordering::SeqCst);
}

/// Has the running job been asked to stop?
pub fn is_cancelled() -> bool {
    CANCELLED.load(Ordering::SeqCst)
}

/// `Ok(())` while the work is still wanted, [`Cancelled`] once it is not.
pub fn check() -> anyhow::Result<()> {
    if is_cancelled() {
        Err(Cancelled.into())
    } else {
        Ok(())
    }
}

/// Wait for a subprocess without giving up the chance to stop it. Use this only
/// when the child has no unread piped output; callers that drain a pipe need to
/// keep checking [`is_cancelled`] in their read loop so the pipe cannot deadlock.
pub fn wait_child(child: &mut Child) -> anyhow::Result<ExitStatus> {
    loop {
        if is_cancelled() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(Cancelled.into());
        }
        if let Some(status) = child.try_wait()? {
            return Ok(status);
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Whether an engine error is a stop rather than a failure.
pub fn is_cancel(error: &anyhow::Error) -> bool {
    error.is::<Cancelled>()
}

/// Whether a message that only survives as text is the stop message. The app's
/// job channel carries strings, so the text has to be recognised as well.
pub fn says_cancelled(message: &str) -> bool {
    message
        .trim()
        .trim_end_matches('.')
        .eq_ignore_ascii_case("cancelled")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_requested_stop_is_reported_as_cancelled() {
        // The flag is process-wide, so this test owns the state it sets.
        reset();
        assert!(check().is_ok());
        request();
        let error = check().unwrap_err();
        assert!(is_cancel(&error));
        assert_eq!(format!("{error:#}"), MESSAGE);
        assert!(says_cancelled(MESSAGE));
        assert!(!says_cancelled("FFmpeg failed: no such file"));
        reset();
        assert!(check().is_ok());
    }
}
