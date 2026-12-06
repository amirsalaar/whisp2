//! Smart Paste: types text into the frontmost app by posting CGEvent Unicode
//! keyboard events. Does NOT use the clipboard.
//!
//! Must be called from the main thread (CGEventPost to kCGHIDEventTap requires it).
//! Call via `tauri::AppHandle::run_on_main_thread`.

use core_graphics::event::{CGEvent, CGEventTapLocation};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};

// 20 UTF-16 units per chunk — matches whisp's Swift implementation.
const CHUNK_SIZE: usize = 20;

// Terminal emulators need a longer delay between chunks to avoid dropped characters
// and strict newline/control-character sanitization so dictated text cannot execute
// shell commands or inject terminal escape sequences.
const TERMINAL_BUNDLE_PREFIXES: &[&str] = &[
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "net.kovidgoyal.kitty",
    "io.alacritty",
    "com.github.wez.wezterm",
    "co.zeit.hyper",
    "dev.warp.Warp",
    "com.mitchellh.ghostty",
];

fn is_terminal_app(bundle_id: Option<&str>) -> bool {
    match bundle_id {
        Some(id) => TERMINAL_BUNDLE_PREFIXES.iter().any(|p| id.starts_with(p)),
        None => false,
    }
}

fn chunk_delay_ms(source_app: Option<&str>) -> u64 {
    if is_terminal_app(source_app) {
        5
    } else {
        2
    }
}

/// Returns true when macOS Secure Event Input is active (e.g., password field,
/// Touch ID / sudo prompt, or hardened terminal secure keyboard entry).
fn is_secure_event_input_enabled() -> bool {
    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        fn IsSecureEventInputEnabled() -> u8;
    }
    unsafe { IsSecureEventInputEnabled() != 0 }
}

/// Strips dangerous control characters (ESC, C0/C1 controls) before HID typing.
/// When targeting a terminal emulator (or unknown target app), also flattens
/// `\r`, `\n`, and `\t` to spaces so transcripts cannot submit shell commands.
pub fn sanitize_for_injection(text: &str, flatten_newlines: bool) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\r' => {
                // Consume CRLF as a single break.
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                if flatten_newlines {
                    out.push(' ');
                } else {
                    out.push('\n');
                }
            }
            '\n' | '\t' => {
                if flatten_newlines {
                    out.push(' ');
                } else {
                    out.push(c);
                }
            }
            // Strip ESC and all other ASCII / Unicode control characters.
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

fn focus_still_matches(expected_source_app: Option<&str>, current_frontmost: Option<&str>) -> bool {
    match expected_source_app {
        Some(expected) => current_frontmost == Some(expected),
        None => true,
    }
}

/// Injects `text` into the currently focused app via CGEvent Unicode posting.
/// `source_app` is the bundle ID of the target app captured at hotkey press.
/// Blocking; intended to be run on the main thread via `run_on_main_thread`.
pub fn type_text(text: &str, source_app: Option<&str>) -> anyhow::Result<()> {
    if text.is_empty() {
        return Ok(());
    }

    if is_secure_event_input_enabled() {
        tracing::warn!("skipping text injection: macOS Secure Event Input is active");
        return Ok(());
    }

    let current_app = crate::app_context::frontmost_bundle_id();
    if !focus_still_matches(source_app, current_app.as_deref()) {
        tracing::warn!(
            "skipping text injection due to focus change (expected {:?}, frontmost {:?})",
            source_app,
            current_app
        );
        return Ok(());
    }

    let effective_app = current_app.as_deref().or(source_app);
    // Flatten newlines in terminals and whenever the frontmost app cannot be identified.
    let flatten_newlines = effective_app.is_none() || is_terminal_app(effective_app);
    let sanitized = sanitize_for_injection(text, flatten_newlines);
    if sanitized.is_empty() {
        return Ok(());
    }

    let delay_ms = chunk_delay_ms(effective_app);

    let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState)
        .map_err(|_| anyhow::anyhow!("CGEventSource creation failed"))?;

    let utf16: Vec<u16> = sanitized.encode_utf16().collect();

    for chunk in utf16.chunks(CHUNK_SIZE) {
        if is_secure_event_input_enabled() {
            tracing::warn!("aborting remaining text injection: Secure Event Input became active");
            return Ok(());
        }
        if let Some(expected) = source_app {
            let live_app = crate::app_context::frontmost_bundle_id();
            if live_app.as_deref() != Some(expected) {
                tracing::warn!(
                    "aborting remaining text injection: focus drifted from '{}' to {:?}",
                    expected,
                    live_app
                );
                return Ok(());
            }
        }

        let key_down = CGEvent::new_keyboard_event(source.clone(), 0u16, true)
            .map_err(|_| anyhow::anyhow!("CGEvent keydown creation failed"))?;

        key_down.set_string_from_utf16_unchecked(chunk);
        key_down.post(CGEventTapLocation::HID);

        let key_up = CGEvent::new_keyboard_event(source.clone(), 0u16, false)
            .map_err(|_| anyhow::anyhow!("CGEvent keyup creation failed"))?;
        key_up.post(CGEventTapLocation::HID);

        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_sanitization_flattens_newlines_and_strips_escape_sequences() {
        assert_eq!(
            sanitize_for_injection("echo hi\r\nrm -rf /\x1b[2J\x07", true),
            "echo hi rm -rf /[2J"
        );
        assert_eq!(sanitize_for_injection("a\nb\tc", true), "a b c");
    }

    #[test]
    fn non_terminal_sanitization_preserves_newlines_but_strips_esc_and_controls() {
        assert_eq!(
            sanitize_for_injection("line1\r\nline2\t\x1b[31m\x00", false),
            "line1\nline2\t[31m"
        );
    }

    #[test]
    fn focus_check_rejects_drifted_frontmost_app() {
        assert!(focus_still_matches(
            Some("com.apple.Notes"),
            Some("com.apple.Notes")
        ));
        assert!(!focus_still_matches(
            Some("com.apple.Notes"),
            Some("com.apple.Terminal")
        ));
        assert!(!focus_still_matches(Some("com.apple.Notes"), None));
        assert!(focus_still_matches(None, Some("com.apple.Notes")));
    }

    #[test]
    fn detects_terminal_bundle_ids() {
        assert!(is_terminal_app(Some("com.apple.Terminal")));
        assert!(is_terminal_app(Some("com.googlecode.iterm2")));
        assert!(is_terminal_app(Some("com.mitchellh.ghostty")));
        assert!(!is_terminal_app(Some("com.apple.Notes")));
    }
}
