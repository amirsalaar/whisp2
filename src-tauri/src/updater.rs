//! macOS release checker and in-place self-updater backed by GitHub Releases.
//!
//! Polls `amirsalaar/whisp2` Releases on startup (after a short delay) and
//! periodically in the background. When a newer stable release is published:
//! - caches [`UpdateInfo`] in `AppState`,
//! - adds an `Update Available: vX.Y.Z` item to the menu bar tray menu,
//! - emits `update_available` to the Settings webview, and
//! - opens the Settings window once per new release (only while idle, never
//!   interrupting an active recording) so the user sees the one-click
//!   "Update & Restart" prompt.
//!
//! Auto-update downloads the architecture-matched `.zip` asset, verifies its
//! SHA-256 digest against the release's `.zip.sha256` file, extracts it with
//! `ditto`, validates `codesign --verify --deep --strict`, atomically swaps
//! the installed `.app` bundle (with rollback on error), and relaunches once
//! the current process exits.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::AsyncWriteExt;

use crate::config::persistence;
use crate::AppState;

pub const GITHUB_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/amirsalaar/whisp2/releases/latest";
pub const GITHUB_RELEASES_URL_PREFIX: &str = "https://github.com/amirsalaar/whisp2/";

const INITIAL_CHECK_DELAY: Duration = Duration::from_secs(15);
const POLL_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UpdateInfo {
    pub current_version: String,
    pub latest_version: String,
    pub release_url: String,
    pub release_notes: String,
    pub published_at: Option<String>,
    pub zip_download_url: Option<String>,
    pub sha256_url: Option<String>,
    /// True when the release has a verified `.zip` + `.sha256` asset AND the
    /// currently running binary lives inside a writable `.app` bundle.
    pub can_auto_update: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct UpdateProgress {
    /// `"downloading"` | `"verifying"` | `"installing"` | `"restarting"`
    pub stage: String,
    pub downloaded: u64,
    pub total: u64,
}

#[derive(Debug, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GitHubAsset>,
}

#[derive(Debug, Deserialize)]
struct GitHubAsset {
    name: String,
    browser_download_url: String,
}

pub fn current_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// Parses a strict `MAJOR.MINOR.PATCH` version string (with optional leading `v`).
/// Rejects prerelease tags (`-beta`, `-rc.1`) and non-numeric components.
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let mut parts = stripped.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

/// True iff both versions parse as strict SemVer and `candidate > current`.
pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    match (parse_semver(current), parse_semver(candidate)) {
        (Some(cur), Some(cand)) => cand > cur,
        _ => false,
    }
}

/// Ensures download URLs only come from GitHub over HTTPS.
pub fn is_trusted_download_url(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return false;
    };
    if url.scheme() != "https" {
        return false;
    }
    matches!(
        url.host_str(),
        Some(
            "github.com"
                | "objects.githubusercontent.com"
                | "release-assets.githubusercontent.com"
                | "github-releases.githubusercontent.com"
        )
    )
}

/// Parses the 64-character hex SHA-256 digest from a standard `shasum -a 256` file.
pub fn parse_sha256_file(contents: &str) -> Option<String> {
    let token = contents.split_whitespace().next()?;
    if token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit()) {
        Some(token.to_ascii_lowercase())
    } else {
        None
    }
}

/// Extracts the `.app` bundle root from an executable path like
/// `/Applications/Whisp2.app/Contents/MacOS/whisp-rs`.
pub fn app_bundle_from_exe(exe: &Path) -> Option<PathBuf> {
    let macos_dir = exe.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let bundle = contents_dir.parent()?;
    if bundle.extension()?.to_str()? != "app" {
        return None;
    }
    Some(bundle.to_path_buf())
}

pub fn current_app_bundle_path() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    app_bundle_from_exe(&exe)
}

/// Returns `true` when `bundle` is not on a read-only mounted DMG (`/Volumes/...`)
/// and its parent directory allows creating/renaming entries.
pub fn is_bundle_writable(bundle: &Path) -> bool {
    if bundle.starts_with("/Volumes/") {
        return false;
    }
    let Some(parent) = bundle.parent() else {
        return false;
    };
    let probe = parent.join(format!(".whisp-update-probe-{}", std::process::id()));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn target_arch() -> &'static str {
    std::env::consts::ARCH
}

