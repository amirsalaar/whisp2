// Edge-docked Orb HUD: an always-on-top Liquid Glass jewel anchored magnetically
// to either screen sidewall or any of the four screen corners.
//
// Runs in its own transparent WebviewWindow (`hud.html`), not in the React
// settings app — plain imperative DOM, zero framework overhead.
//
// Backend contract (`src-tauri/src/hud/panel.rs` & `commands/hud.rs`):
//   - event `hud_state`   → "<state>" or "<state>:<label>"
//   - event `hud_dock`    → `{ side: "left" | "right", corner: "top" | "bottom" | null }`
//   - event `audio_level` → number in 0..1, ~20x/sec while recording
//   - commands: `hud_start_recording`, `hud_stop_recording`, `hud_cancel_recording`,
//               `hud_snap_to_edge`, `hud_cancel_snap`, `hud_current_state`, `hud_current_dock`

import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow, LogicalPosition } from '@tauri-apps/api/window';

// Must stay in lockstep with `HudState::as_str` in panel.rs.
type HudState =
  | 'collapsed-idle'
  | 'expanded-idle'
  | 'recording-controls'
  | 'processing'
  | 'error'
  | 'hidden';

type DockSide = 'left' | 'right';
type DockCorner = 'top' | 'bottom' | null;

interface HudDockInfo {
  side: DockSide;
  corner: DockCorner;
}

const ALL_STATES: readonly HudState[] = [
  'collapsed-idle',
  'expanded-idle',
  'recording-controls',
  'processing',
  'error',
  'hidden',
];

