//! The question as an `NSAlert`. See `site_prompt.rs` for why.
//!
//! In a file of its own so that `tests/site_prompt.rs` can build it on the
//! main thread, which unit tests do not run on.

use std::cell::Cell;
use std::ffi::CString;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{class, msg_send, sel};

#[link(name = "AppKit", kind = "framework")]
extern "C" {}

/// `NSAlertSecondButtonReturn`
const SECOND_BUTTON: isize = 1001;

pub struct Question {
    pub alert: Retained<AnyObject>,
    pub deny: Retained<AnyObject>,
    pub allow: Retained<AnyObject>,
}

fn ns_string(text: &str) -> Retained<AnyObject> {
    let text = CString::new(text.replace('\0', "")).unwrap_or_default();
    // SAFETY: a valid, NUL-terminated UTF-8 string.
    unsafe { msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()] }
}

impl Question {
    /// # Safety
    /// Main thread only.
    pub unsafe fn new(title: &str, message: &str) -> Self {
        let alert: Retained<AnyObject> = msg_send![class!(NSAlert), new];
        let _: () = msg_send![&alert, setMessageText: &*ns_string(title)];
        let _: () = msg_send![&alert, setInformativeText: &*ns_string(message)];
        // The first button is the default one: Return presses it.
        let deny: Retained<AnyObject> = msg_send![&alert, addButtonWithTitle: &*ns_string("不要")];
        let allow: Retained<AnyObject> = msg_send![&alert, addButtonWithTitle: &*ns_string("允許")];
        let _: () = msg_send![&allow, setKeyEquivalent: &*ns_string("")];

        // A button has one key equivalent, and AppKit adds Esc only to one
        // titled "Cancel". An empty button of no size takes Esc and presses
        // 不要.
        let escape: Retained<AnyObject> = msg_send![class!(NSButton), new];
        let _: () = msg_send![&escape, setTitle: &*ns_string("")];
        let _: () = msg_send![&escape, setBordered: false];
        let _: () = msg_send![&escape, setTransparent: true];
        let _: () = msg_send![&escape, setRefusesFirstResponder: true];
        let _: () = msg_send![&escape, setAccessibilityElement: false];
        let _: () = msg_send![&escape, setKeyEquivalent: &*ns_string("\u{1b}")];
        let _: () = msg_send![&escape, setTarget: &*deny];
        let _: () = msg_send![&escape, setAction: sel!(performClick:)];
        let holder: Retained<AnyObject> = msg_send![class!(NSView), new];
        let _: () = msg_send![&holder, addSubview: &*escape];
        let _: () = msg_send![&alert, setAccessoryView: &*holder];

        // With keyboard navigation turned on, Space presses the focused
        // button, and AppKit would start on 允許. The focus can only be set
        // once the alert has been laid out.
        let _: () = msg_send![&alert, layout];
        let window: Retained<AnyObject> = msg_send![&alert, window];
        let _: () = msg_send![&window, setInitialFirstResponder: &*deny];

        Self { alert, deny, allow }
    }

    /// Show it on `window` and report the answer.
    ///
    /// # Safety
    /// Main thread only, and `window` must be a live `NSWindow`.
    pub unsafe fn show(self, window: *mut AnyObject, answer: tokio::sync::oneshot::Sender<bool>) {
        let answer = Cell::new(Some(answer));
        let alert = self.alert.clone();
        let done = RcBlock::new(move |response: isize| {
            let _keep_alive = &alert;
            if let Some(answer) = answer.take() {
                let _ = answer.send(response == SECOND_BUTTON);
            }
        });
        let _: () = msg_send![
            &self.alert,
            beginSheetModalForWindow: window,
            completionHandler: &*done
        ];
    }
}
