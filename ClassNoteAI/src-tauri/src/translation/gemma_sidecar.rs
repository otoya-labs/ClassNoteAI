//! TranslateGemma llama-server sidecar lifecycle.
//!
//! Spawns and supervises the bundled `llama-server` binary so the renderer
//! sees the Gemma backend as a self-contained service — no manual setup,
//! no external Ollama install. Mirrors the existing ffmpeg pattern in
//! `recording/video_import.rs` (locate binary, spawn with no-window flag,
//! reap on app exit).
//!
//! ## Binary resolution order
//!
//! 1. **Bundled** — `<resource_dir>/binaries/llama-server-<TARGET-TRIPLE>.exe`
//!    populated by the release CI workflow before `tauri build`. This is
//!    the production path users will hit.
//! 2. **Dev override** — `D:\tools\llama-cpp\bin\llama-server.exe` (the
//!    location our `gpu-dev-env-windows.bat` script already uses). Lets
//!    devs iterate without bundling on every change.
//! 3. **`PATH` lookup** — last resort for advanced users / Linux ports.
//!
//! ## Lifecycle
//!
//! - `ensure_running(model_path, port)` either confirms the existing
//!   sidecar is healthy or spawns a fresh one and waits for `/health`.
//! - The spawned `Child` is parked inside a global `Mutex<Option<Child>>`
//!   so we can `kill()` it on app shutdown. Tauri's `RunEvent::Exit` hook
//!   in `lib.rs` calls [`shutdown`] for graceful teardown.
//! - Crash recovery: the next `ensure_running` call detects the dead
//!   child via `try_wait` and replaces it.

use std::fs::OpenOptions;
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::paths;
use crate::utils::command::no_window;

/// Default localhost port. Picked to match the dev-time manual command
/// documented in `SettingsTranslation.tsx` so settings + sidecar agree
/// out of the box.
pub const DEFAULT_PORT: u16 = 17887;

/// Health-check probe deadline. llama-server cold-starts in ~1-3 s on
/// CPU + ~5 s when GPU offload (-ngl) loads weights. 30 s headroom for
/// slow disks / first-time CUDA kernel JIT.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(30);

/// One global child handle. `Option::None` means "no sidecar is currently
/// owned by us" — either because the user picked a non-Gemma provider, or
/// because we detected a pre-existing sidecar (e.g. one the dev started
/// manually) and chose not to manage it.
struct ManagedChild {
    process: Child,
    port: u16,
    model: PathBuf,
}

static CHILD: OnceLock<Mutex<Option<ManagedChild>>> = OnceLock::new();

fn child_lock() -> &'static Mutex<Option<ManagedChild>> {
    CHILD.get_or_init(|| Mutex::new(None))
}

/// cp75.24 — spawn-critical-section serializer.
///
/// Distinct from [`CHILD`] so we can hold it across the "should-I-spawn"
/// decision + the spawn syscall + storing the resulting `Child` handle
/// without ever holding a `MutexGuard` across an `.await` point. The
/// previous design read the child slot, made an async health probe, and
/// only then locked + spawned — two concurrent `ensure_running` calls
/// could both clear the dead-handle, both pass the probe, and both spawn
/// a fresh `llama-server`, racing over the TCP port (1455 / 8080
/// EADDRINUSE crash). With this lock the spawn decision is atomic w.r.t.
/// other in-process callers.
static SPAWN_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn spawn_lock() -> &'static Mutex<()> {
    SPAWN_LOCK.get_or_init(|| Mutex::new(()))
}

/// True if a sidecar process is currently running under our supervision.
/// Cheap probe; doesn't HTTP-check.
pub fn is_running() -> bool {
    running_model().is_some()
}

fn running_model() -> Option<(u16, PathBuf)> {
    let mut guard = match child_lock().lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    if let Some(child) = guard.as_mut() {
        match child.process.try_wait() {
            Ok(None) => Some((child.port, child.model.clone())),
            Ok(Some(status)) => {
                eprintln!(
                    "[gemma_sidecar] child exited unexpectedly: {status:?} — clearing handle"
                );
                *guard = None;
                None
            }
            Err(e) => {
                eprintln!("[gemma_sidecar] try_wait failed: {e} — assuming dead");
                *guard = None;
                None
            }
        }
    } else {
        None
    }
}

pub fn owns_port(port: u16) -> bool {
    running_model().is_some_and(|(active, _)| active == port)
}

