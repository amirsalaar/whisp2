# Whisp2 Design Rules

Product-specific UI taste and craft rules for `whisp-rs` (`src-ui/`). All rules trace to design decisions confirmed on this codebase; tokens live in `src-ui/src/tokens.css`.

## Surfaces

- **Everyday utility screens (Settings, History, Dictionary, Permissions) always use true macOS 26 Liquid Glass: native `NSVisualEffectView` window vibrancy (`transparent: true` + `windowEffects: underWindowBackground` in `src-tauri/tauri.conf.json`), floating rounded glass sidebar (`border-radius: 18px`, inset `10px`), scroll-edge glass header (`--header-bg`), pure cool-neutral specular glass cards (`--card-bg`, `--glass-rim`), and pill-shaped translucent controls synced to native Light/Dark/System window appearance.**
  Why: true desktop vibrancy and optical specular rims give Whisp2 a crisp, modern first-party macOS 26 feel without muddy sepia bevels or fake blur over opaque surfaces.
  <!-- 2026-12-06: "A" — committed to True macOS 26 Liquid Glass -->

- **Always-on-top ambient overlays seen dozens–100+ times/day (Edge Orb HUD, live recording status) always use an edge- and corner-magnetic Liquid Glass circular lens (`--orb-bg`, `backdrop-filter: blur(18px) saturate(190%)`, dual specular rim, half-tucked into the sidewall at rest with Whisp's 5-bar emblem) paired with concentric organic amber SVG voice rings (`--studio-amber`) and an inward satellite control pill — never center-floating blockers, opaque hardware meters, or multi-bar equalizers.**
  Why: high-frequency dictation surfaces sit in peripheral vision over other apps; docking magnetically to sidewalls and corners keeps active documents unblocked while radial acoustic rings read identically on every wall and corner.
  <!-- 2026-12-07: "keep Orb" (/prototype edge-sticky HUD) -->

## Typography

- **All surfaces (Settings, Onboarding, HUD, and modals) share one cohesive Apple SF Pro + Geist geometric sans system (`--font-sans` / `--font-display`, tight negative tracking `-0.025em` to `-0.038em` on titles, tabular numerals on versions/counts/timestamps) — never mixed editorial serifs or 3D skeuomorphic keycaps.**
  Why: unifying Onboarding, Settings, and the HUD into a single translucent Liquid Glass + geometric sans language makes the whole product feel intentional and modern.
  <!-- 2026-12-06: "A" — unified geometric sans + Liquid Glass onboarding -->

## Spacing & layout

- **Data-driven views always guard unbounded content: apply `overflow-wrap: anywhere` on user/version strings, middle-truncate file paths (preserving the `.bin` filename with the full path in `title`), format counts and dates via `Intl.NumberFormat`/`Intl.PluralRules`/`Intl.DateTimeFormat` (guarding invalid or `<= 0` timestamps), paginate lists past 50 items, and use CSS logical properties (`inset-inline-end`, `margin-inline-start`) for RTL support.**
  Why: real user data (long prerelease tags, deep model paths, 1,000-entry histories, `720px` minimum window widths, RTL locales) must never overflow cards or stall tab switching.
  <!-- 2026-12-06: "fix all" (/break-ui) -->

## Motion

- **UI motion always animates GPU-composited properties (`transform`, `opacity`, `clip-path`) under `300ms` with `--ease-out` (`cubic-bezier(0.23, 1, 0.32, 1)`), uses faster exits than enters on popovers/modals, never transitions `width`/`height` or `all`, caps `backdrop-filter` blur below `20px`, applies `:active` `scale(0.95–0.98)` to every pressable control, drives continuous SVG/canvas frames via DOM refs (never React `setState` in `requestAnimationFrame`), and preserves opacity/color transitions while dropping movement under `prefers-reduced-motion: reduce` (with solid fallbacks under `prefers-reduced-transparency: reduce`).**
  Why: keeps hotkey-driven and everyday interactions snappy at 120Hz ProMotion without layout/paint thrashing or jarring reduced-motion snaps. Enforced mechanically by `src-ui/scripts/check-ui-rules.mjs` (`npm run lint`).
  <!-- 2026-12-06: /review-animations + /emil-design-eng -->

## Interaction

- **Interactive primitives (selects, switches, radio groups, segmented controls, dialogs, popovers) always use `@base-ui/react` unstyled primitives styled with `tokens.css` — never hand-rolled ARIA widgets.**
  Why: guarantees keyboard navigation, typeahead, roving tabindex, focus trapping, Escape dismissal, and collision-aware portaled popovers without brittle custom event code. Enforced mechanically by `src-ui/scripts/check-ui-rules.mjs` (`npm run lint`).
  <!-- 2026-12-06: commit 912d1ff "feat(ui): adopt Base UI primitives for select, switch, radio, and dialog" -->
