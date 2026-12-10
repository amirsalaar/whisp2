# Changelog

All notable changes to Whisp2 are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.12.0] - 2026-12-10

### Changed
- **One transcription pipeline for macOS and iOS.** The Action Button now runs the exact same Rust path as in-app recording and the desktop hotkey, so Gemini works from the Action Button, cloud retries back off the same way, dictionary substitutions and history pruning apply identically, and on-device Whisper models load once instead of twice. Duplicated Swift copies of config parsing, Keychain access, multipart upload, dictionary matching, and SQLite history are gone.
- **Restructured for the next round of mobile work.** `lib.rs` split into `pipeline`, `tray`, and `logging`; the 1,077-line iOS Swift file split into focused intent, recorder, Rust bridge, and shortcut-installer files; the 2,883-line settings app split into per-tab modules and shared shell components.

### Fixed
- **iOS transcripts now actually reach the clipboard.** The "Copied to clipboard" sheet appeared without anything being written, so Paste was empty. The transcript is now placed on the clipboard before the sheet opens.
- **iOS no longer offers a provider it cannot run.** Parakeet was selectable in iOS Settings and failed on every attempt; the picker now hides it, and a config synced from macOS falls back to on-device Whisper.
- **iOS setup no longer asks for macOS permissions.** First launch on iPhone walked through a global hotkey, Input Monitoring, and Accessibility, none of which exist on iOS; it now ends with Action Button setup instead.
- **iOS Settings copy and the app version string.** Labels said "macOS Keychain" and "Match macOS" on iPhone, and the iOS bundle reported version `0.1.0` instead of the shipped version.

## [1.11.0] - 2026-12-07

### Changed
- **Magnetic Edge & Corner Orb HUD.** Replaced the center-floating bottom pill with an edge- and corner-sticky Liquid Glass circular Orb lens that stays out of your active document. At rest, the 42 px glass lens tucks halfway into the left or right screen sidewall displaying Whisp's 5-bar emblem; hovering reveals your configured hotkey pill, clicking the Orb starts or stops dictation directly, and dragging 1:1 across the screen snaps magnetically to either sidewall or any of the four screen corners (with flick-velocity projection across monitors and a 120 Hz damped spring settle). During recording, the Orb pulls slightly inward and renders concentric organic amber SVG voice rings driven by your live microphone level alongside an inward timer, Discard, and Stop satellite pill.

## [1.10.3] - 2026-12-07

### Fixed
- **Concentric macOS traffic lights inside the floating Liquid Glass sidebar.** Positioned the native window controls at `(21, 30)` so they sit concentrically inside the `18px` rounded sidebar corner and aligned the sidebar drag region, Settings header, and Onboarding topbar to the `28pt` traffic-light centerline.

## [1.10.2] - 2026-12-06

### Fixed
- **Edge-case layout hardening, SQLite-paginated History, RTL controls, and prompt-free Keychain checks.** Added SQLite-backed paginated History search (`get_history_page`, removing the 100-entry cap) and Dictionary filtering/pagination, fixed segmented thumb and switch knob geometry in RTL layouts, wrapped narrow settings and 320 px onboarding grids cleanly, and switched Settings API-key checks to metadata-only Keychain lookups so opening Settings never triggers macOS Keychain ACL prompts.

## [1.10.1] - 2026-12-06

### Fixed
- **macOS auto-updater Developer ID signature verification.** Added the required leading `=` prefix for inline `codesign --verify -R` requirement expressions (fixing `No such file or directory / invalid requirement specification`), corrected the Apple Developer ID Application leaf certificate OID to `1.2.840.113635.100.6.1.13`, and added a macOS `csreq` regression test so future requirement changes are compiled and verified in CI.

## [1.10.0] - 2026-12-06

### Changed
- **True macOS 26 Liquid Glass redesign across Settings, Onboarding, and the floating HUD.** Enabled native macOS `NSVisualEffectView` window vibrancy (`transparent: true`, `underWindowBackground`) behind Settings with automatic native Light/Dark/System appearance syncing, replaced the warm beige palette and full-height sidebar divider with a floating rounded Liquid Glass sidebar (`18px` radius), pure cool-neutral specular glass cards, `32px` pill triggers and capsule segmented controls, asymmetric origin-aware glass popovers (`160ms` enter / `110ms` exit), a luminous smoked Liquid Glass Whisper HUD lens, and a unified geometric sans Liquid Glass onboarding stage with tactile glass keycaps.

## [1.9.3] - 2026-12-06

