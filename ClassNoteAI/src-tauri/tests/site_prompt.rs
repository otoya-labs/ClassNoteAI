//! Which keys answer the "allow this site?" question, checked on the real
//! `NSAlert` without ever showing it. Needs the main thread, so this test has
//! its own `main` (`harness = false` in Cargo.toml).

#[cfg(target_os = "macos")]
#[path = "../src/site_prompt_macos.rs"]
mod site_prompt_macos;

#[cfg(target_os = "macos")]
fn main() {
    use objc2::encode::{Encode, Encoding};
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send, sel};
    use std::ffi::CString;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Point(f64, f64);
    unsafe impl Encode for Point {
        const ENCODING: Encoding = Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
    }

    unsafe fn string(text: &str) -> Retained<AnyObject> {
        let text = CString::new(text).unwrap();
        msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()]
    }

    /// Press `key` and return how often (不要, 允許) were pressed by it.
    unsafe fn press(key: &str, code: u16) -> (usize, usize) {
        let question = site_prompt_macos::Question::new("title", "message");
        let _: () = msg_send![&question.alert, layout];
        // Record presses instead of ending an alert that is not running.
        let record = |button: &AnyObject| -> Retained<AnyObject> {
            let log: Retained<AnyObject> = msg_send![class!(NSMutableArray), new];
            let _: () = msg_send![button, setTarget: &*log];
            let _: () = msg_send![button, setAction: sel!(addObject:)];
            log
        };
        let (deny, allow) = (record(&question.deny), record(&question.allow));
        let window: Retained<AnyObject> = msg_send![&question.alert, window];
        let number: isize = msg_send![&window, windowNumber];
        let event: Retained<AnyObject> = msg_send![
            class!(NSEvent),
            keyEventWithType: 10usize, // NSEventTypeKeyDown
            location: Point(0.0, 0.0),
            modifierFlags: 0usize,
            timestamp: 0.0f64,
            windowNumber: number,
            context: std::ptr::null_mut::<AnyObject>(),
            characters: &*string(key),
            charactersIgnoringModifiers: &*string(key),
            isARepeat: false,
            keyCode: code
        ];
        let _: bool = msg_send![&window, performKeyEquivalent: &*event];
        let visible: bool = msg_send![&window, isVisible];
        assert!(!visible, "the test must not show a window");
        (msg_send![&deny, count], msg_send![&allow, count])
    }

    unsafe {
        let _: Retained<AnyObject> = msg_send![class!(NSApplication), sharedApplication];
        assert_eq!(press("\r", 36), (1, 0), "Return must answer no");
        assert_eq!(press("\u{3}", 76), (1, 0), "Enter on the keypad must answer no");
        assert_eq!(press("\u{1b}", 53), (1, 0), "Esc must answer no");
        assert_eq!(press("a", 0), (0, 0), "other keys must not answer");

        // Space presses the focused button when keyboard navigation is on.
        let question = site_prompt_macos::Question::new("title", "message");
        let window: Retained<AnyObject> = msg_send![&question.alert, window];
        for _ in 0..2 {
            let focused: *const AnyObject = msg_send![&window, initialFirstResponder];
            assert_eq!(focused, Retained::as_ptr(&question.deny), "focus must start on no");
            // AppKit may lay the alert out again when it is shown.
            let _: () = msg_send![&question.alert, layout];
        }
    }
    println!("site prompt: Return, Enter and Esc answer no, and focus starts there");
}

#[cfg(not(target_os = "macos"))]
fn main() {}
