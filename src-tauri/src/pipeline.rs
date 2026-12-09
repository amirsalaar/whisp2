//! Shared audio classification, post-transcription pipeline, and platform
//! recording tasks (macOS desktop + iOS mobile).

use std::sync::Arc;
use tokio::sync::mpsc;

use crate::audio::capture;
use crate::config::models::AppConfig;
use crate::hotkey::mode::RecordingCommand;
use crate::transcription::manager;
use crate::transcription::providers::local_whisper::WhisperCtxCache;
#[cfg(target_os = "macos")]
use crate::transcription::providers::parakeet::ParakeetCtxCache;
use crate::AppState;

#[cfg(target_os = "macos")]
use crate::config::models::RecordingMode;
#[cfg(target_os = "macos")]
use crate::hotkey::mode::{HotkeyEvent, RecordingState};

/// Below this RMS energy, a recording is treated as silence and skipped to
/// avoid Whisper hallucinating filler like "Thank you." on quiet audio.
/// True silence/room noise is ~0.001-0.002; soft speech is typically >0.01.
/// 0.003 clears noise while keeping quiet-mic recordings.
pub const SILENCE_RMS_THRESHOLD: f32 = 0.003;

/// Below this, the device delivered essentially digital silence: a dead/wrong
/// mic, a muted input, a silent virtual driver, or denied Microphone permission.
/// This is reported loudly, unlike the merely-quiet band between this and
/// SILENCE_RMS_THRESHOLD which is skipped silently to avoid hallucinations.
pub const DEAD_MIC_RMS_THRESHOLD: f32 = 0.0005;

/// How a captured clip's loudness should be handled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioLevel {
    /// ~Digital silence: the device produced no real signal. Report loudly.
    DeadMic,
    /// Quiet enough to be room noise, not speech. Skip silently (anti-hallucination).
    Silent,
    /// Real signal present, transcribe.
    Speech,
}

pub fn classify_rms(rms: f32) -> AudioLevel {
    if rms < DEAD_MIC_RMS_THRESHOLD {
        AudioLevel::DeadMic
    } else if rms < SILENCE_RMS_THRESHOLD {
        AudioLevel::Silent
    } else {
        AudioLevel::Speech
    }
}

/// Shared post-capture pipeline used by desktop `audio_task`, mobile
/// `spawn_mobile_audio_task`, and the iOS Action Button FFI bridge:
///
/// 1. Routes `wav_bytes` to the configured provider via `manager::transcribe`.
/// 2. Applies whole-word dictionary substitutions (`correction::dictionary::apply`).
/// 3. Persists to SQLite `history` and enforces `max_history_entries` retention.
pub async fn transcribe_and_record(
    config: &AppConfig,
    db: &sqlx::SqlitePool,
    wav_bytes: Vec<u8>,
    source_app: Option<&str>,
    whisper_ctx: WhisperCtxCache,
    #[cfg(target_os = "macos")] parakeet_ctx: ParakeetCtxCache,
) -> anyhow::Result<String> {
    let raw_text = manager::transcribe(
        config,
        wav_bytes,
        whisper_ctx,
        #[cfg(target_os = "macos")]
        parakeet_ctx,
    )
    .await?;

    tracing::info!("transcribed {} chars", raw_text.chars().count());
    let text = crate::correction::dictionary::apply(raw_text);

    if config.save_history {
        let provider_name = format!("{:?}", config.provider);
        if let Err(e) = crate::history::store::insert(db, &text, source_app, &provider_name).await {
            tracing::warn!("history insert failed: {}", e);
        } else if let Some(max) = config.max_history_entries {
            if let Err(e) = crate::history::store::prune(db, max).await {
                tracing::warn!("history prune failed: {}", e);
            }
        }
    }

    Ok(text)
}

