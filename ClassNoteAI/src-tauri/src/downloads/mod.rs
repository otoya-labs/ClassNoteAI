/**
 * Downloads Module
 *
 * Unified download management for all models and files.
 * Consolidates download logic from setup/installer.rs and translation/download.rs.
 */
mod downloader;
mod model_manager;

pub use downloader::*;
pub use model_manager::*;

pub(crate) const M2M100_MODEL_URL: &str = "https://github.com/otoya-labs/ClassNoteAI/releases/download/v0.1.2-models/m2m100-418M-ct2-int8.zip";
