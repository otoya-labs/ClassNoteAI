//! The native question before the app contacts a site the user pasted.
//!
//! Script in the web view can make the question appear while the user is
//! typing, so a stray Enter must never mean yes: Enter and Esc both answer no,
//! and yes takes a deliberate click. The dialog plugin cannot do that. It has
//! no way to choose the default button, and swapping its two buttons would
//! turn Esc into yes on Windows. That is why macOS and Windows call the system
//! dialog directly here.

/// Ask `message`. `true` only if the user chose to allow it.
pub async fn ask(window: &tauri::WebviewWindow, title: &str, message: &str) -> bool {
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let (parent, title, message) = (window.clone(), title.to_string(), message.to_string());
        let shown = window.run_on_main_thread(move || {
            if let Ok(ns_window) = parent.ns_window() {
                // SAFETY: on the main thread, with a live window.
                unsafe { macos::Question::new(&title, &message).show(ns_window.cast(), tx) };
            }
        });
        shown.is_ok() && rx.await.unwrap_or(false)
    }

    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            MessageBoxW, IDOK, MB_DEFBUTTON2, MB_ICONQUESTION, MB_OKCANCEL,
        };
        let Ok(parent) = window.hwnd() else {
            return false;
        };
        let parent = parent.0 as usize;
        let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
        let title = wide(title);
        let message = wide(&format!(
            "{message}\n\n按「確定」允許，按「取消」就不會連線。"
        ));
        // Blocks until answered. The second button (Cancel) is the default,
        // and Esc or closing the box also returns IDCANCEL.
        tauri::async_runtime::spawn_blocking(move || unsafe {
            MessageBoxW(
                parent as _,
                message.as_ptr(),
                title.as_ptr(),
                MB_OKCANCEL | MB_DEFBUTTON2 | MB_ICONQUESTION,
            ) == IDOK
        })
        .await
        .unwrap_or(false)
    }

    // Not a released platform.
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
        let (tx, rx) = tokio::sync::oneshot::channel();
        window
            .dialog()
            .message(message)
            .title(title)
            .buttons(MessageDialogButtons::OkCancelCustom("允許".into(), "不要".into()))
            .parent(window)
            .show(move |ok| {
                let _ = tx.send(ok);
            });
        rx.await.unwrap_or(false)
    }
}

#[cfg(target_os = "macos")]
#[path = "site_prompt_macos.rs"]
pub mod macos;
