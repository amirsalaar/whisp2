//! macOS application lifecycle guard against spurious Quit Apple Events.
//!
//! On macOS 27+, Apple Intelligence (`intelligencecontextd`) queries visible
//! apps via `linkd` (`com.apple.linkd`, `/usr/libexec/linkd`). When `linkd`
//! cannot build a validated `bundleIdentity` (e.g. ad-hoc signed builds with no
//! Team ID), it fails to recognize that an already-running app was externally
//! launched, treats it as a `coldLaunch=YES` background launch, attaches a
//! temporary lease, and — 30 seconds after the lease is released — sends a
//! polite `kAEQuitApplication` (`aevt`/`quit`) Apple Event because an
//! `LSUIElement` menu-bar app has no regular visible windows.
//!
//! Because `tao`'s `NSApplicationDelegate` does not implement
//! `applicationShouldTerminate:`, AppKit defaults to `NSTerminateNow` and the
//! app exits cleanly ~1 minute after Siri / Apple Intelligence runs, looking to
//! the user like a silent crash.
//!
//! This module adds `applicationShouldTerminate:` to the active AppKit delegate
//! class so Quit Apple Events originating from Apple's `linkd` daemon are
//! rejected (`NSTerminateCancel`), while every legitimate exit path (tray Quit,
//! Cmd+Q, macOS Log Out / Restart / Shut Down, AppleScript, Activity Monitor)
//! continues to terminate normally.

use std::ffi::{c_int, c_void};
use std::path::Path;

use objc2::ffi::{class_addMethod, objc_release, objc_retain, object_getClass};
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{class, msg_send, sel};
use objc2_app_kit::NSApplication;
use objc2_foundation::MainThreadMarker;

/// `NSApplicationTerminateReply::NSTerminateCancel`
const NS_TERMINATE_CANCEL: usize = 0;
/// `NSApplicationTerminateReply::NSTerminateNow`
const NS_TERMINATE_NOW: usize = 1;

// Four-character Apple Event constants (Carbon AEDataModel.h / AppleEvents.h).
const K_CORE_EVENT_CLASS: u32 = u32::from_be_bytes(*b"aevt");
const K_AE_QUIT_APPLICATION: u32 = u32::from_be_bytes(*b"quit");
const KEY_SENDER_PID_ATTR: u32 = u32::from_be_bytes(*b"spid");
const K_AE_QUIT_REASON: u32 = u32::from_be_bytes(*b"why?");

// System logout / restart / shutdown quit reasons from `loginwindow`.
const K_AE_LOG_OUT: u32 = u32::from_be_bytes(*b"logo");
const K_AE_REALLY_LOG_OUT: u32 = u32::from_be_bytes(*b"rlgo");
const K_AE_RESTART: u32 = u32::from_be_bytes(*b"rest");
const K_AE_SHUT_DOWN: u32 = u32::from_be_bytes(*b"shut");
const K_AE_SHOW_RESTART_DIALOG: u32 = u32::from_be_bytes(*b"rrst");
const K_AE_SHOW_SHUTDOWN_DIALOG: u32 = u32::from_be_bytes(*b"rsht");

/// `PROC_PIDPATHINFO_MAXSIZE` from `<sys/proc_info.h>` (`4 * MAXPATHLEN`).
const PROC_PIDPATHINFO_MAXSIZE: u32 = 4096;

extern "C" {
    fn proc_pidpath(pid: c_int, buffer: *mut c_void, buffersize: u32) -> c_int;
}