/// Locate the llama-server binary. See module docs for resolution order.
pub fn locate_binary(app_resource_dir: Option<&PathBuf>) -> Option<PathBuf> {
    let exe_name = if cfg!(windows) {
        "llama-server.exe"
    } else {
        "llama-server"
    };

    // 1. Bundled in app resources
    if let Some(dir) = app_resource_dir {
        let bundled = dir.join("binaries").join(exe_name);
        if bundled.exists() {
            return Some(bundled);
        }
    }

    // 2. Dev overrides — explicit paths our docs already point at,
    //    per-OS so contributors on each platform have a "just works"
    //    path before bundling exists.
    #[cfg(windows)]
    {
        for p in [
            r"D:\tools\llama-cpp\bin\llama-server.exe",
            r"C:\tools\llama-cpp\bin\llama-server.exe",
        ] {
            let pb = PathBuf::from(p);
            if pb.exists() {
                return Some(pb);
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        for p in [
            "/opt/homebrew/bin/llama-server",
            "/usr/local/bin/llama-server",
            // Build-from-source default (cmake --install)
            "/opt/llama.cpp/bin/llama-server",
        ] {
            let pb = PathBuf::from(p);
            if pb.exists() {
                return Some(pb);
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        for p in ["/usr/local/bin/llama-server", "/usr/bin/llama-server"] {
            let pb = PathBuf::from(p);
            if pb.exists() {
                return Some(pb);
            }
        }
    }

    // 3. PATH lookup via `where` / `which`. We don't run the binary; just
    //    ask the OS to find it. Same trick `video_import::locate_ffmpeg`
    //    uses for ffmpeg.
    let probe_cmd = if cfg!(windows) { "where" } else { "which" };
    let output = no_window(probe_cmd).arg(exe_name).output().ok()?;
    if output.status.success() {
        let path_str = String::from_utf8_lossy(&output.stdout);
        let first_line = path_str.lines().next().map(|s| s.trim().to_string())?;
        if !first_line.is_empty() {
            return Some(PathBuf::from(first_line));
        }
    }

    None
}

#[cfg(windows)]
fn prepend_to_path(cmd: &mut std::process::Command, dir: &std::path::Path) {
    let mut paths: Vec<std::path::PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    paths.insert(0, dir.to_path_buf());
    if let Ok(joined) = std::env::join_paths(paths) {
        cmd.env("PATH", joined);
    }
}

fn configure_sidecar_command(cmd: &mut std::process::Command, bin: &std::path::Path) {
    if let Some(dir) = bin.parent() {
        // Keep llama.cpp's sibling backend/runtime DLLs resolvable. This is
        // important for the CUDA build and harmless for the CPU build.
        cmd.current_dir(dir);
        #[cfg(windows)]
        prepend_to_path(cmd, dir);
    }
}

/// Probe `http://127.0.0.1:<port>/health` once.
async fn probe_health(port: u16) -> bool {
    let url = format!("http://127.0.0.1:{port}/health");
    let client = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    matches!(client.get(&url).send().await, Ok(r) if r.status().is_success())
}

/// Block until `/health` returns 200 or [`HEALTH_TIMEOUT`] elapses.
/// Returns `true` on success.
async fn wait_for_health(port: u16) -> bool {
    let deadline = Instant::now() + HEALTH_TIMEOUT;
    while Instant::now() < deadline {
        if !owns_port(port) {
            return false;
        }
        if probe_health(port).await && owns_port(port) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    false
}

/// Build the llama-server argv. Matches the manual command our docs
/// give users for dev testing — keep them in sync.
///
/// **Context window** is set to 4096 tokens. The renderer's
/// `SentenceAccumulator` hard-caps committed sentences at 60 words
/// (≈ 80–120 tokens English, ~200 tokens English+ZH+chat scaffold),
/// well under 1024. The 4× headroom is for: (a) the rare 60-word
/// English sentence with dense morphology that token-explodes,
/// (b) future rolling-context wiring in `translationPipeline.ts`
/// that prepends prior pairs, and (c) the c=1024 incident from the
/// 2026-04-25 eval where a pre-existing sidecar started with the
/// llama-server default rejected a 9721-token request from a
/// pre-fix unbounded sentence. KV-cache cost at c=4096 is well under
/// 1 GB on Q4_K_M, fits any 4GB+ VRAM card.
fn server_args(model_path: &str, port: u16) -> Vec<String> {
    // cp74.3 changes:
    //  - Removed `--temp 0.0` server-side default. Per-request body now
    //    controls temperature so we can ship 0.0 for translation but
    //    higher values for any future chat / refinement use of the same
    //    sidecar without rebooting.
    //  - Kept `--no-jinja`. We tested switching to `--jinja` so we could
    //    drive TranslateGemma's specialized chat template through the
    //    OpenAI-compatible /v1/chat/completions endpoint, but support for
    //    structured-content payloads (source_lang_code / target_lang_code
    //    fields) varies by llama-server version. The official reference
    //    implementation (TranslateGemma-Studio) also stays on `/completion`
    //    + manual prompt rendering, so that's the lower-risk path. We
    //    instead beef up the prompt itself in `build_prompt` below.
    vec![
        "-m".into(),
        model_path.into(),
        "-ngl".into(),
        "99".into(),
        "-c".into(),
        "4096".into(),
        "--port".into(),
        port.to_string(),
        "--host".into(),
        "127.0.0.1".into(),
        "--no-jinja".into(),
    ]
}

/// Result of a sidecar bring-up attempt — distinguishes "we spawned it"
/// from "an existing one was already serving" so the caller can log
/// usefully and the UI can adjust messaging.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BringUpResult {
    /// Unrelated listener. Never send it lecture text or stop it.
    PortInUse,
    /// A sidecar was already healthy at this port (we didn't spawn).
    AlreadyRunning,
    /// We spawned a fresh sidecar and `/health` came back green.
    Spawned,
    /// We tried but couldn't get a healthy response within the timeout.
    Timeout,
    /// Binary couldn't be located.
    BinaryNotFound,
    /// `Command::spawn` failed (permissions, missing DLL, etc.).
    SpawnError,
}

/// cp75.24 — outcome of the synchronous spawn-decision step.
///
/// Distinguishes "another in-process caller already raced ahead and
/// spawned a child while we waited for the lock" (`AlreadySpawned`) from
/// "we ourselves spawned" so the async caller can pick the right
/// `BringUpResult`.
enum SpawnDecision {
    PortInUse,
    /// We spawned a fresh `Child`. Caller must `wait_for_health`.
    JustSpawned,
    /// A managed child was already alive when we acquired the lock —
    /// another concurrent caller spawned it. Caller still needs to
    /// `wait_for_health` (the child may not have finished startup yet)
    /// but should report this as `AlreadyRunning` to the UI.
    AlreadySpawned,
    /// Binary couldn't be located.
    BinaryNotFound,
    /// `Command::spawn` failed.
    SpawnError,
}

/// Synchronous spawn-critical section. Holds [`spawn_lock`] for the
/// entire decision + spawn + handle-store window. **Must not call any
/// `.await`** — `std::sync::MutexGuard` is `!Send` and tokio multi-thread
/// runtime would refuse, but more importantly we want this section to
/// run to completion atomically per in-process caller.
fn try_spawn_under_lock(
    model_path: &str,
    port: u16,
    app_resource_dir: Option<&PathBuf>,
) -> SpawnDecision {
    let _spawn_guard = spawn_lock().lock().unwrap_or_else(|p| p.into_inner());

    // Re-check under lock: another caller may have spawned while we
    // waited. `is_running` does its own try_wait + slot-clear, so a
    // dead handle is reset to None and we'll respawn below.
    if let Some((active, model)) = running_model() {
        return if active == port && model == std::path::Path::new(model_path) {
            SpawnDecision::AlreadySpawned
        } else {
            SpawnDecision::SpawnError
        };
    }
    // A successful /health from another server does not identify a model.
    if port == 0 || std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).is_err() {
        return SpawnDecision::PortInUse;
    }

    // Locate binary
    let bin = match locate_binary(app_resource_dir) {
        Some(p) => p,
        None => {
            eprintln!(
                "[gemma_sidecar] llama-server binary not found in any of: bundled, dev path, PATH"
            );
            return SpawnDecision::BinaryNotFound;
        }
    };

    // Spawn. Capture llama-server's stderr to a file under the app
    // data dir so the FIRST thing we look at on a `BringUpResult::
    // Timeout` ticket is the actual sidecar log instead of "well it
    // didn't say anything". Prior behaviour was `Stdio::null()` —
    // every llama-server failure mode (CUDA OOM, GGUF mismatch,
    // port already bound, model file missing) was invisible.
    println!(
        "[gemma_sidecar] spawning {} on :{port} with model {}",
        bin.display(),
        model_path
    );
    let log_path = sidecar_log_path();
    let stderr_target = match log_path
        .as_ref()
        .and_then(|p| OpenOptions::new().create(true).append(true).open(p).ok())
    {
        Some(f) => {
            if let Some(p) = log_path.as_ref() {
                println!("[gemma_sidecar] llama-server stderr → {}", p.display());
            }
            Stdio::from(f)
        }
        None => {
            eprintln!(
                "[gemma_sidecar] could not open log file (would have been {:?}); \
                 falling back to inheriting parent stderr",
                log_path
            );
            Stdio::inherit()
        }
    };
    let mut cmd = no_window(&bin);
    configure_sidecar_command(&mut cmd, &bin);
    cmd.args(server_args(model_path, port))
        // stdout still discarded — llama-server's progress chatter is
        // verbose and not actionable. stderr is what carries the
        // failure-mode messages worth keeping.
        .stdout(Stdio::null())
        .stderr(stderr_target)
        .stdin(Stdio::null());
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[gemma_sidecar] spawn failed: {e}");
            return SpawnDecision::SpawnError;
        }
    };

    write_pid_file(child.id(), port, model_path);
    {
        let mut guard = child_lock().lock().unwrap_or_else(|p| p.into_inner());
        *guard = Some(ManagedChild {
            process: child,
            port,
            model: model_path.into(),
        });
    }

    SpawnDecision::JustSpawned
    // _spawn_guard dropped here — releases the spawn lock for the
    // next concurrent caller, who will see `is_running() == true` and
    // return `AlreadySpawned`.
}

/// Ensure a sidecar is healthy on `port`. Spawns one if needed.
///
/// `model_path` must point at a `.gguf` model file readable by llama-server
/// (e.g. `translategemma-4b_Q4_K_M.gguf`).
/// `app_resource_dir` is the Tauri app resource directory (used for
/// bundled-binary lookup); pass `None` to rely on dev/PATH fallbacks only.
///
/// **cp75.24 concurrency:** the decision-and-spawn step runs under
/// [`spawn_lock`] so two concurrent callers can't both clear the dead
/// handle and both spawn. The async health probe runs OUTSIDE the lock
/// (we can't hold a `std::sync::MutexGuard` across `.await`), but that's
/// safe — the lock protects the only step that has a side-effect on the
/// child slot.
pub async fn ensure_running(
    model_path: &str,
    port: u16,
    app_resource_dir: Option<PathBuf>,
) -> BringUpResult {
    // Lock-protected spawn decision. Re-checks `is_running()` under
    //    the lock so a racing caller can't double-spawn. Returns
    //    synchronously; we await health below.
    // A previous run of this app that was force-quit leaves its
    // llama-server behind, still holding the port. Without this the new
    // run sees "port in use by someone else" and translation silently
    // stays off. Reclaim it (only ever the process we recorded ourselves).
    if !is_running() {
        reap_stale_sidecar(port).await;
    }

    let decision = try_spawn_under_lock(model_path, port, app_resource_dir.as_ref());

    match decision {
        SpawnDecision::PortInUse => return BringUpResult::PortInUse,
        SpawnDecision::BinaryNotFound => return BringUpResult::BinaryNotFound,
        SpawnDecision::SpawnError => return BringUpResult::SpawnError,
        SpawnDecision::AlreadySpawned | SpawnDecision::JustSpawned => {
            // Both paths still need to wait for /health — the racing
            // caller's child may not have finished startup yet.
        }
    }

    // 3. Wait for /health
    if wait_for_health(port).await {
        println!("[gemma_sidecar] sidecar ready on :{port}");
        match decision {
            SpawnDecision::JustSpawned => BringUpResult::Spawned,
            SpawnDecision::AlreadySpawned => BringUpResult::AlreadyRunning,
            SpawnDecision::PortInUse => BringUpResult::PortInUse,
            // unreachable — early-returned above
            SpawnDecision::BinaryNotFound => BringUpResult::BinaryNotFound,
            SpawnDecision::SpawnError => BringUpResult::SpawnError,
        }
    } else {
        eprintln!("[gemma_sidecar] /health timeout — killing sidecar");
        if owns_port(port) {
            shutdown();
        }
        BringUpResult::Timeout
    }
}

/// Resolve the path llama-server's stderr is appended to. Returns
/// `None` when we can't determine an app-data dir — caller then falls
/// back to inheriting the parent's stderr (visible in dev terminals).
pub fn sidecar_log_path() -> Option<PathBuf> {
    let dir = paths::get_app_data_dir().ok()?.join("logs");
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("[gemma_sidecar] mkdir {} failed: {e}", dir.display());
        return None;
    }
    Some(dir.join("llama-server.log"))
}

