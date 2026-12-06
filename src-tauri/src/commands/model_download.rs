use std::path::{Component, Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncWriteExt;
use uuid::Uuid;

use crate::config::persistence;
use crate::AppState;

const WHISPER_HF_REPO: &str = "ggerganov/whisper.cpp";
const WHISPER_HF_COMMIT: &str = "5359861c739e955e79d9a303bcbc70fb988958b1";
const PARAKEET_HF_REPO: &str = "istupakov/parakeet-tdt-0.6b-v3-onnx";
const PARAKEET_HF_COMMIT: &str = "8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const MAX_REDIRECT_HOPS: usize = 8;

#[derive(serde::Serialize, Clone)]
pub struct ModelInfo {
    pub name: String,
    pub filename: String,
    pub size_mb: u32,
    pub description: String,
}

struct WhisperCatalogEntry {
    name: &'static str,
    filename: &'static str,
    size_mb: u32,
    description: &'static str,
    sha256: &'static str,
    max_bytes: u64,
}

const WHISPER_CATALOG: &[WhisperCatalogEntry] = &[
    WhisperCatalogEntry {
        name: "tiny.en",
        filename: "ggml-tiny.en.bin",
        size_mb: 75,
        description: "Fastest, English only",
        sha256: "921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f",
        max_bytes: 90 * 1024 * 1024,
    },
    WhisperCatalogEntry {
        name: "base.en",
        filename: "ggml-base.en.bin",
        size_mb: 142,
        description: "Recommended, English only",
        sha256: "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002",
        max_bytes: 165 * 1024 * 1024,
    },
    WhisperCatalogEntry {
        name: "small.en",
        filename: "ggml-small.en.bin",
        size_mb: 466,
        description: "More accurate, English only",
        sha256: "c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d",
        max_bytes: 520 * 1024 * 1024,
    },
    WhisperCatalogEntry {
        name: "base",
        filename: "ggml-base.bin",
        size_mb: 142,
        description: "Multilingual base",
        sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
        max_bytes: 165 * 1024 * 1024,
    },
    WhisperCatalogEntry {
        name: "large-v3-turbo-q5_0",
        filename: "ggml-large-v3-turbo-q5_0.bin",
        size_mb: 547,
        description: "High accuracy, quantized",
        sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
        max_bytes: 620 * 1024 * 1024,
    },
    WhisperCatalogEntry {
        name: "large-v3-turbo",
        filename: "ggml-large-v3-turbo.bin",
        size_mb: 1600,
        description: "Best accuracy",
        sha256: "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69",
        max_bytes: 1750 * 1024 * 1024,
    },
];

fn model_catalog() -> Vec<ModelInfo> {
    WHISPER_CATALOG
        .iter()
        .map(|m| ModelInfo {
            name: m.name.to_string(),
            filename: m.filename.to_string(),
            size_mb: m.size_mb,
            description: m.description.to_string(),
        })
        .collect()
}

fn models_dir() -> anyhow::Result<PathBuf> {
    let dir = persistence::app_support_dir()?.join("models");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

struct ParakeetFileSpec {
    filename: &'static str,
    sha256: &'static str,
    max_bytes: u64,
}

/// A downloadable Parakeet model. Unlike Whisper's single `.bin`, a Parakeet
/// model is a set of ONNX files that must live together in one directory.
struct ParakeetModelInfo {
    /// Display name and the subdirectory (under `models/`) the files land in.
    name: &'static str,
    dir_name: &'static str,
    size_mb: u32,
    description: &'static str,
    /// HuggingFace repo + pinned commit SHA.
    hf_repo: &'static str,
    hf_commit: &'static str,
    /// The files to download and their pinned SHA-256 digests.
    files: &'static [ParakeetFileSpec],
}

fn parakeet_catalog() -> Vec<ParakeetModelInfo> {
    vec![ParakeetModelInfo {
        name: "parakeet-tdt-0.6b-v3",
        dir_name: "parakeet-tdt-0.6b-v3",
        size_mb: 685,
        description: "NVIDIA Parakeet, 25 languages, quantized (int8)",
        hf_repo: PARAKEET_HF_REPO,
        hf_commit: PARAKEET_HF_COMMIT,
        files: &[
            ParakeetFileSpec {
                filename: "encoder-model.int8.onnx",
                sha256: "6139d2fa7e1b086097b277c7149725edbab89cc7c7ae64b23c741be4055aff09",
                max_bytes: 700 * 1024 * 1024,
            },
            ParakeetFileSpec {
                filename: "decoder_joint-model.int8.onnx",
                sha256: "eea7483ee3d1a30375daedc8ed83e3960c91b098812127a0d99d1c8977667a70",
                max_bytes: 30 * 1024 * 1024,
            },
            ParakeetFileSpec {
                filename: "vocab.txt",
                sha256: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
                max_bytes: 2 * 1024 * 1024,
            },
        ],
    }]
}

fn is_trusted_hf_download_url(raw: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw) else {
        return false;
    };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    host == "huggingface.co"
        || host.ends_with(".huggingface.co")
        || host == "hf.co"
        || host.ends_with(".hf.co")
}

fn build_model_http_client() -> Result<reqwest::Client, String> {
    let policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_REDIRECT_HOPS {
            return attempt.error("too many redirects while downloading model");
        }
        if !is_trusted_hf_download_url(attempt.url().as_str()) {
            return attempt.error("refusing model download redirect to untrusted host");
        }
        attempt.follow()
    });
    reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(DOWNLOAD_TIMEOUT)
        .https_only(true)
        .redirect(policy)
        .build()
        .map_err(|e| format!("failed to build model HTTP client: {e}"))
}

