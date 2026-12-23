//! Agent bridge · webview pixel capture.
//!
//! `POST /v1/ui/screenshot` writes a PNG of the main webview so agents can
//! look at what the user actually sees. macOS asks WKWebView for a snapshot
//! of its own content, so it needs no Screen Recording permission and works
//! while the window is covered by other apps. Other platforms report
//! `unsupported` (Windows agents can use the WebView2 CDP port instead).

use std::path::Path;
use tauri::AppHandle;

#[cfg(target_os = "macos")]
pub async fn capture_main_webview_png(app: &AppHandle, path: &Path) -> Result<usize, String> {
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use std::ffi::c_void;
    use std::sync::Mutex;
    use tauri::Manager;

    /// NSBitmapImageFileTypePNG
    const PNG_FILE_TYPE: usize = 4;

    unsafe fn png_bytes(image: *mut AnyObject) -> Result<Vec<u8>, String> {
        if image.is_null() {
            return Err("WKWebView returned no snapshot image".to_string());
        }
        let tiff: *mut AnyObject = msg_send![image, TIFFRepresentation];
        if tiff.is_null() {
            return Err("snapshot has no TIFF representation".to_string());
        }
        let rep: *mut AnyObject = msg_send![class!(NSBitmapImageRep), imageRepWithData: tiff];
        if rep.is_null() {
            return Err("could not build bitmap from snapshot".to_string());
        }
        let props: *mut AnyObject = msg_send![class!(NSDictionary), dictionary];
        let png: *mut AnyObject =
            msg_send![rep, representationUsingType: PNG_FILE_TYPE, properties: props];
        if png.is_null() {
            return Err("could not encode snapshot as PNG".to_string());
        }
        let len: usize = msg_send![png, length];
        let bytes: *const c_void = msg_send![png, bytes];
        if bytes.is_null() || len == 0 {
            return Err("encoded PNG is empty".to_string());
        }
        Ok(std::slice::from_raw_parts(bytes as *const u8, len).to_vec())
    }

    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main webview window is not available".to_string())?;

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Vec<u8>, String>>();
    let tx = Mutex::new(Some(tx));

    window
        .with_webview(move |webview| {
            let wk = webview.inner() as *mut AnyObject;
            let handler = RcBlock::new(move |image: *mut AnyObject, _error: *mut AnyObject| {
                let result = unsafe { png_bytes(image) };
                if let Ok(mut slot) = tx.lock() {
                    if let Some(tx) = slot.take() {
                        let _ = tx.send(result);
                    }
                }
            });
            let config: *mut AnyObject = std::ptr::null_mut();
            unsafe {
                let _: () = msg_send![
                    wk,
                    takeSnapshotWithConfiguration: config,
                    completionHandler: &*handler
                ];
            }
        })
        .map_err(|e| format!("with_webview: {e}"))?;

    let bytes = tokio::time::timeout(std::time::Duration::from_secs(10), rx)
        .await
        .map_err(|_| "timed out waiting for the webview snapshot".to_string())?
        .map_err(|_| "webview snapshot was cancelled".to_string())??;

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create screenshot dir: {e}"))?;
    }
    std::fs::write(path, &bytes).map_err(|e| format!("write {}: {e}", path.display()))?;
    Ok(bytes.len())
}

#[cfg(not(target_os = "macos"))]
pub async fn capture_main_webview_png(_app: &AppHandle, _path: &Path) -> Result<usize, String> {
    Err("webview pixel capture is only implemented on macOS".to_string())
}
