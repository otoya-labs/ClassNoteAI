use std::path::PathBuf;
use std::sync::OnceLock;

/// File name of the pinned runtime, as `scripts/fetch-onnxruntime.sh`
/// installs it into `resources/ort/`.
pub const DYLIB_NAME: &str = if cfg!(target_os = "windows") {
    "onnxruntime.dll"
} else if cfg!(target_os = "macos") {
    "libonnxruntime.1.23.0.dylib"
} else {
    "libonnxruntime.so.1.23.0"
};

static STATE: OnceLock<Result<(), String>> = OnceLock::new();

/// `ORT_DYLIB_PATH` if set. Development builds and tests also find the copy
/// the fetch script put in the source tree.
fn locate() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("ORT_DYLIB_PATH") {
        return Some(path.into());
    }
    let fetched = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("resources/ort")
        .join(DYLIB_NAME);
    (cfg!(debug_assertions) && fetched.exists()).then_some(fetched)
}

/// Initialize the ONNX Runtime environment. Idempotent — call early at app
/// startup; later calls no-op. A failure is remembered and reported by
/// [`ready`]; it never stops the app from starting.
///
/// **All platforms now use the manual `dlopen` + `set_api` workaround**
/// (previously Windows-only, see `windows_load_and_set_api`). Reason:
/// `ort = "2.0.0-rc.12"` advertises `ORT_API_VERSION = 24` but we ship
/// `libonnxruntime.1.23.0.{dylib,so}` which only exports API v23. On
/// Windows this caused the documented hang in `ort::init_from`; on
/// macOS (universal2 dylib) it causes the *same* hang inside
/// `setup()`, which Tauri 2 needs to return before showing any window
/// — net effect is "dock icon appears, window never opens".
///
/// The fix is identical to the Windows path: load the dylib by hand,
/// walk `OrtApiBase::GetApi(v)` down from `ORT_API_VERSION` until it
/// returns non-NULL, hand that table to `ort::set_api`. From then on
/// `ort::api()` returns our pointer and `ort::init_from` is never
/// invoked.
pub fn init_onnx() {
    let _ = ready();
}

/// Whether ONNX Runtime can be used; `Err` is a message for the user.
///
/// Check this before ANY call into `ort` (or `parakeet_rs`, which uses it).
/// Without a loaded runtime the first such call never returns: `ort` tries to
/// load the library, fails, and needs the same library to build its error.
pub fn ready() -> Result<(), String> {
    STATE
        .get_or_init(|| {
            let Some(path) = locate() else {
                eprintln!("[ORT] {DYLIB_NAME} not found");
                return Err(problem("找不到"));
            };
            match init_onnx_from(&path) {
                Ok(()) => {
                    println!("[ORT] initialised via init_onnx_from({})", path.display());
                    Ok(())
                }
                Err(e) => {
                    eprintln!("[ORT] init_onnx_from({}) failed: {e}", path.display());
                    Err(problem(if path.exists() { "無法載入" } else { "找不到" }))
                }
            }
        })
        .clone()
}

fn problem(what: &str) -> String {
    let fix = if cfg!(debug_assertions) {
        "請在 ClassNoteAI 資料夾執行 bash src-tauri/scripts/fetch-onnxruntime.sh，再重新啟動 App"
    } else {
        "請重新下載並安裝 ClassNote AI，你的課程和錄音不會受影響"
    };
    format!("{what}語音辨識元件 ONNX Runtime（{DYLIB_NAME}），現在不能產生字幕。{fix}。")
}

/// Manually load the onnxruntime dylib from `dylib` and seed ort's
/// global API pointer via [`ort::set_api`], **bypassing** any path
/// inside the `ort` crate that calls `OrtApiBase::GetApi` with the
/// hard-coded `ORT_API_VERSION` (currently v24 in rc.12). When the
/// loaded runtime only advertises an older API table — as our pinned
/// v1.23.0 build does — that hard-coded request returns NULL and the
/// crate's recovery path deadlocks.
pub fn init_onnx_from(dylib: &std::path::Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        windows_load_and_set_api(dylib)
    }
    #[cfg(not(windows))]
    {
        unix_load_and_set_api(dylib)
    }
}

