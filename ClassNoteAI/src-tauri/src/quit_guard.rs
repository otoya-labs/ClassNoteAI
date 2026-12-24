//! Lets the frontend save a recording before the whole app quits.
//!
//! On macOS, Cmd+Q, the Dock's Quit and system quit requests call
//! `-[NSApplication terminate:]`. tao does not implement
//! `applicationShouldTerminate:`, so the process went straight to
//! `RunEvent::Exit` and never reached the window's close handler. We add
//! that delegate method: while the frontend reports something to save, the
//! quit is cancelled and handed to the same prompt as the close button.
//!
//! The app must always remain quittable. A frontend that does not
//! acknowledge the request within `ACK_TIMEOUT` is treated as dead and the
//! app exits; the in-progress files are still recoverable on next launch.
//!
//! Windows and Linux have no app-level quit: Alt+F4 and the taskbar close
//! the window, which the close handler already covers. The commands exist
//! there, but nothing sends the event.

use std::sync::Mutex;
use std::time::Duration;

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const ACK_TIMEOUT: Duration = Duration::from_secs(15);

static GUARD: Mutex<Guard> = Mutex::new(Guard::new());

#[derive(Debug)]
struct Guard {
    /// The frontend has a recording to save (or failed to save).
    active: bool,
    /// The quit request still waiting for the frontend to acknowledge it.
    unacknowledged: Option<u64>,
    last_request: u64,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
enum Decision {
    Quit,
    /// Ask the frontend. `Some(id)` starts a timeout for a new request;
    /// `None` means an earlier one is still counting down. Repeated
    /// requests must not push that deadline back.
    Ask(Option<u64>),
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl Guard {
    const fn new() -> Self {
        Self {
            active: false,
            unacknowledged: None,
            last_request: 0,
        }
    }

    fn request(&mut self) -> Decision {
        if !self.active {
            return Decision::Quit;
        }
        if self.unacknowledged.is_some() {
            return Decision::Ask(None);
        }
        self.last_request += 1;
        self.unacknowledged = Some(self.last_request);
        Decision::Ask(self.unacknowledged)
    }

    /// A closed main window can no longer answer or lower the guard, but a
    /// detached AI tutor window may keep the app running.
    fn window_destroyed(&mut self, label: &str) {
        if label == "main" {
            self.active = false;
        }
    }

    fn acknowledge(&mut self) {
        self.unacknowledged = None;
    }

    fn timed_out(&self, request: u64) -> bool {
        self.unacknowledged == Some(request)
    }
}

fn guard() -> std::sync::MutexGuard<'static, Guard> {
    GUARD.lock().unwrap_or_else(|e| e.into_inner())
}

// These commands are synchronous so that they run in the order the
// frontend sent them.

#[tauri::command]
pub fn quit_guard_set(active: bool) {
    guard().active = active;
}

#[tauri::command]
pub fn quit_guard_ack() {
    guard().acknowledge();
}

/// The frontend is done saving. Goes through `RunEvent::Exit`, so the
/// translation sidecar is reaped as on any other exit.
#[tauri::command]
pub fn quit_guard_exit(app: tauri::AppHandle) {
    app.exit(0);
}

/// Call for every destroyed window.
#[cfg(target_os = "macos")]
pub fn window_destroyed(label: &str) {
    guard().window_destroyed(label);
}

#[cfg(target_os = "macos")]
pub use macos::install;

#[cfg(target_os = "macos")]
mod macos {
    use super::{guard, Decision, ACK_TIMEOUT};
    use objc2::ffi::class_addMethod;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{class, msg_send, sel};
    use std::sync::OnceLock;
    use tauri::{AppHandle, Emitter, Manager};

    static APP: OnceLock<AppHandle> = OnceLock::new();

    // NSApplicationTerminateReply
    const TERMINATE_CANCEL: usize = 0;
    const TERMINATE_NOW: usize = 1;

