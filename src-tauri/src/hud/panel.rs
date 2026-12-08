//! Edge-docked Orb HUD — magnetic to left/right sidewalls and all four corners.
//!
//! States drive the WebviewWindow content via Tauri events (`hud_state` and
//! `hud_dock`). AppKit panel flags are applied post-creation via raw `msg_send!`.

use std::sync::Mutex;

use objc2::msg_send;
use objc2::runtime::AnyObject;
use objc2_app_kit::{NSEvent, NSPopUpMenuWindowLevel, NSScreen, NSWindowCollectionBehavior};
use objc2_foundation::{MainThreadMarker, NSPoint};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tokio::sync::mpsc;

use crate::hotkey::mode::RecordingState;
use crate::hud::position::{
    appkit_bottom_from_tauri_top, is_within_padding, nearest_frame, orb_rect,
    resolve_snap_placement, snap_to_edge_or_corner, DockCorner, DockSide, SnapPlacement,
    VisibleFrame,
};
use crate::AppState;

/// What the Orb HUD is showing. A projection of `RecordingState` — the FSM in
/// `hotkey_task` owns the truth, this is only how it looks.
///
/// The string forms are the wire format for the `hud_state` event and must stay in
/// lockstep with the `HudState` union in `src-ui/src/hud.ts`; `as_str` is tested so
/// a renamed variant can't silently stop rendering.
#[derive(Debug, Clone, PartialEq)]
pub enum HudState {
    CollapsedIdle,
    ExpandedIdle,
    RecordingControls,
    Processing,
    /// A failure the user needs to read, e.g. a dead or missing mic. The message
    /// rides along in the event payload; the FSM clears it back to idle after a few
    /// seconds. Without this the message only ever appears in a tray tooltip.
    Error,
    Hidden,
}

impl HudState {
    fn as_str(&self) -> &'static str {
        match self {
            Self::CollapsedIdle => "collapsed-idle",
            Self::ExpandedIdle => "expanded-idle",
            Self::RecordingControls => "recording-controls",
            Self::Processing => "processing",
            Self::Error => "error",
            Self::Hidden => "hidden",
        }
    }

    /// Whether the HUD window should accept clicks in this state.
    ///
    /// The window is a fixed [`HUD_SIZE`] rect while the Orb inside it is much
    /// smaller, and macOS hit-tests the whole window regardless of CSS
    /// transparency. `CollapsedIdle` — by far the most common resting state —
    /// therefore stays pass-through, and hovering expands it via the cursor
    /// proximity poll instead of a click. `ExpandedIdle` and `RecordingControls`
    /// opt in because they have something to drag or press.
    fn needs_mouse_events(&self) -> bool {
        matches!(self, Self::ExpandedIdle | Self::RecordingControls)
    }
}

/// Logical size of the HUD window. Fits the 42pt Orb + 76pt radial voice halo +
/// inward satellite pill with drop-shadow headroom on either sidewall.
pub const HUD_SIZE: (f64, f64) = (260.0, 84.0);

/// Wire payload for `hud_dock` events and `hud_current_dock` boot queries.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct HudDockInfo {
    pub side: DockSide,
    pub corner: Option<DockCorner>,
}

impl Default for HudDockInfo {
    fn default() -> Self {
        Self {
            side: DockSide::Right,
            corner: None,
        }
    }
}

/// Active dock placement so `cursor_is_over_pill` hit-tests the correct edge of
/// the window and newly booted HUD webviews adopt the right inward direction.
static CURRENT_DOCK: Mutex<HudDockInfo> = Mutex::new(HudDockInfo {
    side: DockSide::Right,
    corner: None,
});

/// Monotonic generation counter cancelling any in-flight spring snap animation
/// when a new drag or snap begins.
static SNAP_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

pub fn current_dock() -> HudDockInfo {
    CURRENT_DOCK.lock().map(|g| *g).unwrap_or_default()
}

fn set_current_dock(app: &AppHandle, dock: HudDockInfo) {
    if let Ok(mut guard) = CURRENT_DOCK.lock() {
        *guard = dock;
    }
    let _ = app.emit_to(tauri::EventTarget::webview_window("hud"), "hud_dock", dock);
}

