# Whisp2 Design Rules

Product-specific UI taste and craft rules for `whisp-rs` (`src-ui/`). All rules trace to design decisions confirmed on this codebase; tokens live in `src-ui/src/tokens.css`.

## Surfaces

- **Everyday utility screens (Settings, History, Dictionary, Permissions) always use first-party macOS chrome: frosted split-view sidebar (`--sidebar-bg`), overlay titlebar (`titleBarStyle: "Overlay"` in `src-tauri/tauri.conf.json`), translucent scroll-edge header (`--header-bg`), grouped inset cards (`--card-bg`, `--card-shadow`, `--card-highlight`), and warm stone/obsidian tokens (`tokens.css`).**
  Why: daily settings should feel native to macOS with zero learning curve, rather than competing for attention like an editorial top-toolbar canvas or dense telemetry dashboard.
  <!-- 2026-12-06: "keep native" -->

- **Always-on-top ambient overlays seen dozens–100+ times/day (Floating HUD, live recording status) always use a minimal slimline translucent capsule (`--pill-bg`, `backdrop-filter: blur(16px)`) with a continuous organic amber SVG ribbon (`#f0bc4c` / `--studio-amber`), never opaque hardware meters or multi-bar equalizers.**
  Why: high-frequency dictation surfaces sit in peripheral vision over other apps and should stay calm and minimal rather than visually loud.
  <!-- 2026-12-06: "keep Whisper" -->

## Typography

- **Rare first-run or milestone flows (Onboarding) spend the delight budget on a dark obsidian stage (`#131210`, `--studio-*`), `DM Serif Display` (`--font-serif`) hero headlines, and tactile interactive previews (sculpted Mac keycaps, hold-to-test Whisper ribbon), while everyday screens stay on quiet Native macOS chrome and `--font-sans`.**
  Why: first-run setup happens once and should feel memorable and crafted, without making daily Settings loud or cluttered.
  <!-- 2026-12-06: "stage" -->

## Spacing & layout

- **Data-driven views always guard unbounded content: apply `overflow-wrap: anywhere` on user/version strings, middle-truncate file paths (preserving the `.bin` filename with the full path in `title`), format counts and dates via `Intl.NumberFormat`/`Intl.PluralRules`/`Intl.DateTimeFormat` (guarding invalid or `<= 0` timestamps), paginate lists past 50 items, and use CSS logical properties (`border-inline-end`, `inset-inline-end`, `margin-inline-start`) for RTL support.**
  Why: real user data (long prerelease tags, deep model paths, 1,000-entry histories, `720px` minimum window widths, RTL locales) must never overflow cards or stall tab switching.
  <!-- 2026-12-06: "fix all" (/break-ui) -->

## Motion

- **UI motion always animates GPU-composited properties (`transform`, `opacity`, `clip-path`) under `300ms` with `--ease-out` (`cubic-bezier(0.23, 1, 0.32, 1)`), never transitions `width`/`height` or `all`, caps `backdrop-filter` blur below `20px`, applies `:active` `scale(0.95–0.98)` to every pressable control, drives continuous SVG/canvas frames via DOM refs (never React `setState` in `requestAnimationFrame`), and preserves opacity/color transitions while dropping movement under `prefers-reduced-motion: reduce`.**
  Why: keeps hotkey-driven and everyday interactions snappy at 120Hz ProMotion without layout/paint thrashing or jarring reduced-motion snaps. Enforced mechanically by `src-ui/scripts/check-ui-rules.mjs` (`npm run lint`).
  <!-- 2026-12-06: "yes apply all", "i approve" (/review-animations) -->

## Interaction

- **Interactive primitives (selects, switches, radio groups, segmented controls, dialogs, popovers) always use `@base-ui/react` unstyled primitives styled with `tokens.css` — never hand-rolled ARIA widgets.**
  Why: guarantees keyboard navigation, typeahead, roving tabindex, focus trapping, Escape dismissal, and collision-aware portaled popovers without brittle custom event code. Enforced mechanically by `src-ui/scripts/check-ui-rules.mjs` (`npm run lint`).
  <!-- 2026-12-06: commit 912d1ff "feat(ui): adopt Base UI primitives for select, switch, radio, and dialog" -->
