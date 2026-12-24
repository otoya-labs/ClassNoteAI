use futures_util::StreamExt;
use reqwest::Client;
/**
 * Unified Downloader
 *
 * Provides common download functionality with progress reporting.
 * Used by model_manager for all model downloads.
 */
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;

/// Download progress information
#[derive(Debug, Clone, serde::Serialize)]
pub struct DownloadProgress {
    pub downloaded: u64,
    pub total: u64,
    pub percent: f64,
    pub speed_mbps: f64,
}

/// Download a file with progress reporting
pub async fn download_file<F>(
    url: &str,
    dest: &Path,
    progress_callback: Option<F>,
) -> Result<PathBuf, String>
where
    F: Fn(DownloadProgress) + Send + Sync,
{
    // Ensure parent directory exists
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("無法創建目錄: {}", e))?;
    }

    println!("[Downloader] 開始下載: {} -> {:?}", url, dest);

    let client = Client::builder()
        .timeout(std::time::Duration::from_secs(1800)) // 30 minutes
        .build()
        .map_err(|e| format!("創建 HTTP 客戶端失敗: {}", e))?;

    let response = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("下載請求失敗: {}", e))?;

    if !response.status().is_success() {
        return Err(format!("下載失敗: HTTP {}", response.status()));
    }

    let total_size = response
        .content_length()
        .ok_or_else(|| "無法獲取文件大小".to_string())?;

    let mut file = tokio::fs::File::create(&dest)
        .await
        .map_err(|e| format!("創建文件失敗: {}", e))?;

    let mut stream = response.bytes_stream();
    let mut downloaded: u64 = 0;
    let start_time = std::time::Instant::now();
    let mut last_progress_time = start_time;

    while let Some(item) = stream.next().await {
        let chunk = item.map_err(|e| format!("讀取數據失敗: {}", e))?;

        file.write_all(&chunk)
            .await
            .map_err(|e| format!("寫入文件失敗: {}", e))?;

        downloaded += chunk.len() as u64;

        // Report progress every 100ms or at completion
        let now = std::time::Instant::now();
        if now.duration_since(last_progress_time).as_millis() >= 100 || downloaded == total_size {
            last_progress_time = now;

            let elapsed = start_time.elapsed().as_secs_f64();
            let speed_mbps = if elapsed > 0.0 {
                (downloaded as f64 / elapsed) / 1_000_000.0
            } else {
                0.0
            };

            let progress = DownloadProgress {
                downloaded,
                total: total_size,
                percent: (downloaded as f64 / total_size as f64) * 100.0,
                speed_mbps,
            };

            if let Some(ref callback) = progress_callback {
                callback(progress);
            }
        }
    }

    println!("[Downloader] 下載完成: {:?}", dest);
    Ok(dest.to_path_buf())
}

/// Download and extract a ZIP file
pub async fn download_and_extract_zip<F>(
    url: &str,
    dest_dir: &Path,
    progress_callback: Option<F>,
) -> Result<PathBuf, String>
where
    F: Fn(DownloadProgress) + Send + Sync,
{
    // Create temp file for ZIP
    let zip_path = dest_dir.with_extension("zip");

    // Download the ZIP
    download_file(url, &zip_path, progress_callback).await?;

    println!("[Downloader] 開始解壓: {:?}", zip_path);

    // Ensure output directory exists
    std::fs::create_dir_all(dest_dir).map_err(|e| format!("創建目錄失敗: {}", e))?;

    let file =
        std::fs::File::open(&zip_path).map_err(|e| format!("打開 ZIP 文件失敗: {}", e))?;
    extract_zip(file, dest_dir)?;

    // Remove ZIP file to save space
    std::fs::remove_file(&zip_path).unwrap_or_else(|e| eprintln!("警告: 無法刪除 ZIP 文件: {}", e));

    println!("[Downloader] 解壓完成: {:?}", dest_dir);
    Ok(dest_dir.to_path_buf())
}