/// Walk `OrtApiBase::GetApi(v)` down from `ORT_API_VERSION` and return
/// the first non-NULL `*const OrtApi`. Shared by all platforms.
///
/// # Safety
/// `base` must be a valid, non-NULL `*const OrtApiBase` returned from
/// `OrtGetApiBase()` and pointing at a static struct inside the loaded
/// onnxruntime library.
unsafe fn walk_down_to_api(
    base: *const ort::sys::OrtApiBase,
) -> Result<*const ort::sys::OrtApi, String> {
    let mut api_version = ort::sys::ORT_API_VERSION;
    loop {
        let p = unsafe { ((*base).GetApi)(api_version) };
        if !p.is_null() {
            if api_version != ort::sys::ORT_API_VERSION {
                eprintln!(
                    "[ORT] ort wants API v{} but onnxruntime only supports v{}; using v{}",
                    ort::sys::ORT_API_VERSION,
                    api_version,
                    api_version
                );
            }
            return Ok(p);
        }
        if api_version <= 1 {
            return Err(format!(
                "OrtApiBase::GetApi returned NULL for every API version 1..={} — \
                 the bundled onnxruntime has no compatible API table",
                ort::sys::ORT_API_VERSION
            ));
        }
        api_version -= 1;
    }
}

/// Read the `OrtApiBase` version string and println! it for parity
/// with what the `ort` crate would have logged via `crate::info!`.
unsafe fn log_runtime_version(base: *const ort::sys::OrtApiBase, source: &std::path::Path) {
    let version_ptr = unsafe { ((*base).GetVersionString)() };
    if !version_ptr.is_null() {
        let v = unsafe { std::ffi::CStr::from_ptr(version_ptr) }.to_string_lossy();
        println!("[ORT] loaded onnxruntime v{} from {}", v, source.display());
    }
}

// ============================================================================
// macOS / Linux loader — uses libloading (dlopen/dlsym wrapper).
// ============================================================================

#[cfg(not(windows))]
fn unix_load_and_set_api(dylib: &std::path::Path) -> Result<(), String> {
    if !dylib.exists() {
        return Err(format!("dylib not found: {}", dylib.display()));
    }

    // SAFETY: `dylib` is a path we control (set by the Tauri setup
    // hook). libloading's `Library::new` invokes `dlopen` under the
    // hood; the loaded library is leaked deliberately so the function
    // pointers we pull out remain valid for the process lifetime.
    let lib = unsafe { libloading::Library::new(dylib) }
        .map_err(|e| format!("dlopen({}) failed: {e}", dylib.display()))?;

    type OrtGetApiBaseFn = unsafe extern "C" fn() -> *const ort::sys::OrtApiBase;
    let get_api_base: libloading::Symbol<OrtGetApiBaseFn> = unsafe {
        lib.get(b"OrtGetApiBase\0")
            .map_err(|e| format!("dlsym(OrtGetApiBase) failed: {e}"))?
    };

    let base: *const ort::sys::OrtApiBase = unsafe { get_api_base() };
    if base.is_null() {
        return Err("OrtGetApiBase() returned NULL".to_string());
    }

    unsafe { log_runtime_version(base, dylib) };

    // SAFETY: `base` is non-null and points at a static struct inside
    // the loaded library; `walk_down_to_api`'s contract is met.
    let api_ptr = unsafe { walk_down_to_api(base)? };

    // SAFETY: `api_ptr` is a valid `*const OrtApi` returned by the
    // runtime; the underlying static struct lives as long as the
    // library remains loaded (which is forever — we never close it).
    let api_copy: ort::sys::OrtApi = unsafe { std::ptr::read(api_ptr) };
    let _ = ort::set_api(api_copy);

    // Deliberately leak the Library handle. If we drop it, dlclose
    // would unload the dylib and the OrtApi function pointers we just
    // copied would dangle.
    std::mem::forget(lib);

    Ok(())
}

