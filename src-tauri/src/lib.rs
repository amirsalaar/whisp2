use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, RwLock};
use tokio::sync::mpsc;

use crate::config::models::AppConfig;
use crate::hotkey::mode::RecordingCommand;

#[cfg(target_os = "macos")]
use crate::hotkey::mode::HotkeyEvent;

pub mod audio;
pub mod commands;
pub mod config;
pub mod correction;
pub mod ffi;
pub mod history;
pub mod hotkey;
pub mod hud;
pub mod keychain;
pub mod logging;
pub mod permissions;
pub mod pipeline;
pub mod transcription;

#[cfg(target_os = "macos")]
pub mod app_context;
#[cfg(target_os = "macos")]
pub mod injection;
#[cfg(target_os = "macos")]
pub mod lifecycle;
#[cfg(target_os = "macos")]
pub mod tray;
#[cfg(target_os = "macos")]
pub mod updater;

#[cfg(test)]
pub(crate) mod test_support;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<RwLock<AppConfig>>,
    pub db: sqlx::SqlitePool,
    pub hotkey_mask: Arc<AtomicU64>,
    pub whisper_ctx: crate::transcription::providers::local_whisper::WhisperCtxCache,
    #[cfg(target_os = "macos")]
    pub parakeet_ctx: crate::transcription::providers::parakeet::ParakeetCtxCache,
    pub download_abort: Arc<AtomicBool>,
    pub recording_cmd_tx: mpsc::Sender<RecordingCommand>,
    #[cfg(target_os = "macos")]
    pub hotkey_event_tx: std::sync::mpsc::SyncSender<HotkeyEvent>,
    #[cfg(target_os = "macos")]
    pub pending_update: Arc<RwLock<Option<crate::updater::UpdateInfo>>>,
    #[cfg(target_os = "macos")]
    pub update_in_progress: Arc<AtomicBool>,
    #[cfg(target_os = "macos")]
    pub recording_busy: Arc<AtomicBool>,
}