/// Kill the supervised sidecar. Idempotent — does nothing if we never
/// spawned one or the child has already exited.
pub fn shutdown() {
    let mut guard = child_lock().lock().unwrap_or_else(|p| p.into_inner());
    if let Some(mut child) = guard.take() {
        // Best-effort SIGTERM-ish. On Windows this is TerminateProcess.
        if let Err(e) = child.process.kill() {
            eprintln!("[gemma_sidecar] kill failed: {e}");
        }
        let _ = child.process.wait();
        clear_pid_file();
        println!("[gemma_sidecar] sidecar shut down");
    }
}

// ─────────────────────────────────────────────────────────────────────
// Stale-sidecar reclaim
//
// `shutdown()` only runs on a graceful quit. If the app is force-quit or
// crashes, its llama-server keeps running: ~3 GB of RAM and the port. We
// remember the child we spawned in a small file next to the sidecar log and,
// on the next bring-up, stop exactly that process — by its pid, and only
// after proving the pid is still that same server: its command line names
// llama-server, our model file and `--port <our port>`, and its start time
// matches the one we recorded. A pid is reused freely, and the user may run
// a llama-server of their own (the local AI provider), so anything we cannot
// prove is left alone and bring-up reports the port as in use instead.
// ─────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
struct SidecarRecord {
    pid: u32,
    port: u16,
    model: String,
    /// When the OS says the process started, as reported at spawn time.
    /// `None` when it could not be read (or for records written by an
    /// older build); the command line then has to carry the whole proof.
    started: Option<String>,
}

