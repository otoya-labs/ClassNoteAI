use futures_util::StreamExt;
/**
 * Installer Module
 *
 * Handles automated installation of system dependencies and model downloads.
 * Uses Tauri events for progress reporting.
 */
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::Emitter;
use tokio::sync::mpsc;

use super::progress::Progress;
use super::requirements::{ASR_MODEL_ID, TRANSLATION_MODEL_ID};
use crate::asr::parakeet_model::{self, Variant};

// Global cancellation flag
static CANCEL_FLAG: AtomicBool = AtomicBool::new(false);

/// Cancel the current installation
pub fn cancel_current_installation() -> Result<(), String> {
    CANCEL_FLAG.store(true, Ordering::SeqCst);
    Ok(())
}

/// Reset the cancellation flag
fn reset_cancel_flag() {
    CANCEL_FLAG.store(false, Ordering::SeqCst);
}

/// Check if installation was cancelled
fn is_cancelled() -> bool {
    CANCEL_FLAG.load(Ordering::SeqCst)
}

// NOTE: Removed unused install functions:
// - install_homebrew() and install_with_brew()
// These were for development-time dependencies (Homebrew, CMake, FFmpeg)
// that end users don't need. The app is self-contained after packaging.

/// Download a file with progress reporting
async fn download_file(
    url: &str,
    dest: &Path,
    task_id: &str,
    task_name: &str,
    progress_tx: mpsc::Sender<Progress>,
    expected_size: Option<u64>,
) -> Result<(), String> {
    progress_tx
        .send(Progress::pending(task_id, task_name))
        .await
        .ok();

    if is_cancelled() {
        return Err("Download cancelled".to_string());
    }

    // Create parent directory if needed
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create directory: {}", e))?;
    }

    // Create HTTP client
    let client = reqwest::Client::new();
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Failed to start download: {}", e))?;

    if !response.status().is_success() {
        return Err(format!(
            "Download failed with status: {}",
            response.status()
        ));
    }

    let total_size = response.content_length().unwrap_or(0);
    let mut downloaded: u64 = 0;
    let mut last_progress_update = std::time::Instant::now();
    let mut last_downloaded: u64 = 0;

    // Create output file
    let mut file = tokio::fs::File::create(dest)
        .await
        .map_err(|e| format!("Failed to create file: {}", e))?;

    let mut stream = response.bytes_stream();

    while let Some(chunk_result) = stream.next().await {
        if is_cancelled() {
            // Release the handle before removing the partial file on Windows.
            drop(file);
            tokio::fs::remove_file(dest).await.ok();
            return Err("Download cancelled".to_string());
        }

        let chunk = chunk_result.map_err(|e| format!("Download error: {}", e))?;

        use tokio::io::AsyncWriteExt;
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("Write error: {}", e))?;

        downloaded += chunk.len() as u64;

        // Update progress every 100ms
        if last_progress_update.elapsed().as_millis() >= 100 {
            let elapsed = last_progress_update.elapsed().as_secs_f64();
            let speed = ((downloaded - last_downloaded) as f64 / elapsed) as u64;

            let progress =
                Progress::in_progress(task_id, task_name, downloaded, total_size).with_speed(speed);

            progress_tx.send(progress).await.ok();

            last_progress_update = std::time::Instant::now();
            last_downloaded = downloaded;
        }
    }

    use tokio::io::AsyncWriteExt;
    file.flush()
        .await
        .map_err(|e| format!("Write error: {}", e))?;
    if let Some(expected) = expected_size {
        verify_download_size(dest, downloaded, expected)?;
    } else {
        progress_tx
            .send(Progress::completed(task_id, task_name))
            .await
            .ok();
    }
    Ok(())
}

fn verify_download_size(path: &Path, actual: u64, expected: u64) -> Result<(), String> {
    if actual != expected {
        return Err(format!(
            "模型檔案大小不符 ({})，預期 {} 位元組，實際 {} 位元組。請重新安裝。",
            path.display(),
            expected,
            actual
        ));
    }
    Ok(())
}