// ============================================================================
// Windows loader (unchanged from previous version, refactored to share
// walk_down_to_api / log_runtime_version).
// ============================================================================

/// Tell Windows' loader to add `dir` to the high-priority DLL search
/// list for transitive loads. Switches the process to **safe DLL
/// search mode** at the same time so `C:\Windows\System32\onnxruntime.dll`
/// (WinML 1.17) doesn't get picked up ahead of our bundled v1.23 when
/// the runtime later pulls in `onnxruntime_providers_shared.dll`,
/// `DirectML.dll`, etc.
#[cfg(windows)]
fn install_dll_search_dir(dir: &std::path::Path) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::LibraryLoader::{
        AddDllDirectory, SetDefaultDllDirectories, LOAD_LIBRARY_SEARCH_APPLICATION_DIR,
        LOAD_LIBRARY_SEARCH_SYSTEM32, LOAD_LIBRARY_SEARCH_USER_DIRS,
    };

    let wide: Vec<u16> = dir
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    unsafe {
        SetDefaultDllDirectories(
            LOAD_LIBRARY_SEARCH_USER_DIRS
                | LOAD_LIBRARY_SEARCH_APPLICATION_DIR
                | LOAD_LIBRARY_SEARCH_SYSTEM32,
        );
        AddDllDirectory(wide.as_ptr());
    }
}

#[cfg(windows)]
fn windows_load_and_set_api(dylib: &std::path::Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::GetLastError;
    use windows_sys::Win32::System::LibraryLoader::{
        GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
        LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
    };

    if !dylib.exists() {
        return Err(format!("dylib not found: {}", dylib.display()));
    }

    if let Some(parent) = dylib.parent() {
        install_dll_search_dir(parent);
    }

    let wide: Vec<u16> = dylib
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let h = unsafe {
        LoadLibraryExW(
            wide.as_ptr(),
            std::ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_DEFAULT_DIRS | LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
        )
    };
    if h.is_null() {
        let e = unsafe { GetLastError() };
        return Err(format!(
            "LoadLibraryExW({}) failed; GetLastError = {} (0x{:x})",
            dylib.display(),
            e,
            e
        ));
    }

    let sym = b"OrtGetApiBase\0";
    let proc = unsafe { GetProcAddress(h, sym.as_ptr()) }
        .ok_or_else(|| "GetProcAddress(OrtGetApiBase) returned NULL".to_string())?;

    let get_api_base: unsafe extern "system" fn() -> *const ort::sys::OrtApiBase =
        unsafe { std::mem::transmute(proc) };

    let base: *const ort::sys::OrtApiBase = unsafe { get_api_base() };
    if base.is_null() {
        return Err("OrtGetApiBase() returned NULL".to_string());
    }

    unsafe { log_runtime_version(base, dylib) };

    let api_ptr = unsafe { walk_down_to_api(base)? };

    let api_copy: ort::sys::OrtApi = unsafe { std::ptr::read(api_ptr) };
    let _ = ort::set_api(api_copy);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_init_onnx() {
        init_onnx();
        init_onnx();
    }

    /// Regression guard for the rc.12 hang. With the `set_api`
    /// workaround in place this should pass on every platform; if
    /// `init_from` ever creeps back into the load path, this test will
    /// hang again.
    #[test]
    fn test_session_builder_does_not_hang() {
        // A fresh checkout has no runtime until the fetch script has run. The
        // missing case has its own test in `vad::silero`.
        if locate().is_none() {
            eprintln!("SKIPPED: run src-tauri/scripts/fetch-onnxruntime.sh to test ONNX Runtime");
            return;
        }
        init_onnx();
        ready().expect("ONNX Runtime is present but does not load");
        let t = std::time::Instant::now();
        let builder = ort::session::Session::builder();
        eprintln!(
            "Session::builder() returned in {} ms — ok={}",
            t.elapsed().as_millis(),
            builder.is_ok()
        );
        assert!(
            builder.is_ok(),
            "Session::builder failed: {:?}",
            builder.err()
        );
    }
}