fn pid_file_path() -> Option<PathBuf> {
    Some(paths::get_app_data_dir().ok()?.join("logs").join("llama-server.pid"))
}

fn format_pid_record(record: &SidecarRecord) -> String {
    format!(
        "{}\n{}\n{}\n{}\n",
        record.pid,
        record.port,
        record.model,
        record.started.as_deref().unwrap_or("")
    )
}

fn parse_pid_record(text: &str) -> Option<SidecarRecord> {
    let mut lines = text.lines();
    let pid = lines.next()?.trim().parse::<u32>().ok()?;
    let port = lines.next()?.trim().parse::<u16>().ok()?;
    let model = lines.next()?.trim().to_string();
    if pid == 0 || model.is_empty() {
        return None;
    }
    let started = lines
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Some(SidecarRecord { pid, port, model, started })
}

fn write_pid_file(pid: u32, port: u16, model: &str) {
    let Some(path) = pid_file_path() else { return };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let started = match look_up_process(pid) {
        ProcessLookup::Found { started, .. } => started,
        ProcessLookup::Gone | ProcessLookup::Unknown => None,
    };
    let record = SidecarRecord { pid, port, model: model.to_string(), started };
    if let Err(e) = std::fs::write(&path, format_pid_record(&record)) {
        eprintln!("[gemma_sidecar] could not record sidecar pid: {e}");
    }
}