/// Spawns all background async tasks on macOS. Called once inside Tauri's `setup` hook.
#[cfg(target_os = "macos")]
pub fn spawn_tasks(
    app_handle: tauri::AppHandle,
    state: Arc<AppState>,
    hotkey_rx: std::sync::mpsc::Receiver<HotkeyEvent>,
    cmd_rx: mpsc::Receiver<RecordingCommand>,
) {
    use tauri::Emitter;

    let rt = tokio::runtime::Handle::current();

    let mut cmd_rx = cmd_rx;
    let (text_tx, mut text_rx) = mpsc::channel::<(String, Option<String>)>(8);
    let (reset_tx, mut reset_rx) = mpsc::channel::<()>(8);
    let (error_tx, mut error_rx) = mpsc::channel::<String>(8);
    let (proximity_tx, mut proximity_rx) = mpsc::channel::<bool>(4);

    crate::hud::panel::spawn_proximity_poll(app_handle.clone(), proximity_tx);
    crate::updater::spawn_update_checker(app_handle.clone(), Arc::clone(&state));
    {
        let cfg = state.config.read().unwrap();
        if cfg.show_hud {
            crate::hud::panel::create(&app_handle, cfg.hud_position);
        }
    }

    // Bridge std::sync::mpsc (CGEventTap) into tokio channel.
    let (async_hk_tx, mut async_hk_rx) = mpsc::channel::<HotkeyEvent>(64);
    std::thread::spawn(move || {
        while let Ok(event) = hotkey_rx.recv() {
            if async_hk_tx.blocking_send(event).is_err() {
                break;
            }
        }
    });

    // --- hotkey_task ---
    let cmd_tx_hk = state.recording_cmd_tx.clone();
    let state_hk = Arc::clone(&state);
    let ah_hk = app_handle.clone();
    let reset_tx_fsm = reset_tx.clone();
    rt.spawn(async move {
        let mut current = RecordingState::Idle;
        let mut tray_anim_abort: Option<tokio::task::AbortHandle> = None;
        let mut cursor_near = false;
        let mut current_hud: Option<(crate::hud::panel::HudState, Option<String>)> = None;
        let mut watching_proximity = true;
        let mut watching_hotkey = true;
        let mut watching_reset = true;
        let mut watching_error = true;

        loop {
            if !watching_proximity && !watching_hotkey && !watching_reset && !watching_error {
                break;
            }
            let new_state = tokio::select! {
                maybe_near = proximity_rx.recv(), if watching_proximity => {
                    match maybe_near {
                        Some(near) => cursor_near = near,
                        None => watching_proximity = false,
                    }
                    current.clone()
                }
                maybe_event = async_hk_rx.recv(), if watching_hotkey => {
                    let event = match maybe_event {
                        Some(e) => e,
                        None => {
                            watching_hotkey = false;
                            continue;
                        }
                    };
                    let mode = state_hk.config.read().unwrap().recording_mode.clone();
                    match (&current, &event) {
                        (RecordingState::Idle, HotkeyEvent::KeyDown(bundle_id) | HotkeyEvent::HudStart(bundle_id)) => {
                            let _ = cmd_tx_hk.send(RecordingCommand::Start(bundle_id.clone())).await;
                            RecordingState::Recording
                        }
                        (RecordingState::Recording, HotkeyEvent::HudStop) => {
                            let _ = cmd_tx_hk.send(RecordingCommand::Stop).await;
                            RecordingState::Processing
                        }
                        (RecordingState::Recording, HotkeyEvent::HudCancel) => {
                            let _ = cmd_tx_hk.send(RecordingCommand::Cancel).await;
                            RecordingState::Idle
                        }
                        (RecordingState::Recording, HotkeyEvent::KeyUp) => {
                            match mode {
                                RecordingMode::PressAndHold => {
                                    let _ = cmd_tx_hk.send(RecordingCommand::Stop).await;
                                    RecordingState::Processing
                                }
                                RecordingMode::Toggle => current.clone(),
                            }
                        }
                        (RecordingState::Recording, HotkeyEvent::KeyDown(_)) => {
                            match mode {
                                RecordingMode::Toggle => {
                                    let _ = cmd_tx_hk.send(RecordingCommand::Stop).await;
                                    RecordingState::Processing
                                }
                                RecordingMode::PressAndHold => current.clone(),
                            }
                        }
                        _ => current.clone(),
                    }
                }
                maybe_reset = reset_rx.recv(), if watching_reset => {
                    match maybe_reset {
                        Some(()) => RecordingState::Idle,
                        None => { watching_reset = false; continue; }
                    }
                }
                maybe_error = error_rx.recv(), if watching_error => {
                    match maybe_error {
                        Some(msg) => RecordingState::Error(msg),
                        None => { watching_error = false; continue; }
                    }
                }
            };

            if new_state != current {
                current = new_state.clone();
                state_hk.recording_busy.store(
                    !matches!(current, RecordingState::Idle),
                    std::sync::atomic::Ordering::Relaxed,
                );
                let pending_ver = state_hk
                    .pending_update
                    .read()
                    .unwrap()
                    .as_ref()
                    .map(|u| u.latest_version.clone());
                crate::tray::update_tray_icon(
                    &ah_hk,
                    &current,
                    &mut tray_anim_abort,
                    pending_ver.as_deref(),
                );

                if matches!(current, RecordingState::Error(_)) {
                    let reset = reset_tx_fsm.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
                        let _ = reset.send(()).await;
                    });
                }
            }

            if state_hk.config.read().unwrap().show_hud {
                let desired = crate::hud::panel::hud_state_for(&current, cursor_near);
                let label = match &current {
                    RecordingState::Error(msg) => Some(msg.clone()),
                    RecordingState::Idle
                        if matches!(desired, crate::hud::panel::HudState::ExpandedIdle) =>
                    {
                        let hk = state_hk.config.read().unwrap().hotkey.short_label();
                        Some(hk.to_string())
                    }
                    _ => None,
                };
                if current_hud.as_ref() != Some(&(desired.clone(), label.clone())) {
                    current_hud = Some((desired.clone(), label.clone()));
                    crate::hud::panel::update_with_label(&ah_hk, desired, label.as_deref());
                }
            } else {
                current_hud = None;
            }
        }
    });

    // --- audio_task ---
    let text_tx_audio = text_tx.clone();
    let reset_tx_audio = reset_tx.clone();
    let error_tx_audio = error_tx.clone();
    let state_arc = Arc::clone(&state);
    let ah_audio = app_handle.clone();
    rt.spawn(async move {
        let mut stop_tx: Option<mpsc::Sender<()>> = None;
        let mut pcm_rx: Option<mpsc::Receiver<Vec<f32>>> = None;
        let mut saved_vol: Option<f32> = None;
        let mut source_app: Option<String> = None;
        let mut active_device: Option<String> = None;

        loop {
            match cmd_rx.recv().await {
                Some(RecordingCommand::Start(bundle_id)) => {
                    source_app = bundle_id;
                    let (input_device, hud_on) = {
                        let cfg = state_arc.config.read().unwrap();
                        (cfg.input_device.clone(), cfg.show_hud)
                    };
                    let level_sink = hud_on.then(|| {
                        let ah = ah_audio.clone();
                        Box::new(move |level: f32| {
                            let _ = ah.emit_to(
                                tauri::EventTarget::webview_window("hud"),
                                "audio_level",
                                level,
                            );
                        }) as capture::LevelSink
                    });
                    match capture::start_recording(input_device.clone(), level_sink) {
                        Ok(session) => {
                            if session.fell_back {
                                if let Some(requested) = input_device.as_deref() {
                                    let _ = error_tx_audio
                                        .send(format!(
                                            "Mic '{requested}' unavailable, using '{}'",
                                            session.device_name
                                        ))
                                        .await;
                                }
                            }
                            active_device = Some(session.device_name);
                            stop_tx = Some(session.stop_tx);
                            pcm_rx = Some(session.pcm_rx);
                            saved_vol = crate::audio::volume::boost();
                            tracing::info!("recording started");
                        }
                        Err(e) => {
                            tracing::error!("failed to start recording: {}", e);
                            let _ = error_tx_audio
                                .send(format!("Couldn't start recording: {e}"))
                                .await;
                        }
                    }
                }
                Some(RecordingCommand::Stop) => {
                    if let Some(tx) = stop_tx.take() {
                        drop(tx);
                    }
                    if let Some(vol) = saved_vol.take() {
                        crate::audio::volume::restore(vol);
                    }
                    if let Some(mut rx) = pcm_rx.take() {
                        let config = state_arc.config.read().unwrap().clone();
                        let db = state_arc.db.clone();
                        let text_tx = text_tx_audio.clone();
                        let reset_tx = reset_tx_audio.clone();
                        let error_tx = error_tx_audio.clone();
                        let app_id = source_app.take();
                        let device_label = active_device
                            .take()
                            .unwrap_or_else(|| "the microphone".into());
                        let whisper_ctx = Arc::clone(&state_arc.whisper_ctx);
                        let parakeet_ctx = Arc::clone(&state_arc.parakeet_ctx);

                        tokio::spawn(async move {
                            let samples = rx.recv().await;
                            match samples {
                                Some(s) if !s.is_empty() => {
                                    let rms =
                                        (s.iter().map(|v| v * v).sum::<f32>() / s.len() as f32)
                                            .sqrt();
                                    if classify_rms(rms) == AudioLevel::DeadMic {
                                        tracing::warn!(
                                            "no audio from '{device_label}' (rms={rms:.5})"
                                        );
                                        let _ = error_tx
                                            .send(format!(
                                                "No audio from '{device_label}', check mic & Microphone permission"
                                            ))
                                            .await;
                                        return;
                                    }
                                    if classify_rms(rms) == AudioLevel::Silent {
                                        tracing::info!(
                                            "skipping transcription: audio below silence threshold (rms={rms:.5})"
                                        );
                                        let _ = reset_tx.send(()).await;
                                        return;
                                    }
                                    match capture::encode_wav(&s) {
                                        Ok(wav) => {
                                            match transcribe_and_record(
                                                &config,
                                                &db,
                                                wav,
                                                app_id.as_deref(),
                                                whisper_ctx,
                                                parakeet_ctx,
                                            )
                                            .await
                                            {
                                                Ok(text) => {
                                                    let _ = text_tx.send((text, app_id)).await;
                                                    let _ = reset_tx.send(()).await;
                                                }
                                                Err(e) => {
                                                    tracing::error!("transcription failed: {}", e);
                                                    let _ = error_tx.send(e.to_string()).await;
                                                }
                                            }
                                        }
                                        Err(e) => {
                                            tracing::error!("WAV encode failed: {}", e);
                                            let _ = error_tx
                                                .send(format!("Audio encoding failed: {e}"))
                                                .await;
                                        }
                                    }
                                }
                                _ => {
                                    tracing::warn!("no audio captured");
                                    let _ = reset_tx.send(()).await;
                                }
                            }
                        });
                    }
                }
                Some(RecordingCommand::Cancel) | None => {
                    stop_tx.take();
                    pcm_rx.take();
                    source_app.take();
                    active_device.take();
                    if let Some(vol) = saved_vol.take() {
                        crate::audio::volume::restore(vol);
                    }
                    let _ = reset_tx_audio.send(()).await;
                }
            }
        }
    });

    // --- injection_task ---
    let ah_inj = app_handle.clone();
    let state_inj = Arc::clone(&state);
    rt.spawn(async move {
        while let Some((text, source_app)) = text_rx.recv().await {
            let play_sound = state_inj.config.read().unwrap().play_completion_sound;
            let _ = ah_inj.run_on_main_thread(move || {
                if let Err(e) = crate::injection::text::type_text(&text, source_app.as_deref()) {
                    tracing::error!("text injection failed: {}", e);
                } else if play_sound {
                    std::thread::spawn(crate::audio::sound::play);
                }
            });
        }
    });
}

