//! Tauri commands for checking, dismissing, and installing macOS releases.
//!
//! Stubbed off-macOS so the shared `invoke_handler!` compiles uniformly on iOS.

#[cfg(target_os = "macos")]
use std::sync::Arc;
#[cfg(target_os = "macos")]
use tauri::{AppHandle, State};

#[cfg(target_os = "macos")]
use crate::updater::{self, UpdateInfo};
#[cfg(target_os = "macos")]
use crate::AppState;

/// Returns the app's compiled SemVer string (mirrors `tauri.conf.json` / `Cargo.toml`).
#[tauri::command]
pub fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn get_pending_update(state: State<'_, AppState>) -> Option<UpdateInfo> {
    state
        .pending_update
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub fn get_pending_update() -> Option<serde_json::Value> {
    None
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn check_for_updates(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Option<UpdateInfo>, String> {
    let result = updater::check_latest_release()
        .await
        .map_err(|e| e.to_string())?;
    let state_arc = Arc::new(state.inner().clone());
    updater::apply_update_result(&app, &state_arc, result.clone(), false);
    Ok(result)
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub async fn check_for_updates() -> Result<Option<serde_json::Value>, String> {
    Ok(None)
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn install_update(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let state_arc = Arc::new(state.inner().clone());
    updater::download_and_install(app, state_arc)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub async fn install_update() -> Result<(), String> {
    Err("Auto-update is only supported on macOS.".into())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn skip_update_version(
    app: AppHandle,
    state: State<'_, AppState>,
    version: String,
) -> Result<(), String> {
    let (maj, min, pat) = updater::parse_semver(&version)
        .ok_or_else(|| "Invalid version string; expected MAJOR.MINOR.PATCH.".to_string())?;
    let normalized = format!("{maj}.{min}.{pat}");
    {
        let mut cfg = state.config.write().unwrap_or_else(|e| e.into_inner());
        cfg.skipped_update_version = Some(normalized);
        crate::config::persistence::save(&cfg).map_err(|e| e.to_string())?;
    }
    {
        let mut pending = state
            .pending_update
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *pending = None;
    }
    updater::refresh_tray_menu(&app, None);
    Ok(())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub fn skip_update_version(_version: String) -> Result<(), String> {
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn open_release_url(url: String) -> Result<(), String> {
    if !updater::is_trusted_release_page_url(&url) {
        return Err("Refusing to open non-Whisp release URL.".into());
    }
    std::process::Command::new("/usr/bin/open")
        .arg(&url)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub fn open_release_url(_url: String) -> Result<(), String> {
    Ok(())
}
