//! C ABI exports for Swift callers (iOS AppIntent).
//!
//! The iOS AppIntent (`WhispIntent.swift`) runs in the host app's process
//! because `openAppWhenRun: true` is set, which means it can call symbols
//! statically linked into `whisp_rs_lib.a` via `@_silgen_name`.
//!
//! `whisp_transcribe_and_record_wav` routes through the same Rust pipeline
//! (`pipeline::transcribe_and_record`) used by Tauri commands, sharing one
//! `WhisperCtxCache`, `SqlitePool`, `AppConfig`, and Tokio runtime.

use std::ffi::{c_char, CStr, CString};
use std::ptr;
use std::sync::{Arc, OnceLock, RwLock};
use tokio::sync::Mutex;

use crate::transcription::providers::local_whisper::{LocalWhisperProvider, WhisperCtxCache};
use crate::AppState;

struct HostContext {
    rt: tokio::runtime::Handle,
    state: Arc<AppState>,
    app_handle: tauri::AppHandle,
}

static HOST_CTX: OnceLock<RwLock<Option<HostContext>>> = OnceLock::new();

fn host_ctx_lock() -> &'static RwLock<Option<HostContext>> {
    HOST_CTX.get_or_init(|| RwLock::new(None))
}

/// Process-wide `WhisperContext` cache shared between `AppState` and C-FFI
/// callers so on-device Whisper models are loaded once and cache invalidation
/// in Settings applies everywhere.
pub fn shared_whisper_ctx() -> WhisperCtxCache {
    static CACHE: OnceLock<WhisperCtxCache> = OnceLock::new();
    CACHE
        .get_or_init(|| Arc::new(Mutex::new((None, None))))
        .clone()
}

/// Registers the running Tauri host's Tokio runtime, `AppState`, and
/// `AppHandle` so FFI calls from Swift reuse the live config, SQLite pool,
/// and WebView event bus.
pub fn register_host_context(
    rt: tokio::runtime::Handle,
    state: Arc<AppState>,
    app_handle: tauri::AppHandle,
) {
    if let Ok(mut guard) = host_ctx_lock().write() {
        *guard = Some(HostContext {
            rt,
            state,
            app_handle,
        });
    }
}

fn block_on_handle<F>(handle: &tokio::runtime::Handle, fut: F) -> F::Output
where
    F: std::future::Future + Send,
    F::Output: Send,
{
    if tokio::runtime::Handle::try_current().is_ok() {
        std::thread::scope(|s| {
            s.spawn(|| handle.block_on(fut))
                .join()
                .expect("ffi worker thread panicked")
        })
    } else {
        handle.block_on(fut)
    }
}

/// Pre-warm the local Whisper model so the first user-visible AppIntent
/// invocation doesn't pay the ~1s mmap + Metal warmup cost.
pub async fn warm_local_whisper(
    model_path: String,
    language: Option<String>,
) -> anyhow::Result<()> {
    let model_path = crate::commands::model_download::resolve_model_path(&model_path)?
        .to_string_lossy()
        .into_owned();
    let provider = LocalWhisperProvider {
        model_path,
        ctx_cache: shared_whisper_ctx(),
        language,
    };
    provider.ensure_loaded().await
}

