//! Where the edge-docked Orb HUD sits on screen.
//!
//! Pure geometry, deliberately free of AppKit so it can be unit-tested: the caller
//! reads the screen metrics and passes them in.
//!
//! Unlike the old bottom-center pill, the Orb is magnetic to the screen's **left and
//! right sidewalls** and **all four corners**:
//! - Every resolved or dropped position snaps `x` flush to either `frame.x` (left
//!   wall) or `frame.x + frame.width - w` (right wall), and snaps `y` into the top
//!   or bottom corner whenever the drop lands within [`CORNER_SNAP_ZONE`] of either
//!   vertical extreme (or is flicked toward one).
//! - Any position saved on a since-unplugged external monitor (or from the legacy
//!   bottom-center config) is clamped onto a live display and snapped cleanly to its
//!   nearest sidewall or corner.

use serde::{Deserialize, Serialize};

/// Which vertical sidewall the Orb is docked against.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DockSide {
    Left,
    Right,
}

impl DockSide {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Left => "left",
            Self::Right => "right",
        }
    }
}

/// Optional corner anchor when the Orb is parked at the top or bottom of a sidewall.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DockCorner {
    Top,
    Bottom,
}

impl DockCorner {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Top => "top",
            Self::Bottom => "bottom",
        }
    }
}

/// Resolved snap target for the Orb window (Tauri top-left coordinates + wall metadata).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SnapPlacement {
    pub x: f64,
    pub y: f64,
    pub side: DockSide,
    pub corner: Option<DockCorner>,
}

/// A screen's usable area, in AppKit coordinates (origin bottom-left, y grows up).
/// This is `NSScreen::visibleFrame` — it excludes the menu bar and the Dock.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VisibleFrame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Vertical proximity threshold (in logical points from the top or bottom of
/// `visibleFrame`) within which a dropped Orb snaps cleanly into the screen corner.
pub const CORNER_SNAP_ZONE: f64 = 84.0;

/// Lookahead horizon (seconds) applied to release velocity when deciding which wall
/// or corner a quick flick is aimed at.
const FLICK_PROJECTION_SEC: f64 = 0.14;

/// Default normalized vertical placement along the right sidewall (`0.0` = top,
/// `1.0` = bottom) when no saved position exists. Slightly above vertical center so
/// it sits comfortably in peripheral vision without competing with full-height docks.
const DEFAULT_WALL_Y_RATIO: f64 = 0.42;

/// Picks the display from `frames` whose visible rect is closest to `(x, y)` (using
/// the window's center point in Tauri coordinates). Falls back to the first entry.
pub fn nearest_frame(
    frames: &[VisibleFrame],
    window_tl: (f64, f64),
    screen_height: f64,
    size: (f64, f64),
) -> Option<VisibleFrame> {
    let first = *frames.first()?;
    if frames.len() == 1 {
        return Some(first);
    }
    let cx = window_tl.0 + size.0 / 2.0;
    let cy = window_tl.1 + size.1 / 2.0;

    frames.iter().copied().min_by(|a, b| {
        let da = squared_distance_to_tauri_frame((cx, cy), *a, screen_height);
        let db = squared_distance_to_tauri_frame((cx, cy), *b, screen_height);
        da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
    })
}

fn squared_distance_to_tauri_frame(
    point: (f64, f64),
    frame: VisibleFrame,
    screen_height: f64,
) -> f64 {
    let min_x = frame.x;
    let max_x = frame.x + frame.width;
    let min_y = screen_height - (frame.y + frame.height);
    let max_y = screen_height - frame.y;

    let dx = if point.0 < min_x {
        min_x - point.0
    } else if point.0 > max_x {
        point.0 - max_x
    } else {
        0.0
    };
    let dy = if point.1 < min_y {
        min_y - point.1
    } else if point.1 > max_y {
        point.1 - max_y
    } else {
        0.0
    };
    dx * dx + dy * dy
}

/// Resolves the Orb window's placement in **Tauri** coordinates (origin top-left,
/// y grows down) from an optional saved position, snapping flush to the nearest
/// sidewall or corner.
///
/// With no saved position, defaults to the right sidewall at [`DEFAULT_WALL_Y_RATIO`].
pub fn resolve_snap_placement(
    saved: Option<(f64, f64)>,
    frame: VisibleFrame,
    screen_height: f64,
    size: (f64, f64),
) -> SnapPlacement {
    match saved {
        Some((x, y)) => snap_to_edge_or_corner((x, y), (0.0, 0.0), frame, screen_height, size),
        None => {
            let (w, h) = size;
            let min_x = frame.x;
            let max_x = (frame.x + frame.width - w).max(min_x);
            let min_y = screen_height - (frame.y + frame.height);
            let max_y = (screen_height - frame.y - h).max(min_y);
            let y = min_y + DEFAULT_WALL_Y_RATIO * (max_y - min_y);
            SnapPlacement {
                x: max_x,
                y,
                side: DockSide::Right,
                corner: None,
            }
        }
    }
}

