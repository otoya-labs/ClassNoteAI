#[test]
fn packaged_player_can_load_local_assets_without_allowing_remote_media() {
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
    let policy = config["app"]["security"]["csp"].as_str().unwrap();
    let media = policy
        .split(';')
        .map(str::trim)
        .find_map(|rule| rule.strip_prefix("media-src "))
        .expect("default-src 'self' blocks Tauri audio and video URLs");
    let sources: Vec<_> = media.split_whitespace().collect();
    for required in ["asset:", "http://asset.localhost", "https://asset.localhost"] {
        assert!(sources.contains(&required), "missing {required}");
    }
    for wildcard in ["*", "http:", "https:"] {
        assert!(!sources.contains(&wildcard));
    }
}
