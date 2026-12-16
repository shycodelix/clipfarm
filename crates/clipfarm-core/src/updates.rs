//! Keeping yt-dlp current without a package manager.
//!
//! The installer pins a release (see `scripts/binaries.manifest.json`), but feeds
//! change under it. `clipfarm update-ytdlp` replaces the copy in `<data>/bin` with
//! the newest standalone release for this platform — and only after the bytes match
//! the SHA-256 in that release's `SHA2-256SUMS`. A missing checksum, an unknown
//! platform or a mismatch is a refusal, never a best-effort swap.
//!
//! The hash has to be computed here, so a small SHA-256 lives below. It handles
//! one buffer at a time: yt-dlp is tens of megabytes, which fits in memory.

use anyhow::{anyhow, Context, Result};
use std::io::Read;
use std::path::PathBuf;
use std::time::Duration;

use crate::binaries::managed_bin_dir;

const RELEASE_URL: &str = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";

/// Replace the managed yt-dlp with the newest release, returning its path.
pub fn update_yt_dlp(progress: &mut dyn FnMut(f32, &str)) -> Result<PathBuf> {
    crate::cancel::check()?;
    let asset = asset_for_platform()?;
    progress(0.0, "asking GitHub for the latest yt-dlp");
    let mut response = ureq::get(RELEASE_URL)
        .header("User-Agent", "clipfarm-update")
        .header("Accept", "application/vnd.github+json")
        .config()
        .timeout_global(Some(Duration::from_secs(60)))
        .build()
        .call()
        .map_err(|error| anyhow!("Could not reach GitHub for the latest yt-dlp: {error}"))?;
    let release: serde_json::Value = response
        .body_mut()
        .read_json()
        .context("GitHub returned something that was not JSON")?;

    let tag = release
        .get("tag_name")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| anyhow!("The latest yt-dlp release has no tag name."))?;
    let names: Vec<&str> = release
        .get("assets")
        .and_then(serde_json::Value::as_array)
        .map(|assets| {
            assets
                .iter()
                .filter_map(|asset| asset.get("name").and_then(serde_json::Value::as_str))
                .collect()
        })
        .unwrap_or_default();
    if !names.contains(&asset) {
        return Err(anyhow!(
            "yt-dlp {tag} publishes no {asset}. Update clipfarm instead."
        ));
    }

    let base = format!("https://github.com/yt-dlp/yt-dlp/releases/download/{tag}");
    progress(0.05, &format!("reading SHA2-256SUMS for {tag}"));
    let sums = download_text(&format!("{base}/SHA2-256SUMS"))?;
    let expected = checksum_for(&sums, asset).ok_or_else(|| {
        anyhow!("yt-dlp {tag} published no SHA-256 for {asset}; refusing to install it.")
    })?;

    progress(0.1, &format!("downloading {asset} for {tag}"));
    let bytes = download_bytes(&format!("{base}/{asset}"), progress)?;
    crate::cancel::check()?;
    let actual = hex(&sha256(&bytes));
    if actual != expected {
        return Err(anyhow!(
            "{asset} from {tag} does not match SHA2-256SUMS \
             (expected {expected}, got {actual}); nothing was written."
        ));
    }

    let directory = managed_bin_dir();
    std::fs::create_dir_all(&directory)
        .with_context(|| format!("Could not create {}", directory.display()))?;
    let name = if cfg!(windows) {
        "yt-dlp.exe"
    } else {
        "yt-dlp"
    };
    let destination = directory.join(name);
    // Windows requires the temporary executable to retain its `.exe` suffix
    // when it is launched for the pre-install health check.
    let partial_name = if cfg!(windows) {
        format!("{name}.part.exe")
    } else {
        format!("{name}.part")
    };
    let partial = directory.join(partial_name);
    std::fs::write(&partial, &bytes)
        .with_context(|| format!("Could not write {}", partial.display()))?;
    if !cfg!(windows) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = std::fs::metadata(&partial)?.permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(&partial, permissions)?;
        }
    }

    // The new copy has to run before it replaces the old one, so a broken
    // download can never become the tool clipfarm uses.
    let version = std::process::Command::new(&partial)
        .arg("--version")
        .output()
        .with_context(|| format!("Could not run {}", partial.display()))?;
    if !version.status.success() {
        let _ = std::fs::remove_file(&partial);
        return Err(anyhow!(
            "The downloaded yt-dlp could not run: {}",
            String::from_utf8_lossy(&version.stderr).trim()
        ));
    }
    if let Err(error) = install_verified_binary(&partial, &destination) {
        let _ = std::fs::remove_file(&partial);
        return Err(error);
    }
    progress(1.0, &format!("yt-dlp {tag} is in {}", directory.display()));
    Ok(destination)
}