/// Unified iOS transcription entry point called from Swift `WhispRecorder`.
///
/// Reads the 16 kHz mono WAV file at `wav_path`, routes it through the active
/// provider configured in `AppConfig` (OpenAI, Groq, Gemini, or Local Whisper)
/// with 3-attempt retry, applies dictionary substitutions, saves and prunes
/// SQLite history, emits `transcription_result` to the Tauri WebView, and
/// returns the final transcript as a heap-allocated UTF-8 C string.
///
/// # Safety
/// `wav_path` must point to a valid NUL-terminated UTF-8 string. `err_out`
/// (if non-null) must point to a writable `*mut c_char`. Returned strings must
/// be freed with `whisp_free_string`.
#[no_mangle]
pub unsafe extern "C" fn whisp_transcribe_and_record_wav(
    wav_path: *const c_char,
    err_out: *mut *mut c_char,
) -> *mut c_char {
    let write_err = |msg: String| {
        if !err_out.is_null() {
            let safe_msg = msg.replace('\0', " ");
            if let Ok(c) = CString::new(safe_msg) {
                *err_out = c.into_raw();
            }
        }
    };

    let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
        || -> Result<String, String> {
            if wav_path.is_null() {
                return Err("wav_path must not be null".to_string());
            }
            let wav_path_str = CStr::from_ptr(wav_path)
                .to_str()
                .map_err(|e| format!("wav_path utf-8: {e}"))?
                .to_string();

            let wav_bytes =
                std::fs::read(&wav_path_str).map_err(|e| format!("read {wav_path_str}: {e}"))?;

            let host_opt = host_ctx_lock().read().ok().and_then(|g| {
                g.as_ref().map(|h| {
                    (
                        h.rt.clone(),
                        Arc::clone(&h.state),
                        h.app_handle.clone(),
                    )
                })
            });

            if let Some((rt, state, app_handle)) = host_opt {
                use tauri::Emitter;
                let config = state.config.read().unwrap().clone();
                let db = state.db.clone();
                let whisper_ctx = Arc::clone(&state.whisper_ctx);
                #[cfg(target_os = "macos")]
                let parakeet_ctx = Arc::clone(&state.parakeet_ctx);

                let text = block_on_handle(&rt, async move {
                    crate::pipeline::transcribe_and_record(
                        &config,
                        &db,
                        wav_bytes,
                        None,
                        whisper_ctx,
                        #[cfg(target_os = "macos")]
                        parakeet_ctx,
                    )
                    .await
                })
                .map_err(|e| e.to_string())?;

                let _ = app_handle.emit("transcription_result", &text);
                Ok(text)
            } else {
                // Fallback when called outside a running Tauri setup (e.g. isolated tests).
                let config = crate::config::persistence::load().unwrap_or_default();
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|e| format!("tokio runtime: {e}"))?;

                rt.block_on(async move {
                    let db_path = crate::config::persistence::app_support_dir()?
                        .join("history.db");
                    let db_opts = sqlx::sqlite::SqliteConnectOptions::new()
                        .filename(&db_path)
                        .create_if_missing(true);
                    let db = sqlx::SqlitePool::connect_with(db_opts).await?;
                    crate::history::store::create_schema(&db).await?;

                    crate::pipeline::transcribe_and_record(
                        &config,
                        &db,
                        wav_bytes,
                        None,
                        shared_whisper_ctx(),
                        #[cfg(target_os = "macos")]
                        Arc::new(Mutex::new((None, None))),
                    )
                    .await
                })
                .map_err(|e| e.to_string())
            }
        },
    ));

    match caught {
        Ok(Ok(text)) => match CString::new(text) {
            Ok(c) => c.into_raw(),
            Err(_) => {
                write_err("transcription output contained interior NUL byte".to_string());
                ptr::null_mut()
            }
        },
        Ok(Err(msg)) => {
            write_err(msg);
            ptr::null_mut()
        }
        Err(_) => {
            write_err("internal panic in whisp_transcribe_and_record_wav".to_string());
            ptr::null_mut()
        }
    }
}

/// Returns whether the user has enabled the completion chime in Settings.
#[no_mangle]
pub extern "C" fn whisp_should_play_completion_sound() -> bool {
    if let Ok(guard) = host_ctx_lock().read() {
        if let Some(ref host) = *guard {
            if let Ok(cfg) = host.state.config.read() {
                return cfg.play_completion_sound;
            }
        }
    }
    crate::config::persistence::load()
        .map(|c| c.play_completion_sound)
        .unwrap_or(true)
}