fn clear_pid_file() {
    if let Some(path) = pid_file_path() {
        let _ = std::fs::remove_file(path);
    }
}

/// What the OS currently says about a pid.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ProcessLookup {
    /// No process has this pid any more.
    Gone,
    /// A process exists (or may exist) but we could not read who it is —
    /// the query tool failed, or the command line was not readable.
    Unknown,
    /// A live process and its full command line.
    Found { command_line: String, started: Option<String> },
}

/// What to do with the record a previous run left behind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StaleDecision {
    /// The recorded process is gone, or its pid now belongs to something
    /// else: drop the record, touch nothing.
    Forget,
    /// Proven to be the server we started: stop it.
    Reclaim,
    /// Cannot prove either way: touch nothing and keep the record. If the
    /// port really is held, bring-up reports `PortInUse` to the user.
    LeaveAlone,
}

/// Does `command_line` contain `--port <port>` (or `--port=<port>`) as
/// whole arguments? A bare substring test would let 17887 match 178870.
fn command_line_has_port(command_line: &str, port: u16) -> bool {
    let wanted = port.to_string();
    let mut tokens = command_line.split_whitespace().peekable();
    while let Some(token) = tokens.next() {
        let token = token.trim_matches('"');
        if token == "--port" {
            if tokens.peek().map(|next| next.trim_matches('"')) == Some(wanted.as_str()) {
                return true;
            }
        } else if let Some(value) = token.strip_prefix("--port=") {
            if value.trim_matches('"') == wanted {
                return true;
            }
        }
    }
    false
}

/// True only when a full command line is provably the llama-server this app
/// recorded: the right program, serving our model file, on our port. A pid
/// can be reused by anything — including the user's own llama-server for the
/// local AI provider — so a matching program name alone proves nothing.
fn is_recorded_sidecar(command_line: &str, record: &SidecarRecord) -> bool {
    command_line.to_lowercase().contains("llama-server")
        && command_line.contains(&record.model)
        && command_line_has_port(command_line, record.port)
}

fn decide_stale(lookup: &ProcessLookup, record: &SidecarRecord) -> StaleDecision {
    match lookup {
        ProcessLookup::Gone => StaleDecision::Forget,
        ProcessLookup::Unknown => StaleDecision::LeaveAlone,
        ProcessLookup::Found { command_line, started } => {
            if !is_recorded_sidecar(command_line, record) {
                return StaleDecision::Forget;
            }
            match (&record.started, started) {
                // Same program, model and port but a different start time:
                // another instance took over the pid. Not ours.
                (Some(recorded), Some(now)) if recorded != now => StaleDecision::Forget,
                // We recorded a start time but cannot read it now: unproven.
                (Some(_), None) => StaleDecision::LeaveAlone,
                _ => StaleDecision::Reclaim,
            }
        }
    }
}

/// Split `ps -o lstart= -o command=` output ("Wed Dec 23 03:44:06 2026 /bin/x
/// -a b") into the five-field start time and the command line.
#[cfg_attr(not(unix), allow(dead_code))]
fn split_ps_lstart(line: &str) -> Option<(String, String)> {
    let mut rest = line.trim_start();
    let mut fields = Vec::with_capacity(5);
    for _ in 0..5 {
        let end = rest.find(char::is_whitespace)?;
        fields.push(&rest[..end]);
        rest = rest[end..].trim_start();
    }
    if rest.is_empty() {
        return None;
    }
    Some((fields.join(" "), rest.to_string()))
}

/// Parse the three-line answer of the Windows query below: a `FOUND` marker,
/// the creation time, then the command line (empty when Windows refuses to
/// show another user's or a protected process's arguments).
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_windows_process(output: &str) -> ProcessLookup {
    let mut lines = output.lines().map(str::trim);
    if lines.next() != Some("FOUND") {
        return ProcessLookup::Gone;
    }
    let started = lines.next().filter(|s| !s.is_empty()).map(str::to_string);
    let command_line = lines.collect::<Vec<_>>().join(" ").trim().to_string();
    if command_line.is_empty() {
        // The process exists but its arguments are hidden from us. The image
        // name alone cannot tell our server from anyone else's.
        return ProcessLookup::Unknown;
    }
    ProcessLookup::Found { command_line, started }
}