fn is_single_safe_component(s: &str) -> bool {
    if s.is_empty()
        || s.contains('/')
        || s.contains('\\')
        || s.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return false;
    }
    let mut comps = Path::new(s).components();
    matches!(comps.next(), Some(Component::Normal(_))) && comps.next().is_none()
}

/// Resolve a stored Whisper `.bin` model path to an absolute path on disk.
///
/// Relative paths must be a single filename component confined under
/// `models_dir()` (blocking `..` traversal and subdirectories). On macOS,
/// absolute `.bin` paths (from the Settings custom file picker) are allowed
/// only when they contain no `..` traversal components and end in `.bin`.
/// On iOS, all model paths must be single filenames confined to `models_dir()`.
pub fn resolve_model_path(stored: &str) -> anyhow::Result<PathBuf> {
    let trimmed = stored.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        anyhow::bail!("Invalid model path.");
    }
    let p = Path::new(trimmed);
    if p.is_absolute() {
        if p.components()
            .any(|c| matches!(c, Component::ParentDir | Component::CurDir))
        {
            anyhow::bail!("Model path must not contain traversal segments.");
        }
        if p.extension().and_then(|s| s.to_str()) != Some("bin") {
            anyhow::bail!("Custom Whisper model path must end with .bin.");
        }
        #[cfg(target_os = "ios")]
        {
            // On iOS, allow an absolute path only when it stays strictly inside models_dir().
            let dir = models_dir()?;
            if p.parent() != Some(dir.as_path()) {
                anyhow::bail!("Model path on iOS must live inside Documents/models/.");
            }
        }
        return Ok(p.to_path_buf());
    }

    if !is_single_safe_component(trimmed) {
        anyhow::bail!("Relative model path must be a single filename under models/.");
    }
    if p.extension().and_then(|s| s.to_str()) != Some("bin") {
        anyhow::bail!("Whisper model filename must end with .bin.");
    }
    Ok(models_dir()?.join(trimmed))
}

/// Resolve a stored Parakeet model directory name strictly under `models_dir()`.
/// Parakeet models have no custom file picker, so absolute paths and traversal
/// segments are always rejected.
pub fn resolve_parakeet_model_path(stored: &str) -> anyhow::Result<PathBuf> {
    let trimmed = stored.trim();
    if !is_single_safe_component(trimmed) {
        anyhow::bail!("Parakeet model path must be a single directory name under models/.");
    }
    Ok(models_dir()?.join(trimmed))
}

