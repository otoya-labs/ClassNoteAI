use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::UpdaterExt;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub available: bool,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub date: Option<String>,
}

// Stable uses the Releases endpoint in tauri.conf.json. GitHub Pages
// hosts separate manifests for opted-in prerelease channels only.
fn channel_endpoint_override(channel: &str) -> Result<Option<tauri::Url>, String> {
    match channel {
        "stable" => Ok(None),
        "alpha" | "beta" => tauri::Url::parse(&format!(
            "https://otoya-labs.github.io/ClassNoteAI/updater/{channel}/latest.json"
        ))
        .map(Some)
        .map_err(|e| e.to_string()),
        _ => Err(format!("invalid update channel: {}", channel)),
    }
}

fn updater_target() -> Option<String> {
    match crate::gpu::get_build_variant() {
        "cuda" => Some("windows-x86_64-cuda".to_string()),
        "vulkan" => Some("windows-x86_64-vulkan".to_string()),
        _ => None,
    }
}

fn build_updater(app: &AppHandle, channel: &str) -> Result<tauri_plugin_updater::Updater, String> {
    let endpoint = channel_endpoint_override(channel)?;
    let mut builder = app.updater_builder().configure_client(|client| {
        client
            .connect_timeout(std::time::Duration::from_secs(15))
            .read_timeout(std::time::Duration::from_secs(60))
    });
    if let Some(target) = updater_target() {
        builder = builder.target(target);
    }

    if let Some(endpoint) = endpoint {
        builder = builder
            .endpoints(vec![endpoint])
            .map_err(|e| e.to_string())?;
    }

    builder.build().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn check_update_for_channel(
    app: AppHandle,
    channel: String,
) -> Result<UpdateCheckResult, String> {
    let updater = build_updater(&app, &channel)?;
    let update = updater.check().await.map_err(|e| format!("{}", e))?;

    Ok(match update {
        Some(update) => UpdateCheckResult {
            available: true,
            version: Some(update.version),
            notes: update.body,
            date: update.date.map(|date| date.to_string()),
        },
        None => UpdateCheckResult {
            available: false,
            version: None,
            notes: None,
            date: None,
        },
    })
}

fn validate_offer(expected: &str, actual: &str) -> Result<(), String> {
    if expected.is_empty() || expected != actual {
        return Err("可用版本已變更，請重新檢查並確認更新。".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn download_and_install_update(
    app: AppHandle,
    channel: String,
    expected_version: String,
) -> Result<(), String> {
    let updater = build_updater(&app, &channel)?;
    let update = updater
        .check()
        .await
        .map_err(|e| format!("{}", e))?
        .ok_or_else(|| "目前沒有可安裝的更新，請重新檢查。".to_string())?;
    // A new tag may have been published since the user saw the dialog.
    validate_offer(&expected_version, &update.version)?;

    update
        .download_and_install(
            |chunk_length, content_length| {
                let _ = app.emit(
                    "update-progress",
                    json!({
                        "chunkLength": chunk_length,
                        "contentLength": content_length,
                    }),
                );
            },
            || {
                let _ = app.emit("update-finished", json!({}));
            },
        )
        .await
        .map_err(|e| format!("{}", e))?;

    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_to_install_a_different_version_than_the_user_confirmed() {
        assert!(validate_offer("0.7.2", "0.7.2").is_ok());
        assert!(validate_offer("0.7.2", "0.7.3").is_err());
        assert!(validate_offer("0.7.2", "0.7.2-beta.3").is_err());
        assert!(validate_offer("", "").is_err());
    }

    #[test]
    fn stable_keeps_the_configured_release_endpoint() {
        assert_eq!(channel_endpoint_override("stable").unwrap(), None);
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(
            config["plugins"]["updater"]["endpoints"],
            json!([
                "https://github.com/otoya-labs/ClassNoteAI/releases/latest/download/latest.json"
            ])
        );
    }

    #[test]
    fn prereleases_use_the_current_organizations_channel_manifests() {
        for channel in ["alpha", "beta"] {
            let url = channel_endpoint_override(channel).unwrap().unwrap();
            assert_eq!(
                url.as_str(),
                format!("https://otoya-labs.github.io/ClassNoteAI/updater/{channel}/latest.json")
            );
        }
    }

    #[test]
    fn rejects_unknown_channels_before_building_a_url() {
        for channel in ["", "nightly", "alpha/../stable"] {
            assert!(channel_endpoint_override(channel).is_err());
        }
    }
}