/// Creates the Orb HUD window at `saved_position` (snapped onto a live sidewall or
/// corner, or right-wall default when `None`).
///
/// Must be called on the main thread — window creation and `NSScreen` both require
/// it. Callers off the main thread should use [`create_async`].
pub fn create(app: &AppHandle, saved_position: Option<(f64, f64)>) {
    if app.get_webview_window("hud").is_some() {
        return;
    }
    let mtm = unsafe { MainThreadMarker::new_unchecked() };
    let placement = resolve_screen_placement(saved_position, mtm);
    if let Ok(mut guard) = CURRENT_DOCK.lock() {
        *guard = HudDockInfo {
            side: placement.side,
            corner: placement.corner,
        };
    }

    let window = WebviewWindowBuilder::new(app, "hud", WebviewUrl::App("hud.html".into()))
        .title("Whisp HUD")
        .inner_size(HUD_SIZE.0, HUD_SIZE.1)
        .position(placement.x, placement.y)
        .decorations(false)
        .transparent(true)
        .resizable(false)
        .always_on_top(true)
        .shadow(false)
        .skip_taskbar(true)
        .focused(false)
        // Keep hidden until `apply_panel_flags` configures Spaces/FullScreenAuxiliary
        // and calls `orderFrontRegardless`, so macOS never initially binds the window
        // to only the launching desktop Space.
        .visible(false)
        .build();

    let window = match window {
        Ok(w) => w,
        Err(e) => {
            tracing::error!(
                "HUD window creation failed (app will run without HUD): {}",
                e
            );
            return;
        }
    };

    apply_panel_flags(&window);
    if let Err(e) = window.set_ignore_cursor_events(true) {
        tracing::warn!(
            "HUD could not be made click-through ({}); it may block clicks to the app behind it",
            e
        );
    }
}

/// [`create`], hopped onto the main thread.
pub fn create_async(app: &AppHandle, saved_position: Option<(f64, f64)>) {
    let handle = app.clone();
    if let Err(e) = app.run_on_main_thread(move || create(&handle, saved_position)) {
        tracing::error!("could not create the HUD window: {}", e);
    }
}

/// Tears the HUD window down when toggled off in Settings.
pub fn destroy(app: &AppHandle) {
    SNAP_GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    if let Some(window) = app.get_webview_window("hud") {
        if let Err(e) = window.close() {
            tracing::warn!("closing the HUD window failed: {}", e);
        }
    }
}

/// The height Tauri/tao flips window coordinates against, in points (always the
/// primary display's height).
fn tauri_flip_height() -> f64 {
    core_graphics::display::CGDisplay::main().pixels_high() as f64
}

/// Enumerates all connected displays' `visibleFrame`s in AppKit coordinates.
fn all_visible_frames(mtm: MainThreadMarker) -> Vec<VisibleFrame> {
    let screens = NSScreen::screens(mtm);
    let mut out = Vec::with_capacity(screens.len());
    for s in screens.iter() {
        let v = s.visibleFrame();
        out.push(VisibleFrame {
            x: v.origin.x,
            y: v.origin.y,
            width: v.size.width,
            height: v.size.height,
        });
    }
    if out.is_empty() {
        if let Some(main) = NSScreen::mainScreen(mtm) {
            let v = main.visibleFrame();
            out.push(VisibleFrame {
                x: v.origin.x,
                y: v.origin.y,
                width: v.size.width,
                height: v.size.height,
            });
        } else {
            out.push(VisibleFrame {
                x: 0.0,
                y: 0.0,
                width: 1440.0,
                height: 900.0,
            });
        }
    }
    out
}

/// Returns the `VisibleFrame` of the display currently under the cursor,
/// falling back to `NSScreen::mainScreen`.
fn active_screen_frame(mtm: MainThreadMarker) -> Option<VisibleFrame> {
    let cursor = NSEvent::mouseLocation();
    let screens = NSScreen::screens(mtm);
    let screen = screens
        .iter()
        .find(|s| {
            let f = s.frame();
            cursor.x >= f.origin.x
                && cursor.x < f.origin.x + f.size.width
                && cursor.y >= f.origin.y
                && cursor.y < f.origin.y + f.size.height
        })
        .or_else(|| NSScreen::mainScreen(mtm));
    screen.map(|s| {
        let v = s.visibleFrame();
        VisibleFrame {
            x: v.origin.x,
            y: v.origin.y,
            width: v.size.width,
            height: v.size.height,
        }
    })
}