/// Convenience wrapper returning `(x, y)` in Tauri coordinates.
pub fn resolve_position(
    saved: Option<(f64, f64)>,
    frame: VisibleFrame,
    screen_height: f64,
    size: (f64, f64),
) -> (f64, f64) {
    let p = resolve_snap_placement(saved, frame, screen_height, size);
    (p.x, p.y)
}

/// Snaps an arbitrary Tauri top-left window position `(x, y)` (plus optional release
/// velocity `(vx, vy)` in logical points/sec) to the nearest sidewall or corner of
/// `frame`.
pub fn snap_to_edge_or_corner(
    window_tl: (f64, f64),
    velocity: (f64, f64),
    frame: VisibleFrame,
    screen_height: f64,
    size: (f64, f64),
) -> SnapPlacement {
    let (w, h) = size;
    let min_x = frame.x;
    let max_x = (frame.x + frame.width - w).max(min_x);
    let min_y = screen_height - (frame.y + frame.height);
    let max_y = (screen_height - frame.y - h).max(min_y);

    // Project center forward by release velocity so a deliberate flick across the
    // screen throws the Orb to the opposite wall or into a corner.
    let proj_cx = window_tl.0 + w / 2.0 + velocity.0 * FLICK_PROJECTION_SEC;
    let proj_top = window_tl.1 + velocity.1 * FLICK_PROJECTION_SEC;

    let frame_mid_x = frame.x + frame.width / 2.0;
    let side = if proj_cx < frame_mid_x {
        DockSide::Left
    } else {
        DockSide::Right
    };
    let snapped_x = match side {
        DockSide::Left => min_x,
        DockSide::Right => max_x,
    };

    // Only snap into corners when the screen has enough vertical span for distinct
    // top/middle/bottom regions.
    let vertical_span = max_y - min_y;
    let corner_zone = CORNER_SNAP_ZONE.min(vertical_span / 3.0);

    let (snapped_y, corner) = if vertical_span <= 1.0 || proj_top <= min_y + corner_zone {
        (min_y, Some(DockCorner::Top))
    } else if proj_top >= max_y - corner_zone {
        (max_y, Some(DockCorner::Bottom))
    } else {
        let clamped_y = window_tl.1.min(max_y).max(min_y);
        (clamped_y, None)
    };

    SnapPlacement {
        x: snapped_x,
        y: snapped_y,
        side,
        corner,
    }
}

/// Padded hit test backing the "cursor is over the Orb" affordance: is `point`
/// inside `rect` grown by `padding` on every side? `rect` is `(x, y, width, height)`
/// in whatever coordinate space `point` uses.
pub fn is_within_padding(point: (f64, f64), rect: (f64, f64, f64, f64), padding: f64) -> bool {
    let (px, py) = point;
    let (x, y, w, h) = rect;
    px >= x - padding && px <= x + w + padding && py >= y - padding && py <= y + h + padding
}

/// The active Orb hit-target rect inside the HUD window, in AppKit coordinates
/// `(x, bottom, width, height)`.
///
/// Mirrors the CSS layout in `hud.css`:
/// - Vertically centered in the window (`top: 50%; transform: translateY(-50%)`).
/// - Anchored flush against `side` (`left: 0` when `DockSide::Left`, `right: 0` when
///   `DockSide::Right`), growing inward toward the center of the screen.
///
/// Hit-testing only the drawn Orb/satellite footprint (rather than the full
/// transparent `HUD_SIZE` window) keeps empty space beside the half-tucked idle lens
/// from triggering phantom hover expansions.
pub fn orb_rect(
    window: (f64, f64, f64, f64),
    side: DockSide,
    target_size: (f64, f64),
) -> (f64, f64, f64, f64) {
    let (win_x, win_bottom, win_width, win_height) = window;
    let (target_w, target_h) = target_size;
    let x = match side {
        DockSide::Left => win_x,
        DockSide::Right => win_x + win_width - target_w,
    };
    let bottom = win_bottom + (win_height - target_h) / 2.0;
    (x, bottom, target_w, target_h)
}