/// Mobile audio pipeline: capture -> RMS check -> transcribe_and_record -> emit result event.
#[cfg(not(target_os = "macos"))]
pub async fn spawn_mobile_audio_task(
    app_handle: tauri::AppHandle,
    state: Arc<AppState>,
    mut cmd_rx: mpsc::Receiver<RecordingCommand>,
) {
    use tauri::Emitter;

    let mut stop_tx: Option<mpsc::Sender<()>> = None;
    let mut pcm_rx: Option<mpsc::Receiver<Vec<f32>>> = None;

    loop {
        match cmd_rx.recv().await {
            Some(RecordingCommand::Start(_)) => {
                let input_device = state.config.read().unwrap().input_device.clone();
                match capture::start_recording(input_device, None) {
                    Ok(session) => {
                        if session.fell_back {
                            tracing::warn!(
                                "mobile: requested mic unavailable, using '{}'",
                                session.device_name
                            );
                        }
                        stop_tx = Some(session.stop_tx);
                        pcm_rx = Some(session.pcm_rx);
                        let _ = app_handle.emit("recording_state_changed", "recording");
                        tracing::info!("mobile recording started");
                    }
                    Err(e) => {
                        tracing::error!("failed to start recording: {}", e);
                        let _ = app_handle.emit("recording_state_changed", "idle");
                    }
                }
            }
            Some(RecordingCommand::Stop) => {
                drop(stop_tx.take());
                let _ = app_handle.emit("recording_state_changed", "processing");

                if let Some(mut rx) = pcm_rx.take() {
                    let config = state.config.read().unwrap().clone();
                    let db = state.db.clone();
                    let whisper_ctx = Arc::clone(&state.whisper_ctx);
                    let ah = app_handle.clone();

                    tokio::spawn(async move {
                        let samples = rx.recv().await;
                        match samples {
                            Some(s) if !s.is_empty() => {
                                let rms =
                                    (s.iter().map(|v| v * v).sum::<f32>() / s.len() as f32).sqrt();
                                if classify_rms(rms) != AudioLevel::Speech {
                                    tracing::info!(
                                        "mobile: skipping transcription below speech threshold (rms={rms:.5})"
                                    );
                                    let _ = ah.emit("recording_state_changed", "idle");
                                    return;
                                }
                                match capture::encode_wav(&s) {
                                    Ok(wav) => {
                                        match transcribe_and_record(
                                            &config,
                                            &db,
                                            wav,
                                            None,
                                            whisper_ctx,
                                        )
                                        .await
                                        {
                                            Ok(text) => {
                                                let _ = ah.emit("transcription_result", &text);
                                                let _ =
                                                    ah.emit("recording_state_changed", "idle");
                                            }
                                            Err(e) => {
                                                tracing::error!("transcription failed: {}", e);
                                                let _ =
                                                    ah.emit("recording_state_changed", "idle");
                                            }
                                        }
                                    }
                                    Err(e) => {
                                        tracing::error!("WAV encode failed: {}", e);
                                        let _ = ah.emit("recording_state_changed", "idle");
                                    }
                                }
                            }
                            _ => {
                                tracing::warn!("no audio captured");
                                let _ = ah.emit("recording_state_changed", "idle");
                            }
                        }
                    });
                } else {
                    let _ = app_handle.emit("recording_state_changed", "idle");
                }
            }
            Some(RecordingCommand::Cancel) | None => {
                drop(stop_tx.take());
                drop(pcm_rx.take());
                let _ = app_handle.emit("recording_state_changed", "idle");
                if cmd_rx.is_closed() {
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_classify_rms_bands() {
        assert_eq!(classify_rms(0.0), AudioLevel::DeadMic);
        assert_eq!(classify_rms(0.0001), AudioLevel::DeadMic);
        assert_eq!(classify_rms(0.001), AudioLevel::Silent);
        assert_eq!(classify_rms(0.0029), AudioLevel::Silent);
        assert_eq!(classify_rms(0.01), AudioLevel::Speech);
        assert_eq!(classify_rms(0.2), AudioLevel::Speech);
    }

    #[test]
    fn test_classify_rms_boundaries() {
        assert_eq!(classify_rms(DEAD_MIC_RMS_THRESHOLD), AudioLevel::Silent);
        assert_eq!(classify_rms(SILENCE_RMS_THRESHOLD), AudioLevel::Speech);
    }
}