/// Return the filename of the first `.bin` model found in `models_dir()`,
/// sorted alphabetically. Used on iOS to auto-pick a model after the data
/// container UUID rotates and the saved absolute path is stale.
pub fn scan_first_model_on_disk() -> anyhow::Result<Option<String>> {
    let dir = models_dir()?;
    let mut names: Vec<String> = std::fs::read_dir(&dir)?
        .filter_map(|e| e.ok())
        .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("bin"))
        .filter_map(|e| e.file_name().to_str().map(|s| s.to_string()))
        .collect();
    names.sort();
    Ok(names.into_iter().next())
}

#[derive(serde::Serialize, Clone)]
struct DownloadProgress {
    model_name: String,
    downloaded: u64,
    total: u64,
}

#[tauri::command]
pub fn list_whisper_models() -> Vec<ModelInfo> {
    model_catalog()
}

#[tauri::command]
pub fn get_models_dir() -> Result<String, String> {
    models_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_downloaded_models() -> Vec<String> {
    let Ok(dir) = models_dir() else {
        return vec![];
    };
    WHISPER_CATALOG
        .iter()
        .filter(|m| dir.join(m.filename).exists())
        .map(|m| m.name.to_string())
        .collect()
}

#[tauri::command]
pub async fn download_whisper_model(
    model_name: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let info = WHISPER_CATALOG
        .iter()
        .find(|m| m.name == model_name)
        .ok_or_else(|| format!("Unknown model: {model_name}"))?;

    let dir = models_dir().map_err(|e| e.to_string())?;
    let dest = dir.join(info.filename);

    if dest.exists() {
        return Ok(info.filename.to_string());
    }

    // Reset abort flag for this download
    let abort = Arc::clone(&state.download_abort);
    abort.store(false, Ordering::Relaxed);

    let url = format!(
        "https://huggingface.co/{WHISPER_HF_REPO}/resolve/{WHISPER_HF_COMMIT}/{}",
        info.filename
    );

    let client = build_model_http_client()?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| e.to_string())?;

    if !resp.status().is_success() {
        return Err(format!("HTTP {}: {}", resp.status(), info.filename));
    }

    let total = resp.content_length().unwrap_or(0);
    if total > info.max_bytes {
        return Err(format!(
            "Model '{}' exceeds expected size limit ({total} > {} bytes).",
            info.filename, info.max_bytes
        ));
    }

    let dest_tmp = dir.join(format!("{}.{}.tmp", info.filename, Uuid::new_v4()));
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&dest_tmp)
        .await
        .map_err(|e| e.to_string())?;

    let mut hasher = Sha256::new();
    let mut stream = resp.bytes_stream();
    let mut downloaded: u64 = 0;
    let mut last_emit: u64 = 0;
    const EMIT_EVERY: u64 = 2 * 1024 * 1024; // 2 MB

    while let Some(chunk) = stream.next().await {
        if abort.load(Ordering::Relaxed) {
            drop(file);
            let _ = tokio::fs::remove_file(&dest_tmp).await;
            return Err("Download aborted".into());
        }
        let chunk = chunk.map_err(|e| e.to_string())?;
        downloaded = downloaded.saturating_add(chunk.len() as u64);
        if downloaded > info.max_bytes {
            drop(file);
            let _ = tokio::fs::remove_file(&dest_tmp).await;
            return Err(format!(
                "Model '{}' exceeded expected size limit ({} bytes).",
                info.filename, info.max_bytes
            ));
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;

        if total > 0 && (downloaded - last_emit >= EMIT_EVERY || downloaded == total) {
            last_emit = downloaded;
            let _ = app_handle.emit(
                "model_download_progress",
                DownloadProgress {
                    model_name: model_name.clone(),
                    downloaded,
                    total,
                },
            );
        }
    }

    file.flush().await.map_err(|e| e.to_string())?;
    drop(file);

    let actual_sha = format!("{:x}", hasher.finalize());
    if actual_sha != info.sha256 {
        let _ = tokio::fs::remove_file(&dest_tmp).await;
        return Err(format!(
            "Model integrity check failed for {} (SHA-256 mismatch).",
            info.filename
        ));
    }

    tokio::fs::rename(&dest_tmp, &dest)
        .await
        .map_err(|e| e.to_string())?;

    Ok(info.filename.to_string())
}

