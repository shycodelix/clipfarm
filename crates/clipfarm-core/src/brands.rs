//! Brand presets: a named caption/loudness look, layered over the defaults.
//!
//! Precedence is the one chopify-style rule worth copying as an idea:
//! built-in style < brand preset < project setting < per-clip setting.
//! Presets live as JSON under `<data>/brands/` so they are editable by hand.

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use crate::model::{Aspect, CaptionStyle, ClipSettings};
use crate::project::data_dir;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BrandPreset {
    pub name: String,
    #[serde(default = "default_style")]
    pub caption_style: CaptionStyle,
    /// Highlight colour for the current caption word, `#RRGGBB` if set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highlight: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loudness_lufs: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aspect: Option<Aspect>,
}

fn default_style() -> CaptionStyle {
    CaptionStyle::Bold
}

impl BrandPreset {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            caption_style: CaptionStyle::Bold,
            highlight: None,
            loudness_lufs: None,
            aspect: None,
        }
    }

    /// Apply this preset to clip settings (brand layer of the precedence).
    pub fn apply(&self, settings: &mut ClipSettings) {
        settings.caption_style = self.caption_style;
        settings.brand = Some(self.name.clone());
        if self.loudness_lufs.is_some() {
            settings.loudness_lufs = self.loudness_lufs;
        }
        if let Some(aspect) = self.aspect {
            settings.aspect = Some(aspect);
            settings.vertical = aspect == Aspect::Portrait916;
        }
    }
}

pub fn brands_dir() -> PathBuf {
    data_dir().join("brands")
}

fn preset_path(name: &str) -> Result<PathBuf> {
    let safe: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if safe.trim_matches('_').is_empty() {
        return Err(anyhow!("brand name `{name}` has no usable characters"));
    }
    Ok(brands_dir().join(format!("{safe}.json")))
}

/// Every saved preset, sorted by name. Missing directory is an empty list.
pub fn list_brands() -> Vec<BrandPreset> {
    let Ok(entries) = std::fs::read_dir(brands_dir()) else {
        return Vec::new();
    };
    let mut presets: Vec<BrandPreset> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|e| e.to_str()) == Some("json"))
        .filter_map(|path| {
            std::fs::read_to_string(path)
                .ok()
                .and_then(|text| serde_json::from_str(&text).ok())
        })
        .collect();
    presets.sort_by(|a, b| a.name.cmp(&b.name));
    presets
}

pub fn load_brand(name: &str) -> Option<BrandPreset> {
    let path = preset_path(name).ok()?;
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
}

pub fn save_brand(preset: &BrandPreset) -> Result<PathBuf> {
    let path = preset_path(&preset.name)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(preset).context("serialize brand preset")?;
    crate::util::write_atomic(&path, &json)?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_preset_applies_its_layer_to_clip_settings() {
        let preset = BrandPreset {
            name: "loud".into(),
            caption_style: CaptionStyle::Karaoke,
            highlight: Some("#FFD60A".into()),
            loudness_lufs: Some(-16.0),
            aspect: Some(Aspect::Square11),
        };
        let mut settings = ClipSettings::default();
        preset.apply(&mut settings);
        assert_eq!(settings.caption_style, CaptionStyle::Karaoke);
        assert_eq!(settings.brand.as_deref(), Some("loud"));
        assert_eq!(settings.loudness_lufs, Some(-16.0));
        assert_eq!(settings.aspect(), Aspect::Square11);
        assert!(!settings.vertical);
    }

    #[test]
    fn preset_names_are_sanitised_for_paths() {
        assert!(preset_path("../evil").is_ok());
        assert!(!preset_path("../evil")
            .unwrap()
            .to_string_lossy()
            .contains(".."));
        assert!(preset_path("///").is_err());
    }
}