/// App entry point called by both `main.rs` (desktop) and the iOS/Android `mobile_entry_point`.
/// All Tauri builder setup lives here so the iOS linker can find the required runtime symbols.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use sqlx::sqlite::SqliteConnectOptions;
    use sqlx::SqlitePool;
    #[cfg(target_os = "macos")]
    use tokio::sync::Mutex as TokioMutex;

    logging::init_logging();

    let rt = tokio::runtime::Runtime::new().expect("failed to create Tokio runtime");
    rt.block_on(async {
        let config = config::persistence::load().unwrap_or_default();

        let db_path = config::persistence::app_support_dir()
            .expect("cannot determine app support dir")
            .join("history.db");

        let db_options = SqliteConnectOptions::new()
            .filename(&db_path)
            .create_if_missing(true);

        let db = SqlitePool::connect_with(db_options)
            .await
            .expect("failed to open SQLite database");

        history::store::create_schema(&db)
            .await
            .expect("failed to create history schema");

        let (cmd_tx, cmd_rx) = mpsc::channel::<RecordingCommand>(8);

        #[cfg(target_os = "macos")]
        let hotkey = config.hotkey.clone();
        #[cfg(target_os = "macos")]
        let (hotkey_tx, hotkey_rx) = std::sync::mpsc::sync_channel::<HotkeyEvent>(64);

        let app_state = AppState {
            config: Arc::new(RwLock::new(config)),
            db,
            hotkey_mask: Arc::new(AtomicU64::new(0)),
            whisper_ctx: ffi::shared_whisper_ctx(),
            #[cfg(target_os = "macos")]
            parakeet_ctx: Arc::new(TokioMutex::new((None, None))),
            download_abort: Arc::new(AtomicBool::new(false)),
            recording_cmd_tx: cmd_tx,
            #[cfg(target_os = "macos")]
            hotkey_event_tx: hotkey_tx.clone(),
            #[cfg(target_os = "macos")]
            pending_update: Arc::new(RwLock::new(None)),
            #[cfg(target_os = "macos")]
            update_in_progress: Arc::new(AtomicBool::new(false)),
            #[cfg(target_os = "macos")]
            recording_busy: Arc::new(AtomicBool::new(false)),
        };

        let state_arc = Arc::new(app_state.clone());

        let mut builder = tauri::Builder::default()
            .plugin(tauri_plugin_dialog::init())
            .manage(app_state)
            .on_window_event(|_window, _event| {
                // Closing the settings window must not quit the app on macOS.
                #[cfg(target_os = "macos")]
                if _window.label() == "settings" {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = _event {
                        api.prevent_close();
                        let _ = _window.hide();
                    }
                }
            })
            .invoke_handler(tauri::generate_handler![
                commands::config::get_config,
                commands::config::set_config,
                commands::config::get_api_key,
                commands::config::set_api_key,
                commands::config::delete_api_key,
                commands::history::get_history,
                commands::history::get_history_page,
                commands::history::delete_history_entry,
                commands::history::clear_history,
                commands::permissions::check_accessibility,
                commands::permissions::open_accessibility_settings,
                commands::permissions::check_microphone,
                commands::permissions::request_microphone,
                commands::permissions::open_microphone_settings,
                commands::permissions::check_input_monitoring,
                commands::permissions::request_input_monitoring,
                commands::permissions::open_input_monitoring_settings,
                commands::config::open_model_url,
                commands::dictionary::get_dictionary,
                commands::dictionary::add_dictionary_entry,
                commands::dictionary::remove_dictionary_entry,
                commands::model_download::list_whisper_models,
                commands::model_download::get_models_dir,
                commands::model_download::get_downloaded_models,
                commands::model_download::download_whisper_model,
                commands::model_download::abort_model_download,
                commands::model_download::list_parakeet_models,
                commands::model_download::get_downloaded_parakeet_models,
                commands::model_download::download_parakeet_model,
                commands::audio::list_audio_input_devices,
                commands::audio::start_recording_mobile,
                commands::audio::stop_recording_mobile,
                commands::config::get_platform,
                commands::config::reset_app_data,
                commands::shortcut::install_shortcut,
                commands::diagnostics::read_ios_log,
                commands::diagnostics::clear_ios_log,
                commands::diagnostics::read_recent_logs,
                commands::diagnostics::open_log_dir,
                commands::hud::hud_start_recording,
                commands::hud::hud_stop_recording,
                commands::hud::hud_cancel_recording,
                commands::hud::hud_save_position,
                commands::hud::hud_snap_to_edge,
                commands::hud::hud_cancel_snap,
                commands::hud::hud_current_state,
                commands::hud::hud_current_dock,
                commands::updater::get_app_version,
                commands::updater::get_pending_update,
                commands::updater::check_for_updates,
                commands::updater::install_update,
                commands::updater::skip_update_version,
                commands::updater::open_release_url,
            ]);

        #[cfg(target_os = "macos")]
        {
            use tauri::Manager;
            builder = builder.setup(move |app| {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                lifecycle::install_quit_guard();
                let app_handle = app.handle().clone();

                ffi::register_host_context(
                    tokio::runtime::Handle::current(),
                    Arc::clone(&state_arc),
                    app_handle.clone(),
                );

                tray::setup_menus_and_tray(app)?;

                if permissions::has_accessibility() {
                    if !permissions::has_input_monitoring() {
                        tracing::warn!("Input Monitoring not granted, CGEventTap may be disabled");
                    }
                    if let Err(e) = hotkey::event_tap::install(
                        hotkey,
                        hotkey_tx,
                        Arc::clone(&state_arc.hotkey_mask),
                    ) {
                        tracing::error!("CGEventTap install failed: {}", e);
                    }
                } else {
                    tracing::warn!("Accessibility not granted, hotkey recording disabled");
                }

                pipeline::spawn_tasks(app_handle, state_arc.clone(), hotkey_rx, cmd_rx);

                {
                    use config::models::TranscriptionProvider;
                    let cfg = state_arc.config.read().unwrap().clone();
                    let needs_setup = match &cfg.provider {
                        TranscriptionProvider::OpenAI => {
                            matches!(keychain::exists("openai_api_key"), Ok(false))
                        }
                        TranscriptionProvider::Groq => {
                            matches!(keychain::exists("groq_api_key"), Ok(false))
                        }
                        TranscriptionProvider::Gemini => {
                            matches!(keychain::exists("gemini_api_key"), Ok(false))
                        }
                        TranscriptionProvider::LocalWhisper => {
                            match cfg.local_whisper_model_path.as_deref() {
                                None => true,
                                Some(name) => !commands::model_download::resolve_model_path(name)
                                    .map(|p| p.exists())
                                    .unwrap_or(false),
                            }
                        }
                        TranscriptionProvider::Parakeet => {
                            match cfg.parakeet_model_path.as_deref() {
                                None => true,
                                Some(name) => {
                                    !commands::model_download::parakeet_model_is_complete(name)
                                }
                            }
                        }
                    };
                    if needs_setup {
                        if let Some(w) = app.get_webview_window("settings") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                }
                Ok(())
            });
        }

        #[cfg(not(target_os = "macos"))]
        {
            builder = builder.setup(move |app| {
                let app_handle = app.handle().clone();
                ffi::register_host_context(
                    tokio::runtime::Handle::current(),
                    Arc::clone(&state_arc),
                    app_handle.clone(),
                );
                tokio::spawn(pipeline::spawn_mobile_audio_task(
                    app_handle,
                    state_arc.clone(),
                    cmd_rx,
                ));

                #[cfg(target_os = "ios")]
                {
                    use config::models::TranscriptionProvider;
                    let cfg_now = state_arc.config.read().unwrap().clone();
                    if matches!(cfg_now.provider, TranscriptionProvider::LocalWhisper) {
                        let saved_ok = cfg_now
                            .local_whisper_model_path
                            .as_deref()
                            .and_then(|s| commands::model_download::resolve_model_path(s).ok())
                            .map(|p| p.exists())
                            .unwrap_or(false);

                        let resolved_name = if saved_ok {
                            cfg_now.local_whisper_model_path.clone()
                        } else {
                            match commands::model_download::scan_first_model_on_disk() {
                                Ok(Some(name)) => {
                                    let mut new_cfg = cfg_now.clone();
                                    new_cfg.local_whisper_model_path = Some(name.clone());
                                    {
                                        let mut w = state_arc.config.write().unwrap();
                                        *w = new_cfg.clone();
                                    }
                                    if let Err(e) = config::persistence::save(&new_cfg) {
                                        tracing::warn!("auto-pick save failed: {e}");
                                    } else {
                                        tracing::info!("auto-picked Whisper model: {name}");
                                    }
                                    Some(name)
                                }
                                Ok(None) => None,
                                Err(e) => {
                                    tracing::warn!("scan_first_model_on_disk failed: {e}");
                                    None
                                }
                            }
                        };

                        if let Some(name) = resolved_name {
                            let language = cfg_now.language.clone();
                            tokio::spawn(async move {
                                if let Err(e) =
                                    crate::ffi::warm_local_whisper(name, language).await
                                {
                                    tracing::warn!("Whisper pre-warm failed: {e}");
                                }
                            });
                        }
                    }
                }

                Ok(())
            });
        }

        builder
            .run(tauri::generate_context!())
            .expect("error running Whisp");
    });
}