### Security
- **Hardened macOS auto-updater.** Pinned Apple Developer ID signature verification (`codesign -R` matching `com.whisp2.app`, Developer ID CA/leaf OIDs, and the installed bundle's Team ID) before and after staging, removed `com.apple.quarantine` stripping, added pre-extraction ZIP traversal and symlink confinement checks, enforced `Info.plist` bundle ID and version monotonicity (anti-rollback), pinned GitHub download paths and redirect hops over HTTPS with response size caps, switched staging/backup/probe paths to random UUIDs, and replaced PATH-resolved `open`/`sleep` calls with absolute `/usr/bin/open` and `/bin/sleep`.
- **Hardened GitHub Actions CI & Release pipeline.** Eliminated `$GITHUB_ENV` static heredoc injection (random per-run delimiter + CR stripping) and `github.ref_name` shell expression injection, moved frontend and Rust compilation ahead of Developer ID certificate import with immediate `.p12` cleanup, switched production releases to fail-closed notarized signing with post-build `codesign`/`spctl` verification, restricted release triggers to closed `[release*]` trailers and `main` ancestry, and added explicit read-only `permissions` and `persist-credentials: false` to CI.
- **Hardened cloud APIs, Keychain IPC, HID typing, and hotkey listener.** Validated OpenAI/Groq API URLs (HTTPS-only for remote hosts, loopback HTTP permitted, metadata/link-local hosts blocked, redirects disabled), validated `gemini_model` identifiers and BCP-47 `language` tags, stopped returning raw Keychain secrets over `get_api_key` IPC while allowlisting key names, sanitized terminal control characters and enforced focus-drift + macOS Secure Event Input checks in `CGEvent` typing, and restricted `CGEventTap` to hardware-origin `FlagsChanged` events (`EVENT_SOURCE_UNIX_PROCESS_ID == 0`).
- **Hardened local model integrity, privacy, and data wipe.** Pinned Hugging Face Whisper and Parakeet model downloads to immutable commit SHAs with streaming SHA-256 verification and HTTPS host-restricted redirects, confined local model path resolution against traversal, removed verbatim transcripts from rolling diagnostic logs, completed `reset_app_data` cleanup (SQLite `VACUUM`, `dictionary.json`, desktop/iOS logs, and legacy migration suppression without symlink following), and restored `#[cfg_attr(mobile, tauri::mobile_entry_point)]` onto `pub fn run()`.
- **Hardened iOS companion and Rust–Swift FFI.** Replaced the hardcoded cleartext LAN `devUrl` with `http://localhost:1420`, switched `sqlite3_bind_text` bindings to `SQLITE_TRANSIENT`, authenticated Darwin stop notifications against the App Group session key, added `.privacySensitive()` to Lock Screen / Dynamic Island Live Activities, brought `WhispRecordIntent` into parity with `save_history`, `max_history_entries`, `dictionary.json`, URL/model validation, and redacted App Group error logging, and wrapped `whisp_transcribe_local_wav` in `std::panic::catch_unwind`.

## [1.9.2] - 2026-12-06

### Fixed
- **Snappier, GPU-only HUD and Onboarding motion.** Removed layout-property
  width/height transitions on the floating HUD pill so hotkey activation snaps
  immediately without `backdrop-filter` frame drops, added subtle anchored
  scale/fade entrances and exits, moved Onboarding's live waveform off React
  state updates to direct SVG ref mutations (eliminating 60–120fps React
  re-renders), added pointer capture on the Done step's hold-to-test pill,
  added tactile press feedback to ghost buttons and keycaps, and tightened
  `prefers-reduced-motion` handling to pause live waveform rAF loops while
  preserving gentle opacity and color transitions.

## [1.9.1] - 2026-12-06

### Changed
- **Accessible Base UI primitives across Settings and Onboarding.** Replaced
  hand-rolled dropdowns, toggles, segmented controls, radio grids, and the
  paste-ready modal with unstyled `@base-ui/react` primitives (`Select`,
  `Switch`, `RadioGroup`, `Dialog`) for full keyboard navigation, typeahead,
  roving tabindex, focus trapping, Escape dismissal, and collision-aware
  portaled popovers while preserving the native macOS styling.
- **Native Go + Rust frontend toolchain.** Upgraded `src-ui` to TypeScript 7
  (`tsc` native Go compiler) and replaced ESLint with Oxlint (Rust), pairing
  with Vite 8 (Rolldown/Oxc) and trimming frontend dependencies from 167 to 42
  packages.

## [1.9.0] - 2026-12-06

### Changed
- **Native macOS Settings window and controls.** Upgraded the desktop Settings
  window with an overlay titlebar, frosted sidebar with a sliding active-tab
  indicator, translucent sticky header, grouped inset cards, and a floating
  translucent Save bar. Replaced default browser selects, toggles, segmented
  controls, and the Reset button with native-feeling macOS controls, including
  trigger-anchored popovers and a hold-to-confirm Reset button.
- **Whisper slimline floating HUD.** Rebuilt the floating island as a single
  continuous capsule that morphs smoothly between resting, listening,
  transcribing, and error states with a live dual-layer sine ribbon that
  responds to speech and idles cleanly when silent.
- **Redesigned 7-step onboarding flow.** Replaced the initial setup screens
  with an editorial Welcome stage, live waveform preview, side-by-side local
  and cloud engine cards with Speed and Privacy ratings, interactive Mac keycap
  hotkey selection, and a live hold-to-test dictation ribbon on completion.

### Fixed
- **Layout resilience for long versions, paths, and large histories.** Long
  prerelease version strings and narrow 720 px windows no longer overflow the
  sidebar pill, update banner, or Automatic Updates row; custom model paths
  middle-truncate so the `.bin` filename stays visible; History now paginates
  large logs (50 entries at a time), clamps long dictations with an expand
  toggle, formats numbers and singular/plural word counts cleanly, and guards
  invalid timestamps; Dictionary rows wrap long strings cleanly; and sidebar
  and popover layout now mirror properly in right-to-left locales.

## [1.8.1] - 2026-12-05

### Changed
- **Developer ID code signing and Apple notarization on macOS.** Release builds
  are now signed with a stable Apple Developer ID Application certificate and
  notarized by Apple, so Gatekeeper trusts downloads without manual quarantine
  removal and macOS privacy permissions (Microphone, Accessibility, Input
  Monitoring) persist across future updates.

## [1.8.0] - 2026-12-04

### Changed
- **Refreshed design system with System / Light / Dark themes and offline fonts.**
  Unified Settings, Onboarding, and the floating island HUD under a single
  warm stone-and-amber token system (`tokens.css`), added an **Appearance**
  selector (`System` · `Light` · `Dark`) in Settings → Preferences, and bundled
  `Geist` and `DM Serif Display` locally so typography renders cleanly even
  offline. Settings now shows a sticky **Unsaved changes** bar with Discard and
  Save actions, properly styled Diagnostics and Danger Zone cards, consistent
  keyboard focus rings, tactile press feedback, tabular numerals, and warm
  glassmorphism on the floating island.

## [1.7.0] - 2026-12-04

### Added
- **In-app release notifications and one-click auto-update on macOS.** Whisp now
  checks GitHub Releases automatically in the background (15 seconds after
  launch and every 6 hours) and notifies you when a new version is published:
  the menu bar shows an **Update Available** item, a **Check for Updates…**
  menu entry lets you check anytime, and Settings surfaces an update banner
  recommending **Update & Restart** (once per release, and never while you're
  recording). Clicking **Update & Restart** downloads the release archive,
  verifies its SHA-256 checksum and bundle signature, atomically replaces
  `Whisp2.app`, and relaunches into the new version. Manage automatic checks
  from Settings → Updates.

## [1.6.1] - 2026-12-04

### Fixed
- **Whisp no longer silently quits on macOS 27 after Siri or Apple Intelligence runs.**
  On macOS 27, Apple Intelligence queries visible windows through `linkd`, which
  misclassified an already-running ad-hoc-signed Whisp as a temporary background
  launch and sent it a Quit Apple Event about a minute later — making the app
  vanish from the menu bar with no crash report. Whisp now ignores spurious Quit
  events from `linkd` while still honoring manual quits (menu bar Quit, Cmd+Q,
  AppleScript) and macOS Log Out / Restart / Shut Down.

## [1.6.0] - 2026-08-26

### Added
- **Gemini 3.5 Transcribe support.** Google's new dedicated speech-to-text model
  is now the default when you pick Gemini, replacing the general-purpose chat
  models that had to be talked into transcribing. It detects the spoken language
  on its own across 85+ locales — including switching languages mid-sentence —
  which makes it a much broader cloud alternative to Parakeet's European-only
  list. Set a language in Settings to pin it instead of auto-detecting.
  `gemini-3.7-flash` and `gemini-3.5-flash-lite` remain selectable.

### Fixed
- **Gemini transcription works again.** Every model Whisp offered for Gemini
  (`gemini-2.0-flash`, `gemini-1.5-flash`, `gemini-1.5-pro`) has since been shut
  down by Google, so choosing Gemini failed on every attempt. The picker now
  lists current models, and if your settings still name a retired one Whisp
  quietly moves you to Gemini 3.5 Transcribe instead of erroring.
- **Recordings too large for Gemini fail with an explanation.** Clips over
  roughly eight minutes exceed the API's 20 MB request limit; you now get a
  message saying so instead of an opaque API error.
- **The floating island no longer expands when the cursor is nowhere near it.**
  Hovering was triggered by a large invisible zone around the island — roughly
  365 times the area of the small nub you actually see — so the pill would pop
  open while the cursor was drifting past well above or to the side of it. It now
  expands only when you move onto the nub itself, with just enough slack to make
  such a small target easy to hit. Once open, the pill stays open as long as the
  cursor is on it, so moving up to read it doesn't make it collapse. The nub also
  picked up a hairline edge so it stays visible against light wallpapers, and
  opening is now a touch snappier than closing.

## [1.5.0] - 2026-08-05

### Added
- **A floating island that shows what Whisp is doing, wherever you're typing.**
  A small pill sits above the Dock (draggable anywhere — it remembers where you
  put it, and comes back on screen even if you moved it to a display you later
  unplugged). At rest it's a dim nub that clicks straight through to the app
  behind it, so it never gets in your way. Move the cursor near it and it expands
  to remind you of your hotkey. While you dictate it becomes a live waveform that
  tracks your voice — loud is tall, silence is flat — with Stop and Discard
  buttons so you can finish or throw away a recording without touching the
  keyboard. It then shows "Transcribing…" while the text is being produced, and
  surfaces failures (a dead or missing mic) as a readable red pill instead of
  only a tray tooltip. Turn it off any time in Settings; the toggle takes effect
  immediately, without a restart.

### Fixed
- **The app no longer freezes while reading a stored API key.** Reading, saving,
  or deleting a key ran on the UI thread, so whenever macOS interrupted with an
  "allow access to Keychain" prompt the whole interface locked up — the floating
  island froze mid-state and stopped responding to the cursor entirely. Keychain
  access now happens off the UI thread, so a slow or prompting Keychain can't
  wedge the app.
- **The floating island responds to the cursor again.** It could open completely
  inert — hovering it did nothing — because its window was missing the permissions
  it needed to talk to the app at all, and the failure was silent.
- **The island no longer opens showing the wrong state.** If it finished loading a
  fraction of a second after Whisp had already decided what to show, that first
  update was lost and never re-sent: the island looked collapsed while the app
  considered it expanded, leaving an invisible click target. It now asks for the
  current state as soon as it's ready.
- **Dragging the island somewhere else now sticks.** Changing any unrelated
  setting used to snap it back to the bottom-center of the screen. Pausing
  partway through a drag no longer records the pause spot as where you dropped
  it, and simply *clicking* the island no longer pins it in place — previously a
  single click on a never-moved island saved its position permanently, so it
  stopped re-centering when you changed resolution, moved the Dock, or unplugged
  a display.
- **Discarding a recording no longer leaves your microphone turned up.**
  Recording temporarily boosts the input volume; pressing the island's ✕ to throw
  a recording away skipped the step that puts it back, so the system input level
  stayed raised until the next recording you let finish.
- **The island expands on hover with more than one display connected.** The hover
  zone was measured against whichever screen held the focused window instead of
  the primary display, so on a mixed-resolution setup it sat hundreds of points
  away from the island itself — hovering did nothing, or the island expanded with
  the cursor nowhere near it, depending on which app you'd last clicked.
- **Long error messages stay inside the island.** A wordy failure (a dead mic
  naming a long device) overflowed the red pill and painted onto the desktop
  behind it; it's now truncated with an ellipsis.
- **The island keeps working when Accessibility permission isn't granted.** It
  previously froze; hovering, dragging, and status display now work regardless
  (the hotkey itself still needs the permission).
- **Back-to-back failures show the newer message.** When one error followed
  another, the island kept displaying the first one while the menu bar already
  reported the second.
- **The island respects Reduce Motion and idles quietly.** Its waveform shimmer
  ignored the system Reduce Motion setting (the bars are drawn in JavaScript, so
  turning off CSS animation made them *steppier*, not calmer) and the animation
  loop kept running even with nothing on screen to animate. The shimmer now stops
  entirely under Reduce Motion, the loop sleeps whenever no waveform is showing,
  and the bars animate at a consistent speed on 120 Hz ProMotion displays instead
  of running at double rate.

## [1.4.0] - 2026-07-06

### Added
- **Local Parakeet transcription (on-device, no API key).** A new provider runs
  NVIDIA's Parakeet-TDT-0.6B-v3 model fully on your Mac via ONNX Runtime — no
  network once the model is downloaded, nothing sent to a cloud service. Pick
  "Local Parakeet (on-device)" in Settings → Transcription, download the
  quantized model (~685 MB) with one click, and dictate as usual. It
  auto-detects and transcribes 25 European languages (English, Spanish, French,
  German, Italian, Portuguese, Dutch, Russian, Ukrainian, Polish, and more) with
  punctuation and capitalization, and on Apple Silicon it transcribes roughly
  40x faster than real time on the CPU alone. The Settings screen lists the
  supported languages and notes that non-European languages (Farsi, Arabic,
  Chinese, Japanese, etc.) need OpenAI Whisper or Groq instead — Parakeet
  auto-detects and can't be forced to a specific language. Sits alongside the
  existing Local Whisper option as a faster, more accurate on-device choice.

### Fixed
- **Saving settings no longer corrupts your API key.** When a key was already
  stored, the field showed bullets (••••••••) as a placeholder. Clicking "Save"
  without retyping stored those bullets as the actual key, so the next
  transcription failed with "Invalid API Key" (a 401) — most visibly on Groq.
  The app now refuses to persist the placeholder (or an empty value) both in the
  UI and in the backend, so a real stored key survives an accidental save. Groq
  API errors are also now labeled "Groq" in the logs instead of "OpenAI" (Groq
  reuses the OpenAI-compatible client), so failures are no longer misattributed.
- **Dictionary substitutions are now applied to transcriptions.** Stored
  word/phrase corrections were silently ignored: the matcher only fired on
  lowercase, unpunctuated, space-separated text, so real transcripts (which are
  capitalized and punctuated, e.g. "Whisp rs.") never matched and the
  substitution was dropped. Corrections now match whole words case-insensitively
  and survive surrounding punctuation, including keys with symbol endpoints like
  ".net" or "C++" — while still leaving substrings inside larger words untouched.
- **App version is reported correctly in Get Info.** The bundled app was stamped
  with the `0.1.0` placeholder because the version lived only in CI and was never
  committed back to the source. The real version now ships in
  `tauri.conf.json`/`Cargo.toml`, and the release workflow commits each bump back
  to `main` so local builds match what's published.

## [1.2.1] - 2026-06-24

### Fixed
- **"System Default" microphone now records reliably.** macOS often reports a
  silent device as the default input — a virtual loopback driver (e.g. Microsoft
  Teams/Zoom audio) or an idle Continuity device (e.g. an iPhone mic) — which
  captured pure silence. Whisp now detects these by audio transport type and
  records from a real physical mic (built-in, USB, Bluetooth, etc.) instead, so
  "System Default" works without manually picking a mic.

## [1.2.0] - 2026-06-23

### Added
- **Shareable logs.** Settings → Diagnostics now has an "Application logs" card:
  view the recent logs in-app, copy them to the clipboard for a bug report, or
  open the logs folder in Finder to attach the full files. Logs stay on your
  machine — nothing is uploaded.
- **30-day log retention.** Daily log files older than 30 days are pruned on
  startup, so the logs directory never grows without bound.

## [1.1.5] - 2026-06-22

### Fixed
- **Microphone failures are no longer silent.** When your selected mic is
  unavailable and the app falls back to the system default, the menu bar icon
  turns red and names the substitute device instead of switching silently. A
  dead or muted mic (digital silence) now surfaces a clear error telling you to
  check the device and Microphone permission, instead of dropping the recording.
- **Quiet recordings are kept.** Lowered the silence threshold so soft-spoken
  or low-gain mic recordings transcribe instead of being discarded as silence.
- **No more phantom "Thank you."** Near-silent clips are skipped before they
  reach the transcription model, eliminating the hallucinated "Thank you."
  output Whisper produces on silence.

[1.5.0]: https://github.com/amirsalaar/whisp2/releases/tag/v1.5.0
[1.4.0]: https://github.com/amirsalaar/whisp2/releases/tag/v1.4.0
[1.2.1]: https://github.com/amirsalaar/whisp2/releases/tag/v1.2.1
[1.2.0]: https://github.com/amirsalaar/whisp2/releases/tag/v1.2.0
[1.1.5]: https://github.com/amirsalaar/whisp2/releases/tag/v1.1.5
