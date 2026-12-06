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
//! SHA-256 digest against the release's `.zip.sha256` file, inspects the
//! archive entries before extracting with `ditto`, validates `Info.plist`
//! bundle identity and version monotonicity, verifies a pinned Apple Developer
//! ID signature (matching the installed app's Team ID) before and after
//! staging, atomically swaps the installed `.app` bundle (with rollback on
//! error), and relaunches once the current process exits.

use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

use crate::config::persistence;
use crate::AppState;

pub const GITHUB_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/amirsalaar/whisp2/releases/latest";
pub const GITHUB_RELEASES_URL_PREFIX: &str = "https://github.com/amirsalaar/whisp2/";
const GITHUB_DOWNLOAD_PATH_PREFIX: &str = "/amirsalaar/whisp2/releases/download/";
const EXPECTED_BUNDLE_ID: &str = "com.whisp2.app";

const INITIAL_CHECK_DELAY: Duration = Duration::from_secs(15);
const POLL_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const MAX_RELEASE_JSON_BYTES: usize = 2 * 1024 * 1024;
const MAX_SHA256_BYTES: usize = 4 * 1024;
const MAX_ZIP_BYTES: u64 = 512 * 1024 * 1024;
const MAX_REDIRECT_HOPS: usize = 5;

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

fn has_parent_traversal_segment(raw: &str, url: &reqwest::Url) -> bool {
    if raw.contains("..") {
        return true;
    }
    url.path_segments()
        .map(|mut segs| segs.any(|s| s == ".." || s == "."))
        .unwrap_or(false)
}

/// Ensures download URLs only come from Whisp2's GitHub Releases or GitHub's
/// release-asset CDN over HTTPS, without embedded credentials or path traversal.
pub fn is_trusted_download_url(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return false;
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if has_parent_traversal_segment(raw, &url) {
        return false;
    }
    match url.host_str() {
        Some("github.com") => url.path().starts_with(GITHUB_DOWNLOAD_PATH_PREFIX),
        Some(
            "objects.githubusercontent.com"
            | "release-assets.githubusercontent.com"
            | "github-releases.githubusercontent.com",
        ) => true,
        _ => false,
    }
}

/// Ensures release page URLs opened in the user's browser strictly target
/// `https://github.com/amirsalaar/whisp2/...` without traversal or userinfo.
pub fn is_trusted_release_page_url(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return false;
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if has_parent_traversal_segment(raw, &url) {
        return false;
    }
    url.host_str() == Some("github.com") && url.path().starts_with("/amirsalaar/whisp2/")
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
    let probe = parent.join(format!(".whisp-update-probe-{}", Uuid::new_v4()));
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
        .or_else(|| assets.iter().find(|a| a.name.ends_with(&arch_suffix)));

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

fn build_api_client(timeout: Duration) -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(timeout)
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(format!("Whisp2/{}", current_version()))
        .build()
        .context("failed to build API HTTP client")
}

fn build_download_client(timeout: Duration) -> Result<reqwest::Client> {
    let policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_REDIRECT_HOPS {
            return attempt.error("too many redirects while downloading update");
        }
        if !is_trusted_download_url(attempt.url().as_str()) {
            return attempt.error("refusing update redirect to untrusted URL");
        }
        attempt.follow()
    });
    reqwest::Client::builder()
        .timeout(timeout)
        .https_only(true)
        .redirect(policy)
        .user_agent(format!("Whisp2/{}", current_version()))
        .build()
        .context("failed to build download HTTP client")
}