    /// Call from `setup`, on the main thread, once tao has set the delegate.
    pub fn install(app: AppHandle) {
        let _ = APP.set(app);
        let installed = unsafe {
            let ns_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            let delegate: *mut AnyObject = msg_send![ns_app, delegate];
            delegate
                .as_ref()
                .is_some_and(|delegate| add_should_terminate(delegate.class()))
        };
        if !installed {
            log::error!("[quit_guard] could not intercept app quit; recordings are only saved when the window is closed");
        }
    }

    /// Returns false if the class already implements the method.
    pub(super) fn add_should_terminate(class: &AnyClass) -> bool {
        // SAFETY: the function has the signature of
        // `- (NSUInteger)applicationShouldTerminate:(id)sender`, which is
        // what the type encoding describes on 64-bit targets.
        unsafe {
            let imp = std::mem::transmute::<
                extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize,
                Imp,
            >(should_terminate);
            class_addMethod(
                (class as *const AnyClass).cast_mut(),
                sel!(applicationShouldTerminate:),
                imp,
                c"Q@:@".as_ptr(),
            )
            .as_bool()
        }
    }

    extern "C-unwind" fn should_terminate(
        _this: *mut AnyObject,
        _cmd: Sel,
        _sender: *mut AnyObject,
    ) -> usize {
        let Some(app) = APP.get() else {
            return TERMINATE_NOW;
        };
        let Decision::Ask(request) = guard().request() else {
            return TERMINATE_NOW;
        };
        let app = app.clone();
        // Off the main thread: AppKit is waiting for this callback to return.
        std::thread::spawn(move || {
            if let Some(window) = app.get_webview_window("main") {
                // The prompt is drawn in the page, which may be minimized.
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            let _ = app.emit_to("main", "app-quit-requested", ());
            if let Some(request) = request {
                std::thread::sleep(ACK_TIMEOUT);
                if guard().timed_out(request) {
                    log::warn!("[quit_guard] frontend did not respond; quitting anyway");
                    app.exit(0);
                }
            }
        });
        TERMINATE_CANCEL
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quits_immediately_when_nothing_needs_saving() {
        let mut guard = Guard::new();
        assert_eq!(guard.request(), Decision::Quit);
        guard.active = true;
        assert_eq!(guard.request(), Decision::Ask(Some(1)));
        guard.acknowledge();
        guard.active = false;
        assert_eq!(guard.request(), Decision::Quit);
    }

    #[test]
    fn repeated_requests_do_not_extend_an_unanswered_deadline() {
        let mut guard = Guard::new();
        guard.active = true;
        assert_eq!(guard.request(), Decision::Ask(Some(1)));
        assert_eq!(guard.request(), Decision::Ask(None));
        assert!(guard.timed_out(1));
    }

    #[test]
    fn an_acknowledged_request_never_forces_exit_but_the_next_one_can() {
        let mut guard = Guard::new();
        guard.active = true;
        guard.request();
        guard.acknowledge();
        assert!(!guard.timed_out(1));
        // The frontend died after acknowledging the first request.
        assert_eq!(guard.request(), Decision::Ask(Some(2)));
        assert!(!guard.timed_out(1));
        assert!(guard.timed_out(2));
    }

    #[test]
    fn closing_the_main_window_after_a_failed_save_lets_the_next_quit_through() {
        let mut guard = Guard::new();
        guard.active = true;
        guard.window_destroyed("aiTutor-1");
        assert_eq!(guard.request(), Decision::Ask(Some(1)));
        guard.acknowledge();
        guard.window_destroyed("main");
        assert_eq!(guard.request(), Decision::Quit);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn adds_a_callable_should_terminate_once() {
        use objc2::runtime::{AnyObject, ClassBuilder};
        use objc2::{class, msg_send};

        let class = ClassBuilder::new(c"CNAIQuitGuardTestDelegate", class!(NSObject))
            .unwrap()
            .register();
        assert!(macos::add_should_terminate(class));
        assert!(!macos::add_should_terminate(class));
        let reply: usize = unsafe {
            let delegate: *mut AnyObject = msg_send![class, new];
            msg_send![delegate, applicationShouldTerminate: std::ptr::null_mut::<AnyObject>()]
        };
        // No app was registered, so nothing can veto the quit.
        assert_eq!(reply, 1);
    }
}
