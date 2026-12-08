use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, RwLock};
use tokio::sync::mpsc;

use crate::config::models::AppConfig;
use crate::hotkey::mode::RecordingCommand;

#[cfg(target_os = "macos")]
use crate::audio::capture;
#[cfg(target_os = "macos")]
use crate::config::models::RecordingMode;
#[cfg(target_os = "macos")]
use crate::hotkey::mode::{HotkeyEvent, RecordingState};
#[cfg(target_os = "macos")]
use crate::transcription::manager;

#[cfg(not(target_os = "macos"))]
use crate::audio::capture;
#[cfg(not(target_os = "macos"))]
use crate::transcription::manager;

pub mod audio;
pub mod commands;
pub mod config;
pub mod correction;
pub mod ffi;
pub mod history;
pub mod hotkey;
pub mod hud;
pub mod keychain;
pub mod transcription;

#[cfg(target_os = "macos")]
pub mod app_context;
#[cfg(target_os = "macos")]
pub mod injection;
#[cfg(target_os = "macos")]
pub mod lifecycle;
pub mod permissions;
#[cfg(target_os = "macos")]
pub mod updater;

#[cfg(test)]
pub(crate) mod test_support;

/// Below this RMS energy, a recording is treated as silence and skipped to
/// avoid Whisper hallucinating filler like "Thank you." on quiet audio.
/// True silence/room noise is ~0.001–0.002; soft speech is typically >0.01.
/// 0.003 clears noise while keeping quiet-mic recordings.
#[cfg(target_os = "macos")]
const SILENCE_RMS_THRESHOLD: f32 = 0.003;

/// Below this, the device delivered essentially digital silence — a dead/wrong
/// mic, a muted input, a silent virtual driver, or denied Microphone permission.
/// This is reported loudly (red tray), unlike the merely-quiet band between this
/// and SILENCE_RMS_THRESHOLD which is skipped silently to avoid hallucinations.
#[cfg(target_os = "macos")]
const DEAD_MIC_RMS_THRESHOLD: f32 = 0.0005;

/// How a captured clip's loudness should be handled.
#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AudioLevel {
    /// ~Digital silence: the device produced no real signal. Report loudly.
    DeadMic,
    /// Quiet enough to be room noise, not speech. Skip silently (anti-hallucination).
    Silent,
    /// Real signal present — transcribe.
    Speech,
}

#[cfg(target_os = "macos")]
fn classify_rms(rms: f32) -> AudioLevel {
    if rms < DEAD_MIC_RMS_THRESHOLD {
        AudioLevel::DeadMic
    } else if rms < SILENCE_RMS_THRESHOLD {
        AudioLevel::Silent
    } else {
        AudioLevel::Speech
    }
}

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