fn resolve_screen_placement(saved: Option<(f64, f64)>, mtm: MainThreadMarker) -> SnapPlacement {
    let screen_height = tauri_flip_height();
    let frames = all_visible_frames(mtm);
    let target_frame = match saved {
        Some(pos) => nearest_frame(&frames, pos, screen_height, HUD_SIZE).unwrap_or(frames[0]),
        None => active_screen_frame(mtm).unwrap_or(frames[0]),
    };
    resolve_snap_placement(saved, target_frame, screen_height, HUD_SIZE)
}

/// Snaps the live HUD window from its dropped position to the nearest sidewall or
/// corner (factoring in release velocity `(vx, vy)` in logical pt/s), animates the
/// window there with a damped spring, updates `CURRENT_DOCK`, and returns the final
/// snapped logical `(x, y)` + `HudDockInfo` for config persistence.
pub async fn snap_window_after_drag(
    app: AppHandle,
    velocity: (f64, f64),
    reduce_motion: bool,
) -> Result<((f64, f64), HudDockInfo), String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let app_for_hop = app.clone();
    app.run_on_main_thread(move || {
        let res = (|| -> Result<((f64, f64), SnapPlacement), String> {
            let window = app_for_hop
                .get_webview_window("hud")
                .ok_or_else(|| "HUD window is gone".to_string())?;
            let pos = window.outer_position().map_err(|e| e.to_string())?;
            let scale = window.scale_factor().map_err(|e| e.to_string())?;
            let start = (pos.x as f64 / scale, pos.y as f64 / scale);

            let mtm = unsafe { MainThreadMarker::new_unchecked() };
            let screen_height = tauri_flip_height();
            let frames = all_visible_frames(mtm);
            let frame = nearest_frame(&frames, start, screen_height, HUD_SIZE)
                .ok_or_else(|| "no screen frames".to_string())?;

            let snap = snap_to_edge_or_corner(start, velocity, frame, screen_height, HUD_SIZE);
            Ok((start, snap))
        })();
        let _ = tx.send(res);
    })
    .map_err(|e| e.to_string())?;

    let (start, snap) = rx.await.map_err(|e| e.to_string())??;
    let dock = HudDockInfo {
        side: snap.side,
        corner: snap.corner,
    };
    set_current_dock(&app, dock);

    let gen = SNAP_GENERATION
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        .wrapping_add(1);

    let app_anim = app.clone();
    tokio::spawn(async move {
        animate_window_spring(
            app_anim,
            gen,
            start,
            (snap.x, snap.y),
            velocity,
            reduce_motion,
        )
        .await;
    });

    Ok(((snap.x, snap.y), dock))
}

/// Cancels any in-flight spring snap animation (called as soon as a new pointer
/// drag starts so the window tracks the finger 1:1 without fighting the spring).
pub fn cancel_snap_spring() {
    SNAP_GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
}