#[tauri::command]
pub fn abort_model_download(state: State<'_, AppState>) {
    state.download_abort.store(true, Ordering::Relaxed);
}

#[tauri::command]
pub fn list_parakeet_models() -> Vec<ModelInfo> {
    parakeet_catalog()
        .into_iter()
        .map(|m| ModelInfo {
            name: m.name.to_string(),
            filename: m.dir_name.to_string(),
            size_mb: m.size_mb,
            description: m.description.to_string(),
        })
        .collect()
}

/// Names of Parakeet models whose weight directory holds every required file.
#[tauri::command]
pub fn get_downloaded_parakeet_models() -> Vec<String> {
    let Ok(dir) = models_dir() else {
        return vec![];
    };
    parakeet_catalog()
        .into_iter()
        .filter(|m| {
            let model_dir = dir.join(m.dir_name);
            m.files.iter().all(|f| model_dir.join(f.filename).exists())
        })
        .map(|m| m.name.to_string())
        .collect()
}

/// Whether the given stored Parakeet model dir name holds a complete set of
/// weight files.
#[cfg(target_os = "macos")]
pub fn parakeet_model_is_complete(stored: &str) -> bool {
    let Ok(model_dir) = resolve_parakeet_model_path(stored) else {
        return false;
    };
    if let Some(info) = parakeet_catalog().iter().find(|m| m.dir_name == stored) {
        info.files.iter().all(|f| model_dir.join(f.filename).exists())
    } else {
        model_dir.join("vocab.txt").exists()
            && std::fs::read_dir(&model_dir)
                .map(|rd| {
                    rd.filter_map(|e| e.ok()).any(|e| {
                        e.path()
                            .file_name()
                            .and_then(|n| n.to_str())
                            .map(|n| n.starts_with("encoder") && n.ends_with(".onnx"))
                            .unwrap_or(false)
                    })
                })
                .unwrap_or(false)
    }
}

