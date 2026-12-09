//! macOS menu bar tray icon pixel renderer and application menu setup.

use crate::hotkey::mode::RecordingState;

fn render_waveform_idle(size: u32, r: u8, g: u8, b: u8, alpha: u8) -> Vec<u8> {
    let mut pixels = vec![0u8; (size * size * 4) as usize];
    // Mirrors the sidebar SVG: 5 bars bottom-aligned, bell-curve heights.
    // Heights (px in 22px canvas): short=5, mid=10, tall=16, mid=10, short=5.
    // Bar x-offsets: 4, 7, 10, 13, 16, each 2px wide with 1px gap.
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
fn in_rounded_rect(fx: f32, fy: f32, x0: f32, y0: f32, x1: f32, y1: f32, r: f32) -> bool {
    if fx < x0 || fx > x1 || fy < y0 || fy > y1 {
        return false;
    }
    let cx = fx.max(x0 + r).min(x1 - r);
    let cy = fy.max(y0 + r).min(y1 - r);
    let dx = fx - cx;
    let dy = fy - cy;
    dx * dx + dy * dy <= r * r
}

/// Draws a colored pill background into `pixels` (22x22 canvas, full-width capsule).
fn draw_pill(pixels: &mut [u8], size: u32, r: u8, g: u8, b: u8) {
    let s = size as f32;
    let (x0, y0, x1, y1) = (1.0f32, 4.0, s - 1.0, s - 4.0);
    let radius = (y1 - y0) / 2.0;
    for y in 0..size {
        for x in 0..size {
            let fx = x as f32 + 0.5;
            let fy = y as f32 + 0.5;
            if in_rounded_rect(fx, fy, x0, y0, x1, y1, radius) {
                let idx = ((y * size + x) * 4) as usize;
                pixels[idx] = r;
                pixels[idx + 1] = g;
                pixels[idx + 2] = b;
                pixels[idx + 3] = 240;
            }
        }
    }
}

/// Animated waveform equalizer: colored pill bg with white bars on top.
fn render_equalizer_frame(size: u32, t: f32, r: u8, g: u8, b: u8) -> Vec<u8> {
    let mut pixels = vec![0u8; (size * size * 4) as usize];
    draw_pill(&mut pixels, size, r, g, b);

    let base_heights = [3.0f32, 6.0, 10.0, 6.0, 3.0];
    let amplitude = 2.0f32;
    let phases = [0.0f32, 1.1, 2.3, 0.6, 1.8];
    let speeds = [6.5f32, 8.0, 7.0, 9.0, 5.5];
    let bar_xs: [u32; 5] = [4, 7, 10, 13, 16];
    let bar_w = 2u32;
    let base_y = size - 5;

    for (i, &bx) in bar_xs.iter().enumerate() {
        let osc = (t * speeds[i] + phases[i]).sin();
        let h = (base_heights[i] + osc * amplitude).round().max(1.0) as u32;
        for px in bx..(bx + bar_w) {
            for py in (base_y - h)..base_y {
                if px < size && py < size {
                    let idx = ((py * size + px) * 4) as usize;
                    pixels[idx] = 255;
                    pixels[idx + 1] = 255;
                    pixels[idx + 2] = 255;
                    pixels[idx + 3] = 230;
                }
            }
        }
    }
    pixels
}

/// Spinner arc: colored pill bg with a white partial-circle arc on top.
fn render_spinner_icon(size: u32, r: u8, g: u8, b: u8) -> Vec<u8> {
    let mut pixels = vec![0u8; (size * size * 4) as usize];
    draw_pill(&mut pixels, size, r, g, b);

    let cx = size as f32 / 2.0;
    let radius = 4.5f32;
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
                    pixels[idx] = 255;
                    pixels[idx + 1] = 255;
                    pixels[idx + 2] = 255;
                    pixels[idx + 3] = 220;
                }
            }
        }
    }
    pixels
}

/// Static waveform on a colored pill, used for the Error state.
fn render_waveform_pill(size: u32, r: u8, g: u8, b: u8) -> Vec<u8> {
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
                    pixels[idx] = 255;
                    pixels[idx + 1] = 255;
                    pixels[idx + 2] = 255;
                    pixels[idx + 3] = 230;
                }
            }
        }
    }
    pixels
}

