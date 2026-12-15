//! TranslateGemma model file management — multi-variant.
//!
//! The public GGUF mirror currently lists only the 4B quantization.
//! Preserve support for compatible 12B/27B files already installed under
//! the original names, without advertising unverified downloads.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::paths;
use crate::whisper::download::ModelDownloadConfig;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Variant {
    B4,
    B12,
    B27,
}

impl Variant {
    pub fn label(self) -> &'static str {
        match self {
            Variant::B4 => "4B",
            Variant::B12 => "12B",
            Variant::B27 => "27B",
        }
    }

    pub fn filename(self) -> &'static str {
        match self {
            Variant::B4 => MODEL_FILENAME,
            Variant::B12 => "translategemma-12b_Q4_K_M.gguf",
            Variant::B27 => "translategemma-27b_Q4_K_M.gguf",
        }
    }

    pub fn url(self) -> Option<&'static str> {
        match self {
            Variant::B4 => Some(MODEL_URL),
            Variant::B12 | Variant::B27 => None,
        }
    }

    pub fn expected_size(self) -> u64 {
        match self {
            Variant::B4 => EXPECTED_SIZE,
            // Historical size estimates used only to discover local files.
            Variant::B12 => 7_400_000_000,
            Variant::B27 => 16_400_000_000,
        }
    }

    pub fn from_str(s: &str) -> Option<Self> {
        match s.to_lowercase().as_str() {
            "4b" | "b4" | "translategemma-4b" => Some(Variant::B4),
            "12b" | "b12" | "translategemma-12b" => Some(Variant::B12),
            "27b" | "b27" | "translategemma-27b" => Some(Variant::B27),
            _ => None,
        }
    }

    pub fn all() -> &'static [Variant] {
        &[Variant::B4, Variant::B12, Variant::B27]
    }
}

// ─── Variant-aware helpers ──────────────────────────────────────────

pub fn target_path_for(variant: Variant) -> Result<PathBuf, String> {
    Ok(paths::get_llm_models_dir()?.join(variant.filename()))
}

pub fn is_present_for(variant: Variant) -> bool {
    let Ok(path) = target_path_for(variant) else {
        return false;
    };
    let Ok(meta) = std::fs::metadata(&path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    // Be lenient: 12B / 27B sizes are approximate. Accept any file
    // within ±5% of expected. 4B uses an exact match (the constant is
    // verified) so a partial / corrupt 4B GGUF is rejected.
    match variant {
        Variant::B4 => meta.len() == variant.expected_size(),
        Variant::B12 | Variant::B27 => {
            let expected = variant.expected_size() as i128;
            let actual = meta.len() as i128;
            let diff = (actual - expected).abs();
            diff * 20 < expected // i.e. <5% delta
        }
    }
}

pub fn download_config_for(variant: Variant) -> Result<ModelDownloadConfig, String> {
    let url = variant.url().ok_or_else(|| {
        format!("TranslateGemma {} 僅支援已安裝的本機模型。請選擇 4B 下載。", variant.label())
    })?;
    Ok(ModelDownloadConfig {
        url: url.to_owned(),
        output_path: target_path_for(variant)?,
        expected_size: Some(variant.expected_size()),
    })
}

/// Return the first variant that's already on disk. Used by the sidecar
/// auto-start path so the user gets immediate translation if any model
/// is present, in 4B → 12B → 27B preference order (smallest fastest).
pub fn first_present() -> Option<Variant> {
    Variant::all()
        .iter()
        .copied()
        .find(|v| is_present_for(*v))
}

// ─── Legacy 4B-only API kept for backward-compatible callers ────────

/// Default variant for legacy callers. Equivalent to `Variant::B4`.
// Pin the revision whose 4B Q4_K_M file was tested with the bundled llama.cpp.
pub const MODEL_URL: &str = "https://huggingface.co/SandLogicTechnologies/translategemma-4b-it-GGUF/resolve/cd39c30302f20fb8b788234d86a0a35a0d050619/translategemma-4b_Q4_K_M.gguf";
pub const MODEL_FILENAME: &str = "translategemma-4b_Q4_K_M.gguf";
pub const EXPECTED_SIZE: u64 = 2_489_909_312;

pub fn target_path() -> Result<PathBuf, String> {
    target_path_for(Variant::B4)
}

pub fn download_config() -> Result<ModelDownloadConfig, String> {
    download_config_for(Variant::B4)
}

pub fn is_present() -> bool {
    is_present_for(Variant::B4)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_verified_variant_can_start_a_download() {
        assert_eq!(Variant::B4.url(), Some(MODEL_URL));
        assert!(MODEL_URL.ends_with(MODEL_FILENAME));
        assert_eq!(Variant::B4.expected_size(), 2_489_909_312);
        for variant in [Variant::B12, Variant::B27] {
            assert_eq!(Variant::from_str(variant.label()), Some(variant));
            assert!(variant.url().is_none());
            assert!(download_config_for(variant).is_err());
        }
    }
}