fn select_release_assets(
    assets: &[GitHubAsset],
    version: &str,
    arch: &str,
) -> (Option<String>, Option<String>) {
    let exact_zip = format!("Whisp2-{version}-{arch}.zip");
    let arch_suffix = format!("-{arch}.zip");

    let zip_asset = assets
        .iter()
        .find(|a| a.name == exact_zip)
        .or_else(|| assets.iter().find(|a| a.name.ends_with(&arch_suffix)))
        .or_else(|| assets.iter().find(|a| a.name.ends_with(".zip")));

    let Some(zip) = zip_asset else {
        return (None, None);
    };
    if !is_trusted_download_url(&zip.browser_download_url) {
        return (None, None);
    }

    let expected_sha_name = format!("{}.sha256", zip.name);
    let sha_url = assets
        .iter()
        .find(|a| a.name == expected_sha_name)
        .map(|a| a.browser_download_url.clone())
        .filter(|u| is_trusted_download_url(u));

    (Some(zip.browser_download_url.clone()), sha_url)
}

fn build_http_client(timeout: Duration) -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(timeout)
        .user_agent(format!("Whisp2/{}", current_version()))
        .build()
        .context("failed to build HTTP client")
}

/// Checks GitHub Releases for a version newer than `current_version()`.
/// Returns `Ok(Some(UpdateInfo))` when a newer stable release exists,
/// or `Ok(None)` when already up to date.
pub async fn check_latest_release() -> Result<Option<UpdateInfo>> {
    let client = build_http_client(HTTP_TIMEOUT)?;
    let resp = client
        .get(GITHUB_LATEST_RELEASE_URL)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .context("failed to reach GitHub Releases")?;

    if !resp.status().is_success() {
        bail!("GitHub Releases returned HTTP {}", resp.status());
    }

    let release: GitHubRelease = resp
        .json()
        .await
        .context("failed to parse GitHub release JSON")?;

    if release.draft || release.prerelease {
        return Ok(None);
    }

    let current = current_version();
    let Some((maj, min, pat)) = parse_semver(&release.tag_name) else {
        tracing::debug!(
            "ignoring release with non-semver tag '{}'",
            release.tag_name
        );
        return Ok(None);
    };
    let latest_version = format!("{maj}.{min}.{pat}");

    if !is_newer_version(current, &latest_version) {
        return Ok(None);
    }

    let (zip_download_url, sha256_url) =
        select_release_assets(&release.assets, &latest_version, target_arch());

    let release_url = if release.html_url.starts_with(GITHUB_RELEASES_URL_PREFIX) {
        release.html_url
    } else {
        format!("{GITHUB_RELEASES_URL_PREFIX}releases/tag/v{latest_version}")
    };

    let bundle_writable = current_app_bundle_path()
        .map(|p| is_bundle_writable(&p))
        .unwrap_or(false);
    let can_auto_update = zip_download_url.is_some() && sha256_url.is_some() && bundle_writable;

    Ok(Some(UpdateInfo {
        current_version: current.to_string(),
        latest_version,
        release_url,
        release_notes: release.body.unwrap_or_default().trim().to_string(),
        published_at: release.published_at,
        zip_download_url,
        sha256_url,
        can_auto_update,
    }))
}

/// Rebuilds the macOS tray menu so an available update appears right at the top.
pub fn refresh_tray_menu(app: &AppHandle, pending_update: Option<&UpdateInfo>) {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};

    let Some(tray) = app.tray_by_id("main") else {
        return;
    };

    let build = || -> tauri::Result<Menu<tauri::Wry>> {
        let check_updates = MenuItem::with_id(
            app,
            "check_updates",
            "Check for Updates…",
            true,
            None::<&str>,
        )?;
        let settings_item = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
        let sep_bottom = PredefinedMenuItem::separator(app)?;
        let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

        if let Some(info) = pending_update {
            let update_item = MenuItem::with_id(
                app,
                "update_available",
                format!("Update Available: v{}…", info.latest_version),
                true,
                None::<&str>,
            )?;
            let sep_top = PredefinedMenuItem::separator(app)?;
            Menu::with_items(
                app,
                &[
                    &update_item,
                    &sep_top,
                    &check_updates,
                    &settings_item,
                    &sep_bottom,
                    &quit,
                ],
            )
        } else {
            Menu::with_items(app, &[&check_updates, &settings_item, &sep_bottom, &quit])
        }
    };

    match build() {
        Ok(menu) => {
            if let Err(e) = tray.set_menu(Some(menu)) {
                tracing::warn!("failed to refresh tray menu: {e}");
            }
        }
        Err(e) => tracing::warn!("failed to build tray menu: {e}"),
    }

    if let Some(info) = pending_update {
        let _ = tray.set_tooltip(Some(format!(
            "Whisp — Update v{} available",
            info.latest_version
        )));
    }
}

