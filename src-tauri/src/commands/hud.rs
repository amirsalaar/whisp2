//! Commands the edge-docked Orb HUD invokes on itself: click-to-record,
//! stop/cancel controls, boot state/dock hydration, and magnetic edge snapping.
//!
//! macOS-specific window/FSM calls are stubbed off-macOS so the shared
//! `invoke_handler!` compiles uniformly on iOS.

#[cfg(target_os = "macos")]
use tauri::AppHandle;
use tauri::State;

#[cfg(target_os = "macos")]
use crate::hotkey::mode::HotkeyEvent;
use crate::hotkey::mode::RecordingCommand;
use crate::AppState;

/// The HUD's current state payload, for the webview to adopt at boot.
#[tauri::command]
pub fn hud_current_state() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        crate::hud::panel::current_payload()
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// The HUD's current docked sidewall & optional corner, for boot hydration.
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn hud_current_dock() -> crate::hud::panel::HudDockInfo {
    crate::hud::panel::current_dock()
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub fn hud_current_dock() -> serde_json::Value {
    serde_json::json!({ "side": "right", "corner": null })
}

/// Start a recording directly by clicking the HUD Orb.
///
/// Captures `frontmost_bundle_id()` on the main thread (ignoring Whisp's own
/// bundle ID if present) and feeds `HotkeyEvent::HudStart` into `hotkey_task` so
/// the tray icon, HUD radial halo, and audio capture stay in lockstep.
#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn hud_start_recording(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    tracing::info!("HUD start recording requested");
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        let bundle = crate::app_context::frontmost_bundle_id().filter(|b| b != "com.whisp2.app");
        let _ = tx.send(bundle);
    })
    .map_err(|e| e.to_string())?;
    let source_app = rx.await.ok().flatten();

    state
        .hotkey_event_tx
        .try_send(HotkeyEvent::HudStart(source_app))
        .map_err(|e| format!("hotkey task unavailable: {e}"))
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub async fn hud_start_recording() -> Result<(), String> {
    Ok(())
}

/// Discard the in-flight recording without transcribing it. Routes through
/// `hotkey_task` on macOS so `RecordingState` immediately returns to `Idle`.
#[tauri::command]
pub async fn hud_cancel_recording(state: State<'_, AppState>) -> Result<(), String> {
    tracing::info!("HUD cancel recording requested");
    #[cfg(target_os = "macos")]
    {
        if state
            .hotkey_event_tx
            .try_send(HotkeyEvent::HudCancel)
            .is_ok()
        {
            return Ok(());
        }
    }
    state
        .recording_cmd_tx
        .send(RecordingCommand::Cancel)
        .await
        .map_err(|e| format!("recording task is gone: {e}"))
}

/// Stop recording and transcribe, transitioning the FSM to `Processing` at once.
#[tauri::command]
pub async fn hud_stop_recording(state: State<'_, AppState>) -> Result<(), String> {
    tracing::info!("HUD stop recording requested");
    #[cfg(target_os = "macos")]
    {
        if state.hotkey_event_tx.try_send(HotkeyEvent::HudStop).is_ok() {
            return Ok(());
        }
    }
    state
        .recording_cmd_tx
        .send(RecordingCommand::Stop)
        .await
        .map_err(|e| format!("recording task is gone: {e}"))
}

/// Cancels any in-flight magnetic snap spring when a new pointer drag starts.
#[tauri::command]
pub fn hud_cancel_snap() {
    #[cfg(target_os = "macos")]
    crate::hud::panel::cancel_snap_spring();
}

/// Magnetic release phase after dragging the Orb: snaps the HUD window to the
/// nearest sidewall or corner (seeded with release velocity `(vx, vy)`), updates
/// dock orientation, and persists the final snapped coordinates in `config.json`.
#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn hud_snap_to_edge(
    app: AppHandle,
    state: State<'_, AppState>,
    vx: f64,
    vy: f64,
    reduce_motion: bool,
) -> Result<crate::hud::panel::HudDockInfo, String> {
    let clean_vx = if vx.is_finite() { vx } else { 0.0 };
    let clean_vy = if vy.is_finite() { vy } else { 0.0 };

    let ((snapped_x, snapped_y), dock) =
        crate::hud::panel::snap_window_after_drag(app, (clean_vx, clean_vy), reduce_motion).await?;

    save_hud_position_inner(&state, snapped_x, snapped_y)?;
    Ok(dock)
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub async fn hud_snap_to_edge(
    _vx: f64,
    _vy: f64,
    _reduce_motion: bool,
) -> Result<serde_json::Value, String> {
    Ok(serde_json::json!({ "side": "right", "corner": null }))
}

/// Persist the HUD's logical coordinates directly.
#[tauri::command]
pub fn hud_save_position(state: State<'_, AppState>, x: f64, y: f64) -> Result<(), String> {
    save_hud_position_inner(&state, x, y)
}

fn save_hud_position_inner(state: &State<'_, AppState>, x: f64, y: f64) -> Result<(), String> {
    if !x.is_finite() || !y.is_finite() {
        return Err(format!(
            "refusing to save a non-finite island position ({x}, {y})"
        ));
    }

    let config = {
        let mut lock = state.config.write().unwrap();
        if lock.hud_position == Some((x, y)) {
            return Ok(());
        }
        lock.hud_position = Some((x, y));
        lock.clone()
    };
    crate::config::persistence::save(&config).map_err(|e| e.to_string())
}