/// Spawns all background async tasks. Called once inside Tauri's `setup` hook.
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
    // Carries a user-facing error message from the audio task into the FSM so
    // the menu bar icon turns red with the failure as its tooltip, instead of
    // silently resetting to Idle.
    let (error_tx, mut error_rx) = mpsc::channel::<String>(8);
    // Cursor-near-the-island transitions from the proximity poll. Only boundary
    // crossings are sent, so a small buffer is plenty.
    let (proximity_tx, mut proximity_rx) = mpsc::channel::<bool>(4);

    // Runs for the process lifetime and idles while the island doesn't exist, so
    // the Settings toggle takes effect without a restart.
    hud::panel::spawn_proximity_poll(app_handle.clone(), proximity_tx);
    updater::spawn_update_checker(app_handle.clone(), Arc::clone(&state));
    {
        let cfg = state.config.read().unwrap();
        if cfg.show_hud {
            hud::panel::create(&app_handle, cfg.hud_position);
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
        // Whether the cursor is hovering near the island. Only affects how the
        // island renders while idle — never the recording state itself.
        let mut cursor_near = false;
        // The last thing painted onto the island: its state *and* its caption, since
        // the caption is part of what the user sees but not part of `HudState`.
        let mut current_hud: Option<(hud::panel::HudState, Option<String>)> = None;
        // Guard the select arms below: once a sender is gone, `recv()` returns
        // `None` immediately forever, which would spin this loop hot. A closed
        // channel must disable only its own arm — never break the loop, because
        // this task also paints the island. Notably, when Accessibility isn't
        // granted the event tap is never installed, so the hotkey channel is
        // closed from the very first poll; breaking here left the island frozen on
        // whatever it first rendered.
        let mut watching_proximity = true;
        let mut watching_hotkey = true;
        let mut watching_reset = true;
        let mut watching_error = true;

        loop {
            // Every input is gone, so nothing can ever change the island again.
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
                update_tray_icon(&ah_hk, &current, &mut tray_anim_abort, pending_ver.as_deref());

                // The Error state is transient: hold the red icon long enough to
                // be noticed, then fall back to Idle on its own.
                if matches!(current, RecordingState::Error(_)) {
                    let reset = reset_tx_fsm.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
                        let _ = reset.send(()).await;
                    });
                }
            }

            // Jointly derived from the FSM and the cursor, so this can't live in
            // the `new_state != current` branch above: hovering the island while
            // idle must expand it even though the recording state didn't change.
            if state_hk.config.read().unwrap().show_hud {
                let desired = hud::panel::hud_state_for(&current, cursor_near);
                let label = match &current {
                    RecordingState::Error(msg) => Some(msg.clone()),
                    RecordingState::Idle if matches!(desired, hud::panel::HudState::ExpandedIdle) => {
                        let hk = state_hk.config.read().unwrap().hotkey.short_label();
                        Some(hk.to_string())
                    }
                    _ => None,
                };
                // Dedup on the label as well as the state: `HudState::Error` carries
                // no message, so comparing states alone would treat a *different*
                // failure as no change and leave the island showing the previous
                // one (e.g. a mic error still on screen while the tray already
                // reports a transcription error).
                if current_hud.as_ref() != Some(&(desired.clone(), label.clone())) {
                    current_hud = Some((desired.clone(), label.clone()));
                    hud::panel::update_with_label(&ah_hk, desired, label.as_deref());
                }
            } else {
                // Toggled off in Settings; forget the last painted state so the
                // island repaints correctly if it's turned back on.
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
                    // Feed the island's waveform. Skipped entirely when the island is
                    // off, so we don't run the meter or emit events nobody listens to.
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
                            // Warn loudly when the user's chosen mic was absent and we
                            // recorded from the system default instead — otherwise a
                            // silent substitute device looks like the app "not working".
                            if session.fell_back {
                                if let Some(requested) = input_device.as_deref() {
                                    let _ = error_tx_audio
                                        .send(format!(
                                            "Mic '{requested}' unavailable — using '{}'",
                                            session.device_name
                                        ))
                                        .await;
                                }
                            }
                            active_device = Some(session.device_name);
                            stop_tx = Some(session.stop_tx);
                            pcm_rx = Some(session.pcm_rx);
                            saved_vol = audio::volume::boost();
                            tracing::info!("recording started");
                        }
                        Err(e) => {
                            tracing::error!("failed to start recording: {}", e);
                            let _ = error_tx_audio.send(format!("Couldn't start recording: {e}")).await;
                        }
                    }
                }
                Some(RecordingCommand::Stop) => {
                    if let Some(tx) = stop_tx.take() { drop(tx); }
                    if let Some(vol) = saved_vol.take() { audio::volume::restore(vol); }
                    if let Some(mut rx) = pcm_rx.take() {
                        let config = state_arc.config.read().unwrap().clone();
                        let db = state_arc.db.clone();
                        let text_tx = text_tx_audio.clone();
                        let reset_tx = reset_tx_audio.clone();
                        let error_tx = error_tx_audio.clone();
                        let app_id = source_app.take();
                        let device_label = active_device.take().unwrap_or_else(|| "the microphone".into());
                        let whisper_ctx = Arc::clone(&state_arc.whisper_ctx);
                        let parakeet_ctx = Arc::clone(&state_arc.parakeet_ctx);

                        tokio::spawn(async move {
                            let samples = rx.recv().await;
                            match samples {
                                Some(s) if !s.is_empty() => {
                                    let rms = (s.iter().map(|v| v * v).sum::<f32>() / s.len() as f32).sqrt();
                                    // A dead/silent device (wrong default, muted, or a
                                    // virtual driver) yields ~zero RMS. Surface that loudly
                                    // instead of dropping it like a merely-quiet clip — the
                                    // latter is skipped silently to avoid hallucinations.
                                    if classify_rms(rms) == AudioLevel::DeadMic {
                                        tracing::warn!("no audio from '{device_label}' (rms={rms:.5}) — mic may be muted, wrong, or permission denied");
                                        let _ = error_tx
                                            .send(format!("No audio from '{device_label}' — check mic & Microphone permission"))
                                            .await;
                                        return;
                                    }
                                    if classify_rms(rms) == AudioLevel::Silent {
                                        tracing::info!("skipping transcription: audio below silence threshold (rms={rms:.5})");
                                        let _ = reset_tx.send(()).await;
                                        return;
                                    }
                                    match capture::encode_wav(&s) {
                                        Ok(wav) => {
                                            match manager::transcribe(&config, wav, whisper_ctx, parakeet_ctx).await {
                                                Ok(text) => {
                                                    tracing::info!("transcribed {} chars", text.chars().count());
                                                    let text = crate::correction::dictionary::apply(text);
                                                    if config.save_history {
                                                        let provider_name = format!("{:?}", config.provider);
                                                        if let Err(e) = crate::history::store::insert(
                                                            &db, &text, app_id.as_deref(), &provider_name,
                                                        ).await {
                                                            tracing::warn!("history insert failed: {}", e);
                                                        } else if let Some(max) = config.max_history_entries {
                                                            if let Err(e) = crate::history::store::prune(&db, max).await {
                                                                tracing::warn!("history prune failed: {}", e);
                                                            }
                                                        }
                                                    }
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
                                            let _ = error_tx.send(format!("Audio encoding failed: {e}")).await;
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
                    // Must mirror the Stop arm: recording boosts the system input
                    // volume 1.5x, so discarding without restoring leaves the user's
                    // mic gain permanently raised until their next completed
                    // recording. Reachable from the island's ✕ button.
                    if let Some(vol) = saved_vol.take() { audio::volume::restore(vol); }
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
                if let Err(e) = injection::text::type_text(&text, source_app.as_deref()) {
                    tracing::error!("text injection failed: {}", e);
                } else if play_sound {
                    std::thread::spawn(audio::sound::play);
                }
            });
        }
    });
}

#[cfg(target_os = "macos")]
fn render_waveform_idle(size: u32, r: u8, g: u8, b: u8, alpha: u8) -> Vec<u8> {
    let mut pixels = vec![0u8; (size * size * 4) as usize];
    // Mirrors the sidebar SVG: 5 bars bottom-aligned, bell-curve heights.
    // Heights (px in 22px canvas): short=5, mid=10, tall=16, mid=10, short=5.
    // Bar x-offsets: 4, 7, 10, 13, 16 — each 2px wide with 1px gap.
    let bar_xs: [u32; 5] = [4, 7, 10, 13, 16];
    let bar_heights: [u32; 5] = [5, 10, 16, 10, 5];
    let bar_w = 2u32;
    let base_y = size - 3; // bottom anchor

    for (i, &bx) in bar_xs.iter().enumerate() {
        let h = bar_heights[i];
        let top_y = base_y.saturating_sub(h);
        for px in bx..(bx + bar_w) {
            for py in top_y..base_y {
                if px < size && py < size {
                    let idx = ((py * size + px) * 4) as usize;
                    pixels[idx] = r;
                    pixels[idx + 1] = g;
                    pixels[idx + 2] = b;
                    pixels[idx + 3] = alpha;
                }
            }
        }
    }
    pixels
}

/// True if (fx, fy) falls inside the rounded-rect defined by the given bounds and corner radius.
#[cfg(target_os = "macos")]
fn in_rounded_rect(fx: f32, fy: f32, x0: f32, y0: f32, x1: f32, y1: f32, r: f32) -> bool {
    if fx < x0 || fx > x1 || fy < y0 || fy > y1 { return false; }
    let cx = fx.max(x0 + r).min(x1 - r);
    let cy = fy.max(y0 + r).min(y1 - r);
    let dx = fx - cx;
    let dy = fy - cy;
    dx * dx + dy * dy <= r * r
}

/// Draws a colored pill background into `pixels` (22×22 canvas, full-width capsule).
#[cfg(target_os = "macos")]
fn draw_pill(pixels: &mut [u8], size: u32, r: u8, g: u8, b: u8) {
    let s = size as f32;
    // Full-width capsule: x 1..s-1, y 4..s-4, radius = half height = (s-8)/2.
    let (x0, y0, x1, y1) = (1.0f32, 4.0, s - 1.0, s - 4.0);
    let radius = (y1 - y0) / 2.0;
    for y in 0..size {
        for x in 0..size {
            let fx = x as f32 + 0.5;
            let fy = y as f32 + 0.5;
            if in_rounded_rect(fx, fy, x0, y0, x1, y1, radius) {
                let idx = ((y * size + x) * 4) as usize;
                pixels[idx]     = r;
                pixels[idx + 1] = g;
                pixels[idx + 2] = b;
                pixels[idx + 3] = 240;
            }
        }
    }
}

/// Animated waveform equalizer — colored pill bg with white bars on top.
/// `r/g/b` sets the pill color; bars are always white.
#[cfg(target_os = "macos")]
fn render_equalizer_frame(size: u32, t: f32, r: u8, g: u8, b: u8) -> Vec<u8> {
    let mut pixels = vec![0u8; (size * size * 4) as usize];
    draw_pill(&mut pixels, size, r, g, b);

    // Bars scaled to fit inside the pill interior (base heights reduced ~60%).
    let base_heights = [3.0f32, 6.0, 10.0, 6.0, 3.0];
    let amplitude = 2.0f32;
    let phases = [0.0f32, 1.1, 2.3, 0.6, 1.8];
    let speeds = [6.5f32, 8.0, 7.0, 9.0, 5.5];
    let bar_xs: [u32; 5] = [4, 7, 10, 13, 16];
    let bar_w = 2u32;
    let base_y = size - 5; // 1 px above pill bottom edge

    for (i, &bx) in bar_xs.iter().enumerate() {
        let osc = (t * speeds[i] + phases[i]).sin();
        let h = (base_heights[i] + osc * amplitude).round().max(1.0) as u32;
        for px in bx..(bx + bar_w) {
            for py in (base_y - h)..base_y {
                if px < size && py < size {
                    let idx = ((py * size + px) * 4) as usize;
                    pixels[idx]     = 255;
                    pixels[idx + 1] = 255;
                    pixels[idx + 2] = 255;
                    pixels[idx + 3] = 230;
                }
            }
        }
    }
    pixels
}

/// Spinner arc — colored pill bg with a white partial-circle arc on top.
#[cfg(target_os = "macos")]
fn render_spinner_icon(size: u32, r: u8, g: u8, b: u8) -> Vec<u8> {
    let mut pixels = vec![0u8; (size * size * 4) as usize];
    draw_pill(&mut pixels, size, r, g, b);

    let cx = size as f32 / 2.0;
    let radius = 4.5f32; // smaller, fits inside the pill
    let thickness = 2.0f32;
    for y in 0..size {
        for x in 0..size {
            let fx = x as f32 + 0.5 - cx;
            let fy = y as f32 + 0.5 - cx;
            let dist = (fx * fx + fy * fy).sqrt();
            if (dist - radius).abs() <= thickness / 2.0 {
                let angle = fy.atan2(fx);
                let skip = angle > -std::f32::consts::FRAC_PI_2 && angle < 0.3;
                if !skip {
                    let idx = ((y * size + x) * 4) as usize;
                    pixels[idx]     = 255;
                    pixels[idx + 1] = 255;
                    pixels[idx + 2] = 255;
                    pixels[idx + 3] = 220;
                }
            }
        }
    }
    pixels
}

/// Static waveform on a colored pill — used for the Error state.
#[cfg(target_os = "macos")]
fn render_waveform_pill(size: u32, r: u8, g: u8, b: u8) -> Vec<u8> {
    // Reuse idle waveform (white) then overlay a pill background first.
    let mut pixels = vec![0u8; (size * size * 4) as usize];
    draw_pill(&mut pixels, size, r, g, b);

    let bar_xs: [u32; 5] = [4, 7, 10, 13, 16];
    let bar_heights: [u32; 5] = [3, 6, 10, 6, 3];
    let bar_w = 2u32;
    let base_y = size - 5;

    for (i, &bx) in bar_xs.iter().enumerate() {
        let h = bar_heights[i];
        let top_y = base_y.saturating_sub(h);
        for px in bx..(bx + bar_w) {
            for py in top_y..base_y {
                if px < size && py < size {
                    let idx = ((py * size + px) * 4) as usize;
                    pixels[idx]     = 255;
                    pixels[idx + 1] = 255;
                    pixels[idx + 2] = 255;
                    pixels[idx + 3] = 230;
                }
            }
        }
    }
    pixels
}

/// Sets the tray icon to the idle waveform immediately. Call this right after the
/// tray is built in `main.rs` so the waveform replaces the default `.png` icon at launch.
#[cfg(target_os = "macos")]
pub fn set_idle_tray_icon(app: &tauri::AppHandle) {
    set_tray(app, "Whisp", render_waveform_idle(22, 255, 255, 255, 200), 22);
}

#[cfg(target_os = "macos")]
fn set_tray(app: &tauri::AppHandle, tooltip: &str, pixels: Vec<u8>, size: u32) {
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(tooltip));
        let img = tauri::image::Image::new_owned(pixels, size, size);
        let _ = tray.set_icon(Some(img));
    }
}

#[cfg(target_os = "macos")]
fn update_tray_icon(
    app: &tauri::AppHandle,
    state: &RecordingState,
    anim_abort: &mut Option<tokio::task::AbortHandle>,
    pending_update_version: Option<&str>,
) {
    if let Some(h) = anim_abort.take() { h.abort(); }

    match state {
        RecordingState::Recording => {
            // Red pill (#c0392b) + animated white waveform bars
            let app = app.clone();
            let handle = tokio::spawn(async move {
                let mut t = 0.0f32;
                let mut interval = tokio::time::interval(
                    std::time::Duration::from_millis(1000 / 12)
                );
                loop {
                    interval.tick().await;
                    set_tray(&app, "Whisp — Recording", render_equalizer_frame(22, t, 192, 57, 43), 22);
                    t += 1.0 / 12.0;
                }
            });
            *anim_abort = Some(handle.abort_handle());
        }
        RecordingState::Idle => {
            // White with slight transparency — matches macOS menu bar icon convention
            let tooltip = match pending_update_version {
                Some(v) => format!("Whisp — Update v{v} available"),
                None => "Whisp".to_string(),
            };
            set_tray(app, &tooltip, render_waveform_idle(22, 255, 255, 255, 200), 22);
        }
        RecordingState::Processing => {
            // Amber pill + white spinner arc
            set_tray(app, "Whisp — Processing", render_spinner_icon(22, 232, 169, 40), 22);
        }
        RecordingState::Error(msg) => {
            // Red pill + white static waveform; the failure shows as the tooltip.
            set_tray(app, &format!("Whisp — {msg}"), render_waveform_pill(22, 192, 57, 43), 22);
        }
    }
}

/// Mobile audio pipeline: capture → transcribe → emit result event + copy to clipboard.
/// No volume boost, no CGEvent injection — output goes to the frontend via event.
#[cfg(not(target_os = "macos"))]
async fn spawn_mobile_audio_task(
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
                // No floating island on iOS, so no live level to meter.
                match capture::start_recording(input_device, None) {
                    Ok(session) => {
                        if session.fell_back {
                            tracing::warn!("mobile: requested mic unavailable, using '{}'", session.device_name);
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
                                match capture::encode_wav(&s) {
                                    Ok(wav) => {
                                        match manager::transcribe(&config, wav, whisper_ctx).await {
                                            Ok(text) => {
                                                tracing::info!("mobile transcribed {} chars", text.chars().count());
                                                let text = crate::correction::dictionary::apply(text);
                                                if config.save_history {
                                                    let provider_name = format!("{:?}", config.provider);
                                                    if let Err(e) = crate::history::store::insert(
                                                        &db, &text, None, &provider_name,
                                                    ).await {
                                                        tracing::warn!("history insert failed: {}", e);
                                                    } else if let Some(max) = config.max_history_entries {
                                                        if let Err(e) = crate::history::store::prune(&db, max).await {
                                                            tracing::warn!("history prune failed: {}", e);
                                                        }
                                                    }
                                                }
                                                let _ = ah.emit("transcription_result", &text);
                                                let _ = ah.emit("recording_state_changed", "idle");
                                            }
                                            Err(e) => {
                                                tracing::error!("transcription failed: {}", e);
                                                let _ = ah.emit("recording_state_changed", "idle");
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

/// Daily log files older than this are deleted on startup so the logs directory
/// never grows without bound. 30 days is plenty of history for a bug report.
const LOG_RETENTION_DAYS: u64 = 30;

/// Delete `whisp.log.*` files in `log_dir` whose last-modified time is older than
/// `retention_days`. Best-effort: any IO error on an individual file is ignored
/// so a single unreadable entry can't block logging from starting.
fn prune_old_logs(log_dir: &std::path::Path, retention_days: u64) {
    let cutoff = match std::time::SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(retention_days * 24 * 60 * 60))
    {
        Some(c) => c,
        None => return,
    };

    let entries = match std::fs::read_dir(log_dir) {
        Ok(e) => e,
        Err(_) => return,
    };

    for entry in entries.flatten() {
        let name = entry.file_name();
        // Only touch the rolling log files (`whisp.log` / `whisp.log.YYYY-MM-DD`).
        if !name.to_string_lossy().starts_with("whisp.log") {
            continue;
        }
        let modified = entry
            .metadata()
            .ok()
            .and_then(|m| m.modified().ok());
        if let Some(modified) = modified {
            if modified < cutoff {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
}

/// Initialize tracing once at startup. Without this, every `tracing::*` call in
/// the app is silently dropped — which left us blind while debugging. Writes to
/// stdout and to a daily-rotated file under the app support dir so failures on a
/// user's machine can be inspected after the fact.
fn init_logging() {
    use tracing_subscriber::{fmt, prelude::*, EnvFilter};

    let default_filter = if cfg!(debug_assertions) {
        "info,whisp_rs_lib=debug"
    } else {
        "info"
    };
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new(default_filter));

    let registry = tracing_subscriber::registry()
        .with(filter)
        .with(fmt::layer().with_writer(std::io::stdout));

    if let Ok(dir) = config::persistence::app_support_dir() {
        let log_dir = dir.join("logs");
        if std::fs::create_dir_all(&log_dir).is_ok() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&log_dir, std::fs::Permissions::from_mode(0o700));
            }
            prune_old_logs(&log_dir, LOG_RETENTION_DAYS);
            let appender = tracing_appender::rolling::daily(&log_dir, "whisp.log");
            // Non-blocking writer needs its guard kept alive for the process
            // lifetime; leak it intentionally.
            let (writer, guard) = tracing_appender::non_blocking(appender);
            std::mem::forget(guard);
            let _ = registry
                .with(fmt::layer().with_ansi(false).with_writer(writer))
                .try_init();
            return;
        }
    }

    let _ = registry.try_init();
}

/// App entry point called by both `main.rs` (desktop) and the iOS/Android mobile_entry_point.
/// All Tauri builder setup lives here so the iOS linker can find the required runtime symbols.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    use std::sync::atomic::AtomicBool;
    use sqlx::sqlite::SqliteConnectOptions;
    use sqlx::SqlitePool;
    use tokio::sync::Mutex as TokioMutex;

    init_logging();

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
            whisper_ctx: Arc::new(TokioMutex::new((None, None))),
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
                // Closing the settings window must not quit the app — we live in
                // the menu bar. Hide instead and prevent the default close.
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
            use tauri::{
                menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
                tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
                Manager,
            };
            builder = builder.setup(move |app| {
                // Keep Whisp in Accessory activation policy (matching LSUIElement=true
                // in Info.plist). tao defaults to Regular on launch unless explicitly
                // overridden, and macOS refuses to float windows from a Regular app
                // over another app's native Full-Screen Space.
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                lifecycle::install_quit_guard();
                let app_handle = app.handle().clone();

                let check_updates_item = MenuItem::with_id(
                    app, "check_updates", "Check for Updates…", true, None::<&str>,
                )?;
                let settings_item = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
                let tray_sep = PredefinedMenuItem::separator(app)?;
                let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
                let menu = Menu::with_items(app, &[&check_updates_item, &settings_item, &tray_sep, &quit])?;

                // App-wide menu bar so Cmd+, opens Settings when a Whisp window
                // has focus. LSUIElement=true keeps us out of the Dock, but we
                // still get a menu bar when the user activates the app.
                let app_check_updates = MenuItem::with_id(
                    app, "check_updates", "Check for Updates…", true, None::<&str>,
                )?;
                let app_settings = MenuItem::with_id(
                    app, "settings", "Settings…", true, Some("Cmd+,"),
                )?;
                let app_quit = MenuItem::with_id(
                    app, "quit", "Quit Whisp", true, Some("Cmd+Q"),
                )?;
                let separator = PredefinedMenuItem::separator(app)?;
                let app_submenu = Submenu::with_items(
                    app, "Whisp", true,
                    &[&app_check_updates, &app_settings, &separator, &app_quit],
                )?;
                let app_menu = Menu::with_items(app, &[&app_submenu])?;
                app.set_menu(app_menu)?;
                let handle_menu_action = |app: &tauri::AppHandle, id: &str| {
                    use tauri::Emitter;
                    match id {
                        "quit" => app.exit(0),
                        "settings" | "update_available" => {
                            if let Some(w) = app.get_webview_window("settings") {
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                        }
                        "check_updates" => {
                            if let Some(w) = app.get_webview_window("settings") {
                                let _ = w.show();
                                let _ = w.set_focus();
                            }
                            let _ = app.emit("trigger_update_check", ());
                        }
                        _ => {}
                    }
                };
                app.on_menu_event(move |app, event| handle_menu_action(app, event.id.as_ref()));

                let mut tray_builder = TrayIconBuilder::with_id("main");
                if let Some(icon) = app.default_window_icon().cloned() {
                    tray_builder = tray_builder.icon(icon);
                }
                tray_builder
                    .menu(&menu)
                    .tooltip("Whisp2")
                    .on_menu_event(move |app, event| handle_menu_action(app, event.id.as_ref()))
                    .on_tray_icon_event(|_tray, event| {
                        if let TrayIconEvent::Click { button: MouseButton::Left, .. } = event {}
                    })
                    .build(app)?;

                set_idle_tray_icon(&app_handle);

                if permissions::has_accessibility() {
                    if !permissions::has_input_monitoring() {
                        tracing::warn!("Input Monitoring not granted — CGEventTap may be disabled");
                    }
                    if let Err(e) = hotkey::event_tap::install(
                        hotkey, hotkey_tx, Arc::clone(&state_arc.hotkey_mask),
                    ) {
                        tracing::error!("CGEventTap install failed: {}", e);
                    }
                } else {
                    tracing::warn!("Accessibility not granted — hotkey recording disabled");
                }

                spawn_tasks(app_handle, state_arc.clone(), hotkey_rx, cmd_rx);

                {
                    use config::models::TranscriptionProvider;
                    let cfg = state_arc.config.read().unwrap().clone();
                    let needs_setup = match &cfg.provider {
                        TranscriptionProvider::OpenAI =>
                            matches!(keychain::exists("openai_api_key"), Ok(false)),
                        TranscriptionProvider::Groq =>
                            matches!(keychain::exists("groq_api_key"), Ok(false)),
                        TranscriptionProvider::Gemini =>
                            matches!(keychain::exists("gemini_api_key"), Ok(false)),
                        TranscriptionProvider::LocalWhisper => match cfg.local_whisper_model_path.as_deref() {
                            None => true,
                            Some(name) => !commands::model_download::resolve_model_path(name)
                                .map(|p| p.exists())
                                .unwrap_or(false),
                        },
                        TranscriptionProvider::Parakeet => match cfg.parakeet_model_path.as_deref() {
                            None => true,
                            Some(name) => {
                                !commands::model_download::parakeet_model_is_complete(name)
                            }
                        },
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
                tokio::spawn(spawn_mobile_audio_task(app_handle, state_arc.clone(), cmd_rx));

                // iOS: auto-pick a model if the saved path is missing or stale
                // (the data-container UUID rotates on every Xcode reinstall, which
                // invalidates legacy absolute paths), then pre-warm the model so
                // the first Action Button press doesn't pay the ~1s mmap + Metal
                // warmup cost. Gated on provider == LocalWhisper to avoid pinning
                // ~75 MB of resident memory for users on a cloud provider.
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
                                if let Err(e) = crate::ffi::warm_local_whisper(name, language).await {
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

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn test_equalizer_buffer_size() {
        let buf = render_equalizer_frame(22, 0.0, 255, 255, 255);
        assert_eq!(buf.len(), 22 * 22 * 4);
    }

    #[test]
    fn test_equalizer_animates() {
        let frame_t0 = render_equalizer_frame(22, 0.0, 255, 255, 255);
        let frame_t1 = render_equalizer_frame(22, 1.0, 255, 255, 255);
        assert_ne!(frame_t0, frame_t1);
    }

    #[test]
    fn test_spinner_buffer_size() {
        let buf = render_spinner_icon(22, 255, 255, 255);
        assert_eq!(buf.len(), 22 * 22 * 4);
    }

    #[test]
    fn test_spinner_has_pixels() {
        let buf = render_spinner_icon(22, 255, 255, 255);
        assert!(buf.chunks(4).any(|p| p[3] != 0));
    }

    #[test]
    fn test_waveform_idle_buffer_size() {
        let buf = render_waveform_idle(22, 255, 255, 255, 200);
        assert_eq!(buf.len(), 22 * 22 * 4);
    }

    #[test]
    fn test_waveform_idle_has_pixels() {
        let buf = render_waveform_idle(22, 255, 255, 255, 200);
        assert!(buf.chunks(4).any(|p| p[3] != 0));
    }

    #[test]
    fn test_waveform_idle_is_static() {
        // render_waveform_idle has no time parameter — calling twice gives identical output
        let a = render_waveform_idle(22, 100, 100, 100, 200);
        let b = render_waveform_idle(22, 100, 100, 100, 200);
        assert_eq!(a, b);
    }

    #[test]
    fn test_classify_rms_bands() {
        // Digital silence from a dead/wrong/muted device → reported loudly.
        assert_eq!(classify_rms(0.0), AudioLevel::DeadMic);
        assert_eq!(classify_rms(0.0001), AudioLevel::DeadMic);
        // Room noise / very quiet → skipped silently to avoid hallucinations.
        assert_eq!(classify_rms(0.001), AudioLevel::Silent);
        assert_eq!(classify_rms(0.0029), AudioLevel::Silent);
        // Real speech → transcribed.
        assert_eq!(classify_rms(0.01), AudioLevel::Speech);
        assert_eq!(classify_rms(0.2), AudioLevel::Speech);
    }

    #[test]
    fn test_classify_rms_boundaries() {
        // Boundaries are exclusive lower bounds: a value exactly at a threshold
        // belongs to the higher band.
        assert_eq!(classify_rms(DEAD_MIC_RMS_THRESHOLD), AudioLevel::Silent);
        assert_eq!(classify_rms(SILENCE_RMS_THRESHOLD), AudioLevel::Speech);
    }

    #[test]
    fn test_prune_old_logs_removes_only_stale_log_files() {
        use std::time::{Duration, SystemTime};

        let tmp = tempfile::tempdir().expect("tempdir");
        let dir = tmp.path();

        let old_log = dir.join("whisp.log.2000-01-01");
        let fresh_log = dir.join("whisp.log.2030-01-01");
        let unrelated = dir.join("notes.txt");
        std::fs::write(&old_log, b"old").unwrap();
        std::fs::write(&fresh_log, b"fresh").unwrap();
        std::fs::write(&unrelated, b"keep me").unwrap();

        // Backdate the old log's mtime well beyond the retention window.
        let stale = SystemTime::now() - Duration::from_secs(40 * 24 * 60 * 60);
        filetime::set_file_mtime(&old_log, stale.into()).unwrap();

        prune_old_logs(dir, 30);

        assert!(!old_log.exists(), "stale log should be pruned");
        assert!(fresh_log.exists(), "recent log should be kept");
        assert!(unrelated.exists(), "non-log files must never be touched");
    }
}