/// Stores a newly checked update result in `AppState`, updates the tray menu,
/// and notifies the frontend. When `auto_surface` is true (background check),
/// pops the Settings window at most once per release and never while recording.
pub fn apply_update_result(
    app: &AppHandle,
    state: &Arc<AppState>,
    result: Option<UpdateInfo>,
    auto_surface: bool,
) {
    let skipped = state.config.read().unwrap().skipped_update_version.clone();

    let effective = match result {
        Some(info) if auto_surface && skipped.as_deref() == Some(&info.latest_version) => {
            tracing::debug!(
                "update v{} is skipped by user preference; not surfacing",
                info.latest_version
            );
            None
        }
        other => other,
    };

    {
        let mut guard = state.pending_update.write().unwrap();
        *guard = effective.clone();
    }

    refresh_tray_menu(app, effective.as_ref());

    if let Some(info) = effective {
        let _ = app.emit("update_available", &info);

        if auto_surface {
            let should_popup = {
                let cfg = state.config.read().unwrap();
                cfg.last_notified_update_version.as_deref() != Some(&info.latest_version)
            };
            let is_busy = state.recording_busy.load(Ordering::Relaxed);

            if should_popup && !is_busy {
                {
                    let mut cfg = state.config.write().unwrap();
                    cfg.last_notified_update_version = Some(info.latest_version.clone());
                    if let Err(e) = persistence::save(&cfg) {
                        tracing::warn!("failed to persist last_notified_update_version: {e}");
                    }
                }
                tracing::info!(
                    "new release v{} detected — surfacing update prompt",
                    info.latest_version
                );
                let ah = app.clone();
                let _ = app.run_on_main_thread(move || {
                    if let Some(w) = ah.get_webview_window("settings") {
                        let _ = w.show();
                        let _ = w.set_focus();
                    }
                });
            }
        }
    }
}

