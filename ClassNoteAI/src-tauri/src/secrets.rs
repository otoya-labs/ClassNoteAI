//! Secure credential vault backed by the OS credential store.
//!
//! macOS: Keychain Services · Windows: Credential Manager, through
//! `keyring-core` and its native store crates. Other platforms have no
//! store wired up and report "unavailable" (the frontend then keeps keys
//! in memory for the session and tells the user). Replaces the plaintext localStorage
//! `llm.*` entries flagged by CodeQL `js/clear-text-storage-of-sensitive-data`.
//!
//! All secrets live in ONE logical vault (a JSON map `name -> value`) so
//! that
//!   * macOS asks for keychain access at most once (per item ACL), and
//!   * enumeration ("which keys does user X have?") needs no extra index.
//!
//! Windows caps a credential blob at 2560 bytes (1280 UTF-16 units), which
//! one ChatGPT OAuth token alone can exceed — so the serialized vault is
//! split across numbered entries when it doesn't fit. Layout:
//!
//! ```text
//!   account "vault"          = "1|<json>"            (inline)
//!                            | "2|<gen>|<count>"     (chunked)
//!   account "vault.<gen>.<i>" = i-th chunk of <json>
//! ```
//!
//! A chunked write stores the new generation's chunks first, flips the
//! header, then removes the previous generation — a crash at any point
//! leaves either the old or the new vault fully readable. A write that
//! fails part-way invalidates the in-memory state, so the next write
//! starts from the header really in the store and never reuses the
//! generation that header references.
//!
//! Debug builds default to a file in the app data dir (`DevFileBackend`)
//! so rebuilding never triggers a keychain prompt; release builds always
//! use the OS store.
//!
//! Secret values are never logged.

use std::collections::{BTreeMap, HashMap};
use std::sync::{LazyLock, Mutex};

const HEADER_ACCOUNT: &str = "vault";
const RELEASE_SERVICE: &str = "com.classnoteai.secrets";
const DEBUG_SERVICE: &str = "com.classnoteai.secrets.dev";

/// Max UTF-16 units per stored entry. Windows' hard limit is 1280; stay
/// well under it. Other platforms have no practical limit, and on macOS
/// every extra item would be one more keychain-access prompt.
#[cfg(windows)]
const CHUNK_LIMIT: usize = 1000;
#[cfg(not(windows))]
const CHUNK_LIMIT: usize = usize::MAX;

pub trait Backend: Send {
    fn get(&self, account: &str) -> Result<Option<String>, String>;
    fn set(&self, account: &str, value: &str) -> Result<(), String>;
    fn delete(&self, account: &str) -> Result<(), String>;
}

/// Register the platform's credential store with keyring-core (once).
fn native_store_ready() -> Result<(), String> {
    static INIT: LazyLock<Result<(), String>> = LazyLock::new(|| {
        #[cfg(target_os = "macos")]
        {
            let store = apple_native_keyring_store::keychain::Store::new()
                .map_err(|e| e.to_string())?;
            keyring_core::set_default_store(store);
            Ok(())
        }
        #[cfg(windows)]
        {
            let store =
                windows_native_keyring_store::Store::new().map_err(|e| e.to_string())?;
            keyring_core::set_default_store(store);
            Ok(())
        }
        #[cfg(not(any(target_os = "macos", windows)))]
        {
            Err("no OS credential store is available on this platform".to_string())
        }
    });
    INIT.clone()
}

/// The real OS credential store.
pub struct KeyringBackend {
    service: String,
}

impl KeyringBackend {
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }

    fn entry(&self, account: &str) -> Result<keyring_core::Entry, String> {
        native_store_ready()?;
        keyring_core::Entry::new(&self.service, account).map_err(|e| e.to_string())
    }
}