async fn install_asr(tx: mpsc::Sender<Progress>) -> Result<(), String> {
    if parakeet_model::first_present().is_none() {
        let variant = Variant::Int8;
        for config in parakeet_model::all_download_configs(variant)? {
            if is_cancelled() {
                return Err("Installation cancelled by user".to_string());
            }
            let size = config.expected_size.ok_or("Missing Nemotron file size")?;
            if std::fs::metadata(&config.output_path)
                .is_ok_and(|meta| meta.is_file() && meta.len() == size)
            {
                continue;
            }
            let name = config
                .output_path
                .file_name()
                .unwrap_or_default()
                .to_string_lossy();
            download_file(
                &config.url,
                &config.output_path,
                ASR_MODEL_ID,
                &format!("下載 Nemotron INT8 ({name})"),
                tx.clone(),
                Some(size),
            )
            .await?;
        }
        if !parakeet_model::is_present(variant) {
            return Err("Nemotron 模型未完整下載，請重新安裝。".to_string());
        }
    }
    tx.send(Progress::completed(ASR_MODEL_ID, "Nemotron 英語轉錄模型"))
        .await
        .ok();
    Ok(())
}

/// Install all required components
pub async fn install_requirements(
    requirement_ids: Vec<String>,
    window: tauri::Window,
) -> Result<(), String> {
    reset_cancel_flag();

    let (tx, mut rx) = mpsc::channel::<Progress>(32);

    // Spawn a task to forward progress to frontend
    let window_clone = window.clone();
    tokio::spawn(async move {
        while let Some(progress) = rx.recv().await {
            window_clone.emit("setup-progress", &progress).ok();
        }
    });

    for req_id in requirement_ids {
        if is_cancelled() {
            return Err("Installation cancelled by user".to_string());
        }

        match req_id.as_str() {
            ASR_MODEL_ID => install_asr(tx.clone()).await?,
            "embedding_model" => {
                // Optional PDF alignment and semantic search model.
                let embedding_dir = crate::paths::get_embedding_models_dir()?;
                let dest_dir = embedding_dir.join("bge-small-en-v1.5");
                std::fs::create_dir_all(&dest_dir).map_err(|e| format!("創建目錄失敗: {}", e))?;

                let base_url = "https://huggingface.co/BAAI/bge-small-en-v1.5/resolve/main";
                let files = [
                    ("model.safetensors", "model.safetensors"),
                    ("tokenizer.json", "tokenizer.json"),
                    ("config.json", "config.json"),
                ];

                for (remote_file, local_file) in &files {
                    if is_cancelled() {
                        return Err("Installation cancelled by user".to_string());
                    }

                    let url = format!("{}/{}", base_url, remote_file);
                    let dest_file = dest_dir.join(local_file);

                    download_file(
                        &url,
                        &dest_file,
                        "embedding_model",
                        &format!("下載 Embedding 模型 ({})", local_file),
                        tx.clone(),
                        None,
                    )
                    .await?;
                }
            }
            TRANSLATION_MODEL_ID => {
                // Optional local translation model, same file the settings
                // page downloads.
                use crate::translation::gemma_model;
                let dest = gemma_model::target_path()?;
                if let Some(parent) = dest.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| format!("創建目錄失敗: {}", e))?;
                }
                if !gemma_model::is_present() {
                    download_file(
                        gemma_model::MODEL_URL,
                        &dest,
                        TRANSLATION_MODEL_ID,
                        "下載 TranslateGemma 4B 翻譯模型",
                        tx.clone(),
                        Some(gemma_model::EXPECTED_SIZE),
                    )
                    .await?;
                }
            }
            _ => return Err(format!("無法自動安裝此項目：{req_id}")),
        }
    }
    if is_cancelled() {
        return Err("Installation cancelled by user".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_model_cannot_finish_setup() {
        let path = Path::new("encoder.onnx");
        assert!(verify_download_size(path, 42, 42).is_ok());
        assert!(verify_download_size(path, 41, 42).is_err());
        assert!(verify_download_size(path, 43, 42).is_err());
    }

    #[tokio::test]
    async fn test_cancel_flag() {
        reset_cancel_flag();
        assert!(!is_cancelled());

        cancel_current_installation().unwrap();
        assert!(is_cancelled());

        reset_cancel_flag();
        assert!(!is_cancelled());
    }
}