/// Where a ZIP entry goes under the destination, with the archive's
/// top-level directory (if any) dropped. `Ok(None)` = nothing to write.
///
/// Every part must be a plain name: `..`, absolute paths and Windows
/// drive prefixes would let an archive write outside the destination.
fn entry_relative_path(raw_name: &str) -> Result<Option<PathBuf>, String> {
    let relative = match raw_name.split_once('/') {
        Some((_, rest)) => rest,
        None => raw_name,
    };
    if relative.is_empty() {
        return Ok(None);
    }
    let path = Path::new(relative);
    let plain = !relative.contains('\\')
        && !relative.starts_with('/')
        && path
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)));
    if !plain {
        return Err(format!("ZIP 內的路徑不合法: {:?}", raw_name));
    }
    Ok(Some(path.to_path_buf()))
}

/// Extract a model archive into `dest_dir`. All entry names are checked
/// before anything is written, so a bad archive leaves nothing behind.
fn extract_zip<R: std::io::Read + std::io::Seek>(
    reader: R,
    dest_dir: &Path,
) -> Result<(), String> {
    let mut archive =
        zip::ZipArchive::new(reader).map_err(|e| format!("讀取 ZIP 文件失敗: {}", e))?;

    let mut targets = Vec::with_capacity(archive.len());
    for i in 0..archive.len() {
        let entry = archive
            .by_index(i)
            .map_err(|e| format!("讀取 ZIP 條目失敗: {}", e))?;
        let name = entry
            .name()
            .map_err(|e| format!("讀取 ZIP 條目失敗: {}", e))?;
        targets.push(entry_relative_path(&name)?);
    }

    for (i, target) in targets.into_iter().enumerate() {
        let Some(relative_path) = target else {
            continue;
        };
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("讀取 ZIP 條目失敗: {}", e))?;
        let outpath = dest_dir.join(relative_path);
        if entry.is_dir() {
            std::fs::create_dir_all(&outpath).map_err(|e| format!("創建目錄失敗: {}", e))?;
            continue;
        }
        if let Some(parent) = outpath.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("創建父目錄失敗: {}", e))?;
        }
        let mut outfile =
            std::fs::File::create(&outpath).map_err(|e| format!("創建文件失敗: {}", e))?;
        std::io::copy(&mut entry, &mut outfile).map_err(|e| format!("寫入文件失敗: {}", e))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};
    use zip::write::SimpleFileOptions;

    fn archive(entries: &[(&str, &str)]) -> Cursor<Vec<u8>> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, body) in entries {
            writer
                .start_file(*name, SimpleFileOptions::default())
                .unwrap();
            writer.write_all(body.as_bytes()).unwrap();
        }
        writer.finish().unwrap()
    }

    #[test]
    fn extracts_and_drops_the_top_level_directory() {
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("model");
        extract_zip(
            archive(&[("m2m/model.bin", "weights"), ("m2m/sub/vocab.json", "{}")]),
            &dest,
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(dest.join("model.bin")).unwrap(),
            "weights"
        );
        assert_eq!(
            std::fs::read_to_string(dest.join("sub/vocab.json")).unwrap(),
            "{}"
        );
    }

    #[test]
    fn extracts_an_archive_without_a_top_level_directory() {
        let dir = tempfile::tempdir().unwrap();
        extract_zip(archive(&[("model.bin", "weights")]), dir.path()).unwrap();
        assert!(dir.path().join("model.bin").exists());
    }

    #[test]
    fn rejects_names_that_leave_the_destination_and_writes_nothing() {
        for bad in ["m2m/../../out.txt", "m2m//abs.txt", "m2m/..\\out.txt", ".."] {
            assert!(entry_relative_path(bad).is_err(), "{bad} was accepted");
        }
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("a/model");
        let result = extract_zip(
            archive(&[("m2m/ok.txt", "ok"), ("m2m/../../out.txt", "bad")]),
            &dest,
        );
        assert!(result.is_err());
        assert!(!dest.join("ok.txt").exists());
        assert!(!dir.path().join("out.txt").exists());
    }
}