#[cfg(unix)]
fn look_up_process(pid: u32) -> ProcessLookup {
    let output = match no_window("ps")
        .args(["-p", &pid.to_string(), "-o", "lstart=", "-o", "command="])
        .output()
    {
        Ok(output) => output,
        Err(_) => return ProcessLookup::Unknown,
    };
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.trim();
    if line.is_empty() {
        // `ps -p` prints nothing (and exits non-zero) for a pid that is gone.
        return ProcessLookup::Gone;
    }
    match split_ps_lstart(line) {
        Some((started, command_line)) => ProcessLookup::Found {
            command_line,
            started: Some(started),
        },
        None => ProcessLookup::Unknown,
    }
}

#[cfg(windows)]
fn look_up_process(pid: u32) -> ProcessLookup {
    // tasklist only reports the image name. The command line (and creation
    // time) come from CIM; if PowerShell is unavailable we learn nothing and
    // must not guess.
    let script = format!(
        "$p = Get-CimInstance Win32_Process -Filter 'ProcessId={pid}' -ErrorAction Stop; \
         if ($p) {{ 'FOUND'; $p.CreationDate.ToUniversalTime().ToString('o'); $p.CommandLine }}"
    );
    let output = match no_window("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .output()
    {
        Ok(output) if output.status.success() => output,
        _ => return ProcessLookup::Unknown,
    };
    parse_windows_process(&String::from_utf8_lossy(&output.stdout))
}

fn stop_process_by_pid(pid: u32) {
    #[cfg(unix)]
    let result = no_window("kill").arg(pid.to_string()).status();
    #[cfg(windows)]
    let result = no_window("taskkill")
        .args(["/PID", &pid.to_string(), "/F"])
        .status();
    if let Err(e) = result {
        eprintln!("[gemma_sidecar] could not stop stale sidecar {pid}: {e}");
    }
}

/// Stop the llama-server a previous run of this app left on `port` — only
/// when the live process is provably the one we recorded (program, model
/// file, port and, when known, start time). Anything less certain is left
/// running; if it holds the port, bring-up then reports `PortInUse`.
async fn reap_stale_sidecar(port: u16) {
    let Some(path) = pid_file_path() else { return };
    let Ok(text) = std::fs::read_to_string(&path) else { return };
    let Some(record) = parse_pid_record(&text) else {
        let _ = std::fs::remove_file(&path);
        return;
    };
    if record.port != port {
        return;
    }
    match decide_stale(&look_up_process(record.pid), &record) {
        StaleDecision::Forget => {
            let _ = std::fs::remove_file(&path);
            return;
        }
        StaleDecision::LeaveAlone => {
            eprintln!(
                "[gemma_sidecar] cannot confirm that process {} is the sidecar a previous run \
                 left on port {port}; leaving it alone",
                record.pid
            );
            return;
        }
        StaleDecision::Reclaim => {}
    }

    println!(
        "[gemma_sidecar] stopping sidecar {} left by a previous run (port {port})",
        record.pid
    );
    stop_process_by_pid(record.pid);
    // Give it a moment to release the port before we try to bind it.
    for _ in 0..30 {
        if look_up_process(record.pid) == ProcessLookup::Gone {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let _ = std::fs::remove_file(&path);
}

#[cfg(test)]
mod stale_sidecar_tests {
    use super::*;

    const MODEL: &str = "/data/models/llm/translategemma-4b_Q4_K_M.gguf";
    const STARTED: &str = "Wed Dec 23 03:44:06 2026";

    fn record() -> SidecarRecord {
        SidecarRecord {
            pid: 4242,
            port: 17887,
            model: MODEL.into(),
            started: Some(STARTED.into()),
        }
    }

    fn our_command_line() -> String {
        format!("/opt/homebrew/bin/llama-server -m {MODEL} -ngl 99 -c 4096 --port 17887 --host 127.0.0.1 --no-jinja")
    }

    fn found(command_line: &str, started: Option<&str>) -> ProcessLookup {
        ProcessLookup::Found {
            command_line: command_line.to_string(),
            started: started.map(str::to_string),
        }
    }

    #[test]
    fn pid_record_round_trips() {
        let text = format_pid_record(&record());
        assert_eq!(parse_pid_record(&text), Some(record()));
        let without_start = SidecarRecord { started: None, ..record() };
        assert_eq!(parse_pid_record(&format_pid_record(&without_start)), Some(without_start));
    }

    #[test]
    fn record_from_an_older_build_without_a_start_time_still_parses() {
        let parsed = parse_pid_record(&format!("4242\n17887\n{MODEL}\n")).unwrap();
        assert_eq!(parsed.started, None);
        assert_eq!(parsed.port, 17887);
    }

    #[test]
    fn garbage_pid_record_is_rejected() {
        assert_eq!(parse_pid_record(""), None);
        assert_eq!(parse_pid_record("abc\n17887\n/m.gguf\n"), None);
        assert_eq!(parse_pid_record("0\n17887\n/m.gguf\n"), None);
        assert_eq!(parse_pid_record("12\n17887\n"), None);
    }

    #[test]
    fn our_own_server_is_reclaimed() {
        let r = record();
        assert!(is_recorded_sidecar(&our_command_line(), &r));
        assert_eq!(
            decide_stale(&found(&our_command_line(), Some(STARTED)), &r),
            StaleDecision::Reclaim
        );
        // `--port=N` spelling and a quoted Windows path are the same server.
        let windows = format!(
            "\"C:\\app\\llama-server.exe\" -m {MODEL} --port=17887 --host 127.0.0.1"
        );
        assert!(is_recorded_sidecar(&windows, &r));
    }

    #[test]
    fn unrelated_program_on_a_reused_pid_is_not_claimed() {
        let r = record();
        assert_eq!(
            decide_stale(&found("/usr/bin/python3 server.py", Some(STARTED)), &r),
            StaleDecision::Forget
        );
        assert_eq!(
            decide_stale(
                &found("/opt/homebrew/bin/llama-server -m /other/model.gguf --port 17887", None),
                &r
            ),
            StaleDecision::Forget
        );
    }

    /// Review r5: the same model served on a different port is somebody
    /// else's llama-server (e.g. the user's local AI provider). The old check
    /// compared only the model path and claimed it.
    #[test]
    fn same_model_on_a_different_port_is_not_claimed() {
        let r = record();
        let other = format!("/other/llama-server -m {MODEL} --port 9999");
        assert!(!is_recorded_sidecar(&other, &r));
        assert_eq!(decide_stale(&found(&other, Some(STARTED)), &r), StaleDecision::Forget);
        // 17887 must not match a longer number, nor a port given to another flag.
        assert!(!is_recorded_sidecar(&format!("llama-server -m {MODEL} --port 178870"), &r));
        assert!(!is_recorded_sidecar(&format!("llama-server -m {MODEL} --threads 17887"), &r));
        assert!(!is_recorded_sidecar(&format!("llama-server -m {MODEL}"), &r));
    }

    /// Review r5: on Windows the old check accepted anything whose image name
    /// contained "llama-server". An image name without arguments proves
    /// nothing and must never be claimed.
    #[test]
    fn windows_image_name_alone_is_not_claimed() {
        let r = record();
        let tasklist_row = "\"llama-server.exe\",\"4242\",\"Console\",\"1\",\"123 K\"";
        assert!(!is_recorded_sidecar(tasklist_row, &r));
        assert!(!is_recorded_sidecar("llama-server.exe", &r));
        assert_ne!(decide_stale(&found(tasklist_row, None), &r), StaleDecision::Reclaim);
    }

    #[test]
    fn a_process_we_cannot_identify_is_left_alone() {
        let r = record();
        assert_eq!(decide_stale(&ProcessLookup::Unknown, &r), StaleDecision::LeaveAlone);
        assert_eq!(decide_stale(&ProcessLookup::Gone, &r), StaleDecision::Forget);
        // Windows hides the command line: FOUND + time but no arguments.
        assert_eq!(
            parse_windows_process("FOUND\r\n2026-12-23T11:44:06.0000000Z\r\n\r\n"),
            ProcessLookup::Unknown
        );
        assert_eq!(parse_windows_process(""), ProcessLookup::Gone);
        assert_eq!(
            parse_windows_process(&format!(
                "FOUND\r\n2026-12-23T11:44:06.0000000Z\r\n\"C:\\app\\llama-server.exe\" -m {MODEL} --port 17887\r\n"
            )),
            found(
                &format!("\"C:\\app\\llama-server.exe\" -m {MODEL} --port 17887"),
                Some("2026-12-23T11:44:06.0000000Z")
            )
        );
    }

    #[test]
    fn same_command_line_with_a_different_start_time_is_not_claimed() {
        let r = record();
        // An identical server started later reused the pid: not the one we recorded.
        assert_eq!(
            decide_stale(&found(&our_command_line(), Some("Wed Dec 23 09:00:00 2026")), &r),
            StaleDecision::Forget
        );
        // We know when ours started but cannot read the live one's start: unproven.
        assert_eq!(
            decide_stale(&found(&our_command_line(), None), &r),
            StaleDecision::LeaveAlone
        );
        // A record from an older build has no start time; the command line decides.
        let old = SidecarRecord { started: None, ..record() };
        assert_eq!(
            decide_stale(&found(&our_command_line(), Some(STARTED)), &old),
            StaleDecision::Reclaim
        );
    }

    #[test]
    fn ps_lstart_output_is_split_into_start_time_and_command() {
        assert_eq!(
            split_ps_lstart(&format!("{STARTED} {}", our_command_line())),
            Some((STARTED.to_string(), our_command_line()))
        );
        // single-digit day is space-padded by ps
        assert_eq!(
            split_ps_lstart("Sat Jan  2 09:05:00 2027 /bin/sleep 5"),
            Some(("Sat Jan 2 09:05:00 2027".to_string(), "/bin/sleep 5".to_string()))
        );
        assert_eq!(split_ps_lstart("Wed Dec 23"), None);
    }

    /// The real lookup on this machine: our own test process is found with a
    /// start time, and a pid that cannot exist is reported gone.
    #[cfg(unix)]
    #[test]
    fn live_lookup_finds_this_process_and_not_a_missing_one() {
        match look_up_process(std::process::id()) {
            ProcessLookup::Found { command_line, started } => {
                assert!(!command_line.is_empty());
                assert!(started.is_some());
            }
            other => panic!("expected to find the test process, got {other:?}"),
        }
        assert_eq!(look_up_process(u32::MAX - 7), ProcessLookup::Gone);
    }
}

// ─────────────────────────────────────────────────────────────────────
// cp75.24 — concurrency tests
//
// We don't spin up a real `llama-server` here (3 s startup, GPU init
// surface, port collisions in CI all make that flaky as a unit test).
// Instead we exercise the EXACT lock primitive `try_spawn_under_lock`
// uses (`spawn_lock()`), with a counter standing in for the
// "spawn child + store handle" side effect. If two concurrent threads
// were able to both clear-and-respawn under the old design, the same
// flaw would show up here as the counter advancing past `1` from the
// inside of the critical section. With the lock the counter MUST be
// observed strictly serially — exactly the property the production
// code relies on to avoid the 1455/8080 EADDRINUSE crash.
// ─────────────────────────────────────────────────────────────────────
#[cfg(test)]
mod cp75_24_tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::thread;
    use std::time::Duration;

    /// The same lock acquisition pattern used by `try_spawn_under_lock`,
    /// but with a counter instead of a real child. If two threads ever
    /// observe the same `snapshot` value (i.e. they were both inside
    /// the critical section at the same time) the lock is broken.
    fn locked_critical_section_increment(
        counter: &AtomicUsize,
        observed: &Arc<std::sync::Mutex<Vec<usize>>>,
    ) {
        let _g = spawn_lock().lock().unwrap_or_else(|p| p.into_inner());
        // Read-modify-write inside the critical section. The sleep
        // widens the race window so a missing lock would reliably show
        // up rather than only on unlucky scheduling.
        let snapshot = counter.load(Ordering::SeqCst);
        thread::sleep(Duration::from_millis(5));
        counter.store(snapshot + 1, Ordering::SeqCst);
        observed.lock().unwrap().push(snapshot);
    }

    #[test]
    fn spawn_lock_serializes_concurrent_callers() {
        // Reset is implicit — counter starts at 0 in this scope. The
        // global `spawn_lock` may have been used by another test, but
        // the lock's job is mutual exclusion of the critical section,
        // not of state — using a fresh per-test counter is the right
        // hygiene.
        let counter = Arc::new(AtomicUsize::new(0));
        let observed: Arc<std::sync::Mutex<Vec<usize>>> =
            Arc::new(std::sync::Mutex::new(Vec::new()));

        let n_threads = 8;
        let handles: Vec<_> = (0..n_threads)
            .map(|_| {
                let counter = Arc::clone(&counter);
                let observed = Arc::clone(&observed);
                thread::spawn(move || {
                    locked_critical_section_increment(&counter, &observed);
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }

        // Every thread must have observed a UNIQUE snapshot — that's
        // the proof of serialization. With a broken lock, two threads
        // would both read `0`, both write `1`, and the final counter
        // would be < n_threads (lost update).
        let mut seen = observed.lock().unwrap().clone();
        seen.sort();
        let expected: Vec<usize> = (0..n_threads).collect();
        assert_eq!(
            seen, expected,
            "spawn_lock failed to serialize: observed snapshots {:?}",
            seen
        );
        assert_eq!(
            counter.load(Ordering::SeqCst),
            n_threads,
            "lost-update detected — lock didn't hold across read-modify-write"
        );
    }

    #[test]
    fn spawn_lock_recovers_from_poisoning() {
        // Poison the lock from a panicking thread, then verify the
        // production-code idiom `lock().unwrap_or_else(|p| p.into_inner())`
        // still yields a usable guard. This mirrors what
        // `try_spawn_under_lock` does after any prior caller panicked.
        let panicked = thread::spawn(|| {
            let _g = spawn_lock().lock().unwrap_or_else(|p| p.into_inner());
            panic!("intentional poison for test");
        })
        .join();
        assert!(panicked.is_err(), "panic should have propagated to join");

        // Production idiom — must NOT panic even with poisoned lock.
        let _g = spawn_lock().lock().unwrap_or_else(|p| p.into_inner());
        // If we got here, the recovery path works.
    }
}
