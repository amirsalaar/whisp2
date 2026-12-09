import { useEffect, useRef, useState } from "react";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./Onboarding.css";

interface ModelInfo {
  name: string;
  filename: string;
  size_mb: number;
  description: string;
}

interface DownloadProgress {
  model_name: string;
  downloaded: number;
  total: number;
}

type Provider = "open_a_i" | "groq" | "gemini" | "local_whisper";

interface AppConfig {
  provider: Provider;
  hotkey: string;
  local_whisper_model_path: string | null;
  [key: string]: unknown;
}

type Hotkey =
  | "right_command"
  | "left_option"
  | "right_option"
  | "left_command"
  | "right_control"
  | "fn";

type StepId =
  | "welcome"
  | "microphone"
  | "engine"
  | "engine_setup"
  | "hotkey"
  | "permissions"
  | "action_button"
  | "done";

const MAC_STEPS: readonly StepId[] = [
  "welcome",
  "microphone",
  "engine",
  "engine_setup",
  "hotkey",
  "permissions",
  "done",
];

const IOS_STEPS: readonly StepId[] = [
  "welcome",
  "microphone",
  "engine",
  "engine_setup",
  "action_button",
  "done",
];

const sizeFmt = new Intl.NumberFormat();

const ENGINES: Array<{
  value: Provider;
  label: string;
  desc: string;
  badge: string;
  kind: "local" | "cloud";
  speed: number;
  privacy: number;
}> = [
  {
    value: "local_whisper",
    label: "Local Whisper",
    desc: "On-device Metal GPU, private, offline, no API key",
    badge: "Offline",
    kind: "local",
    speed: 4,
    privacy: 5,
  },
  {
    value: "groq",
    label: "Groq Whisper",
    desc: "Ultra-low latency cloud Whisper inference",
    badge: "Fastest",
    kind: "cloud",
    speed: 5,
    privacy: 3,
  },
  {
    value: "open_a_i",
    label: "OpenAI Whisper",
    desc: "High-accuracy cloud transcription via gpt-4o-transcribe",
    badge: "Popular",
    kind: "cloud",
    speed: 4,
    privacy: 3,
  },
  {
    value: "gemini",
    label: "Google Gemini",
    desc: "Dedicated speech-to-text model with generous free tier",
    badge: "Free tier",
    kind: "cloud",
    speed: 4,
    privacy: 3,
  },
];

const ENGINE_LABELS: Record<Provider, string> = {
  open_a_i: "OpenAI Whisper",
  groq: "Groq Whisper",
  gemini: "Google Gemini",
  local_whisper: "Local Whisper",
};

const HOTKEY_OPTS: Array<{
  value: Hotkey;
  label: string;
  short: string;
  symbol: string;
  side: string;
}> = [
  {
    value: "right_command",
    label: "Right ⌘ Command",
    short: "Right ⌘",
    symbol: "⌘",
    side: "Right",
  },
  {
    value: "right_option",
    label: "Right ⌥ Option",
    short: "Right ⌥",
    symbol: "⌥",
    side: "Right",
  },
  {
    value: "left_option",
    label: "Left ⌥ Option",
    short: "Left ⌥",
    symbol: "⌥",
    side: "Left",
  },
  {
    value: "left_command",
    label: "Left ⌘ Command",
    short: "Left ⌘",
    symbol: "⌘",
    side: "Left",
  },
  {
    value: "right_control",
    label: "Right ⌃ Control",
    short: "Right ⌃",
    symbol: "⌃",
    side: "Right",
  },
  {
    value: "fn",
    label: "Fn / Globe",
    short: "Fn",
    symbol: "fn",
    side: "Globe",
  },
];