/// Download all ONNX files for a Parakeet model into `models/<dir_name>/` from
/// the pinned Hugging Face commit and verify each file's SHA-256 digest before
/// committing it to disk.
#[tauri::command]
pub async fn download_parakeet_model(
    model_name: String,
    app_handle: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let catalog = parakeet_catalog();
    let info = catalog
        .iter()
        .find(|m| m.name == model_name)
        .ok_or_else(|| format!("Unknown Parakeet model: {model_name}"))?;

    let model_dir = models_dir().map_err(|e| e.to_string())?.join(info.dir_name);
    std::fs::create_dir_all(&model_dir).map_err(|e| e.to_string())?;

    // Already complete?
    if info.files.iter().all(|f| model_dir.join(f.filename).exists()) {
        return Ok(info.dir_name.to_string());
    }

    let abort = Arc::clone(&state.download_abort);
    abort.store(false, Ordering::Relaxed);

    let client = build_model_http_client()?;

    // Fetch each file's size first so progress reflects the whole model.
    let mut file_sizes: Vec<u64> = Vec::with_capacity(info.files.len());
    for file in info.files {
        let url = format!(
            "https://huggingface.co/{}/resolve/{}/{}",
            info.hf_repo, info.hf_commit, file.filename
        );
        let resp = client
            .head(&url)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}: {}", resp.status(), file.filename));
        }
        let len = resp.content_length().unwrap_or(0);
        if len > file.max_bytes {
            return Err(format!(
                "Parakeet file '{}' exceeds expected size limit.",
                file.filename
            ));
        }
        file_sizes.push(len);
    }
    let total: u64 = file_sizes.iter().sum();

    let mut downloaded: u64 = 0;
    let mut last_emit: u64 = 0;
    const EMIT_EVERY: u64 = 2 * 1024 * 1024; // 2 MB

    for (i, file) in info.files.iter().enumerate() {
        let dest = model_dir.join(file.filename);
        if dest.exists() {
            downloaded += file_sizes[i];
            continue;
        }

        let url = format!(
            "https://huggingface.co/{}/resolve/{}/{}",
            info.hf_repo, info.hf_commit, file.filename
        );
        let resp = client.get(&url).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}: {}", resp.status(), file.filename));
        }

        let dest_tmp = model_dir.join(format!("{}.{}.tmp", file.filename, Uuid::new_v4()));
        let mut out = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&dest_tmp)
            .await
            .map_err(|e| e.to_string())?;

        let mut hasher = Sha256::new();
        let mut file_bytes: u64 = 0;
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            if abort.load(Ordering::Relaxed) {
                drop(out);
                let _ = tokio::fs::remove_file(&dest_tmp).await;
                return Err("Download aborted".into());
            }
            let chunk = chunk.map_err(|e| e.to_string())?;
            file_bytes = file_bytes.saturating_add(chunk.len() as u64);
            if file_bytes > file.max_bytes {
                drop(out);
                let _ = tokio::fs::remove_file(&dest_tmp).await;
                return Err(format!(
                    "Parakeet file '{}' exceeded expected size limit.",
                    file.filename
                ));
            }
            hasher.update(&chunk);
            out.write_all(&chunk).await.map_err(|e| e.to_string())?;
            downloaded += chunk.len() as u64;

            if total > 0 && (downloaded - last_emit >= EMIT_EVERY || downloaded >= total) {
                last_emit = downloaded;
                let _ = app_handle.emit(
                    "model_download_progress",
                    DownloadProgress {
                        model_name: model_name.clone(),
                        downloaded,
                        total,
                    },
                );
            }
        }

        out.flush().await.map_err(|e| e.to_string())?;
        drop(out);

        let actual_sha = format!("{:x}", hasher.finalize());
        if actual_sha != file.sha256 {
            let _ = tokio::fs::remove_file(&dest_tmp).await;
            return Err(format!(
                "Parakeet integrity check failed for {} (SHA-256 mismatch).",
                file.filename
            ));
        }

        tokio::fs::rename(&dest_tmp, &dest)
            .await
            .map_err(|e| e.to_string())?;
    }

    Ok(info.dir_name.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whisper_model_path_rejects_traversal_and_non_bin() {
        assert!(resolve_model_path("../config.json").is_err());
        assert!(resolve_model_path("subdir/ggml-tiny.bin").is_err());
        assert!(resolve_model_path("not-a-bin.txt").is_err());
        assert!(resolve_model_path("/tmp/../etc/passwd.bin").is_err());
        assert!(resolve_model_path("/tmp/not-a-bin.txt").is_err());
        assert!(resolve_model_path("").is_err());

        assert!(resolve_model_path("ggml-tiny.en.bin").is_ok());
        #[cfg(not(target_os = "ios"))]
        assert!(resolve_model_path("/Users/example/models/custom.bin").is_ok());
    }

    #[test]
    fn parakeet_model_path_rejects_absolute_and_traversal() {
        assert!(resolve_parakeet_model_path("parakeet-tdt-0.6b-v3").is_ok());
        assert!(resolve_parakeet_model_path("../parakeet").is_err());
        assert!(resolve_parakeet_model_path("/tmp/parakeet").is_err());
        assert!(resolve_parakeet_model_path("a/b").is_err());
        assert!(resolve_parakeet_model_path("").is_err());
    }

    #[test]
    fn hf_redirect_validator_only_allows_https_hf_hosts() {
        assert!(is_trusted_hf_download_url(
            "https://huggingface.co/ggerganov/whisper.cpp/resolve/abc/ggml-tiny.en.bin"
        ));
        assert!(is_trusted_hf_download_url(
            "https://cdn-lfs.hf.co/repos/123/456"
        ));
        assert!(is_trusted_hf_download_url(
            "https://cas-bridge.xethub.hf.co/xet-bridge-us/123"
        ));
        assert!(!is_trusted_hf_download_url(
            "http://huggingface.co/ggerganov/whisper.cpp/resolve/abc/ggml-tiny.en.bin"
        ));
        assert!(!is_trusted_hf_download_url(
            "https://evil-hf.co/model.bin"
        ));
    }
}