/// Installs `applicationShouldTerminate:` on Tauri/`tao`'s `NSApplicationDelegate`
/// so spurious `aevt`/`quit` events from `/usr/libexec/linkd` are cancelled.
///
/// Must be called on the main thread during Tauri's `setup` hook (after `tao`
/// has created `NSApplication` and attached its delegate, before the event loop
/// begins processing Apple Events).
pub fn install_quit_guard() {
    let Some(mtm) = MainThreadMarker::new() else {
        tracing::error!("install_quit_guard must be called on the main thread");
        return;
    };

    unsafe {
        let app = NSApplication::sharedApplication(mtm);
        let delegate: *mut AnyObject = msg_send![&*app, delegate];
        if delegate.is_null() {
            tracing::warn!("NSApplication has no delegate; skipping quit guard install");
            return;
        }

        let cls = object_getClass(delegate as *const AnyObject) as *mut AnyClass;
        if cls.is_null() {
            tracing::warn!("could not resolve NSApplication delegate class; skipping quit guard");
            return;
        }

        let imp: Imp = std::mem::transmute::<
            unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize,
            Imp,
        >(application_should_terminate);

        // ObjC type encoding for `NSUInteger (*)(id, SEL, id)` on 64-bit macOS.
        let added = class_addMethod(
            cls,
            sel!(applicationShouldTerminate:),
            imp,
            c"Q@:@".as_ptr(),
        );
        if !added.as_bool() {
            tracing::warn!(
                "NSApplication delegate already implements applicationShouldTerminate:; skipping quit guard"
            );
            return;
        }

        // `NSApplication` caches delegate `respondsToSelector:` flags inside
        // `setDelegate:`. Re-assign the same delegate (retaining across the
        // `nil` transition) so AppKit refreshes its cached bitmask and actually
        // invokes our newly added `applicationShouldTerminate:`.
        objc_retain(delegate);
        let _: () = msg_send![&*app, setDelegate: std::ptr::null::<AnyObject>()];
        let _: () = msg_send![&*app, setDelegate: delegate];
        objc_release(delegate);

        tracing::info!("installed macOS Quit AppleEvent guard on NSApplication delegate");
    }
}

unsafe extern "C-unwind" fn application_should_terminate(
    _this: *mut AnyObject,
    _cmd: Sel,
    _sender: *mut AnyObject,
) -> usize {
    // Never unwind across the Objective-C FFI boundary; fail open to allow exit.
    std::panic::catch_unwind(evaluate_termination_request).unwrap_or(NS_TERMINATE_NOW)
}

fn evaluate_termination_request() -> usize {
    unsafe {
        let mgr: *mut AnyObject = msg_send![class!(NSAppleEventManager), sharedAppleEventManager];
        if mgr.is_null() {
            return NS_TERMINATE_NOW;
        }
        let event: *mut AnyObject = msg_send![mgr, currentAppleEvent];
        if event.is_null() {
            return NS_TERMINATE_NOW;
        }

        let event_class: u32 = msg_send![event, eventClass];
        let event_id: u32 = msg_send![event, eventID];
        if event_class != K_CORE_EVENT_CLASS || event_id != K_AE_QUIT_APPLICATION {
            return NS_TERMINATE_NOW;
        }

        let quit_reason = {
            let desc: *mut AnyObject =
                msg_send![event, attributeDescriptorForKeyword: K_AE_QUIT_REASON];
            if desc.is_null() {
                None
            } else {
                let code: u32 = msg_send![desc, enumCodeValue];
                Some(code)
            }
        };

        let sender_pid = {
            let desc: *mut AnyObject =
                msg_send![event, attributeDescriptorForKeyword: KEY_SENDER_PID_ATTR];
            if desc.is_null() {
                None
            } else {
                let pid: i32 = msg_send![desc, int32Value];
                (pid > 0).then_some(pid)
            }
        };

        let sender_path = sender_pid.and_then(process_path_for_pid);

        if should_cancel_quit_apple_event(quit_reason, sender_path.as_deref()) {
            tracing::warn!(
                "ignoring spurious Quit AppleEvent from {} (pid={:?}) — macOS AppIntents idle reaper workaround",
                sender_path.as_deref().unwrap_or("<unknown>"),
                sender_pid,
            );
            return NS_TERMINATE_CANCEL;
        }

        tracing::info!(
            "allowing Quit AppleEvent from {} (pid={:?}, reason={:?})",
            sender_path.as_deref().unwrap_or("<unknown>"),
            sender_pid,
            quit_reason,
        );
        NS_TERMINATE_NOW
    }
}