/// Converts a window's Tauri top-edge y (top-left origin, y grows down) into the
/// AppKit bottom-edge y (bottom-left origin, y grows up) that the cursor is
/// reported in.
///
/// `flip_height` must be the height Tauri itself flips against — the **primary**
/// display's pixel height — not the height of whichever screen currently holds the
/// key window. See `hud::panel::tauri_flip_height`.
pub fn appkit_bottom_from_tauri_top(tauri_top: f64, window_height: f64, flip_height: f64) -> f64 {
    flip_height - tauri_top - window_height
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A 1440x900 screen with a 25px menu bar and a 70px Dock.
    fn screen() -> (VisibleFrame, f64) {
        (
            VisibleFrame {
                x: 0.0,
                y: 70.0,
                width: 1440.0,
                height: 805.0,
            },
            900.0,
        )
    }

    const SIZE: (f64, f64) = (260.0, 84.0);
    /// Half-tucked collapsed Orb footprint (28×44 visible at bezel) and expanded
    /// Orb + satellite footprint (188×50), mirroring `hud::panel`.
    const COLLAPSED_ORB: (f64, f64) = (28.0, 44.0);
    const EXPANDED_ORB: (f64, f64) = (188.0, 50.0);
    const SLACK: f64 = 8.0;

    #[test]
    fn defaults_to_right_sidewall_above_the_dock() {
        let (frame, height) = screen();
        let p = resolve_snap_placement(None, frame, height, SIZE);
        assert_eq!(p.side, DockSide::Right);
        assert_eq!(p.corner, None);
        assert_eq!(p.x, 1440.0 - SIZE.0);
        // Must clear both the 25px menu bar and the 70px Dock.
        assert!(p.y >= 25.0);
        assert!(p.y + SIZE.1 <= height - frame.y);
    }

    #[test]
    fn snaps_mid_screen_drops_to_nearest_left_or_right_sidewall() {
        let (frame, height) = screen();
        let left_drop = snap_to_edge_or_corner((240.0, 340.0), (0.0, 0.0), frame, height, SIZE);
        assert_eq!(left_drop.side, DockSide::Left);
        assert_eq!(left_drop.corner, None);
        assert_eq!(left_drop.x, 0.0);
        assert_eq!(left_drop.y, 340.0);

        let right_drop = snap_to_edge_or_corner((920.0, 410.0), (0.0, 0.0), frame, height, SIZE);
        assert_eq!(right_drop.side, DockSide::Right);
        assert_eq!(right_drop.corner, None);
        assert_eq!(right_drop.x, 1440.0 - SIZE.0);
        assert_eq!(right_drop.y, 410.0);
    }

    #[test]
    fn snaps_into_all_four_screen_corners() {
        let (frame, height) = screen();
        let min_y = height - (frame.y + frame.height); // 25.0
        let max_y = height - frame.y - SIZE.1; // 746.0

        let tl = snap_to_edge_or_corner((40.0, 55.0), (0.0, 0.0), frame, height, SIZE);
        assert_eq!(
            (tl.side, tl.corner, tl.x, tl.y),
            (DockSide::Left, Some(DockCorner::Top), 0.0, min_y)
        );

        let tr = snap_to_edge_or_corner((1200.0, 60.0), (0.0, 0.0), frame, height, SIZE);
        assert_eq!(
            (tr.side, tr.corner, tr.x, tr.y),
            (
                DockSide::Right,
                Some(DockCorner::Top),
                1440.0 - SIZE.0,
                min_y
            )
        );

        let bl = snap_to_edge_or_corner((30.0, 710.0), (0.0, 0.0), frame, height, SIZE);
        assert_eq!(
            (bl.side, bl.corner, bl.x, bl.y),
            (DockSide::Left, Some(DockCorner::Bottom), 0.0, max_y)
        );

        let br = snap_to_edge_or_corner((1150.0, 720.0), (0.0, 0.0), frame, height, SIZE);
        assert_eq!(
            (br.side, br.corner, br.x, br.y),
            (
                DockSide::Right,
                Some(DockCorner::Bottom),
                1440.0 - SIZE.0,
                max_y
            )
        );
    }

    #[test]
    fn velocity_flick_throws_orb_across_centerline_and_into_corners() {
        let (frame, height) = screen();
        // Released slightly left of center (cx = 480 + 130 = 610 < 720),
        // but flicked hard to the right (+1800 pt/s) and upward (-1800 pt/s).
        let flung = snap_to_edge_or_corner((480.0, 220.0), (1800.0, -1800.0), frame, height, SIZE);
        assert_eq!(flung.side, DockSide::Right);
        assert_eq!(flung.corner, Some(DockCorner::Top));
        assert_eq!(flung.x, 1440.0 - SIZE.0);
        assert_eq!(flung.y, 25.0);
    }

    #[test]
    fn migrates_legacy_bottom_center_position_cleanly_onto_a_corner() {
        let (frame, height) = screen();
        // Legacy bottom-center saved coordinates: (550, 730)
        let migrated = resolve_snap_placement(Some((550.0, 730.0)), frame, height, SIZE);
        assert_eq!(migrated.x, 0.0); // 550 + 130 = 680 < 720 -> Left wall
        assert_eq!(migrated.corner, Some(DockCorner::Bottom));
    }

    #[test]
    fn a_snapped_edge_position_round_trips_through_save_and_relaunch() {
        let (frame, height) = screen();
        for docked in [(0.0, 25.0), (0.0, 360.0), (1180.0, 400.0), (1180.0, 746.0)] {
            assert_eq!(
                resolve_position(Some(docked), frame, height, SIZE),
                docked,
                "an edge-docked position must survive a relaunch verbatim"
            );
        }
    }

    #[test]
    fn recovers_positions_saved_on_disconnected_displays() {
        let (frame, height) = screen();
        for offscreen in [
            (-1800.0, 300.0),
            (3200.0, 1400.0),
            (500.0, -600.0),
            (500.0, 2400.0),
        ] {
            let (x, y) = resolve_position(Some(offscreen), frame, height, SIZE);
            assert!(x == frame.x || x == frame.x + frame.width - SIZE.0);
            assert!(y >= height - (frame.y + frame.height));
            assert!(y + SIZE.1 <= height - frame.y);
        }
    }

    #[test]
    fn nearest_frame_picks_the_monitor_containing_or_closest_to_drop() {
        let primary = VisibleFrame {
            x: 0.0,
            y: 0.0,
            width: 1440.0,
            height: 900.0,
        };
        let right_ext = VisibleFrame {
            x: 1440.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        let screens = [primary, right_ext];

        let on_ext = nearest_frame(&screens, (1650.0, 300.0), 900.0, SIZE).unwrap();
        assert_eq!(on_ext, right_ext);

        let on_pri = nearest_frame(&screens, (120.0, 300.0), 900.0, SIZE).unwrap();
        assert_eq!(on_pri, primary);
    }

    #[test]
    fn orb_hover_rect_hugs_the_active_sidewall_not_empty_interior_space() {
        let (frame, height) = screen();
        let p = resolve_snap_placement(None, frame, height, SIZE); // Right wall
        let bottom = appkit_bottom_from_tauri_top(p.y, SIZE.1, height);
        let window = (p.x, bottom, SIZE.0, SIZE.1);

        let collapsed = orb_rect(window, DockSide::Right, COLLAPSED_ORB);
        // Flush with the screen's right edge (1440.0) and vertically centered.
        assert_eq!(collapsed.0 + collapsed.2, 1440.0);
        let cursor_on_bezel_orb = (1430.0, collapsed.1 + COLLAPSED_ORB.1 / 2.0);
        assert!(is_within_padding(cursor_on_bezel_orb, collapsed, SLACK));

        // 120pt inward inside the transparent 260pt window is empty desktop and must NOT expand!
        let cursor_in_empty_window = (1440.0 - 140.0, collapsed.1 + COLLAPSED_ORB.1 / 2.0);
        assert!(
            !is_within_padding(cursor_in_empty_window, collapsed, SLACK),
            "empty interior half of the HUD window must not trigger phantom hover expansion"
        );

        // Once expanded, moving inward onto the satellite pill keeps it open.
        let expanded = orb_rect(window, DockSide::Right, EXPANDED_ORB);
        assert!(is_within_padding(cursor_in_empty_window, expanded, SLACK));
    }

    #[test]
    fn left_wall_orb_hover_rect_hugs_left_edge() {
        let window = (0.0, 400.0, SIZE.0, SIZE.1);
        let collapsed = orb_rect(window, DockSide::Left, COLLAPSED_ORB);
        assert_eq!(collapsed.0, 0.0);
        assert!(is_within_padding((10.0, 442.0), collapsed, SLACK));
        assert!(!is_within_padding((180.0, 442.0), collapsed, SLACK));
    }

    #[test]
    fn flipping_against_the_wrong_screen_height_moves_the_hover_zone_off_the_orb() {
        let (frame, height) = screen();
        let (x, y) = resolve_position(None, frame, height, SIZE);
        let correct = appkit_bottom_from_tauri_top(y, SIZE.1, height);
        let wrong = appkit_bottom_from_tauri_top(y, SIZE.1, 1440.0);

        let orb = orb_rect((x, correct, SIZE.0, SIZE.1), DockSide::Right, COLLAPSED_ORB);
        let cursor = (orb.0 + COLLAPSED_ORB.0 / 2.0, orb.1 + COLLAPSED_ORB.1 / 2.0);
        assert!(is_within_padding(cursor, orb, SLACK));
        assert!(!is_within_padding(
            cursor,
            orb_rect((x, wrong, SIZE.0, SIZE.1), DockSide::Right, COLLAPSED_ORB),
            SLACK,
        ));
    }

    #[test]
    fn pins_to_frame_origin_when_window_exceeds_tiny_visible_area() {
        let frame = VisibleFrame {
            x: 0.0,
            y: 0.0,
            width: 100.0,
            height: 50.0,
        };
        let (x, y) = resolve_position(Some((900.0, 900.0)), frame, 50.0, SIZE);
        assert_eq!((x, y), (0.0, 0.0));
    }
}