async fn animate_window_spring(
    app: AppHandle,
    gen: u64,
    start: (f64, f64),
    target: (f64, f64),
    seed_velocity: (f64, f64),
    reduce_motion: bool,
) {
    let set_pos = |x: f64, y: f64| {
        if let Some(window) = app.get_webview_window("hud") {
            let _ =
                window.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)));
        }
    };

    if reduce_motion || ((start.0 - target.0).hypot(start.1 - target.1) < 0.5) {
        set_pos(target.0, target.1);
        return;
    }

    let mut x = start.0;
    let mut y = start.1;
    let mut vx = seed_velocity.0.clamp(-2600.0, 2600.0);
    let mut vy = seed_velocity.1.clamp(-2600.0, 2600.0);

    // Critically/slightly under-damped spring (stiffness 360, damping 30) — crisp
    // magnetic pull into the wall/corner in ~180ms without rubbery oscillation.
    let stiffness = 360.0_f64;
    let damping = 30.0_f64;
    let dt = 1.0_f64 / 120.0_f64;
    let mut ticker = tokio::time::interval(std::time::Duration::from_micros(8_333));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    for _ in 0..60 {
        ticker.tick().await;
        if SNAP_GENERATION.load(std::sync::atomic::Ordering::Relaxed) != gen {
            return;
        }
        let ax = -stiffness * (x - target.0) - damping * vx;
        let ay = -stiffness * (y - target.1) - damping * vy;
        vx += ax * dt;
        vy += ay * dt;
        x += vx * dt;
        y += vy * dt;

        if (x - target.0).hypot(y - target.1) < 0.4 && vx.hypot(vy) < 10.0 {
            break;
        }
        set_pos(x, y);
    }

    if SNAP_GENERATION.load(std::sync::atomic::Ordering::Relaxed) == gen {
        set_pos(target.0, target.1);
    }
}

const PROXIMITY_POLL: std::time::Duration = std::time::Duration::from_millis(90);

/// Polls `NSEvent::mouseLocation` and reports transitions in whether the cursor
/// rests over the active Orb HUD.
pub fn spawn_proximity_poll(app: AppHandle, proximity_tx: mpsc::Sender<bool>) {
    tokio::spawn(async move {
        let mut last = false;
        let mut ticker = tokio::time::interval(PROXIMITY_POLL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;

            let near = if app.get_webview_window("hud").is_none() {
                false
            } else {
                let (near_tx, near_rx) = tokio::sync::oneshot::channel();
                let app_for_hop = app.clone();
                let was_expanded = last;
                if app
                    .run_on_main_thread(move || {
                        let loc = NSEvent::mouseLocation();
                        let _ = near_tx.send(cursor_is_over_orb(&app_for_hop, loc, was_expanded));
                    })
                    .is_err()
                {
                    break;
                }
                let Ok(near) = near_rx.await else { continue };
                near
            };

            if near != last {
                last = near;
                if proximity_tx.send(near).await.is_err() {
                    break;
                }
            }
        }
    });
}

/// Logical hit-box sizes of the half-tucked collapsed Orb (28×44 visible at the
/// screen bezel) and the expanded Orb + satellite pill (188×50), mirroring `hud.css`.
const COLLAPSED_ORB: (f64, f64) = (28.0, 44.0);
const EXPANDED_ORB: (f64, f64) = (188.0, 50.0);
const HOVER_SLACK: f64 = 8.0;

fn cursor_is_over_orb(app: &AppHandle, cursor: NSPoint, expanded: bool) -> bool {
    let Some(window) = app.get_webview_window("hud") else {
        return false;
    };
    let Ok(pos) = window.outer_position() else {
        return false;
    };
    let Ok(size) = window.outer_size() else {
        return false;
    };
    let Ok(scale) = window.scale_factor() else {
        return false;
    };

    let screen_height = tauri_flip_height();
    let left = pos.x as f64 / scale;
    let top = pos.y as f64 / scale;
    let width = size.width as f64 / scale;
    let height = size.height as f64 / scale;

    let side = current_dock().side;
    let bottom_appkit = appkit_bottom_from_tauri_top(top, height, screen_height);
    let target = orb_rect(
        (left, bottom_appkit, width, height),
        side,
        if expanded {
            EXPANDED_ORB
        } else {
            COLLAPSED_ORB
        },
    );
    is_within_padding((cursor.x, cursor.y), target, HOVER_SLACK)
}

/// AppKit collection behavior keeping the Orb HUD visible across all desktop
/// Spaces and floating above native full-screen app Spaces.
///
/// Uses typed `NSWindowCollectionBehavior` bitflags (`FullScreenAuxiliary` is
/// `1 << 8 = 256`; a prior raw `128` accidentally set `FullScreenPrimary`,
/// causing macOS to hide the HUD on every full-screen Space).
fn hud_collection_behavior() -> NSWindowCollectionBehavior {
    NSWindowCollectionBehavior::CanJoinAllSpaces
        | NSWindowCollectionBehavior::FullScreenAuxiliary
        | NSWindowCollectionBehavior::Stationary
        | NSWindowCollectionBehavior::IgnoresCycle
}