async fn read_bounded_bytes(resp: reqwest::Response, max_bytes: usize, label: &str) -> Result<Vec<u8>> {
    if let Some(len) = resp.content_length() {
        if len > max_bytes as u64 {
            bail!("{label} exceeds maximum allowed size ({len} > {max_bytes} bytes)");
        }
    }
    let mut out = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.with_context(|| format!("error while reading {label}"))?;
        if out.len().saturating_add(chunk.len()) > max_bytes {
            bail!("{label} exceeds maximum allowed size ({max_bytes} bytes)");
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Checks GitHub Releases for a version newer than `current_version()`.
/// Returns `Ok(Some(UpdateInfo))` when a newer stable release exists,
/// or `Ok(None)` when already up to date.
pub async fn check_latest_release() -> Result<Option<UpdateInfo>> {
    let client = build_api_client(HTTP_TIMEOUT)?;
    let resp = client
        .get(GITHUB_LATEST_RELEASE_URL)
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .context("failed to reach GitHub Releases")?;

    if !resp.status().is_success() {
        bail!("GitHub Releases returned HTTP {}", resp.status());
    }

    let body = read_bounded_bytes(resp, MAX_RELEASE_JSON_BYTES, "GitHub release metadata").await?;
    let release: GitHubRelease =
        serde_json::from_slice(&body).context("failed to parse GitHub release JSON")?;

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

    let release_url = if is_trusted_release_page_url(&release.html_url) {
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
    let skipped = state
        .config
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .skipped_update_version
        .clone();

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
        let mut guard = state
            .pending_update
            .write()
            .unwrap_or_else(|e| e.into_inner());
        *guard = effective.clone();
    }

    refresh_tray_menu(app, effective.as_ref());

    if let Some(info) = effective {
        let _ = app.emit("update_available", &info);

        if auto_surface {
            let should_popup = {
                let cfg = state.config.read().unwrap_or_else(|e| e.into_inner());
                cfg.last_notified_update_version.as_deref() != Some(&info.latest_version)
            };
            let is_busy = state.recording_busy.load(Ordering::Relaxed);

            if should_popup && !is_busy {
                {
                    let mut cfg = state.config.write().unwrap_or_else(|e| e.into_inner());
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

            let auto_check = state
                .config
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .auto_check_updates;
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

/// Validates ZIP archive entry names prior to extraction so an archive cannot
/// traverse outside `Whisp2.app/` via absolute paths or `..` components.
fn verify_zip_entries(zip_path: &Path) -> Result<()> {
    let out = std::process::Command::new("/usr/bin/zipinfo")
        .args(["-1"])
        .arg(zip_path)
        .output()
        .context("failed to inspect update archive entries")?;
    if !out.status.success() {
        bail!(
            "Failed to list update archive entries: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    let listing = String::from_utf8(out.stdout).context("archive contains non-UTF-8 paths")?;
    validate_zip_entry_names(listing.lines())
}

fn validate_zip_entry_names<'a>(entries: impl IntoIterator<Item = &'a str>) -> Result<()> {
    let mut saw_entry = false;
    for raw in entries {
        if raw.is_empty() {
            continue;
        }
        saw_entry = true;
        if raw.starts_with('/') || raw.contains('\\') || raw.bytes().any(|b| b < 0x20 || b == 0x7f) {
            bail!("Refusing update archive with unsafe entry path: '{raw}'");
        }
        let path = Path::new(raw);
        let mut components = path.components();
        let Some(first) = components.next() else {
            bail!("Refusing update archive with empty entry path");
        };
        if first != Component::Normal(std::ffi::OsStr::new("Whisp2.app")) {
            bail!("Refusing update archive entry outside Whisp2.app/: '{raw}'");
        }
        for comp in components {
            match comp {
                Component::Normal(_) => {}
                _ => bail!("Refusing update archive with path traversal component: '{raw}'"),
            }
        }
    }
    if !saw_entry {
        bail!("Update archive is empty.");
    }
    Ok(())
}

/// Ensures every symlink inside `bundle_root` resolves strictly within
/// `bundle_root` and that neither `bundle_root` nor its main binary is a symlink.
fn verify_bundle_tree_confined(bundle_root: &Path) -> Result<()> {
    let root_meta = std::fs::symlink_metadata(bundle_root)
        .context("failed to inspect extracted Whisp2.app")?;
    if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
        bail!("Extracted Whisp2.app is not a real directory.");
    }

    let bin_path = bundle_root.join("Contents/MacOS/whisp-rs");
    let bin_meta = std::fs::symlink_metadata(&bin_path)
        .context("extracted archive does not contain Whisp2.app/Contents/MacOS/whisp-rs")?;
    if bin_meta.file_type().is_symlink() || !bin_meta.is_file() {
        bail!("Extracted Whisp2.app/Contents/MacOS/whisp-rs is not a regular file.");
    }

    let canonical_root = std::fs::canonicalize(bundle_root)
        .context("failed to canonicalize extracted Whisp2.app")?;

    let mut stack = vec![bundle_root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let path = entry.path();
            let ft = entry.file_type()?;
            if ft.is_symlink() {
                let resolved = std::fs::canonicalize(&path).with_context(|| {
                    format!("broken symlink inside extracted bundle: '{}'", path.display())
                })?;
                if !resolved.starts_with(&canonical_root) {
                    bail!(
                        "Refusing extracted bundle with escaping symlink '{}'",
                        path.display()
                    );
                }
            } else if ft.is_dir() {
                stack.push(path);
            }
        }
    }
    Ok(())
}

/// Parses `Whisp2.app/Contents/Info.plist` and enforces both expected bundle ID
/// and strict version monotonicity against `current` and `expected_version`.
fn verify_extracted_plist(bundle_root: &Path, current: &str, expected_version: &str) -> Result<()> {
    let plist_path = bundle_root.join("Contents/Info.plist");
    let meta = std::fs::symlink_metadata(&plist_path)
        .context("extracted Whisp2.app is missing Contents/Info.plist")?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        bail!("Extracted Contents/Info.plist is not a regular file.");
    }

    let out = std::process::Command::new("/usr/bin/plutil")
        .args(["-convert", "json", "-o", "-"])
        .arg(&plist_path)
        .output()
        .context("failed to parse extracted Info.plist")?;
    if !out.status.success() {
        bail!(
            "Failed to parse extracted Info.plist: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }

    let json: serde_json::Value =
        serde_json::from_slice(&out.stdout).context("invalid JSON from plutil")?;
    verify_plist_values(&json, current, expected_version)
}

fn verify_plist_values(
    plist: &serde_json::Value,
    current: &str,
    expected_version: &str,
) -> Result<()> {
    let bundle_id = plist["CFBundleIdentifier"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("Extracted Info.plist missing CFBundleIdentifier"))?;
    if bundle_id != EXPECTED_BUNDLE_ID {
        bail!("Refusing update with unexpected bundle identifier '{bundle_id}'");
    }

    let plist_version = plist["CFBundleShortVersionString"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("Extracted Info.plist missing CFBundleShortVersionString"))?;
    let Some((maj, min, pat)) = parse_semver(plist_version) else {
        bail!("Refusing update with non-SemVer Info.plist version '{plist_version}'");
    };
    let normalized = format!("{maj}.{min}.{pat}");
    if normalized != expected_version {
        bail!(
            "Refusing update: Info.plist version '{normalized}' does not match release '{expected_version}'"
        );
    }
    if !is_newer_version(current, &normalized) {
        bail!("Refusing rollback/reinstall: bundle version '{normalized}' is not newer than '{current}'");
    }
    Ok(())
}

/// Extracts the Apple `TeamIdentifier` of the currently installed `.app` bundle
/// from `codesign -dvv` stderr output, returning `None` for ad-hoc builds.
fn extract_team_identifier_from_codesign_output(stderr: &str) -> Option<String> {
    for line in stderr.lines() {
        if let Some(val) = line.trim().strip_prefix("TeamIdentifier=") {
            let val = val.trim();
            if val.len() == 10 && val.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return Some(val.to_string());
            }
        }
    }
    None
}

fn read_bundle_team_id(bundle: &Path) -> Option<String> {
    let out = std::process::Command::new("/usr/bin/codesign")
        .args(["-dvv"])
        .arg(bundle)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let stderr = String::from_utf8_lossy(&out.stderr);
    extract_team_identifier_from_codesign_output(&stderr)
}

/// Builds an Apple Developer ID Application inline designated requirement for
/// `codesign --verify -R`. The leading `=` instructs `codesign` to parse the
/// argument as an inline requirement expression rather than a file path.
fn codesign_requirement(team_id: Option<&str>) -> String {
    let base = format!(
        "=anchor apple generic and identifier \"{EXPECTED_BUNDLE_ID}\" \
         and certificate 1[field.1.2.840.113635.100.6.2.6] \
         and certificate leaf[field.1.2.840.113635.100.6.1.13]"
    );
    match team_id {
        Some(tid) => format!("{base} and certificate leaf[subject.OU] = \"{tid}\""),
        None => base,
    }
}

fn verify_bundle_signature(bundle: &Path, requirement: &str) -> Result<()> {
    let codesign = std::process::Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict", "-R", requirement])
        .arg(bundle)
        .output()
        .context("failed to run codesign verification")?;
    if !codesign.status.success() {
        bail!(
            "Downloaded app failed Developer ID signature verification: {}",
            String::from_utf8_lossy(&codesign.stderr).trim()
        );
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
        let cached = state
            .pending_update
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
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

    let updates_dir = persistence::app_support_dir()?.join("updates");
    std::fs::create_dir_all(&updates_dir)?;
    let _ = std::fs::set_permissions(&updates_dir, std::fs::Permissions::from_mode(0o700));

    let staging_root = updates_dir.join(format!("v{}-{}", info.latest_version, Uuid::new_v4()));
    std::fs::create_dir(&staging_root)?;
    let _ = std::fs::set_permissions(&staging_root, std::fs::Permissions::from_mode(0o700));

    struct CleanupDir(PathBuf);
    impl Drop for CleanupDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let _cleanup = CleanupDir(staging_root.clone());

    let client = build_download_client(DOWNLOAD_TIMEOUT)?;

    // 1. Download expected SHA-256 checksum first (bounded size).
    emit_progress(&app, "downloading", 0, 0);
    let sha_resp = client
        .get(sha_url)
        .send()
        .await
        .context("failed to download SHA-256 checksum")?
        .error_for_status()
        .context("SHA-256 checksum request failed")?;
    let sha_bytes = read_bounded_bytes(sha_resp, MAX_SHA256_BYTES, "SHA-256 checksum").await?;
    let sha_text =
        String::from_utf8(sha_bytes).context("SHA-256 checksum file is not valid UTF-8")?;

    let expected_sha = parse_sha256_file(&sha_text)
        .ok_or_else(|| anyhow::anyhow!("Invalid SHA-256 checksum file format."))?;

    // 2. Stream the ZIP archive and hash it on the fly (bounded size).
    let resp = client
        .get(zip_url)
        .send()
        .await
        .context("failed to download update archive")?
        .error_for_status()
        .context("update archive download failed")?;

    let total = resp.content_length().unwrap_or(0);
    if total > MAX_ZIP_BYTES {
        bail!("Update archive exceeds maximum allowed size ({total} > {MAX_ZIP_BYTES} bytes).");
    }
    let zip_path = staging_root.join("update.zip");
    let mut file = tokio::fs::File::create(&zip_path).await?;
    let mut hasher = Sha256::new();
    let mut downloaded: u64 = 0;
    let mut last_emit: u64 = 0;
    const EMIT_EVERY: u64 = 256 * 1024;

    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.context("error while reading update archive stream")?;
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > MAX_ZIP_BYTES {
            bail!("Update archive exceeded maximum allowed size ({MAX_ZIP_BYTES} bytes).");
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await?;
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

    // 4. Inspect archive, extract, verify Info.plist & pinned Developer ID
    //    signature (before and after staging), and atomically swap.
    emit_progress(&app, "installing", downloaded, total.max(downloaded));
    let extracted_dir = staging_root.join("extracted");
    let target_for_swap = target_bundle.clone();
    let zip_for_extract = zip_path.clone();
    let expected_version = info.latest_version.clone();

    tokio::task::spawn_blocking(move || -> Result<()> {
        verify_zip_entries(&zip_for_extract)?;

        std::fs::create_dir(&extracted_dir)?;
        let _ = std::fs::set_permissions(&extracted_dir, std::fs::Permissions::from_mode(0o700));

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
        verify_bundle_tree_confined(&extracted_app)?;
        verify_extracted_plist(&extracted_app, current_version(), &expected_version)?;

        let current_team_id = read_bundle_team_id(&target_for_swap);
        let requirement = codesign_requirement(current_team_id.as_deref());
        verify_bundle_signature(&extracted_app, &requirement)?;

        // Stage onto the same filesystem as target_bundle using unpredictable
        // random suffixes so rename() is atomic and resists path races.
        let parent = target_for_swap
            .parent()
            .ok_or_else(|| anyhow::anyhow!("invalid target app bundle path"))?;
        let swap_token = Uuid::new_v4();
        let staged_new = parent.join(format!(".Whisp2.app.new-{swap_token}"));
        let backup = parent.join(format!(".Whisp2.app.backup-{swap_token}"));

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

        // Re-verify the staged copy right before swapping in case a peer
        // process attempted to tamper with the shared parent directory.
        if let Err(e) = verify_bundle_tree_confined(&staged_new)
            .and_then(|()| verify_bundle_signature(&staged_new, &requirement))
        {
            let _ = std::fs::remove_dir_all(&staged_new);
            return Err(e);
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

    // 5. Spawn a detached relauncher using absolute system binary paths.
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
            "while kill -0 \"$1\" 2>/dev/null; do /bin/sleep 0.1; done; /usr/bin/open -n \"$2\"",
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
            "https://github.com/attacker/evil/releases/download/v1.0.0/Whisp2.zip"
        ));
        assert!(!is_trusted_download_url(
            "https://github.com/amirsalaar/whisp2/releases/download/../../attacker/evil.zip"
        ));
        assert!(!is_trusted_download_url(
            "http://github.com/amirsalaar/whisp2/releases/download/v1.6.2/Whisp2.zip"
        ));
        assert!(!is_trusted_download_url(
            "https://evil.example.com/Whisp2.zip"
        ));
    }

    #[test]
    fn validates_release_page_urls() {
        assert!(is_trusted_release_page_url(
            "https://github.com/amirsalaar/whisp2/releases/tag/v1.9.3"
        ));
        assert!(!is_trusted_release_page_url(
            "https://github.com/amirsalaar/whisp2/../../attacker/repo"
        ));
        assert!(!is_trusted_release_page_url(
            "https://evil.example.com/amirsalaar/whisp2/releases"
        ));
        assert!(!is_trusted_release_page_url(
            "https://user:pass@github.com/amirsalaar/whisp2/releases"
        ));
        assert!(!is_trusted_release_page_url(
            "http://github.com/amirsalaar/whisp2/releases/tag/v1.9.3"
        ));
    }

    #[test]
    fn validates_zip_entry_names_against_traversal() {
        assert!(validate_zip_entry_names([
            "Whisp2.app/",
            "Whisp2.app/Contents/Info.plist",
            "Whisp2.app/Contents/MacOS/whisp-rs",
        ])
        .is_ok());
        assert!(validate_zip_entry_names(["../evil"]).is_err());
        assert!(validate_zip_entry_names(["/Applications/Whisp2.app"]).is_err());
        assert!(validate_zip_entry_names(["Whisp2.app/../escape"]).is_err());
        assert!(validate_zip_entry_names(["Other.app/Contents/MacOS/whisp-rs"]).is_err());
        assert!(validate_zip_entry_names(std::iter::empty::<&str>()).is_err());
    }

    #[test]
    fn verifies_plist_bundle_id_and_version_monotonicity() {
        let valid = serde_json::json!({
            "CFBundleIdentifier": "com.whisp2.app",
            "CFBundleShortVersionString": "2.0.0"
        });
        assert!(verify_plist_values(&valid, "1.9.2", "2.0.0").is_ok());

        let wrong_id = serde_json::json!({
            "CFBundleIdentifier": "com.evil.app",
            "CFBundleShortVersionString": "2.0.0"
        });
        assert!(verify_plist_values(&wrong_id, "1.9.2", "2.0.0").is_err());

        let rollback = serde_json::json!({
            "CFBundleIdentifier": "com.whisp2.app",
            "CFBundleShortVersionString": "1.8.0"
        });
        assert!(verify_plist_values(&rollback, "1.9.2", "1.8.0").is_err());
        assert!(verify_plist_values(&rollback, "1.9.2", "2.0.0").is_err());
    }

    #[test]
    fn parses_team_id_and_builds_codesign_requirement() {
        let sample = "Authority=Developer ID Application: Test\nTeamIdentifier=95865DATRD\n";
        assert_eq!(
            extract_team_identifier_from_codesign_output(sample).as_deref(),
            Some("95865DATRD")
        );
        assert_eq!(
            extract_team_identifier_from_codesign_output("TeamIdentifier=not set\n"),
            None
        );

        for req in [codesign_requirement(Some("95865DATRD")), codesign_requirement(None)] {
            assert!(
                req.starts_with('='),
                "codesign -R requires a leading '=' for inline requirements, got: {req}"
            );
            assert!(req.contains("identifier \"com.whisp2.app\""));
            assert!(req.contains("field.1.2.840.113635.100.6.2.6"));
            assert!(req.contains("field.1.2.840.113635.100.6.1.13"));

            // Compile the requirement with macOS's real Security framework parser
            // (`csreq`) so syntax or prefix regressions fail immediately in CI.
            let out = std::process::Command::new("/usr/bin/csreq")
                .args(["-r", &req, "-t"])
                .output()
                .expect("failed to invoke /usr/bin/csreq");
            assert!(
                out.status.success(),
                "csreq rejected requirement '{req}': {}",
                String::from_utf8_lossy(&out.stderr)
            );
        }

        let pinned = codesign_requirement(Some("95865DATRD"));
        assert!(pinned.contains("subject.OU] = \"95865DATRD\""));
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