/// Direct local-Whisper WAV transcription entry point.
///
/// # Safety
/// All pointer arguments must point to valid NUL-terminated UTF-8 strings,
/// or be null where the signature allows. `err_out` (if non-null) must point
/// to a writable `*mut c_char`.
#[no_mangle]
pub unsafe extern "C" fn whisp_transcribe_local_wav(
    wav_path: *const c_char,
    model_path: *const c_char,
    language: *const c_char,
    err_out: *mut *mut c_char,
) -> *mut c_char {
    let write_err = |msg: String| {
        if !err_out.is_null() {
            let safe_msg = msg.replace('\0', " ");
            if let Ok(c) = CString::new(safe_msg) {
                *err_out = c.into_raw();
            }
        }
    };

    let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
        || -> Result<String, String> {
            if wav_path.is_null() || model_path.is_null() {
                return Err("wav_path and model_path must not be null".to_string());
            }
            let wav_path = CStr::from_ptr(wav_path)
                .to_str()
                .map_err(|e| format!("wav_path utf-8: {e}"))?
                .to_string();
            let model_path_in = CStr::from_ptr(model_path)
                .to_str()
                .map_err(|e| format!("model_path utf-8: {e}"))?
                .to_string();
            let model_path =
                crate::commands::model_download::resolve_model_path(&model_path_in)
                    .map_err(|e| format!("resolve model_path {model_path_in}: {e}"))?
                    .to_string_lossy()
                    .into_owned();
            let language = if language.is_null() {
                None
            } else {
                let raw = CStr::from_ptr(language)
                    .to_str()
                    .map_err(|e| format!("language utf-8: {e}"))?;
                crate::config::validation::validate_language(Some(raw))
                    .map_err(|e| format!("invalid language: {e}"))?
                    .map(|s| s.to_string())
            };

            let wav_bytes =
                std::fs::read(&wav_path).map_err(|e| format!("read {wav_path}: {e}"))?;

            let provider = LocalWhisperProvider {
                model_path,
                ctx_cache: shared_whisper_ctx(),
                language,
            };

            let host_rt = host_ctx_lock()
                .read()
                .ok()
                .and_then(|g| g.as_ref().map(|h| h.rt.clone()));
            if let Some(rt) = host_rt {
                block_on_handle(&rt, provider.transcribe(wav_bytes))
                    .map_err(|e| format!("transcribe: {e}"))
            } else {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|e| format!("tokio runtime: {e}"))?;
                rt.block_on(provider.transcribe(wav_bytes))
                    .map_err(|e| format!("transcribe: {e}"))
            }
        },
    ));

    match caught {
        Ok(Ok(text)) => match CString::new(text) {
            Ok(c) => c.into_raw(),
            Err(_) => {
                write_err("transcription output contained interior NUL byte".to_string());
                ptr::null_mut()
            }
        },
        Ok(Err(msg)) => {
            write_err(msg);
            ptr::null_mut()
        }
        Err(_) => {
            write_err("internal panic in whisp_transcribe_local_wav".to_string());
            ptr::null_mut()
        }
    }
}

/// Frees a C string previously returned by `whisp_transcribe_and_record_wav`
/// or `whisp_transcribe_local_wav`.
///
/// # Safety
/// `s` must either be null or have been returned by a prior Whisp FFI call
/// and not yet freed.
#[no_mangle]
pub unsafe extern "C" fn whisp_free_string(s: *mut c_char) {
    if !s.is_null() {
        drop(CString::from_raw(s));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_whisper_ctx_returns_same_arc_instance() {
        let a = shared_whisper_ctx();
        let b = shared_whisper_ctx();
        assert!(Arc::ptr_eq(&a, &b));
    }

    #[test]
    fn whisp_transcribe_and_record_wav_rejects_null_path() {
        let mut err_ptr: *mut c_char = ptr::null_mut();
        let out = unsafe { whisp_transcribe_and_record_wav(ptr::null(), &mut err_ptr) };
        assert!(out.is_null());
        assert!(!err_ptr.is_null());
        let err_msg = unsafe { CStr::from_ptr(err_ptr).to_string_lossy().into_owned() };
        unsafe { whisp_free_string(err_ptr) };
        assert!(err_msg.contains("wav_path must not be null"), "got: {err_msg}");
    }

    #[test]
    fn whisp_transcribe_and_record_wav_reports_missing_file() {
        let path = CString::new("/nonexistent/whisp_missing_test.wav").unwrap();
        let mut err_ptr: *mut c_char = ptr::null_mut();
        let out = unsafe { whisp_transcribe_and_record_wav(path.as_ptr(), &mut err_ptr) };
        assert!(out.is_null());
        assert!(!err_ptr.is_null());
        let err_msg = unsafe { CStr::from_ptr(err_ptr).to_string_lossy().into_owned() };
        unsafe { whisp_free_string(err_ptr) };
        assert!(err_msg.contains("whisp_missing_test.wav"), "got: {err_msg}");
    }
}