fn apply_panel_flags(window: &tauri::WebviewWindow) {
    let Ok(handle) = window.window_handle() else {
        return;
    };
    let RawWindowHandle::AppKit(appkit_handle) = handle.as_raw() else {
        return;
    };

    unsafe {
        let ns_view = appkit_handle.ns_view.as_ptr() as *mut AnyObject;
        let ns_window: *mut AnyObject = msg_send![ns_view, window];
        if ns_window.is_null() {
            return;
        }

        // Float above full-screen apps and auto-hiding menu bars (NSPopUpMenuWindowLevel = 101).
        let level: isize = NSPopUpMenuWindowLevel;
        let _: () = msg_send![ns_window, setLevel: level];

        let behavior: usize = hud_collection_behavior().bits();
        let _: () = msg_send![ns_window, setCollectionBehavior: behavior];

        let _: () = msg_send![ns_window, setHidesOnDeactivate: false];
        let _: () = msg_send![ns_window, setCanHide: false];
        let _: () = msg_send![ns_window, setOpaque: false];
        let _: () = msg_send![ns_window, setHasShadow: false];

        // Order onto the active Space (including full-screen Spaces) without
        // activating Whisp or stealing focus from the user's app.
        let _: () = msg_send![ns_window, orderFrontRegardless];
    }
}

/// Ensures the Orb HUD stays frontmost on the active Space (including native
/// full-screen Spaces) and follows the active display when the user hasn't
/// pinned a custom `hud_position`.
fn ensure_visible_on_active_space(app: &AppHandle, follow_active_screen: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window("hud") else {
            return;
        };
        if follow_active_screen {
            let has_saved_pos = handle
                .try_state::<AppState>()
                .and_then(|s| s.config.read().ok().map(|c| c.hud_position.is_some()))
                .unwrap_or(false);
            if !has_saved_pos {
                let mtm = unsafe { MainThreadMarker::new_unchecked() };
                let placement = resolve_screen_placement(None, mtm);
                let _ = window.set_position(tauri::Position::Logical(
                    tauri::LogicalPosition::new(placement.x, placement.y),
                ));
                let next_dock = HudDockInfo {
                    side: placement.side,
                    corner: placement.corner,
                };
                if current_dock() != next_dock {
                    set_current_dock(&handle, next_dock);
                }
            }
        }
        apply_panel_flags(&window);
    });
}

static LAST_PAYLOAD: Mutex<Option<String>> = Mutex::new(None);

pub fn current_payload() -> Option<String> {
    LAST_PAYLOAD.lock().ok()?.clone()
}

pub fn update(app: &AppHandle, state: HudState) {
    update_with_label(app, state, None);
}

pub fn update_with_label(app: &AppHandle, state: HudState, label: Option<&str>) {
    let payload = hud_state_payload(&state, label);
    if let Ok(mut last) = LAST_PAYLOAD.lock() {
        *last = Some(payload.clone());
    }
    if let Err(e) = app.emit_to(
        tauri::EventTarget::webview_window("hud"),
        "hud_state",
        payload,
    ) {
        tracing::warn!(
            "HUD state emit failed ({}); the island may be showing a stale state",
            e
        );
    }
    if let Some(window) = app.get_webview_window("hud") {
        if let Err(e) = window.set_ignore_cursor_events(!state.needs_mouse_events()) {
            tracing::warn!("HUD click-through toggle failed for {:?}: {}", state, e);
        }
        if matches!(
            state,
            HudState::RecordingControls
                | HudState::Processing
                | HudState::Error
                | HudState::ExpandedIdle
        ) {
            let follow_screen = matches!(
                state,
                HudState::RecordingControls | HudState::Processing | HudState::Error
            );
            ensure_visible_on_active_space(app, follow_screen);
        }
    }
}