/// Sets the tray icon to the idle waveform immediately.
pub fn set_idle_tray_icon(app: &tauri::AppHandle) {
    set_tray(app, "Whisp", render_waveform_idle(22, 255, 255, 255, 200), 22);
}

fn set_tray(app: &tauri::AppHandle, tooltip: &str, pixels: Vec<u8>, size: u32) {
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(tooltip));
        let img = tauri::image::Image::new_owned(pixels, size, size);
        let _ = tray.set_icon(Some(img));
    }
}

pub fn update_tray_icon(
    app: &tauri::AppHandle,
    state: &RecordingState,
    anim_abort: &mut Option<tokio::task::AbortHandle>,
    pending_update_version: Option<&str>,
) {
    if let Some(h) = anim_abort.take() {
        h.abort();
    }

    match state {
        RecordingState::Recording => {
            let app = app.clone();
            let handle = tokio::spawn(async move {
                let mut t = 0.0f32;
                let mut interval =
                    tokio::time::interval(std::time::Duration::from_millis(1000 / 12));
                loop {
                    interval.tick().await;
                    set_tray(
                        &app,
                        "Whisp - Recording",
                        render_equalizer_frame(22, t, 192, 57, 43),
                        22,
                    );
                    t += 1.0 / 12.0;
                }
            });
            *anim_abort = Some(handle.abort_handle());
        }
        RecordingState::Idle => {
            let tooltip = match pending_update_version {
                Some(v) => format!("Whisp - Update v{v} available"),
                None => "Whisp".to_string(),
            };
            set_tray(
                app,
                &tooltip,
                render_waveform_idle(22, 255, 255, 255, 200),
                22,
            );
        }
        RecordingState::Processing => {
            set_tray(
                app,
                "Whisp - Processing",
                render_spinner_icon(22, 232, 169, 40),
                22,
            );
        }
        RecordingState::Error(msg) => {
            set_tray(
                app,
                &format!("Whisp - {msg}"),
                render_waveform_pill(22, 192, 57, 43),
                22,
            );
        }
    }
}

pub fn setup_menus_and_tray(app: &mut tauri::App) -> tauri::Result<()> {
    use tauri::{
        menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
        tray::{MouseButton, TrayIconBuilder, TrayIconEvent},
        Emitter, Manager,
    };

    let check_updates_item = MenuItem::with_id(
        app,
        "check_updates",
        "Check for Updates...",
        true,
        None::<&str>,
    )?;
    let settings_item = MenuItem::with_id(app, "settings", "Settings...", true, None::<&str>)?;
    let tray_sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&check_updates_item, &settings_item, &tray_sep, &quit],
    )?;

    // App-wide menu bar so Cmd+, opens Settings when a Whisp window has focus.
    let app_check_updates = MenuItem::with_id(
        app,
        "check_updates",
        "Check for Updates...",
        true,
        None::<&str>,
    )?;
    let app_settings = MenuItem::with_id(app, "settings", "Settings...", true, Some("Cmd+,"))?;
    let app_quit = MenuItem::with_id(app, "quit", "Quit Whisp", true, Some("Cmd+Q"))?;
    let separator = PredefinedMenuItem::separator(app)?;
    let app_submenu = Submenu::with_items(
        app,
        "Whisp",
        true,
        &[&app_check_updates, &app_settings, &separator, &app_quit],
    )?;
    let app_menu = Menu::with_items(app, &[&app_submenu])?;
    app.set_menu(app_menu)?;

    let handle_menu_action = |app: &tauri::AppHandle, id: &str| match id {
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
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                ..
            } = event
            {}
        })
        .build(app)?;

    set_idle_tray_icon(app.handle());
    Ok(())
}

#[cfg(test)]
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
        let a = render_waveform_idle(22, 100, 100, 100, 200);
        let b = render_waveform_idle(22, 100, 100, 100, 200);
        assert_eq!(a, b);
    }
}