impl Backend for KeyringBackend {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        match self.entry(account)?.get_password() {
            Ok(v) => Ok(Some(v)),
            Err(keyring_core::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    fn set(&self, account: &str, value: &str) -> Result<(), String> {
        self.entry(account)?
            .set_password(value)
            .map_err(|e| e.to_string())
    }

    fn delete(&self, account: &str) -> Result<(), String> {
        match self.entry(account)?.delete_credential() {
            Ok(()) | Err(keyring_core::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

/// Backend used when the credential store is switched off (debug builds
/// with `CLASSNOTEAI_SECRETS_BACKEND=off`). Every call fails, so the
/// frontend takes its explicit "credential store unavailable" path.
struct DisabledBackend;

impl Backend for DisabledBackend {
    fn get(&self, _: &str) -> Result<Option<String>, String> {
        Err("credential store disabled by CLASSNOTEAI_SECRETS_BACKEND=off".into())
    }
    fn set(&self, _: &str, _: &str) -> Result<(), String> {
        Err("credential store disabled by CLASSNOTEAI_SECRETS_BACKEND=off".into())
    }
    fn delete(&self, _: &str) -> Result<(), String> {
        Err("credential store disabled by CLASSNOTEAI_SECRETS_BACKEND=off".into())
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Layout {
    Empty,
    Inline,
    Chunked { generation: u64, count: usize },
}

pub struct Vault<B: Backend> {
    backend: B,
    chunk_limit: usize,
    /// `None` until the first successful load.
    state: Option<(BTreeMap<String, String>, Layout)>,
}

fn chunk_account(generation: u64, index: usize) -> String {
    format!("{HEADER_ACCOUNT}.{generation}.{index}")
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Split on char boundaries so every piece is at most `limit` UTF-16 units.
fn split_chunks(s: &str, limit: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut units = 0usize;
    for ch in s.chars() {
        let w = ch.len_utf16();
        if units + w > limit && !current.is_empty() {
            out.push(std::mem::take(&mut current));
            units = 0;
        }
        current.push(ch);
        units += w;
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

impl<B: Backend> Vault<B> {
    pub fn new(backend: B, chunk_limit: usize) -> Self {
        Self {
            backend,
            // Room for the "1|" prefix and at least a few characters.
            chunk_limit: chunk_limit.max(16),
            state: None,
        }
    }

    fn read(&self) -> Result<(BTreeMap<String, String>, Layout), String> {
        let Some(header) = self.backend.get(HEADER_ACCOUNT)? else {
            return Ok((BTreeMap::new(), Layout::Empty));
        };
        if let Some(json) = header.strip_prefix("1|") {
            let map = serde_json::from_str(json)
                .map_err(|_| "credential vault is corrupt (inline payload)".to_string())?;
            return Ok((map, Layout::Inline));
        }
        if let Some(rest) = header.strip_prefix("2|") {
            let parsed = rest.split_once('|').and_then(|(g, n)| {
                Some((g.parse::<u64>().ok()?, n.parse::<usize>().ok()?))
            });
            let Some((generation, count)) = parsed else {
                return Err("credential vault is corrupt (header)".into());
            };
            let mut json = String::new();
            for i in 0..count {
                // A missing chunk must NOT read as "empty vault": the
                // next write would then overwrite the surviving secrets.
                let part = self
                    .backend
                    .get(&chunk_account(generation, i))?
                    .ok_or_else(|| "credential vault is corrupt (missing chunk)".to_string())?;
                json.push_str(&part);
            }
            let map = serde_json::from_str(&json)
                .map_err(|_| "credential vault is corrupt (chunked payload)".to_string())?;
            return Ok((map, Layout::Chunked { generation, count }));
        }
        Err("credential vault is corrupt (unknown format)".into())
    }

    fn ensure_loaded(&mut self) -> Result<(), String> {
        if self.state.is_none() {
            self.state = Some(self.read()?);
        }
        Ok(())
    }

    /// Every stored secret. Loads from the credential store on first use.
    pub fn load(&mut self) -> Result<BTreeMap<String, String>, String> {
        self.ensure_loaded()?;
        Ok(self.state.as_ref().map(|s| s.0.clone()).unwrap_or_default())
    }

    /// Replace the stored vault with `map`.
    ///
    /// If ANY step fails we no longer know what the store holds — the
    /// header may or may not have been switched — so the cached state is
    /// dropped and the next call re-reads the store. That is also what
    /// keeps generations safe: the next chunked write derives its
    /// generation from the header actually in the store, never from a
    /// stale cache, so it cannot write over the chunks that header
    /// references.
    fn write(&mut self, map: BTreeMap<String, String>) -> Result<(), String> {
        let result = self.write_unchecked(map);
        if result.is_err() {
            self.state = None;
        }
        result
    }

    fn write_unchecked(&mut self, map: BTreeMap<String, String>) -> Result<(), String> {
        let old_layout = self.state.as_ref().map(|s| s.1).unwrap_or(Layout::Empty);
        let new_layout = if map.is_empty() {
            self.backend.delete(HEADER_ACCOUNT)?;
            Layout::Empty
        } else {
            let json = serde_json::to_string(&map).map_err(|e| e.to_string())?;
            if utf16_len(&json) + 2 <= self.chunk_limit {
                self.backend.set(HEADER_ACCOUNT, &format!("1|{json}"))?;
                Layout::Inline
            } else {
                let generation = match old_layout {
                    Layout::Chunked { generation, .. } => generation + 1,
                    _ => 1,
                };
                let chunks = split_chunks(&json, self.chunk_limit);
                for (i, chunk) in chunks.iter().enumerate() {
                    self.backend.set(&chunk_account(generation, i), chunk)?;
                }
                self.backend.set(
                    HEADER_ACCOUNT,
                    &format!("2|{generation}|{}", chunks.len()),
                )?;
                Layout::Chunked {
                    generation,
                    count: chunks.len(),
                }
            }
        };

        // Confirm the store really holds what we just wrote before any
        // caller deletes its own copy (the localStorage migration does).
        let (stored, _) = self.read()?;
        if stored != map {
            return Err("credential store did not retain the written secrets".into());
        }
        self.state = Some((map, new_layout));

        // The header no longer references the previous generation, so
        // these are garbage — failure to remove them is not an error.
        if let Layout::Chunked { generation, count } = old_layout {
            if new_layout != old_layout {
                for i in 0..count {
                    let _ = self.backend.delete(&chunk_account(generation, i));
                }
            }
        }
        Ok(())
    }

    /// Insert or replace entries. All-or-nothing from the caller's view:
    /// on error the previously stored vault is still intact.
    pub fn put(&mut self, entries: HashMap<String, String>) -> Result<(), String> {
        self.ensure_loaded()?;
        let mut map = self.state.as_ref().map(|s| s.0.clone()).unwrap_or_default();
        let mut changed = false;
        for (k, v) in entries {
            if map.get(&k) != Some(&v) {
                map.insert(k, v);
                changed = true;
            }
        }
        if !changed {
            return Ok(());
        }
        self.write(map)
    }

    pub fn remove(&mut self, keys: &[String]) -> Result<(), String> {
        self.ensure_loaded()?;
        let mut map = self.state.as_ref().map(|s| s.0.clone()).unwrap_or_default();
        let before = map.len();
        for k in keys {
            map.remove(k);
        }
        if map.len() == before {
            return Ok(());
        }
        self.write(map)
    }
}

/// Debug-build default: a JSON file in the app data dir instead of the OS
/// credential store.
///
/// A dev binary is re-signed ad hoc on every rebuild, so macOS treats each
/// build as a different app and shows a "wants to use your confidential
/// information" prompt for keychain items the previous build created.
/// Developers and automated UI runs must never trigger that, so debug
/// builds only use the OS store when asked to
/// (`CLASSNOTEAI_SECRETS_BACKEND=keychain`). Release builds always do.
pub struct DevFileBackend {
    path: std::path::PathBuf,
}

impl DevFileBackend {
    pub fn new(path: impl Into<std::path::PathBuf>) -> Self {
        Self { path: path.into() }
    }

    fn read_all(&self) -> Result<BTreeMap<String, String>, String> {
        match std::fs::read_to_string(&self.path) {
            Ok(text) => serde_json::from_str(&text)
                .map_err(|_| "dev secrets file is corrupt".to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(e) => Err(e.to_string()),
        }
    }

    fn write_all(&self, map: &BTreeMap<String, String>) -> Result<(), String> {
        if map.is_empty() {
            return match std::fs::remove_file(&self.path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.to_string()),
            };
        }
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = self.path.with_extension("json.tmp");
        let json = serde_json::to_string(map).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp, &self.path).map_err(|e| e.to_string())
    }
}

impl Backend for DevFileBackend {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        Ok(self.read_all()?.get(account).cloned())
    }
    fn set(&self, account: &str, value: &str) -> Result<(), String> {
        let mut map = self.read_all()?;
        map.insert(account.to_string(), value.to_string());
        self.write_all(&map)
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        let mut map = self.read_all()?;
        if map.remove(account).is_some() {
            self.write_all(&map)?;
        }
        Ok(())
    }
}

fn service_name() -> String {
    if cfg!(debug_assertions) {
        // Dev builds never share a vault with the installed app.
        std::env::var("CLASSNOTEAI_SECRETS_SERVICE")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEBUG_SERVICE.to_string())
    } else {
        RELEASE_SERVICE.to_string()
    }
}

fn make_backend() -> Box<dyn Backend> {
    if !cfg!(debug_assertions) {
        return Box::new(KeyringBackend::new(service_name()));
    }
    match std::env::var("CLASSNOTEAI_SECRETS_BACKEND").as_deref() {
        Ok("keychain") => Box::new(KeyringBackend::new(service_name())),
        Ok("off") => Box::new(DisabledBackend),
        _ => match crate::paths::get_app_data_dir() {
            Ok(dir) => Box::new(DevFileBackend::new(dir.join("dev-secrets.json"))),
            Err(_) => Box::new(DisabledBackend),
        },
    }
}

impl Backend for Box<dyn Backend> {
    fn get(&self, account: &str) -> Result<Option<String>, String> {
        (**self).get(account)
    }
    fn set(&self, account: &str, value: &str) -> Result<(), String> {
        (**self).set(account, value)
    }
    fn delete(&self, account: &str) -> Result<(), String> {
        (**self).delete(account)
    }
}

static VAULT: LazyLock<Mutex<Vault<Box<dyn Backend>>>> =
    LazyLock::new(|| Mutex::new(Vault::new(make_backend(), CHUNK_LIMIT)));

async fn with_vault<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(&mut Vault<Box<dyn Backend>>) -> Result<T, String> + Send + 'static,
{
    // Keychain calls can block on an OS permission prompt — keep them off
    // the main thread and the async runtime's worker threads.
    tauri::async_runtime::spawn_blocking(move || {
        let mut vault = VAULT.lock().unwrap_or_else(|p| p.into_inner());
        f(&mut vault)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Entries under this prefix belong to native code. The renderer never sees
/// them and cannot change them.
const NATIVE_PREFIX: &str = "native.";

fn reject_native<'a>(mut keys: impl Iterator<Item = &'a String>) -> Result<(), String> {
    if keys.any(|k| k.starts_with(NATIVE_PREFIX)) {
        return Err("reserved credential name".into());
    }
    Ok(())
}

fn visible_to_renderer(mut map: BTreeMap<String, String>) -> BTreeMap<String, String> {
    map.retain(|k, _| !k.starts_with(NATIVE_PREFIX));
    map
}

/// Read one `native.` entry.
pub(crate) async fn native_get(name: &'static str) -> Result<Option<String>, String> {
    debug_assert!(name.starts_with(NATIVE_PREFIX));
    with_vault(move |v| Ok(v.load()?.remove(name))).await
}

/// Write one `native.` entry.
pub(crate) async fn native_put(name: &'static str, value: String) -> Result<(), String> {
    debug_assert!(name.starts_with(NATIVE_PREFIX));
    with_vault(move |v| v.put(HashMap::from([(name.to_string(), value)]))).await
}

/// The vault as the store for Canvas links. Blocking: call it off the async
/// runtime's worker threads.
pub struct NativeLinks;

/// Reading a course list must not hang on a keychain prompt nobody answers.
const READ_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
/// Set while a read that ran into the timeout is still waiting.
static READ_STUCK: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn lock_vault() -> std::sync::MutexGuard<'static, Vault<Box<dyn Backend>>> {
    VAULT.lock().unwrap_or_else(|p| p.into_inner())
}

impl crate::canvas_links::LinkStore for NativeLinks {
    fn get(&self, name: &str) -> Result<Option<String>, String> {
        use std::sync::atomic::Ordering::SeqCst;
        if READ_STUCK.load(SeqCst) {
            return Err("credential store is not answering".into());
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let name = name.to_string();
        std::thread::spawn(move || {
            let value = lock_vault().load().map(|mut map| map.remove(&name));
            let _ = tx.send(value);
            READ_STUCK.store(false, SeqCst);
        });
        rx.recv_timeout(READ_TIMEOUT).unwrap_or_else(|_| {
            READ_STUCK.store(true, SeqCst);
            // The answer may have arrived between the timeout and the store.
            if let Ok(value) = rx.try_recv() {
                READ_STUCK.store(false, SeqCst);
                return value;
            }
            Err("credential store is not answering".into())
        })
    }

    fn put(&self, name: &str, value: &str) -> Result<(), String> {
        debug_assert!(name.starts_with(NATIVE_PREFIX));
        lock_vault().put(HashMap::from([(name.to_string(), value.to_string())]))
    }

    fn remove(&self, name: &str) -> Result<(), String> {
        lock_vault().remove(&[name.to_string()])
    }
}

/// All secrets, for the frontend's in-memory cache.
#[tauri::command]
pub async fn secure_store_load() -> Result<BTreeMap<String, String>, String> {
    with_vault(|v| v.load()).await.map(visible_to_renderer)
}

/// Emitted (payload: the originating window's label) after every change
/// so other windows — each has its own in-memory cache — can refresh.
pub const CHANGED_EVENT: &str = "secure-store-changed";

fn announce_change(window: &tauri::Window) {
    use tauri::Emitter;
    let _ = window.emit(CHANGED_EVENT, window.label());
}

#[tauri::command]
pub async fn secure_store_put(
    window: tauri::Window,
    entries: HashMap<String, String>,
) -> Result<(), String> {
    reject_native(entries.keys())?;
    with_vault(move |v| v.put(entries)).await?;
    announce_change(&window);
    Ok(())
}

#[tauri::command]
pub async fn secure_store_remove(window: tauri::Window, keys: Vec<String>) -> Result<(), String> {
    reject_native(keys.iter())?;
    with_vault(move |v| v.remove(&keys)).await?;
    announce_change(&window);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[derive(Default)]
    struct MemState {
        items: BTreeMap<String, String>,
        /// Fail the Nth `set` call from now (1-based); 0 = never.
        fail_set_at: usize,
        sets: usize,
        /// Fail the Nth `get` call (1-based, absolute); 0 = never.
        fail_get_at: usize,
        gets: usize,
        max_units: usize,
    }

    #[derive(Clone, Default)]
    struct Mem(Arc<Mutex<MemState>>);

    impl Mem {
        fn limited(max_units: usize) -> Self {
            let m = Mem::default();
            m.0.lock().unwrap().max_units = max_units;
            m
        }
        fn items(&self) -> BTreeMap<String, String> {
            self.0.lock().unwrap().items.clone()
        }
    }

    impl Backend for Mem {
        fn get(&self, account: &str) -> Result<Option<String>, String> {
            let mut s = self.0.lock().unwrap();
            s.gets += 1;
            if s.fail_get_at != 0 && s.gets == s.fail_get_at {
                return Err("injected read failure".into());
            }
            Ok(s.items.get(account).cloned())
        }
        fn set(&self, account: &str, value: &str) -> Result<(), String> {
            let mut s = self.0.lock().unwrap();
            s.sets += 1;
            if s.fail_set_at != 0 && s.sets == s.fail_set_at {
                return Err("injected failure".into());
            }
            if s.max_units != 0 && utf16_len(value) > s.max_units {
                return Err("too long".into());
            }
            s.items.insert(account.to_string(), value.to_string());
            Ok(())
        }
        fn delete(&self, account: &str) -> Result<(), String> {
            self.0.lock().unwrap().items.remove(account);
            Ok(())
        }
    }

    fn entries(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn put_load_remove_roundtrip_inline() {
        let mem = Mem::default();
        let mut v = Vault::new(mem.clone(), usize::MAX);
        assert!(v.load().unwrap().is_empty());
        v.put(entries(&[("llm.a.openai.apiKey", "test-key-not-real-123")]))
            .unwrap();
        assert_eq!(mem.items().len(), 1, "small vault is a single entry");

        // A fresh process sees the same data.
        let mut v2 = Vault::new(mem.clone(), usize::MAX);
        assert_eq!(
            v2.load().unwrap().get("llm.a.openai.apiKey").map(String::as_str),
            Some("test-key-not-real-123")
        );

        v2.remove(&["llm.a.openai.apiKey".to_string()]).unwrap();
        assert!(mem.items().is_empty(), "empty vault leaves no entry behind");
    }

    #[test]
    fn large_values_are_chunked_under_the_entry_limit() {
        // Mimics Windows: the backend rejects anything over 64 units.
        let mem = Mem::limited(64);
        let mut v = Vault::new(mem.clone(), 64);
        let token = "x".repeat(500) + "🙂é";
        v.put(entries(&[
            ("llm.a.chatgpt-oauth.accessToken", token.as_str()),
            ("llm.a.openai.apiKey", "k"),
        ]))
        .unwrap();
        assert!(mem.items().len() > 2);
        assert!(mem.items().values().all(|s| utf16_len(s) <= 64));

        let mut v2 = Vault::new(mem.clone(), 64);
        let loaded = v2.load().unwrap();
        assert_eq!(loaded["llm.a.chatgpt-oauth.accessToken"], token);
        assert_eq!(loaded["llm.a.openai.apiKey"], "k");
    }

    #[test]
    fn rewrite_drops_previous_generation_chunks() {
        let mem = Mem::limited(64);
        let mut v = Vault::new(mem.clone(), 64);
        v.put(entries(&[("a", &"1".repeat(300))])).unwrap();
        let first = mem.items().len();
        v.put(entries(&[("a", &"2".repeat(300))])).unwrap();
        assert_eq!(mem.items().len(), first, "old chunks are cleaned up");
        // Shrinking back to inline removes every chunk.
        v.put(entries(&[("a", "s")])).unwrap();
        assert_eq!(mem.items().len(), 1);
        v.remove(&["a".to_string()]).unwrap();
        assert!(mem.items().is_empty());
    }

    #[test]
    fn failed_chunked_write_keeps_the_old_vault_readable() {
        let mem = Mem::limited(64);
        let mut v = Vault::new(mem.clone(), 64);
        v.put(entries(&[("keep", &"k".repeat(200))])).unwrap();

        // Fail in the middle of writing the next generation's chunks.
        {
            let mut s = mem.0.lock().unwrap();
            s.fail_set_at = s.sets + 2;
        }
        let err = v.put(entries(&[("new", &"n".repeat(200))]));
        assert!(err.is_err());

        // Both this instance and a fresh one still see the old data.
        assert_eq!(v.load().unwrap()["keep"], "k".repeat(200));
        assert!(!v.load().unwrap().contains_key("new"));
        let mut fresh = Vault::new(mem.clone(), 64);
        let loaded = fresh.load().unwrap();
        assert_eq!(loaded["keep"], "k".repeat(200));
        assert!(!loaded.contains_key("new"));

        // And a retry succeeds.
        v.put(entries(&[("new", &"n".repeat(200))])).unwrap();
        let mut fresh = Vault::new(mem.clone(), 64);
        assert_eq!(fresh.load().unwrap().len(), 2);
    }

    /// Review round 2: the header already points at the new generation when
    /// the read-back fails. The cached layout was left stale, so the next
    /// write reused the generation the header references and overwrote the
    /// live chunks in place — a failure half-way corrupted the vault.
    #[test]
    fn failed_readback_after_header_switch_never_overwrites_the_live_generation() {
        let mem = Mem::limited(64);
        let mut v = Vault::new(mem.clone(), 64);
        v.put(entries(&[("a", &"1".repeat(200))])).unwrap();
        assert!(mem.items()["vault"].starts_with("2|1|"));

        // Chunks of generation 2 are written, the header flips, then the
        // very first read of the read-back fails.
        {
            let mut s = mem.0.lock().unwrap();
            s.fail_get_at = s.gets + 1;
        }
        assert!(v.put(entries(&[("b", &"2".repeat(200))])).is_err());
        assert!(
            mem.items()["vault"].starts_with("2|2|"),
            "the header did switch to generation 2"
        );

        // The next write dies half-way through its chunks. Its key sorts
        // first, so its very first chunk differs from the live one.
        {
            let mut s = mem.0.lock().unwrap();
            s.fail_set_at = s.sets + 2;
        }
        assert!(v.put(entries(&[("0", &"3".repeat(200))])).is_err());

        // What the header references must still be one complete vault.
        let mut fresh = Vault::new(mem.clone(), 64);
        let loaded = fresh
            .load()
            .expect("the live generation must not have been overwritten");
        assert_eq!(loaded["a"], "1".repeat(200));
        assert_eq!(loaded["b"], "2".repeat(200));
        assert!(!loaded.contains_key("0"));

        // And a later write moves to a generation the header never used.
        v.put(entries(&[("0", &"3".repeat(200))])).unwrap();
        assert!(mem.items()["vault"].starts_with("2|3|"));
        let mut fresh = Vault::new(mem.clone(), 64);
        assert_eq!(fresh.load().unwrap().len(), 3);
    }

    /// Review round 2 (inline case): after a failed read-back the cache must
    /// not claim to know what the store holds — the next call re-reads it.
    #[test]
    fn any_failed_write_drops_the_cached_state() {
        let mem = Mem::default();
        let mut v = Vault::new(mem.clone(), usize::MAX);
        v.put(entries(&[("a", "1")])).unwrap();
        {
            let mut s = mem.0.lock().unwrap();
            s.fail_get_at = s.gets + 1; // read-back of the next write
        }
        assert!(v.put(entries(&[("a", "2")])).is_err());

        // Someone else (another process) changes the store meanwhile.
        mem.0
            .lock()
            .unwrap()
            .items
            .insert("vault".into(), r#"1|{"a":"other"}"#.into());
        assert_eq!(
            v.load().unwrap()["a"],
            "other",
            "state is re-read from the store, not served from a stale cache"
        );
    }

    #[test]
    fn missing_chunk_is_an_error_not_an_empty_vault() {
        let mem = Mem::limited(64);
        let mut v = Vault::new(mem.clone(), 64);
        v.put(entries(&[("a", &"1".repeat(300))])).unwrap();
        mem.0.lock().unwrap().items.remove("vault.1.1");

        let mut fresh = Vault::new(mem.clone(), 64);
        assert!(fresh.load().is_err());
        assert!(
            fresh.put(entries(&[("b", "2")])).is_err(),
            "must not overwrite a vault it could not read"
        );
    }

    #[test]
    fn unreadable_store_reports_an_error() {
        struct Broken;
        impl Backend for Broken {
            fn get(&self, _: &str) -> Result<Option<String>, String> {
                Err("no keyring".into())
            }
            fn set(&self, _: &str, _: &str) -> Result<(), String> {
                Err("no keyring".into())
            }
            fn delete(&self, _: &str) -> Result<(), String> {
                Err("no keyring".into())
            }
        }
        let mut v = Vault::new(Broken, usize::MAX);
        assert!(v.load().is_err());
        assert!(v.put(entries(&[("a", "b")])).is_err());
        assert!(v.remove(&["a".to_string()]).is_err());
    }

    #[test]
    fn store_that_silently_drops_writes_is_detected() {
        struct Dropping;
        impl Backend for Dropping {
            fn get(&self, _: &str) -> Result<Option<String>, String> {
                Ok(None)
            }
            fn set(&self, _: &str, _: &str) -> Result<(), String> {
                Ok(())
            }
            fn delete(&self, _: &str) -> Result<(), String> {
                Ok(())
            }
        }
        let mut v = Vault::new(Dropping, usize::MAX);
        assert!(v.put(entries(&[("a", "b")])).is_err());
    }

    /// Talks to the REAL OS credential store under a throwaway service
    /// name and removes everything it created. Never part of the default
    /// run: on macOS it uses the login keychain and can raise an OS
    /// prompt, so only run it deliberately, with the machine owner present:
    ///
    ///   CLASSNOTEAI_TEST_REAL_KEYCHAIN=1 cargo test --lib secrets::tests::real_credential_store -- --ignored --nocapture
    ///
    /// A plain `--ignored` run skips it.
    #[test]
    #[ignore = "touches the real OS credential store"]
    fn real_credential_store_roundtrip() {
        if std::env::var("CLASSNOTEAI_TEST_REAL_KEYCHAIN").as_deref() != Ok("1") {
            eprintln!("skipped: set CLASSNOTEAI_TEST_REAL_KEYCHAIN=1 to use the real credential store");
            return;
        }
        let service = format!("com.classnoteai.secrets.selftest-{}", std::process::id());
        let fake = "test-key-not-real-123";
        // Longer than Windows' 1280-UTF-16-unit blob limit, like an OAuth JWT.
        let long_token = format!("test-token-not-real-{}", "t".repeat(5000));

        let mut v = Vault::new(KeyringBackend::new(&service), CHUNK_LIMIT);
        assert!(v.load().expect("credential store readable").is_empty());
        v.put(entries(&[
            ("llm.selftest.openai.apiKey", fake),
            ("llm.selftest.chatgpt-oauth.accessToken", &long_token),
        ]))
        .expect("write to credential store");

        // A second instance = a fresh app launch.
        let mut again = Vault::new(KeyringBackend::new(&service), CHUNK_LIMIT);
        let loaded = again.load().expect("read back");
        assert_eq!(loaded["llm.selftest.openai.apiKey"], fake);
        assert_eq!(loaded["llm.selftest.chatgpt-oauth.accessToken"], long_token);

        again
            .remove(&["llm.selftest.chatgpt-oauth.accessToken".to_string()])
            .expect("delete one");
        again
            .remove(&["llm.selftest.openai.apiKey".to_string()])
            .expect("delete last");

        // Nothing left behind under the throwaway service.
        let backend = KeyringBackend::new(&service);
        assert_eq!(backend.get(HEADER_ACCOUNT).unwrap(), None);
        for generation in 1..4 {
            for i in 0..8 {
                assert_eq!(backend.get(&chunk_account(generation, i)).unwrap(), None);
            }
        }
        println!("real credential store roundtrip ok (service {service}, chunk limit {CHUNK_LIMIT})");
    }

    #[test]
    fn dev_file_backend_roundtrip_and_cleanup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("dev-secrets.json");
        let mut v = Vault::new(DevFileBackend::new(&path), usize::MAX);
        assert!(v.load().unwrap().is_empty());
        v.put(entries(&[("llm.a.openai.apiKey", "test-key-not-real-123")]))
            .unwrap();
        assert!(path.exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let mut again = Vault::new(DevFileBackend::new(&path), usize::MAX);
        assert_eq!(again.load().unwrap()["llm.a.openai.apiKey"], "test-key-not-real-123");
        again.remove(&["llm.a.openai.apiKey".to_string()]).unwrap();
        assert!(!path.exists(), "an empty vault leaves no file behind");
    }

    #[test]
    fn dev_file_backend_reports_a_corrupt_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("dev-secrets.json");
        std::fs::write(&path, "not json").unwrap();
        let mut v = Vault::new(DevFileBackend::new(&path), usize::MAX);
        assert!(v.load().is_err());
        assert!(v.put(entries(&[("a", "b")])).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "not json");
    }

    #[test]
    fn split_chunks_respects_utf16_width() {
        let parts = split_chunks("a🙂b🙂c", 3);
        assert_eq!(parts.concat(), "a🙂b🙂c");
        assert!(parts.iter().all(|p| utf16_len(p) <= 3));
    }

    #[test]
    fn native_entries_are_out_of_reach_of_the_renderer() {
        let native = "native.allowed-feed-sites".to_string();
        let own = "llm.u.openai.apiKey".to_string();
        assert!(reject_native([own.clone(), native.clone()].iter()).is_err());
        assert!(reject_native([own.clone()].iter()).is_ok());
        let map = BTreeMap::from([(native, "x".to_string()), (own.clone(), "y".to_string())]);
        assert_eq!(visible_to_renderer(map).into_keys().collect::<Vec<_>>(), [own]);
    }
}