function isHudState(value: string): value is HudState {
  return (ALL_STATES as readonly string[]).includes(value);
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// ─── Radial Organic Acoustic Halo & Sympathetic Whisp Icon ───────────────────

let targetLevel = 0;
let smoothLevel = 0;
let animPhase = 0;
let currentState: HudState = 'collapsed-idle';
let dockSide: DockSide = 'right';
let dockCorner: DockCorner = null;
let recordingStartMs = 0;

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

interface ActiveHalo {
  mode: 'recording' | 'processing';
  innerRing: SVGPathElement;
  outerRing: SVGPathElement;
  bars: SVGRectElement[];
  timerEl: HTMLElement | null;
}

let activeHalo: ActiveHalo | null = null;
let rafHandle: number | null = null;
let lastFrameMs: number | null = null;

function buildOrganicRingPath(
  cx: number,
  cy: number,
  baseR: number,
  amp: number,
  phase: number,
  lobes: number,
): string {
  const steps = 40;
  const pts: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const wobble =
      Math.sin(a * lobes + phase) * amp +
      Math.cos(a * (lobes + 1) - phase * 0.75) * (amp * 0.52);
    const r = baseR + wobble;
    const x = cx + Math.cos(a) * r;
    const y = cy + Math.sin(a) * r;
    pts.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`);
  }
  return `${pts.join(' ')} Z`;
}

function paintHaloFrame(dtSec: number): void {
  const halo = activeHalo;
  if (!halo) return;

  // Smooth the ~20Hz audio_level stream toward the display frame rate.
  const blend = Math.min(1, dtSec * 18);
  smoothLevel += (targetLevel - smoothLevel) * blend;

  if (!reducedMotion.matches) {
    animPhase += dtSec * (halo.mode === 'processing' ? 4.8 : 8.2);
  }

  if (halo.mode === 'recording') {
    const innerR = 25.0 + smoothLevel * 4.5;
    const outerR = 30.0 + smoothLevel * 7.2;
    const innerAmp = reducedMotion.matches ? 0.6 : 1.1 + smoothLevel * 4.2;
    const outerAmp = reducedMotion.matches ? 0.4 : 0.9 + smoothLevel * 3.5;

    halo.innerRing.setAttribute(
      'd',
      buildOrganicRingPath(38, 38, innerR, innerAmp, animPhase, 3),
    );
    halo.outerRing.setAttribute(
      'd',
      buildOrganicRingPath(38, 38, outerR, outerAmp, -animPhase * 0.65 + 1.1, 4),
    );

    if (!reducedMotion.matches) {
      for (let i = 0; i < halo.bars.length; i++) {
        const wave = 0.82 + Math.abs(Math.sin(animPhase * 0.9 + i * 0.7)) * smoothLevel * 0.65;
        halo.bars[i].style.transform = `scaleY(${wave.toFixed(3)})`;
      }
    }

    if (halo.timerEl) {
      const sec = Math.max(0, Math.floor((performance.now() - recordingStartMs) / 1000));
      const m = Math.floor(sec / 60);
      const s = String(sec % 60).padStart(2, '0');
      const formatted = `${m}:${s}`;
      if (halo.timerEl.textContent !== formatted) {
        halo.timerEl.textContent = formatted;
      }
    }
  } else {
    const innerAmp = reducedMotion.matches ? 0.5 : 1.7;
    const outerAmp = reducedMotion.matches ? 0.4 : 1.2;
    halo.innerRing.setAttribute(
      'd',
      buildOrganicRingPath(38, 38, 24.5, innerAmp, animPhase * 1.05, 3),
    );
    halo.outerRing.setAttribute(
      'd',
      buildOrganicRingPath(38, 38, 28.5, outerAmp, -animPhase * 0.8, 3),
    );
    for (const bar of halo.bars) {
      bar.style.transform = '';
    }
  }
}

/**
 * The `requestAnimationFrame` loop runs ONLY while the radial halo is visible
 * (`recording-controls` or `processing`). Idle states keep the compositor completely
 * quiescent for zero background battery draw.
 */
function tickHalo(nowMs: number): void {
  if (!activeHalo) {
    rafHandle = null;
    lastFrameMs = null;
    return;
  }
  // Under reduced motion we still update the elapsed timer ~4x/sec during recording,
  // or stop completely during processing.
  if (reducedMotion.matches && activeHalo.mode !== 'recording') {
    rafHandle = null;
    lastFrameMs = null;
    return;
  }

  const dtSec = lastFrameMs !== null ? Math.min(0.05, (nowMs - lastFrameMs) / 1000) : 0.016;
  lastFrameMs = nowMs;
  paintHaloFrame(dtSec);
  rafHandle = requestAnimationFrame(tickHalo);
}

function syncHaloLoop(): void {
  if (activeHalo) {
    paintHaloFrame(0.016);
    if (reducedMotion.matches && activeHalo.mode !== 'recording') {
      if (rafHandle !== null) {
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
        lastFrameMs = null;
      }
      return;
    }
    if (rafHandle === null) {
      lastFrameMs = performance.now();
      rafHandle = requestAnimationFrame(tickHalo);
    }
  } else if (rafHandle !== null) {
    cancelAnimationFrame(rafHandle);
    rafHandle = null;
    lastFrameMs = null;
  }
}

// ─── Whisp 5-Bar Brand Mark (1:2:3:2:1 silhouette from whisp-icon.png) ──────

function buildWhispMark(isError: boolean): { wrap: HTMLElement; bars: SVGRectElement[] } {
  const wrap = document.createElement('span');
  wrap.className = 'whisp-mark';

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 18 18');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');

  const specs = [
    { x: 1.7, y: 6.7, h: 4.6, main: false, op: '0.72' },
    { x: 4.9, y: 4.4, h: 9.2, main: false, op: '0.88' },
    { x: 8.1, y: 2.0, h: 14.0, main: true, op: '1' },
    { x: 11.3, y: 4.4, h: 9.2, main: false, op: '0.88' },
    { x: 14.5, y: 6.7, h: 4.6, main: false, op: '0.72' },
  ];

  const bars: SVGRectElement[] = [];
  for (const s of specs) {
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('class', 'bar');
    rect.setAttribute('x', String(s.x));
    rect.setAttribute('y', String(s.y));
    rect.setAttribute('width', '1.9');
    rect.setAttribute('height', String(s.h));
    rect.setAttribute('rx', '0.95');
    if (isError) {
      rect.setAttribute('fill', '#f87171');
    } else {
      rect.setAttribute('fill', s.main ? '#ffffff' : '#f5ae2b');
    }
    rect.setAttribute('opacity', s.op);
    svg.appendChild(rect);
    bars.push(rect);
  }

  wrap.appendChild(svg);
  return { wrap, bars };
}

// ─── 1:1 Pointer Drag + Magnetic Edge/Corner Snap + Click-to-Record ─────────

const appWindow = getCurrentWindow();
const DRAG_SLOP_PX = 4;

interface VelocitySample {
  x: number;
  y: number;
  t: number;
}

function computeReleaseVelocity(samples: readonly VelocitySample[]): { vx: number; vy: number } {
  if (samples.length < 2) return { vx: 0, vy: 0 };
  const first = samples[0];
  const last = samples[samples.length - 1];
  const dtSec = (last.t - first.t) / 1000;
  if (dtSec <= 0.004) return { vx: 0, vy: 0 };
  return {
    vx: Math.max(-2600, Math.min(2600, (last.x - first.x) / dtSec)),
    vy: Math.max(-2600, Math.min(2600, (last.y - first.y) / dtSec)),
  };
}

function attachOrbDragAndClick(orbRoot: HTMLElement): void {
  let activePointerId: number | null = null;
  let startScreenX = 0;
  let startScreenY = 0;
  let winStartX = 0;
  let winStartY = 0;
  let originReady = false;
  let movedPastSlop = false;
  let samples: VelocitySample[] = [];
  let moveInFlight = false;
  let queuedPos: { x: number; y: number } | null = null;

  function flushWindowMove(): void {
    if (moveInFlight || !queuedPos) return;
    const next = queuedPos;
    queuedPos = null;
    moveInFlight = true;
    appWindow
      .setPosition(new LogicalPosition(next.x, next.y))
      .catch((err) => console.error('orb drag move failed:', err))
      .finally(() => {
        moveInFlight = false;
        if (queuedPos) flushWindowMove();
      });
  }

  orbRoot.addEventListener('pointerdown', (e: PointerEvent) => {
    if (e.button !== 0) return;
    if (currentState !== 'expanded-idle' && currentState !== 'recording-controls') return;
    // Let satellite Stop & Discard buttons handle their own clicks cleanly.
    if (e.target instanceof Element && e.target.closest('.hud-ghost-btn, .hud-stop-btn')) {
      return;
    }
    if (activePointerId !== null) return; // multi-touch guard

    e.preventDefault();
    activePointerId = e.pointerId;
    orbRoot.setPointerCapture(e.pointerId);

    startScreenX = e.screenX;
    startScreenY = e.screenY;
    originReady = false;
    movedPastSlop = false;
    samples = [{ x: e.screenX, y: e.screenY, t: performance.now() }];

    invoke('hud_cancel_snap').catch(() => {});

    Promise.all([appWindow.outerPosition(), appWindow.scaleFactor()])
      .then(([phys, scale]) => {
        const logical = phys.toLogical(scale);
        winStartX = logical.x;
        winStartY = logical.y;
        originReady = true;
      })
      .catch((err) => console.error('reading orb origin failed:', err));
  });

  orbRoot.addEventListener('pointermove', (e: PointerEvent) => {
    if (e.pointerId !== activePointerId) return;

    const dx = e.screenX - startScreenX;
    const dy = e.screenY - startScreenY;

    if (!movedPastSlop && Math.hypot(dx, dy) >= DRAG_SLOP_PX) {
      movedPastSlop = true;
      orbRoot.dataset.dragging = 'true';
    }

    if (!movedPastSlop || !originReady) return;

    const now = performance.now();
    samples.push({ x: e.screenX, y: e.screenY, t: now });
    while (samples.length > 6 && now - samples[0].t > 95) {
      samples.shift();
    }

    queuedPos = { x: winStartX + dx, y: winStartY + dy };
    flushWindowMove();
  });

  function finishPointer(e: PointerEvent, cancelled: boolean): void {
    if (e.pointerId !== activePointerId) return;
    if (orbRoot.hasPointerCapture(e.pointerId)) {
      orbRoot.releasePointerCapture(e.pointerId);
    }
    activePointerId = null;
    orbRoot.dataset.dragging = 'false';
    queuedPos = null;

    if (!movedPastSlop && !cancelled) {
      // Clean click on the Orb lens toggles recording!
      if (e.target instanceof Element && e.target.closest('.orb-lens')) {
        if (currentState === 'recording-controls') {
          invoke('hud_stop_recording').catch(console.error);
        } else if (currentState === 'expanded-idle') {
          invoke('hud_start_recording').catch(console.error);
        }
      }
      return;
    }

    const { vx, vy } = computeReleaseVelocity(samples);
    invoke<HudDockInfo>('hud_snap_to_edge', {
      vx,
      vy,
      reduceMotion: reducedMotion.matches,
    })
      .then((dock) => {
        applyDock(dock);
      })
      .catch((err) => console.error('orb edge snap failed:', err));
  }

  orbRoot.addEventListener('pointerup', (e) => finishPointer(e, false));
  orbRoot.addEventListener('pointercancel', (e) => finishPointer(e, true));
}

// ─── Persistent Orb DOM & State Renderers ────────────────────────────────────

let idleLabel = 'Right ⌘';
let errorLabel = 'Something went wrong';
let orbRootEl: HTMLElement | null = null;

function applyDock(dock: HudDockInfo): void {
  dockSide = dock.side === 'left' ? 'left' : 'right';
  dockCorner = dock.corner ?? null;
  if (orbRootEl) {
    orbRootEl.dataset.side = dockSide;
    orbRootEl.dataset.corner = dockCorner ?? 'none';
  }
}

function ensureOrbRoot(root: HTMLElement): HTMLElement {
  if (!orbRootEl) {
    orbRootEl = document.createElement('div');
    orbRootEl.className = 'hud-orb collapsed-idle';
    orbRootEl.dataset.side = dockSide;
    orbRootEl.dataset.corner = dockCorner ?? 'none';
    orbRootEl.dataset.dragging = 'false';
    attachOrbDragAndClick(orbRootEl);
    root.appendChild(orbRootEl);
  }
  return orbRootEl;
}

function buildOrbStage(state: HudState): {
  stageEl: HTMLElement;
  innerRing: SVGPathElement;
  outerRing: SVGPathElement;
  bars: SVGRectElement[];
} {
  const stageEl = document.createElement('div');
  stageEl.className = 'orb-stage';

  const haloSvg = document.createElementNS(SVG_NS, 'svg');
  haloSvg.setAttribute('class', 'orb-halo-svg');
  haloSvg.setAttribute('viewBox', '0 0 76 76');
  haloSvg.setAttribute('fill', 'none');
  haloSvg.setAttribute('aria-hidden', 'true');

  const outerRing = document.createElementNS(SVG_NS, 'path');
  outerRing.setAttribute('stroke', 'rgba(245, 174, 43, 0.32)');
  outerRing.setAttribute('stroke-width', '1.3');

  const innerRing = document.createElementNS(SVG_NS, 'path');
  innerRing.setAttribute('stroke', '#f5ae2b');
  innerRing.setAttribute('stroke-width', '1.8');

  haloSvg.appendChild(outerRing);
  haloSvg.appendChild(innerRing);

  const lens = document.createElement('button');
  lens.type = 'button';
  lens.className = 'orb-lens';
  const actionLabel =
    state === 'recording-controls'
      ? 'Stop and transcribe — or drag to move'
      : 'Click to dictate — or drag to any sidewall or corner';
  lens.title = actionLabel;
  lens.setAttribute('aria-label', actionLabel);

  const { wrap, bars } = buildWhispMark(state === 'error');
  lens.appendChild(wrap);

  stageEl.appendChild(haloSvg);
  stageEl.appendChild(lens);
  return { stageEl, innerRing, outerRing, bars };
}

function buildExpandedIdleSatellite(): HTMLElement {
  const sat = document.createElement('div');
  sat.className = 'orb-satellite';

  const title = document.createElement('span');
  title.className = 'orb-sat-title';
  title.textContent = 'Whisp';

  const sub = document.createElement('span');
  sub.className = 'orb-sat-sub';
  sub.textContent = idleLabel;
  sub.title = idleLabel;

  sat.appendChild(title);
  sat.appendChild(sub);
  return sat;
}

function buildRecordingSatellite(): { sat: HTMLElement; timerEl: HTMLElement } {
  const sat = document.createElement('div');
  sat.className = 'orb-satellite';

  const timerEl = document.createElement('span');
  timerEl.className = 'orb-timer';
  timerEl.textContent = '0:00';

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'hud-ghost-btn';
  cancel.title = 'Discard';
  cancel.setAttribute('aria-label', 'Discard recording');
  const xSvg = document.createElementNS(SVG_NS, 'svg');
  xSvg.setAttribute('width', '9');
  xSvg.setAttribute('height', '9');
  xSvg.setAttribute('viewBox', '0 0 12 12');
  xSvg.setAttribute('fill', 'none');
  const xPath = document.createElementNS(SVG_NS, 'path');
  xPath.setAttribute('d', 'M2.5 2.5l7 7M9.5 2.5l-7 7');
  xPath.setAttribute('stroke', 'currentColor');
  xPath.setAttribute('stroke-width', '1.55');
  xPath.setAttribute('stroke-linecap', 'round');
  xSvg.appendChild(xPath);
  cancel.appendChild(xSvg);
  cancel.addEventListener('click', (e) => {
    e.stopPropagation();
    invoke('hud_cancel_recording').catch(console.error);
  });

  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'hud-stop-btn';
  stop.title = 'Stop and transcribe';
  stop.setAttribute('aria-label', 'Stop and transcribe');
  const dot = document.createElement('span');
  dot.className = 'hud-stop-dot';
  stop.appendChild(dot);
  stop.addEventListener('click', (e) => {
    e.stopPropagation();
    invoke('hud_stop_recording').catch(console.error);
  });

  sat.appendChild(timerEl);
  sat.appendChild(cancel);
  sat.appendChild(stop);
  return { sat, timerEl };
}

function buildProcessingSatellite(): HTMLElement {
  const sat = document.createElement('div');
  sat.className = 'orb-satellite';

  const status = document.createElement('span');
  status.className = 'orb-status orb-status-amber';
  status.textContent = 'Transcribing…';

  sat.appendChild(status);
  return sat;
}

function buildErrorSatellite(): HTMLElement {
  const sat = document.createElement('div');
  sat.className = 'orb-satellite';

  const status = document.createElement('span');
  status.className = 'orb-status orb-status-err';
  status.textContent = errorLabel;
  status.title = errorLabel;

  sat.appendChild(status);
  return sat;
}

function renderState(state: HudState): void {
  const root = document.getElementById('hud-root');
  if (!root) return;

  const orb = ensureOrbRoot(root);
  orb.className = `hud-orb ${state}`;
  orb.dataset.side = dockSide;
  orb.dataset.corner = dockCorner ?? 'none';

  if (state === 'error') {
    orb.setAttribute('role', 'alert');
  } else {
    orb.removeAttribute('role');
  }

  activeHalo = null;
  while (orb.firstChild) orb.removeChild(orb.firstChild);

  if (state === 'hidden') {
    syncHaloLoop();
    return;
  }

  const { stageEl, innerRing, outerRing, bars } = buildOrbStage(state);
  orb.appendChild(stageEl);

  switch (state) {
    case 'collapsed-idle':
      break;
    case 'expanded-idle':
      orb.appendChild(buildExpandedIdleSatellite());
      break;
    case 'recording-controls': {
      const { sat, timerEl } = buildRecordingSatellite();
      orb.appendChild(sat);
      activeHalo = {
        mode: 'recording',
        innerRing,
        outerRing,
        bars,
        timerEl,
      };
      break;
    }
    case 'processing':
      orb.appendChild(buildProcessingSatellite());
      activeHalo = {
        mode: 'processing',
        innerRing,
        outerRing,
        bars,
        timerEl: null,
      };
      break;
    case 'error':
      orb.appendChild(buildErrorSatellite());
      break;
  }

  syncHaloLoop();
}

function setState(state: HudState, label?: string): void {
  if (label !== undefined) {
    if (state === 'error') errorLabel = label;
    else if (state === 'expanded-idle') idleLabel = label;
  }
  if (state === currentState && label === undefined) return;
  if (state === 'recording-controls' && currentState !== 'recording-controls') {
    recordingStartMs = performance.now();
  }
  currentState = state;
  if (state !== 'recording-controls') {
    targetLevel = 0;
    smoothLevel = 0;
  }
  renderState(state);
}

/** Parses a `hud_state` payload: `"<state>"` or `"<state>:<label>"`. */
export function parseHudStatePayload(raw: string): { state: HudState; label?: string } | null {
  const colon = raw.indexOf(':');
  if (colon === -1) {
    return isHudState(raw) ? { state: raw } : null;
  }
  const state = raw.slice(0, colon);
  if (!isHudState(state)) return null;
  // Labels can themselves contain colons (URLs, "error: 401"), so only split once.
  return { state, label: raw.slice(colon + 1) };
}

// ─── Boot ────────────────────────────────────────────────────────────────────

const unlisteners: UnlistenFn[] = [];
let liveStateApplied = false;

async function init(): Promise<void> {
  renderState('collapsed-idle');
  document.body.style.opacity = '1';

  unlisteners.push(
    await listen<HudDockInfo>('hud_dock', (event) => {
      if (event.payload) applyDock(event.payload);
    }),
  );

  unlisteners.push(
    await listen<string>('hud_state', (event) => {
      const parsed = parseHudStatePayload(event.payload);
      if (!parsed) {
        console.warn('unknown hud_state payload:', event.payload);
        return;
      }
      liveStateApplied = true;
      setState(parsed.state, parsed.label);
    }),
  );

  const onReducedMotionChange = () => syncHaloLoop();
  reducedMotion.addEventListener('change', onReducedMotionChange);
  unlisteners.push(() => reducedMotion.removeEventListener('change', onReducedMotionChange));

  unlisteners.push(
    await listen<number>('audio_level', (event) => {
      targetLevel = Math.min(Math.max(event.payload, 0), 1);
      if (reducedMotion.matches && activeHalo?.mode === 'recording') {
        smoothLevel = targetLevel;
        paintHaloFrame(0.016);
      }
    }),
  );

  const [initialDock, pendingState] = await Promise.all([
    invoke<HudDockInfo>('hud_current_dock').catch(() => null),
    invoke<string | null>('hud_current_state').catch(() => null),
  ]);

  if (initialDock) {
    applyDock(initialDock);
  }
  if (pendingState !== null && !liveStateApplied) {
    const parsed = parseHudStatePayload(pendingState);
    if (parsed) setState(parsed.state, parsed.label);
  }
}

function dispose(): void {
  while (unlisteners.length) {
    unlisteners.pop()?.();
  }
  if (rafHandle !== null) {
    cancelAnimationFrame(rafHandle);
    rafHandle = null;
  }
}

init().catch(console.error);

if (import.meta.hot) {
  import.meta.hot.dispose(() => dispose());
}