fn hud_state_payload(state: &HudState, label: Option<&str>) -> String {
    match label {
        Some(lbl) if matches!(state, HudState::ExpandedIdle | HudState::Error) => {
            format!("{}:{}", state.as_str(), lbl.replace('\n', " "))
        }
        _ => state.as_str().to_string(),
    }
}

pub fn hud_state_for(state: &RecordingState, cursor_near: bool) -> HudState {
    match state {
        RecordingState::Idle if cursor_near => HudState::ExpandedIdle,
        RecordingState::Idle => HudState::CollapsedIdle,
        RecordingState::Recording => HudState::RecordingControls,
        RecordingState::Processing => HudState::Processing,
        RecordingState::Error(_) => HudState::Error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_state_has_a_distinct_wire_name() {
        let states = [
            HudState::CollapsedIdle,
            HudState::ExpandedIdle,
            HudState::RecordingControls,
            HudState::Processing,
            HudState::Error,
            HudState::Hidden,
        ];
        let mut names: Vec<&str> = states.iter().map(|s| s.as_str()).collect();
        names.sort_unstable();
        let count = names.len();
        names.dedup();
        assert_eq!(names.len(), count, "hud_state wire names must be unique");
    }

    #[test]
    fn only_interactive_states_capture_the_cursor() {
        assert!(HudState::ExpandedIdle.needs_mouse_events());
        assert!(HudState::RecordingControls.needs_mouse_events());

        assert!(!HudState::CollapsedIdle.needs_mouse_events());
        assert!(!HudState::Processing.needs_mouse_events());
        assert!(!HudState::Error.needs_mouse_events());
        assert!(!HudState::Hidden.needs_mouse_events());
    }

    #[test]
    fn proximity_expands_the_island_only_while_idle() {
        assert_eq!(
            hud_state_for(&RecordingState::Idle, false),
            HudState::CollapsedIdle
        );
        assert_eq!(
            hud_state_for(&RecordingState::Idle, true),
            HudState::ExpandedIdle
        );
        for near in [true, false] {
            assert_eq!(
                hud_state_for(&RecordingState::Recording, near),
                HudState::RecordingControls
            );
            assert_eq!(
                hud_state_for(&RecordingState::Processing, near),
                HudState::Processing
            );
            assert_eq!(
                hud_state_for(&RecordingState::Error("dead mic".into()), near),
                HudState::Error
            );
        }
    }

    #[test]
    fn labels_ride_along_on_captioned_states() {
        assert_eq!(
            hud_state_payload(&HudState::Error, Some("No audio from 'MacBook Mic'")),
            "error:No audio from 'MacBook Mic'"
        );
        assert_eq!(
            hud_state_payload(&HudState::ExpandedIdle, Some("Hold fn to dictate")),
            "expanded-idle:Hold fn to dictate"
        );
    }

    #[test]
    fn labels_are_dropped_for_states_that_render_no_caption() {
        assert_eq!(
            hud_state_payload(&HudState::CollapsedIdle, Some("ignored")),
            "collapsed-idle"
        );
        assert_eq!(
            hud_state_payload(&HudState::Processing, Some("ignored")),
            "processing"
        );
    }

    #[test]
    fn a_payload_without_a_label_is_the_bare_state_name() {
        assert_eq!(hud_state_payload(&HudState::Error, None), "error");
    }

    #[test]
    fn a_multiline_label_is_flattened_to_one_line() {
        assert_eq!(
            hud_state_payload(&HudState::Error, Some("request failed\nbad key")),
            "error:request failed bad key"
        );
    }

    #[test]
    fn collection_behavior_enables_fullscreen_auxiliary_not_primary() {
        let behavior = hud_collection_behavior();
        assert!(behavior.contains(NSWindowCollectionBehavior::CanJoinAllSpaces));
        assert!(behavior.contains(NSWindowCollectionBehavior::FullScreenAuxiliary));
        assert!(
            !behavior.contains(NSWindowCollectionBehavior::FullScreenPrimary),
            "FullScreenPrimary (128) prevents floating over full-screen Spaces"
        );
        assert!(behavior.contains(NSWindowCollectionBehavior::Stationary));
        assert!(behavior.contains(NSWindowCollectionBehavior::IgnoresCycle));
    }
}