/// Resolves the executable path for a running PID via macOS `proc_pidpath`.
fn process_path_for_pid(pid: i32) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    let mut buf = vec![0u8; PROC_PIDPATHINFO_MAXSIZE as usize];
    let len = unsafe {
        proc_pidpath(
            pid as c_int,
            buf.as_mut_ptr() as *mut c_void,
            PROC_PIDPATHINFO_MAXSIZE,
        )
    };
    if len <= 0 {
        return None;
    }
    let len = (len as usize).min(buf.len());
    Some(String::from_utf8_lossy(&buf[..len]).into_owned())
}

/// Returns `true` if `reason` is a macOS session logout / restart / shutdown
/// `kAEQuitReason` code. System shutdowns must never be blocked.
fn is_system_shutdown_reason(reason: u32) -> bool {
    matches!(
        reason,
        K_AE_LOG_OUT
            | K_AE_REALLY_LOG_OUT
            | K_AE_RESTART
            | K_AE_SHUT_DOWN
            | K_AE_SHOW_RESTART_DIALOG
            | K_AE_SHOW_SHUTDOWN_DIALOG
    )
}

/// Returns `true` when an incoming `kAEQuitApplication` Apple Event should be
/// cancelled instead of terminating Whisp2.
///
/// Only cancels events sent by Apple's `linkd` daemon without a system shutdown
/// reason. Fails open (`false`) whenever the sender cannot be identified.
fn should_cancel_quit_apple_event(quit_reason: Option<u32>, sender_path: Option<&str>) -> bool {
    if quit_reason.is_some_and(is_system_shutdown_reason) {
        return false;
    }
    should_ignore_quit_from_sender(sender_path)
}

/// Identifies Apple's AppIntents lifecycle daemon (`linkd`) by executable path.
fn should_ignore_quit_from_sender(sender_path: Option<&str>) -> bool {
    let Some(path) = sender_path else {
        return false;
    };
    let is_linkd_name = Path::new(path).file_name().and_then(|n| n.to_str()) == Some("linkd");
    let is_apple_system_path = path.starts_with("/usr/libexec/") || path.starts_with("/System/");
    is_linkd_name && is_apple_system_path
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancels_spurious_quit_from_system_linkd() {
        assert!(should_cancel_quit_apple_event(
            None,
            Some("/usr/libexec/linkd"),
        ));
        assert!(should_cancel_quit_apple_event(
            None,
            Some("/System/Library/PrivateFrameworks/LinkServices.framework/Support/linkd"),
        ));
    }

    #[test]
    fn allows_legitimate_quit_senders() {
        assert!(!should_cancel_quit_apple_event(
            None,
            Some("/usr/bin/osascript"),
        ));
        assert!(!should_cancel_quit_apple_event(
            None,
            Some("/System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow"),
        ));
        assert!(!should_cancel_quit_apple_event(
            None,
            Some("/System/Applications/Utilities/Activity Monitor.app/Contents/MacOS/Activity Monitor"),
        ));
        // A user binary coincidentally named `linkd` outside system dirs is not ignored.
        assert!(!should_cancel_quit_apple_event(
            None,
            Some("/Users/someone/bin/linkd"),
        ));
        // Unknown sender fails open so legitimate quits are never blocked.
        assert!(!should_cancel_quit_apple_event(None, None));
    }

    #[test]
    fn never_blocks_system_logout_restart_or_shutdown() {
        for reason in [
            K_AE_LOG_OUT,
            K_AE_REALLY_LOG_OUT,
            K_AE_RESTART,
            K_AE_SHUT_DOWN,
            K_AE_SHOW_RESTART_DIALOG,
            K_AE_SHOW_SHUTDOWN_DIALOG,
        ] {
            assert!(is_system_shutdown_reason(reason));
            assert!(
                !should_cancel_quit_apple_event(Some(reason), Some("/usr/libexec/linkd")),
                "shutdown reason {reason:#x} must always be allowed",
            );
        }
    }

    #[test]
    fn resolves_current_process_path() {
        let pid = std::process::id() as i32;
        let path = process_path_for_pid(pid).expect("proc_pidpath should resolve current process");
        assert!(!path.is_empty());
        assert!(path.starts_with('/'));
        assert!(process_path_for_pid(0).is_none());
        assert!(process_path_for_pid(-1).is_none());
    }
}
