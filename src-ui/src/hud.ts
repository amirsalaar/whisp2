// The floating island: an always-on-top slimline pill that shows dictation
// state next to whatever app the user is dictating into.
//
// Runs in its own transparent WebviewWindow (`hud.html`), not in the React
// settings app — plain imperative DOM, deliberately dependency-free.
//
// Backend contract (`src-tauri/src/hud/panel.rs`):
//   - event `hud_state`   → "<state>" or "<state>:<label>"
//   - event `audio_level` → number in 0..1, ~20x/sec while recording
//   - command `hud_stop_recording` / `hud_cancel_recording` / `hud_save_position`

import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

// Must stay in lockstep with `HudState::as_str` in panel.rs.
type HudState =
  | 'collapsed-idle'
  | 'expanded-idle'
  | 'recording-controls'
  | 'processing'
  | 'error'
  | 'hidden';

const ALL_STATES: readonly HudState[] = [
  'collapsed-idle', 'expanded-idle', 'recording-controls',
  'processing', 'error', 'hidden',
];

function isHudState(value: string): value is HudState {
  return (ALL_STATES as readonly string[]).includes(value);
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// ─── Living Acoustic Ribbon (SVG sine wave) ──────────────────────────────────

let targetLevel = 0;
let smoothLevel = 0;
let animPhase = 0;
let currentState: HudState = 'collapsed-idle';

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

interface ActiveWave {
  mode: 'recording' | 'processing';
  primary: SVGPathElement;
  secondary?: SVGPathElement;
}

let activeWave: ActiveWave | null = null;
let rafHandle: number | null = null;
let lastFrameMs: number | null = null;

function buildSinePath(
  width: number,
  midY: number,
  amplitude: number,
  phase: number,
  freq: number,
): string {
  const steps = 28;
  const pts: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = t * width;
    // Hann window envelope so both ends taper cleanly to zero.
    const envelope = Math.sin(t * Math.PI);
    const y = midY + Math.sin(t * Math.PI * freq + phase) * amplitude * envelope;
    pts.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`);
  }
  return pts.join(' ');
}

function paintWaveFrame(dtSec: number): void {
  const wave = activeWave;
  if (!wave) return;

  // Smooth the ~20Hz audio_level stream toward the display frame rate.
  const blend = Math.min(1, dtSec * 18);
  smoothLevel += (targetLevel - smoothLevel) * blend;

  if (!reducedMotion.matches) {
    animPhase += dtSec * (wave.mode === 'processing' ? 5.0 : 8.5);
  }

  if (wave.mode === 'recording') {
    const ampPrimary = 2.0 + smoothLevel * 9.5;
    const ampSecondary = 1.3 + smoothLevel * 6.2;
    wave.primary.setAttribute('d', buildSinePath(112, 12, ampPrimary, animPhase, 4.4));
    wave.secondary?.setAttribute(
      'd',
      buildSinePath(112, 12, ampSecondary, -animPhase * 0.72 + 1.4, 3.2),
    );
  } else {
    const amp = reducedMotion.matches ? 2.2 : 3.4;
    wave.primary.setAttribute('d', buildSinePath(36, 8, amp, animPhase, 3.0));
  }
}

/**
 * The in-flight `requestAnimationFrame` handle runs only while a wave is
 * visible (`recording-controls` or `processing`). Resting states keep the
 * compositor completely idle for battery efficiency.
 */
function tickWave(nowMs: number): void {
  if (!activeWave || reducedMotion.matches) {
    rafHandle = null;
    lastFrameMs = null;
    return;
  }
  const dtSec = lastFrameMs !== null ? Math.min(0.05, (nowMs - lastFrameMs) / 1000) : 0.016;
  lastFrameMs = nowMs;
  paintWaveFrame(dtSec);
  rafHandle = requestAnimationFrame(tickWave);
}

function syncWaveLoop(): void {
  if (activeWave) {
    paintWaveFrame(0.016);
    if (reducedMotion.matches) {
      if (rafHandle !== null) {
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
        lastFrameMs = null;
      }
      return;
    }
    if (rafHandle === null) rafHandle = requestAnimationFrame(tickWave);
  } else if (rafHandle !== null) {
    cancelAnimationFrame(rafHandle);
    rafHandle = null;
    lastFrameMs = null;
  }
}

function makeRecordingRibbon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'hud-ribbon');
  svg.setAttribute('viewBox', '0 0 112 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-label', 'Live voice waveform');

  const secondary = document.createElementNS(SVG_NS, 'path');
  secondary.setAttribute('stroke', 'rgba(232, 169, 40, 0.36)');
  secondary.setAttribute('stroke-width', '1.4');
  secondary.setAttribute('stroke-linecap', 'round');

  const primary = document.createElementNS(SVG_NS, 'path');
  primary.setAttribute('stroke', '#f0bc4c');
  primary.setAttribute('stroke-width', '1.9');
  primary.setAttribute('stroke-linecap', 'round');

  svg.appendChild(secondary);
  svg.appendChild(primary);

  activeWave = { mode: 'recording', primary, secondary };
  return svg;
}

function makeProcessingWave(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'hud-mini-wave');
  svg.setAttribute('viewBox', '0 0 36 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');

  const primary = document.createElementNS(SVG_NS, 'path');
  primary.setAttribute('stroke', '#e8a928');
  primary.setAttribute('stroke-width', '1.6');
  primary.setAttribute('stroke-linecap', 'round');

  svg.appendChild(primary);
  activeWave = { mode: 'processing', primary };
  return svg;
}

// ─── Drag ────────────────────────────────────────────────────────────────────

const appWindow = getCurrentWindow();
let userIsDragging = false;
const DROP_SETTLE_MS = 450;

async function savePosition(): Promise<void> {
  const [physical, scale] = await Promise.all([
    appWindow.outerPosition(),
    appWindow.scaleFactor(),
  ]);
  const { x, y } = physical.toLogical(scale);
  await invoke('hud_save_position', { x, y });
}

function attachPillDrag(el: HTMLElement): void {
  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (currentState !== 'expanded-idle' && currentState !== 'recording-controls') return;
    if (e.target instanceof Element && e.target.closest('button')) return;
    e.preventDefault();
    userIsDragging = true;
    appWindow.startDragging().catch((err) => console.error('island drag failed:', err));
  });
}

async function watchForDrops(): Promise<UnlistenFn> {
  let settle: ReturnType<typeof setTimeout> | undefined;
  return appWindow.onMoved(() => {
    if (!userIsDragging) return;
    clearTimeout(settle);
    settle = setTimeout(() => {
      userIsDragging = false;
      savePosition().catch((err) => console.error('saving island position failed:', err));
    }, DROP_SETTLE_MS);
  });
}

// ─── Persistent Pill & State Renderers ───────────────────────────────────────

let idleLabel = 'Hold your hotkey to dictate';
let errorLabel = 'Something went wrong';
let pillEl: HTMLElement | null = null;

function ensurePill(root: HTMLElement): HTMLElement {
  if (!pillEl) {
    pillEl = document.createElement('div');
    pillEl.className = 'hud-pill collapsed-idle';
    attachPillDrag(pillEl);
    root.appendChild(pillEl);
  }
  return pillEl;
}

function buildExpandedIdleSlot(): HTMLElement {
  const slot = document.createElement('div');
  slot.className = 'hud-slot hud-idle';

  const title = document.createElement('div');
  title.className = 'hud-title';
  title.textContent = 'Whisp';

  const subtitle = document.createElement('div');
  subtitle.className = 'hud-subtitle';
  subtitle.textContent = idleLabel;
  subtitle.title = idleLabel;

  slot.appendChild(title);
  slot.appendChild(subtitle);
  return slot;
}

function buildRecordingSlot(): HTMLElement {
  const slot = document.createElement('div');
  slot.className = 'hud-slot hud-rec';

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
  xPath.setAttribute('stroke-width', '1.5');
  xPath.setAttribute('stroke-linecap', 'round');
  xSvg.appendChild(xPath);
  cancel.appendChild(xSvg);
  cancel.addEventListener('click', () => {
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
  stop.addEventListener('click', () => {
    invoke('hud_stop_recording').catch(console.error);
  });

  slot.appendChild(cancel);
  slot.appendChild(makeRecordingRibbon());
  slot.appendChild(stop);
  return slot;
}

function buildProcessingSlot(): HTMLElement {
  const slot = document.createElement('div');
  slot.className = 'hud-slot hud-proc';

  const status = document.createElement('span');
  status.className = 'hud-status';
  status.textContent = 'Transcribing…';

  slot.appendChild(makeProcessingWave());
  slot.appendChild(status);
  return slot;
}

function buildErrorSlot(): HTMLElement {
  const slot = document.createElement('div');
  slot.className = 'hud-slot hud-err';

  const dot = document.createElement('span');
  dot.className = 'hud-err-dot';
  dot.setAttribute('aria-hidden', 'true');

  const status = document.createElement('span');
  status.className = 'hud-status hud-err-text';
  status.textContent = errorLabel;
  status.title = errorLabel;

  slot.appendChild(dot);
  slot.appendChild(status);
  return slot;
}

function renderState(state: HudState): void {
  const root = document.getElementById('hud-root');
  if (!root) return;

  const pill = ensurePill(root);
  pill.className = `hud-pill ${state}`;

  if (state === 'error') {
    pill.setAttribute('role', 'alert');
  } else {
    pill.removeAttribute('role');
  }

  activeWave = null;
  while (pill.firstChild) pill.removeChild(pill.firstChild);

  switch (state) {
    case 'collapsed-idle':
    case 'hidden':
      break;
    case 'expanded-idle':
      pill.appendChild(buildExpandedIdleSlot());
      break;
    case 'recording-controls':
      pill.appendChild(buildRecordingSlot());
      break;
    case 'processing':
      pill.appendChild(buildProcessingSlot());
      break;
    case 'error':
      pill.appendChild(buildErrorSlot());
      break;
  }

  syncWaveLoop();
}

function setState(state: HudState, label?: string): void {
  if (label !== undefined) {
    if (state === 'error') errorLabel = label;
    else if (state === 'expanded-idle') idleLabel = label;
  }
  if (state === currentState && label === undefined) return;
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

  unlisteners.push(await watchForDrops());

  unlisteners.push(await listen<string>('hud_state', (event) => {
    const parsed = parseHudStatePayload(event.payload);
    if (!parsed) {
      console.warn('unknown hud_state payload:', event.payload);
      return;
    }
    liveStateApplied = true;
    setState(parsed.state, parsed.label);
  }));

  const onReducedMotionChange = () => syncWaveLoop();
  reducedMotion.addEventListener('change', onReducedMotionChange);
  unlisteners.push(() => reducedMotion.removeEventListener('change', onReducedMotionChange));

  unlisteners.push(await listen<number>('audio_level', (event) => {
    targetLevel = Math.min(Math.max(event.payload, 0), 1);
    if (reducedMotion.matches && activeWave?.mode === 'recording') {
      smoothLevel = targetLevel;
      paintWaveFrame(0.016);
    }
  }));

  const pending = await invoke<string | null>('hud_current_state');
  if (pending !== null && !liveStateApplied) {
    const parsed = parseHudStatePayload(pending);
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