function CheckIcon({ size = 12 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M3.5 8.5l3 3 6-6.5"
        stroke="currentColor"
        strokeWidth="1.85"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function GlobeIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.25" />
      <ellipse
        cx="8"
        cy="8"
        rx="2.6"
        ry="5.75"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path
        d="M2.5 8h11M3.4 5h9.2M3.4 11h9.2"
        stroke="currentColor"
        strokeWidth="1.15"
      />
    </svg>
  );
}

function buildWavePath(
  width: number,
  height: number,
  amp: number,
  phase: number,
  freq: number,
): string {
  const steps = 32;
  const midY = height / 2;
  const pts: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = t * width;
    const env = Math.sin(t * Math.PI);
    const y = midY + Math.sin(t * Math.PI * freq + phase) * amp * env;
    pts.push(`${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`);
  }
  return pts.join(" ");
}

/** Dual-layer Hann-windowed Whisper sine wave (direct SVG ref mutation, zero React re-renders/frame) */
function LivingWave({
  width = 220,
  height = 48,
  active = false,
}: {
  width?: number;
  height?: number;
  active?: boolean;
}) {
  const primaryRef = useRef<SVGPathElement | null>(null);
  const secondaryRef = useRef<SVGPathElement | null>(null);
  const phaseRef = useRef(0);
  const activeRef = useRef(active);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    let raf = 0;
    let last = performance.now();

    const paint = () => {
      const ph = phaseRef.current;
      const isLive = activeRef.current;
      const amp = isLive
        ? height * 0.34 * (0.65 + 0.35 * Math.sin(ph * 1.3))
        : height * 0.22;
      secondaryRef.current?.setAttribute(
        "d",
        buildWavePath(width, height, amp * 0.65, -ph * 0.7 + 1.2, 3.0),
      );
      primaryRef.current?.setAttribute(
        "d",
        buildWavePath(width, height, amp, ph, 4.0),
      );
    };

    const tick = (now: number) => {
      if (mq.matches) {
        raf = 0;
        return;
      }
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      phaseRef.current += dt * (activeRef.current ? 7.8 : 3.4);
      paint();
      raf = requestAnimationFrame(tick);
    };

    const sync = () => {
      paint();
      if (mq.matches) {
        if (raf) {
          cancelAnimationFrame(raf);
          raf = 0;
        }
        return;
      }
      if (!raf) {
        last = performance.now();
        raf = requestAnimationFrame(tick);
      }
    };

    sync();
    mq.addEventListener("change", sync);
    return () => {
      mq.removeEventListener("change", sync);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [width, height]);

  const initialAmp = active ? height * 0.28 : height * 0.22;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      fill="none"
      aria-hidden="true"
    >
      <path
        ref={secondaryRef}
        d={buildWavePath(width, height, initialAmp * 0.65, 1.2, 3.0)}
        stroke="rgba(232, 169, 40, 0.34)"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
      <path
        ref={primaryRef}
        d={buildWavePath(width, height, initialAmp, 0, 4.0)}
        stroke="#f0bc4c"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export default function Onboarding({
  isIos: isIosProp,
  onComplete,
}: {
  isIos?: boolean;
  onComplete: () => void;
}) {
  const [platform, setPlatform] = useState<string | null>(
    isIosProp === undefined ? null : isIosProp ? "ios" : "macos",
  );
  const isIos = isIosProp ?? platform === "ios";
  const steps = isIos ? IOS_STEPS : MAC_STEPS;

  const [stepIdx, setStepIdx] = useState(0);
  const [animKey, setAnimKey] = useState(0);

  // microphone step
  const [micGranted, setMicGranted] = useState<boolean | null>(null);
  const [micRequesting, setMicRequesting] = useState(false);

  // engine step
  const [provider, setProvider] = useState<Provider>("local_whisper");

  // engine setup step
  const [apiKey, setApiKey] = useState("");
  const [keySaved, setKeySaved] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [downloadedModels, setDownloadedModels] = useState<string[]>([]);
  const [selectedModel, setSelectedModel] = useState("");
  const [downloadingModel, setDownloadingModel] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] =
    useState<DownloadProgress | null>(null);

  // hotkey step (macOS)
  const [hotkey, setHotkey] = useState<Hotkey>("right_command");
  const [inputMonitoring, setInputMonitoring] = useState<boolean | null>(null);

  // permissions step (macOS)
  const [accessibility, setAccessibility] = useState<boolean | null>(null);

  // action button step (iOS)
  const [shortcutStatus, setShortcutStatus] = useState<string | null>(null);

  // done step live ribbon practice
  const [practicing, setPracticing] = useState(false);

  const safeIdx = Math.min(stepIdx, steps.length - 1);
  const step = steps[safeIdx];
  const progressRatio = Math.max(0.04, safeIdx / (steps.length - 1));

  const micTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (micTimerRef.current) clearTimeout(micTimerRef.current);
    };
  }, []);

  useEffect(() => {
    invoke<string>("get_platform").then((p) => {
      setPlatform(p);
      invoke<boolean>("check_microphone").then(setMicGranted);
      if (p !== "ios") {
        invoke<boolean>("check_accessibility").then(setAccessibility);
        invoke<boolean>("check_input_monitoring").then(setInputMonitoring);
      }
    });
    invoke<ModelInfo[]>("list_whisper_models").then(setModels);
    invoke<string[]>("get_downloaded_models").then((dl) => {
      setDownloadedModels(dl);
      if (dl.length > 0) setSelectedModel(dl[0]);
    });

    const onFocus = async () => {
      const m = await invoke<boolean>("check_microphone");
      setMicGranted(m);
      if (!isIos) {
        const [a, im] = await Promise.all([
          invoke<boolean>("check_accessibility"),
          invoke<boolean>("check_input_monitoring"),
        ]);
        setAccessibility(a);
        setInputMonitoring(im);
      }
    };
    window.addEventListener("focus", onFocus);

    let unlisten: (() => void) | undefined;
    listen<DownloadProgress>("model_download_progress", (e) => {
      setDownloadProgress(e.payload);
    }).then((fn) => {
      unlisten = fn;
    });

    return () => {
      window.removeEventListener("focus", onFocus);
      unlisten?.();
    };
  }, [isIos]);

  function goTo(idx: number) {
    setStepIdx(idx);
    setAnimKey((k) => k + 1);
  }

  function next() {
    goTo(Math.min(safeIdx + 1, steps.length - 1));
  }

  function prev() {
    goTo(Math.max(safeIdx - 1, 0));
  }

  async function requestMic() {
    setMicRequesting(true);
    await invoke("request_microphone");
    micTimerRef.current = setTimeout(async () => {
      micTimerRef.current = null;
      const ok = await invoke<boolean>("check_microphone");
      setMicGranted(ok);
      setMicRequesting(false);
    }, 800);
  }

  async function saveApiKey() {
    if (!apiKey.trim()) return;
    setSavingKey(true);
    const keyName =
      provider === "open_a_i"
        ? "openai_api_key"
        : provider === "groq"
          ? "groq_api_key"
          : "gemini_api_key";
    try {
      await invoke("set_api_key", { keyName, value: apiKey.trim() });
      setKeySaved(true);
    } finally {
      setSavingKey(false);
    }
  }

  async function downloadModel(name: string) {
    setDownloadingModel(name);
    setDownloadProgress(null);
    try {
      const path = await invoke<string>("download_whisper_model", {
        modelName: name,
      });
      setDownloadedModels((prevList) =>
        prevList.includes(name) ? prevList : [...prevList, name],
      );
      setSelectedModel(name);
      await invoke("set_config", {
        config: await invoke<AppConfig>("get_config").then((cfg) => ({
          ...cfg,
          local_whisper_model_path: path,
          provider: "local_whisper",
        })),
      });
    } finally {
      setDownloadingModel(null);
      setDownloadProgress(null);
    }
  }

  async function finish() {
    const cfg = await invoke<AppConfig>("get_config");
    const keyName =
      provider === "open_a_i"
        ? "openai_api_key"
        : provider === "groq"
          ? "groq_api_key"
          : "gemini_api_key";

    if (provider !== "local_whisper" && keySaved) {
      await invoke("set_api_key", { keyName, value: apiKey.trim() });
    }

    let modelPath = cfg.local_whisper_model_path;
    if (provider === "local_whisper" && selectedModel) {
      const found = models.find((m) => m.name === selectedModel);
      if (found) modelPath = found.filename;
    }

    await invoke("set_config", {
      config: { ...cfg, provider, hotkey, local_whisper_model_path: modelPath },
    });

    onComplete();
  }

  const canContinue = (() => {
    if (step === "microphone") return micGranted === true;
    if (step === "engine_setup") {
      if (provider === "local_whisper") return downloadedModels.length > 0;
      return keySaved;
    }
    return true;
  })();

  const isFirst = safeIdx === 0;
  const isLast = step === "done";
  const activeHotkey =
    HOTKEY_OPTS.find((h) => h.value === hotkey) ?? HOTKEY_OPTS[0];

  const dlPct =
    downloadProgress && downloadProgress.total > 0
      ? Math.round((downloadProgress.downloaded / downloadProgress.total) * 100)
      : 0;

  return (
    <div className="ob-shell">
      <div className="ob-halo" aria-hidden="true" />

      {/* GPU-only hairline progress bar */}
      <div className="ob-progress" aria-hidden="true">
        <div
          className="ob-progress-fill"
          style={{ transform: `scaleX(${progressRatio})` }}
        />
      </div>

      {/* Overlay-compatible drag bar */}
      <header className="ob-topbar" data-tauri-drag-region>
        <div className="ob-topbar-spacer" data-tauri-drag-region />
        <span className="ob-brand" data-tauri-drag-region>
          Whisp
        </span>
        <span className="ob-step-index" data-tauri-drag-region>
          0{safeIdx + 1} / 0{steps.length}
        </span>
      </header>

      <main className="ob-body">
        <div className="ob-stage-wrap" key={animKey}>
          {/* Step 1: Welcome */}
          {step === "welcome" && (
            <div className="ob-hero">
              <div className="ob-wave-stage ob-in-1">
                <LivingWave width={220} height={48} active />
              </div>
              <h1 className="ob-title ob-title--hero ob-in-2">
                Your voice,
                <br />
                instantly typed.
              </h1>
              <p className="ob-subtitle ob-in-3">
                {isIos
                  ? "Voice-to-text from your Action Button or inside the app. Ready to tune in under a minute."
                  : "A quiet acoustic instrument that lives in your macOS menu bar. Ready to tune in under a minute."}
              </p>
              <div className="ob-cta-row ob-in-3">
                <button
                  type="button"
                  className="ob-btn-primary"
                  onClick={next}
                >
                  Begin Setup →
                </button>
              </div>
            </div>
          )}

          {/* Step 2: Microphone */}
          {step === "microphone" && (
            <div className="ob-center-col ob-in-1">
              <span className="ob-kicker">AUDIO CAPTURE</span>
              <h1 className="ob-title">Let Whisp hear you</h1>
              <p className="ob-subtitle">
                {isIos
                  ? "Audio is captured only while you record and is never stored permanently."
                  : "Audio is captured only while you hold your trigger key and is never stored permanently."}
              </p>
              {micGranted ? (
                <div className="ob-ok-banner">
                  <CheckIcon size={14} /> Microphone connected and ready
                </div>
              ) : (
                <div className="ob-perm-actions">
                  <button
                    type="button"
                    className="ob-btn-primary"
                    onClick={requestMic}
                    disabled={micRequesting}
                  >
                    {micRequesting ? "Requesting…" : "Enable Microphone"}
                  </button>
                  <button
                    type="button"
                    className="ob-btn-ghost"
                    onClick={() => invoke("open_microphone_settings")}
                  >
                    Open Settings ↗
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Step 3: Engine */}
          {step === "engine" && (
            <div className="ob-wide-col ob-in-1">
              <span className="ob-kicker">SPEECH ENGINE</span>
              <h1 className="ob-title">How should Whisp listen?</h1>
              <RadioGroup
                value={provider}
                onValueChange={(nextVal) => setProvider(nextVal as Provider)}
                className="ob-engine-grid"
                aria-label="Speech Engine"
              >
                {ENGINES.map((eng) => (
                  <Radio.Root
                    key={eng.value}
                    value={eng.value}
                    className="ob-eng-card"
                  >
                    <div className="ob-eng-head">
                      <strong>{eng.label}</strong>
                      <span className={`ob-card-tag ob-tag-${eng.kind}`}>
                        {eng.badge}
                      </span>
                    </div>
                    <p>{eng.desc}</p>
                    <div className="ob-meters">
                      <span className="ob-meter-item">
                        Speed
                        <span className="ob-pips" aria-hidden="true">
                          {[1, 2, 3, 4, 5].map((n) => (
                            <i
                              key={n}
                              className={n <= eng.speed ? "is-on" : undefined}
                            />
                          ))}
                        </span>
                      </span>
                      <span className="ob-meter-item">
                        Privacy
                        <span className="ob-pips" aria-hidden="true">
                          {[1, 2, 3, 4, 5].map((n) => (
                            <i
                              key={n}
                              className={
                                n <= eng.privacy ? "is-on" : undefined
                              }
                            />
                          ))}
                        </span>
                      </span>
                    </div>
                  </Radio.Root>
                ))}
              </RadioGroup>
            </div>
          )}

          {/* Step 4: Engine Setup */}
          {step === "engine_setup" && (
            <div className="ob-wide-col ob-in-1">
              <span className="ob-kicker">
                CONFIGURE · {ENGINE_LABELS[provider].toUpperCase()}
              </span>
              <h1 className="ob-title">
                {provider === "local_whisper"
                  ? "Pick your on-device model"
                  : "Store your API key"}
              </h1>

              {provider !== "local_whisper" ? (
                <>
                  <p className="ob-subtitle">
                    {isIos
                      ? "Your key is encrypted in the iOS Keychain and never shared anywhere else."
                      : "Your key is encrypted in the macOS Keychain and never shared anywhere else."}
                  </p>
                  <div className="ob-key-row">
                    <input
                      className="ob-key-input"
                      type="password"
                      placeholder={
                        provider === "open_a_i"
                          ? "sk-…"
                          : provider === "groq"
                            ? "gsk_…"
                            : "AIza…"
                      }
                      value={apiKey}
                      onChange={(e) => {
                        setApiKey(e.target.value);
                        setKeySaved(false);
                      }}
                      onKeyDown={(e) => e.key === "Enter" && saveApiKey()}
                      autoFocus
                    />
                    <button
                      type="button"
                      className="ob-btn-primary"
                      onClick={saveApiKey}
                      disabled={savingKey || !apiKey.trim()}
                    >
                      {savingKey ? "Saving…" : "Save Key"}
                    </button>
                  </div>
                  {keySaved && (
                    <div className="ob-ok-banner">
                      <CheckIcon size={13} />{" "}
                      {isIos
                        ? "Saved to iOS Keychain"
                        : "Saved to macOS Keychain"}
                    </div>
                  )}
                </>
              ) : (
                <div className="ob-model-stack">
                  {models.map((m) => {
                    const isDownloaded = downloadedModels.includes(m.name);
                    const isDownloading = downloadingModel === m.name;
                    const isActive = isDownloaded && selectedModel === m.name;
                    return (
                      <div
                        key={m.name}
                        className={`ob-model-card${isActive ? " is-active" : ""}`}
                      >
                        <div className="ob-model-copy">
                          <div className="ob-model-name">
                            {m.name}{" "}
                            <span>
                              {sizeFmt.format(
                                Number.isFinite(m.size_mb) && m.size_mb >= 0
                                  ? m.size_mb
                                  : 0,
                              )}{" "}
                              MB
                            </span>
                          </div>
                          <div className="ob-model-desc">{m.description}</div>
                        </div>
                        {isActive ? (
                          <span className="ob-ok-tag">
                            <CheckIcon size={11} /> Ready
                          </span>
                        ) : isDownloading ? (
                          <div className="ob-dl">
                            <div className="ob-dl-bar">
                              <div
                                className="ob-dl-fill"
                                style={{ transform: `scaleX(${dlPct / 100})` }}
                              />
                            </div>
                            <span className="ob-dl-pct">{dlPct}%</span>
                            <button
                              type="button"
                              className="ob-btn-ghost ob-btn-xs"
                              onClick={() => invoke("abort_model_download")}
                            >
                              Cancel
                            </button>
                          </div>
                        ) : isDownloaded ? (
                          <button
                            type="button"
                            className="ob-btn-secondary"
                            onClick={() => setSelectedModel(m.name)}
                          >
                            Select
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="ob-btn-secondary"
                            onClick={() => downloadModel(m.name)}
                            disabled={downloadingModel !== null}
                          >
                            Download
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Step 5 (macOS): Hotkey */}
          {step === "hotkey" && (
            <div className="ob-wide-col ob-in-1">
              <span className="ob-kicker">TACTILE TRIGGER</span>
              <h1 className="ob-title">Pick your dictation key</h1>
              <RadioGroup
                value={hotkey}
                onValueChange={(nextVal) => setHotkey(nextVal as Hotkey)}
                className="ob-keycaps"
                aria-label="Dictation Hotkey"
              >
                {HOTKEY_OPTS.map((hk) => (
                  <Radio.Root
                    key={hk.value}
                    value={hk.value}
                    className="ob-keycap"
                  >
                    <span className="ob-keycap-sym">
                      {hk.value === "fn" ? (
                        <GlobeIcon size={18} />
                      ) : (
                        hk.symbol
                      )}
                    </span>
                    <span className="ob-keycap-side">{hk.side}</span>
                  </Radio.Root>
                ))}
              </RadioGroup>
              <div className="ob-perm-row">
                <span className="ob-perm-label">
                  Input Monitoring (global hotkey detection)
                </span>
                {inputMonitoring ? (
                  <span className="ob-ok-tag">
                    <CheckIcon size={11} /> Granted
                  </span>
                ) : (
                  <div className="ob-inline-actions">
                    <button
                      type="button"
                      className="ob-btn-secondary"
                      onClick={() => invoke("open_input_monitoring_settings")}
                    >
                      Open Settings ↗
                    </button>
                    <button
                      type="button"
                      className="ob-btn-ghost"
                      onClick={async () =>
                        setInputMonitoring(
                          await invoke<boolean>("check_input_monitoring"),
                        )
                      }
                    >
                      Refresh
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Step 5 (iOS): Action Button Shortcut */}
          {step === "action_button" && (
            <div className="ob-center-col ob-in-1">
              <span className="ob-kicker">ACTION BUTTON</span>
              <h1 className="ob-title">Bind to your Action Button</h1>
              <p className="ob-subtitle">
                Install the Whisp Shortcut so holding your iPhone Action Button
                records speech, shows a Live Activity on Lock Screen, and copies
                the transcript to your clipboard.
              </p>
              <div className="ob-perm-actions">
                <button
                  type="button"
                  className="ob-btn-primary"
                  onClick={async () => {
                    setShortcutStatus("Opening Shortcuts…");
                    try {
                      await invoke("install_shortcut");
                      setShortcutStatus("Opened Shortcuts.");
                    } catch (e) {
                      setShortcutStatus(`Install failed: ${e}`);
                    }
                  }}
                >
                  Install Shortcut
                </button>
              </div>
              {shortcutStatus && <p className="ob-footnote">{shortcutStatus}</p>}
            </div>
          )}

          {/* Step 6 (macOS): Accessibility */}
          {step === "permissions" && (
            <div className="ob-center-col ob-in-1">
              <span className="ob-kicker">FINAL PERMISSION</span>
              <h1 className="ob-title">Allow text injection</h1>
              <p className="ob-subtitle">
                Grant Accessibility so Whisp can place your transcribed words
                directly into any macOS text field.
              </p>
              {accessibility ? (
                <div className="ob-ok-banner">
                  <CheckIcon size={14} /> Accessibility granted
                </div>
              ) : (
                <div className="ob-perm-actions">
                  <button
                    type="button"
                    className="ob-btn-primary"
                    onClick={() => invoke("open_accessibility_settings")}
                  >
                    Open System Settings ↗
                  </button>
                  <button
                    type="button"
                    className="ob-btn-secondary"
                    onClick={async () =>
                      setAccessibility(
                        await invoke<boolean>("check_accessibility"),
                      )
                    }
                  >
                    Refresh
                  </button>
                </div>
              )}
              <p className="ob-footnote">
                After enabling Whisp in System Settings, click Refresh. macOS
                doesn&apos;t notify apps automatically.
              </p>
            </div>
          )}

          {/* Final Step: Done */}
          {step === "done" && (
            <div className="ob-hero">
              <span className="ob-kicker ob-in-1">READY TO SPEAK</span>
              <h1 className="ob-title ob-title--hero ob-in-2">
                You&apos;re all set.
              </h1>
              <p className="ob-subtitle ob-in-2">
                {isIos ? (
                  <>
                    Press your <strong>Action Button</strong> or tap{" "}
                    <strong>Record</strong> to dictate with{" "}
                    <strong>{ENGINE_LABELS[provider]}</strong>. Press &amp; hold
                    below to feel the Whisper ribbon:
                  </>
                ) : (
                  <>
                    Hold <strong>{activeHotkey.short}</strong> anywhere to
                    dictate with <strong>{ENGINE_LABELS[provider]}</strong>.
                    Press &amp; hold below to feel the Whisper ribbon:
                  </>
                )}
              </p>
              <button
                type="button"
                className={`ob-try-pill ob-in-3${practicing ? " is-live" : ""}`}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setPracticing(true);
                }}
                onPointerUp={(e) => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                  setPracticing(false);
                }}
                onPointerCancel={(e) => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                  setPracticing(false);
                }}
              >
                <LivingWave width={132} height={28} active={practicing} />
                <span className="ob-try-label">
                  {practicing
                    ? "Listening…"
                    : isIos
                      ? "Hold to test"
                      : `Hold to test (${activeHotkey.short})`}
                </span>
              </button>
              <div className="ob-cta-row ob-in-3">
                <button
                  type="button"
                  className="ob-btn-primary"
                  onClick={finish}
                >
                  Open Whisp →
                </button>
              </div>
            </div>
          )}
        </div>
      </main>

      {!isFirst && !isLast && (
        <footer className="ob-footer">
          <div className="ob-footer-left">
            <button type="button" className="ob-btn-ghost" onClick={prev}>
              ← Back
            </button>
          </div>
          <div className="ob-footer-right">
            {step !== "microphone" && step !== "engine_setup" && (
              <button type="button" className="ob-btn-ghost" onClick={next}>
                Skip
              </button>
            )}
            <button
              type="button"
              className="ob-btn-primary"
              onClick={next}
              disabled={!canContinue}
            >
              Continue →
            </button>
          </div>
        </footer>
      )}
    </div>
  );
}
