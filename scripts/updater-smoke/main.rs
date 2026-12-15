//! A windowless harness for the production CPU updater on an ephemeral Windows runner.
use std::{env, fs, path::PathBuf};
use tauri_plugin_updater::UpdaterExt;

#[path = "../../ClassNoteAI/src-tauri/src/updater.rs"]
mod updater;

mod gpu {
    pub fn get_build_variant() -> &'static str {
        "cpu"
    }
}

const BASE: &str = env!("CARGO_PKG_VERSION");
const RELEASES: &str = "https://github.com/otoya-labs/ClassNoteAI/releases";

fn main() -> Result<(), Box<dyn std::error::Error>> {
    if !cfg!(windows) || env::var("SMOKE_RUNNER")? != "github-hosted" {
        return Err("Requires a disposable GitHub-hosted Windows runner".into());
    }
    let scratch = PathBuf::from(env::var_os("RUNNER_TEMP").ok_or("Missing RUNNER_TEMP")?);
    let bootstrap = env::var("SMOKE_STAGE")? == "baseline";
    let product: serde_json::Value =
        serde_json::from_str(include_str!("../../ClassNoteAI/src-tauri/tauri.conf.json"))?;
    let mut config = product["plugins"]["updater"].clone();
    assert_eq!(
        config["endpoints"][0],
        format!("{RELEASES}/latest/download/latest.json")
    );
    config["windows"]["installMode"] = "quiet".into();

    // Only the frontend assets and the simulated installed version are fixtures.
    // Keep the real Wry runtime, production public key, TLS and updater plugin.
    let mut ctx = tauri::test::mock_context(tauri::test::noop_assets());
    ctx.config_mut().identifier = "com.classnoteai.updater-smoke".into();
    ctx.config_mut().plugins.0.insert("updater".into(), config);
    ctx.package_info_mut().version = if bootstrap { "0.0.0" } else { BASE }.parse()?;
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .build(ctx)?;
    let handle = app.handle().clone();
    if bootstrap {
        // Fetch the released baseline through the same signature verifier.
        let url = format!("{RELEASES}/download/v{BASE}/latest.json");
        let client = handle
            .updater_builder()
            .endpoints(vec![url.parse()?])?
            .build()?;
        let update = tauri::async_runtime::block_on(client.check())?.ok_or("Missing baseline")?;
        assert_eq!(update.version, BASE);
        // v0.7.1 predates the repository transfer. GitHub redirects the
        // original HTTPS URL. The installer still needs a valid signature.
        let allowed = ["sklonely", "otoya-labs"].iter().any(|owner| {
            update.download_url.as_str()
                == format!("https://github.com/{owner}/ClassNoteAI/releases/download/v{BASE}/ClassNoteAI_{BASE}_x64-setup.exe")
        });
        assert!(allowed, "Unexpected baseline CPU installer URL");
        let bytes = tauri::async_runtime::block_on(update.download(|_, _| {}, || {}))?;
        fs::write(scratch.join("baseline.exe"), bytes)?;
        println!("Verified signed baseline {BASE}");
    } else {
        let offer = tauri::async_runtime::block_on(updater::check_update_for_channel(
            handle.clone(),
            "stable".into(),
        ))?;
        let version = offer.version.ok_or("No newer stable release available")?;
        assert!(offer.available);
        println!("Stable offer {BASE} -> {version}");
        fs::write(scratch.join("offered-version.txt"), &version)?;
        // On Windows the plugin verifies the installer, starts NSIS and exits.
        tauri::async_runtime::block_on(updater::download_and_install_update(
            handle,
            "stable".into(),
            version,
        ))?;
        return Err("Expected NSIS handoff and process exit".into());
    }
    Ok(())
}
