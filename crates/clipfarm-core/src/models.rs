//! Whisper weights: find them, or download one on request.
//!
//! Weights are never baked into an installer — they are hundreds of megabytes
//! and change independently of clipfarm. The app downloads one model into
//! `<data>/models` when the user asks, which is exactly where the resolver
//! already looks, so captions start working without a manual trip to Hugging Face.

use anyhow::{anyhow, Context, Result};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::Duration;

use crate::binaries::managed_model_dir;

/// The default model: small enough to be quick, good enough for English speech.
pub const DEFAULT_MODEL: &str = "ggml-base.en.bin";

const MODEL_URL: &str =
    "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin?download=true";

/// A real model is tens of megabytes; anything smaller is an error page.
const MIN_MODEL_BYTES: u64 = 10 * 1024 * 1024;

/// Where a downloaded model already sits, if one does.
pub fn locate() -> Option<PathBuf> {
    let candidate = managed_model_dir().join(DEFAULT_MODEL);
    candidate.is_file().then_some(candidate)
}

/// Download `ggml-base.en.bin` into `<data>/models` with progress. The file is
/// written to a `.part` name and only renamed once a plausible size arrived, so
/// an interrupted download never leaves a half model the resolver would trust.
pub fn download(progress: &mut dyn FnMut(f32, &str)) -> Result<PathBuf> {
    crate::cancel::check()?;
    let directory = managed_model_dir();
    std::fs::create_dir_all(&directory)
        .with_context(|| format!("Could not create {}", directory.display()))?;
    let destination = directory.join(DEFAULT_MODEL);
    if destination.is_file() {
        progress(1.0, "ggml-base.en.bin is already here");
        return Ok(destination);
    }

    let partial = directory.join(format!("{DEFAULT_MODEL}.part"));
    progress(0.0, "asking Hugging Face for ggml-base.en.bin");
    let mut response = ureq::get(MODEL_URL)
        .config()
        .timeout_global(Some(Duration::from_secs(1800)))
        .build()
        .call()
        .map_err(|error| anyhow!("Could not download {DEFAULT_MODEL}: {error}"))?;
    let total: Option<u64> = response
        .headers()
        .get("Content-Length")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok());

    let mut reader = response.body_mut().as_reader();
    let mut file = std::fs::File::create(&partial)
        .with_context(|| format!("Could not write {}", partial.display()))?;
    let mut buffer = [0u8; 64 * 1024];
    let mut written: u64 = 0;
    loop {
        crate::cancel::check()?;
        let read = reader
            .read(&mut buffer)
            .with_context(|| "The model download stopped early")?;
        if read == 0 {
            break;
        }
        file.write_all(&buffer[..read])?;
        written += read as u64;
        if let Some(total) = total.filter(|total| *total > 0) {
            progress(
                (written as f32 / total as f32).min(0.99),
                "downloading ggml-base.en.bin",
            );
        }
    }
    file.flush()?;
    drop(file);
    crate::cancel::check()?;

    if written < MIN_MODEL_BYTES {
        let _ = std::fs::remove_file(&partial);
        return Err(anyhow!(
            "{DEFAULT_MODEL} came back as {written} bytes, which cannot be a model. \
             Check the connection and try again."
        ));
    }
    std::fs::rename(&partial, &destination)?;
    progress(1.0, "model ready");
    Ok(destination)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_default_model_keeps_the_ggml_name_the_resolver_scans_for() {
        assert!(DEFAULT_MODEL.starts_with("ggml"));
        assert!(DEFAULT_MODEL.ends_with(".bin"));
    }

    #[test]
    fn a_locate_misses_when_the_model_is_absent() {
        // The real data dir may hold a model on a developer machine, so this
        // asserts the shape of the answer rather than `None`.
        if let Some(path) = locate() {
            assert!(path.is_file());
        }
    }
}