/// Install the verified update without losing the previous working binary if
/// Windows refuses the replacement. POSIX rename replaces the destination atomically.
fn install_verified_binary(partial: &std::path::Path, destination: &std::path::Path) -> Result<()> {
    #[cfg(windows)]
    {
        if !destination.exists() {
            return std::fs::rename(partial, destination)
                .context("Could not install the verified yt-dlp update");
        }

        let name = destination
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("yt-dlp");
        let backup = destination.with_file_name(format!("{name}.backup-{}", uuid::Uuid::new_v4()));
        std::fs::rename(destination, &backup)
            .context("Could not preserve the current yt-dlp before updating it")?;
        if let Err(error) = std::fs::rename(partial, destination) {
            return match std::fs::rename(&backup, destination) {
                Ok(()) => Err(anyhow!(
                    "Could not install the verified yt-dlp update; restored the previous copy: {error}"
                )),
                Err(restore_error) => Err(anyhow!(
                    "Could not install the update ({error}); the previous copy remains at {} because restoring it failed ({restore_error})",
                    backup.display()
                )),
            };
        }
        let _ = std::fs::remove_file(backup);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(partial, destination)
            .context("Could not install the verified yt-dlp update")
    }
}

/// The standalone asset for this platform, as yt-dlp names it.
fn asset_for_platform() -> Result<&'static str> {
    if cfg!(windows) {
        Ok("yt-dlp.exe")
    } else if cfg!(target_os = "macos") {
        // `yt-dlp_macos` is the universal2 build.
        Ok("yt-dlp_macos")
    } else if cfg!(target_os = "linux") {
        if cfg!(target_arch = "aarch64") {
            Ok("yt-dlp_linux_aarch64")
        } else if cfg!(target_arch = "arm") {
            Err(anyhow!(
                "yt-dlp publishes no 32-bit arm Linux build. Install it with pipx instead."
            ))
        } else {
            Ok("yt-dlp_linux")
        }
    } else {
        Err(anyhow!(
            "clipfarm has no standalone yt-dlp for {} {}. Install it with pipx instead.",
            std::env::consts::OS,
            std::env::consts::ARCH
        ))
    }
}

fn download_text(url: &str) -> Result<String> {
    let mut response = ureq::get(url)
        .header("User-Agent", "clipfarm-update")
        .config()
        .timeout_global(Some(Duration::from_secs(60)))
        .build()
        .call()
        .map_err(|error| anyhow!("Could not read {url}: {error}"))?;
    response
        .body_mut()
        .read_to_string()
        .context("The checksum file was not text")
}

fn download_bytes(url: &str, progress: &mut dyn FnMut(f32, &str)) -> Result<Vec<u8>> {
    crate::cancel::check()?;
    let mut response = ureq::get(url)
        .header("User-Agent", "clipfarm-update")
        .config()
        .timeout_global(Some(Duration::from_secs(900)))
        .build()
        .call()
        .map_err(|error| anyhow!("Could not download {url}: {error}"))?;
    let total: Option<u64> = response
        .headers()
        .get("Content-Length")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok());
    let mut reader = response.body_mut().as_reader();
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        crate::cancel::check()?;
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        bytes.extend_from_slice(&buffer[..read]);
        if let Some(total) = total.filter(|total| *total > 0) {
            let fraction = (bytes.len() as f32 / total as f32).min(0.95);
            progress(0.1 + fraction * 0.8, "downloading yt-dlp");
        }
    }
    if bytes.is_empty() {
        return Err(anyhow!("The download from {url} was empty."));
    }
    Ok(bytes)
}