/// Spawns the periodic background GitHub Releases checker for the process lifetime.
pub fn spawn_update_checker(app: AppHandle, state: Arc<AppState>) {
    tokio::spawn(async move {
        tokio::time::sleep(INITIAL_CHECK_DELAY).await;
        let mut interval = tokio::time::interval(POLL_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

        loop {
            interval.tick().await;

            let auto_check = state.config.read().unwrap().auto_check_updates;
            if !auto_check {
                continue;
            }

            match check_latest_release().await {
                Ok(Some(info)) => {
                    tracing::info!(
                        "update check found v{} (current v{})",
                        info.latest_version,
                        info.current_version
                    );
                    apply_update_result(&app, &state, Some(info), true);
                }
                Ok(None) => {
                    tracing::debug!("update check: v{} is up to date", current_version());
                }
                Err(e) => {
                    tracing::debug!("background update check skipped: {e}");
                }
            }
        }
    });
}

fn emit_progress(app: &AppHandle, stage: &str, downloaded: u64, total: u64) {
    let _ = app.emit(
        "update_download_progress",
        UpdateProgress {
            stage: stage.to_string(),
            downloaded,
            total,
        },
    );
}

/// Atomically swaps `staged_new` (already on the same filesystem as `target`)
/// into `target`, rolling back to `backup` if the second rename fails.
fn swap_app_bundle(staged_new: &Path, target: &Path, backup: &Path) -> Result<()> {
    if backup.exists() {
        let _ = std::fs::remove_dir_all(backup);
    }
    std::fs::rename(target, backup).with_context(|| {
        format!(
            "failed to move existing app '{}' aside to '{}'",
            target.display(),
            backup.display()
        )
    })?;

    if let Err(err) = std::fs::rename(staged_new, target) {
        // Best-effort rollback so the user is never left without Whisp2.app.
        if let Err(rb_err) = std::fs::rename(backup, target) {
            tracing::error!("rollback failed after swap error: {rb_err}");
        }
        return Err(err)
            .with_context(|| format!("failed to move updated app into '{}'", target.display()));
    }

    Ok(())
}

/// Downloads the pending release `.zip`, verifies its SHA-256 against the
/// `.sha256` asset, validates the extracted `.app` bundle, atomically swaps it
/// into place, and relaunches Whisp2.
pub async fn download_and_install(app: AppHandle, state: Arc<AppState>) -> Result<()> {
    if state
        .update_in_progress
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        bail!("An update is already in progress.");
    }

    struct InProgressGuard(Arc<std::sync::atomic::AtomicBool>);
    impl Drop for InProgressGuard {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }
    let _guard = InProgressGuard(Arc::clone(&state.update_in_progress));

    let info = {
        let cached = state.pending_update.read().unwrap().clone();
        match cached {
            Some(i) => i,
            None => check_latest_release()
                .await?
                .ok_or_else(|| anyhow::anyhow!("Whisp is already up to date."))?,
        }
    };

    let zip_url = info.zip_download_url.as_deref().ok_or_else(|| {
        anyhow::anyhow!("This release does not include an auto-update ZIP archive.")
    })?;
    let sha_url = info
        .sha256_url
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("This release is missing its SHA-256 checksum file."))?;

    if !is_trusted_download_url(zip_url) || !is_trusted_download_url(sha_url) {
        bail!("Refusing to download update from untrusted host.");
    }

    let target_bundle = current_app_bundle_path().ok_or_else(|| {
        anyhow::anyhow!(
            "Auto-update is only available when running from an installed Whisp2.app bundle."
        )
    })?;
    if !is_bundle_writable(&target_bundle) {
        bail!(
            "Cannot write to '{}'. Move Whisp2.app to /Applications or download the release manually.",
            target_bundle.parent().unwrap_or(&target_bundle).display()
        );
    }

    let staging_root = persistence::app_support_dir()?
        .join("updates")
        .join(format!("v{}-{}", info.latest_version, std::process::id()));
    if staging_root.exists() {
        let _ = std::fs::remove_dir_all(&staging_root);
    }
    std::fs::create_dir_all(&staging_root)?;

    struct CleanupDir(PathBuf);
    impl Drop for CleanupDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = CleanupDir(staging_root.clone());

    let client = build_http_client(DOWNLOAD_TIMEOUT)?;

    // 1. Download expected SHA-256 checksum first.
    emit_progress(&app, "downloading", 0, 0);
    let sha_text = client
        .get(sha_url)
        .send()
        .await
        .context("failed to download SHA-256 checksum")?
        .error_for_status()
        .context("SHA-256 checksum request failed")?
        .text()
        .await
        .context("failed to read SHA-256 checksum")?;

    let expected_sha = parse_sha256_file(&sha_text)
        .ok_or_else(|| anyhow::anyhow!("Invalid SHA-256 checksum file format."))?;

    // 2. Stream the ZIP archive and hash it on the fly.
    let resp = client
        .get(zip_url)
        .send()
        .await
        .context("failed to download update archive")?
        .error_for_status()
        .context("update archive download failed")?;

    let total = resp.content_length().unwrap_or(0);
    let zip_path = staging_root.join("update.zip");
    let mut file = tokio::fs::File::create(&zip_path).await?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit: u64 = 0;
    const EMIT_EVERY: u64 = 256 * 1024;

    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.context("error while reading update archive stream")?;
        hasher.update(&chunk);
        file.write_all(&chunk).await?;
        downloaded += chunk.len() as u64;
        if downloaded - last_emit >= EMIT_EVERY || (total > 0 && downloaded >= total) {
            last_emit = downloaded;
            emit_progress(&app, "downloading", downloaded, total);
        }
    }
    file.flush().await?;
    drop(file);

    // 3. Verify SHA-256 checksum strictly before extracting.
    emit_progress(&app, "verifying", downloaded, total.max(downloaded));
    let actual_sha = format!("{:x}", hasher.finalize());
    if actual_sha != expected_sha {
        bail!(
            "Update integrity check failed (SHA-256 mismatch: expected {expected_sha}, got {actual_sha})."
        );
    }

    // 4. Extract, verify code signature, strip quarantine, and swap on a blocking thread.
    emit_progress(&app, "installing", downloaded, total.max(downloaded));
    let extracted_dir = staging_root.join("extracted");
    let target_for_swap = target_bundle.clone();
    let zip_for_extract = zip_path.clone();

    tokio::task::spawn_blocking(move || -> Result<()> {
        std::fs::create_dir_all(&extracted_dir)?;

        let ditto_extract = std::process::Command::new("/usr/bin/ditto")
            .args(["-x", "-k"])
            .arg(&zip_for_extract)
            .arg(&extracted_dir)
            .output()
            .context("failed to run ditto to extract update")?;
        if !ditto_extract.status.success() {
            bail!(
                "Failed to extract update archive: {}",
                String::from_utf8_lossy(&ditto_extract.stderr).trim()
            );
        }

        let extracted_app = extracted_dir.join("Whisp2.app");
        let extracted_bin = extracted_app.join("Contents/MacOS/whisp-rs");
        if !extracted_bin.is_file() {
            bail!("Extracted archive does not contain Whisp2.app/Contents/MacOS/whisp-rs");
        }

        // Verify bundle signature (passes for both Developer ID and ad-hoc signed releases).
        let codesign = std::process::Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(&extracted_app)
            .output()
            .context("failed to run codesign verification")?;
        if !codesign.status.success() {
            bail!(
                "Downloaded app failed signature verification: {}",
                String::from_utf8_lossy(&codesign.stderr).trim()
            );
        }

        // Strip quarantine so ad-hoc signed updates relaunch without Gatekeeper blocking.
        let _ = std::process::Command::new("/usr/bin/xattr")
            .args(["-dr", "com.apple.quarantine"])
            .arg(&extracted_app)
            .output();

        // Stage onto the same filesystem as target_bundle so rename() is atomic.
        let parent = target_for_swap
            .parent()
            .ok_or_else(|| anyhow::anyhow!("invalid target app bundle path"))?;
        let pid = std::process::id();
        let staged_new = parent.join(format!(".Whisp2.app.new-{pid}"));
        let backup = parent.join(format!(".Whisp2.app.backup-{pid}"));

        if staged_new.exists() {
            let _ = std::fs::remove_dir_all(&staged_new);
        }

        let ditto_stage = std::process::Command::new("/usr/bin/ditto")
            .arg(&extracted_app)
            .arg(&staged_new)
            .output()
            .context("failed to stage updated app bundle")?;
        if !ditto_stage.status.success() {
            let _ = std::fs::remove_dir_all(&staged_new);
            bail!(
                "Failed to stage updated app bundle: {}",
                String::from_utf8_lossy(&ditto_stage.stderr).trim()
            );
        }

        if let Err(e) = swap_app_bundle(&staged_new, &target_for_swap, &backup) {
            let _ = std::fs::remove_dir_all(&staged_new);
            return Err(e);
        }

        let _ = std::fs::remove_dir_all(&backup);
        Ok(())
    })
    .await
    .context("update install task panicked")??;

    // 5. Spawn a detached relauncher that waits for our PID to exit, then launches the new app.
    emit_progress(&app, "restarting", downloaded, total.max(downloaded));
    tracing::info!(
        "installed Whisp2 v{} into '{}' — restarting",
        info.latest_version,
        target_bundle.display()
    );

    let pid = std::process::id().to_string();
    std::process::Command::new("/bin/sh")
        .args([
            "-c",
            "while kill -0 \"$1\" 2>/dev/null; do sleep 0.1; done; open -n \"$2\"",
            "_",
            &pid,
        ])
        .arg(&target_bundle)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .context("failed to spawn relaunch helper")?;

    // Give the UI a brief beat to render "Restarting…", then exit cleanly.
    tokio::time::sleep(Duration::from_millis(250)).await;
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_strict_semver_tags() {
        assert_eq!(parse_semver("1.6.1"), Some((1, 6, 1)));
        assert_eq!(parse_semver("v1.6.1"), Some((1, 6, 1)));
        assert_eq!(parse_semver("V2.10.0"), Some((2, 10, 0)));
        assert_eq!(parse_semver("v1.7.0-beta.1"), None);
        assert_eq!(parse_semver("1.6"), None);
        assert_eq!(parse_semver("not-a-version"), None);
    }

    #[test]
    fn compares_versions_numerically() {
        assert!(is_newer_version("1.6.1", "1.6.2"));
        assert!(is_newer_version("1.6.2", "1.6.10"));
        assert!(is_newer_version("1.6.9", "1.7.0"));
        assert!(is_newer_version("1.9.9", "v2.0.0"));
        assert!(!is_newer_version("1.6.1", "1.6.1"));
        assert!(!is_newer_version("1.6.2", "1.6.1"));
        assert!(!is_newer_version("1.6.1", "v1.7.0-rc1"));
    }

    #[test]
    fn validates_github_download_urls() {
        assert!(is_trusted_download_url(
            "https://github.com/amirsalaar/whisp2/releases/download/v1.6.2/Whisp2-1.6.2-aarch64.zip"
        ));
        assert!(is_trusted_download_url(
            "https://objects.githubusercontent.com/github-production-release-asset/123"
        ));
        assert!(!is_trusted_download_url(
            "http://github.com/amirsalaar/whisp2/releases/download/v1.6.2/Whisp2.zip"
        ));
        assert!(!is_trusted_download_url(
            "https://evil.example.com/Whisp2.zip"
        ));
    }

    #[test]
    fn parses_sha256_checksum_file() {
        let hex = "a7e7e918911b646decc24ddca90123456789abcdef0123456789abcdef012345";
        assert_eq!(
            parse_sha256_file(&format!("{hex}  Whisp2-1.6.1-aarch64.zip\n")),
            Some(hex.to_string())
        );
        assert_eq!(
            parse_sha256_file(&format!("{}\n", hex.to_uppercase())),
            Some(hex.to_string())
        );
        assert_eq!(parse_sha256_file("too-short  file.zip"), None);
        assert_eq!(parse_sha256_file(""), None);
    }

    #[test]
    fn selects_arch_matched_zip_and_sha256() {
        let assets = vec![
            GitHubAsset {
                name: "Whisp2-1.7.0-aarch64.dmg".into(),
                browser_download_url: "https://github.com/amirsalaar/whisp2/releases/download/v1.7.0/Whisp2-1.7.0-aarch64.dmg".into(),
            },
            GitHubAsset {
                name: "Whisp2-1.7.0-aarch64.zip".into(),
                browser_download_url: "https://github.com/amirsalaar/whisp2/releases/download/v1.7.0/Whisp2-1.7.0-aarch64.zip".into(),
            },
            GitHubAsset {
                name: "Whisp2-1.7.0-aarch64.zip.sha256".into(),
                browser_download_url: "https://github.com/amirsalaar/whisp2/releases/download/v1.7.0/Whisp2-1.7.0-aarch64.zip.sha256".into(),
            },
        ];
        let (zip, sha) = select_release_assets(&assets, "1.7.0", "aarch64");
        assert!(zip.unwrap().ends_with("Whisp2-1.7.0-aarch64.zip"));
        assert!(sha.unwrap().ends_with("Whisp2-1.7.0-aarch64.zip.sha256"));
    }

    #[test]
    fn resolves_app_bundle_only_from_installed_bundle_layout() {
        assert_eq!(
            app_bundle_from_exe(Path::new(
                "/Applications/Whisp2.app/Contents/MacOS/whisp-rs"
            )),
            Some(PathBuf::from("/Applications/Whisp2.app"))
        );
        assert_eq!(
            app_bundle_from_exe(Path::new("/Users/dev/whisp2/target/debug/whisp-rs")),
            None
        );
    }

    #[test]
    fn rejects_readonly_dmg_volume_bundle() {
        assert!(!is_bundle_writable(Path::new("/Volumes/Whisp2/Whisp2.app")));
    }

    #[test]
    fn swap_app_bundle_replaces_atomically_and_rolls_back_on_error() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let target = tmp.path().join("Whisp2.app");
        let staged = tmp.path().join(".Whisp2.app.new");
        let backup = tmp.path().join(".Whisp2.app.backup");

        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("version"), "1.6.1").unwrap();

        std::fs::create_dir_all(&staged).unwrap();
        std::fs::write(staged.join("version"), "1.6.2").unwrap();

        swap_app_bundle(&staged, &target, &backup).unwrap();
        assert_eq!(
            std::fs::read_to_string(target.join("version")).unwrap(),
            "1.6.2"
        );
        assert_eq!(
            std::fs::read_to_string(backup.join("version")).unwrap(),
            "1.6.1"
        );

        // Missing staged source must fail AND restore the original target cleanly.
        let missing = tmp.path().join(".Whisp2.app.missing");
        assert!(swap_app_bundle(&missing, &target, &backup).is_err());
        assert_eq!(
            std::fs::read_to_string(target.join("version")).unwrap(),
            "1.6.2"
        );
    }
}