/// Pull `<hash>  <name>` out of a `SHA2-256SUMS` file. Blank lines and lines
/// that are not a checksum entry are skipped rather than ending the search.
pub fn checksum_for(sums: &str, asset: &str) -> Option<String> {
    for line in sums.lines() {
        let mut parts = line.split_whitespace();
        let (Some(hash), Some(name)) = (parts.next(), parts.next()) else {
            continue;
        };
        if name == asset && hash.len() == 64 {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

/// SHA-256, byte for byte. Used only to verify a download; small enough to live
/// here instead of pulling in a cryptography dependency for one hash.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut hash: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];

    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&(data.len() as u64 * 8).to_be_bytes());

    for chunk in message.chunks(64) {
        let mut words = [0u32; 64];
        for (index, word) in chunk.chunks(4).enumerate() {
            words[index] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for index in 16..64 {
            let s0 = words[index - 15].rotate_right(7)
                ^ words[index - 15].rotate_right(18)
                ^ (words[index - 15] >> 3);
            let s1 = words[index - 2].rotate_right(17)
                ^ words[index - 2].rotate_right(19)
                ^ (words[index - 2] >> 10);
            words[index] = words[index - 16]
                .wrapping_add(s0)
                .wrapping_add(words[index - 7])
                .wrapping_add(s1);
        }

        let mut a = hash[0];
        let mut b = hash[1];
        let mut c = hash[2];
        let mut d = hash[3];
        let mut e = hash[4];
        let mut f = hash[5];
        let mut g = hash[6];
        let mut h = hash[7];
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let choice = (e & f) ^ (!e & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(choice)
                .wrapping_add(K[index])
                .wrapping_add(words[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let majority = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(majority);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        hash[0] = hash[0].wrapping_add(a);
        hash[1] = hash[1].wrapping_add(b);
        hash[2] = hash[2].wrapping_add(c);
        hash[3] = hash[3].wrapping_add(d);
        hash[4] = hash[4].wrapping_add(e);
        hash[5] = hash[5].wrapping_add(f);
        hash[6] = hash[6].wrapping_add(g);
        hash[7] = hash[7].wrapping_add(h);
    }

    let mut digest = [0u8; 32];
    for (index, word) in hash.iter().enumerate() {
        digest[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    digest
}

pub fn hex(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        text.push_str(&format!("{byte:02x}"));
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_the_published_test_vectors() {
        assert_eq!(
            hex(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            hex(&sha256(
                b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"
            )),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn the_checksum_is_read_from_the_standard_sums_format() {
        let sums =
            "d362bbf3acd4b7d7b6c1f0a6b0bd1e6c8d3bbf3acd4b7d7b6c1f0a6b0bd1e6c  yt-dlp_linux\n\
                    ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  yt-dlp.exe\n";
        assert_eq!(
            checksum_for(sums, "yt-dlp.exe"),
            Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".into())
        );
        assert_eq!(checksum_for(sums, "yt-dlp_macos"), None);
    }

    #[test]
    fn this_platform_has_a_standalone_build() {
        // CI and the release runners are all x86_64 or arm64 on a supported OS.
        let asset = asset_for_platform().expect("a supported platform");
        assert!(asset.starts_with("yt-dlp"));
        assert!(matches!(
            asset,
            "yt-dlp_linux" | "yt-dlp_linux_aarch64" | "yt-dlp_macos" | "yt-dlp.exe"
        ));
    }
}

#[cfg(test)]
mod install_tests {
    use super::install_verified_binary;

    #[test]
    fn replacing_managed_yt_dlp_keeps_the_verified_new_binary() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let current = directory.path().join("yt-dlp");
        let update = directory.path().join("yt-dlp.part");
        std::fs::write(&current, b"old working version").expect("write current binary");
        std::fs::write(&update, b"verified new version").expect("write update");

        install_verified_binary(&update, &current).expect("install update");

        assert_eq!(
            std::fs::read(&current).expect("read installed version"),
            b"verified new version"
        );
        assert!(!update.exists());
    }

    #[test]
    fn failed_replacement_preserves_the_current_binary() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let current = directory.path().join("yt-dlp");
        let missing_update = directory.path().join("missing.part");
        std::fs::write(&current, b"old working version").expect("write current binary");

        assert!(install_verified_binary(&missing_update, &current).is_err());

        assert_eq!(
            std::fs::read(&current).expect("read current binary"),
            b"old working version"
        );
        assert_eq!(
            std::fs::read_dir(directory.path())
                .expect("read directory")
                .count(),
            1,
            "failed replacement must not strand a backup"
        );
    }
}
