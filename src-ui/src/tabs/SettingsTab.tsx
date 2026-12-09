import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { IconClose } from "../components/Icons";
import {
  HoldToResetButton,
  IconCheck,
  NativeSegmented,
  NativeSelect,
  NativeSwitch,
} from "../components/NativeControls";
import {
  formatNumber,
  HISTORY_LIMIT_OPTIONS,
  HOTKEY_OPTIONS,
  IOS_PROVIDER_OPTIONS,
  MASKED_KEY,
  PARAKEET_LANGUAGES,
  PROVIDER_META,
  PROVIDER_OPTIONS,
  truncateMiddle,
  type AppConfig,
  type DownloadProgress,
  type ModelInfo,
  type ThemePreference,
  type UpdateInfo,
} from "../types";

export function SettingsTab({
  isIos,
  config,
  setConfig,
  theme,
  onThemeChange,
  openaiKey,
  setOpenaiKey,
  openaiKeyMasked,
  setOpenaiKeyMasked,
  groqKey,
  setGroqKey,
  groqKeyMasked,
  setGroqKeyMasked,
  geminiKey,
  setGeminiKey,
  geminiKeyMasked,
  setGeminiKeyMasked,
  onSaveKey,
  models,
  downloadedModels,
  parakeetModels,
  downloadedParakeetModels,
  downloadingModel,
  downloadProgress,
  onDownloadModel,
  onSelectDownloadedModel,
  onDownloadParakeetModel,
  onSelectDownloadedParakeetModel,
  inputDevices,
  appVersion,
  pendingUpdate,
  checkingUpdate,
  installingUpdate,
  updateCheckMsg,
  onRunUpdateCheck,
  onInstallUpdate,
  saving,
  onResetAppData,
  trackTimeout,
}: {
  isIos: boolean;
  config: AppConfig;
  setConfig: (next: AppConfig) => void;
  theme: ThemePreference;
  onThemeChange: (next: ThemePreference) => void;
  openaiKey: string;
  setOpenaiKey: (val: string) => void;
  openaiKeyMasked: boolean;
  setOpenaiKeyMasked: (masked: boolean) => void;
  groqKey: string;
  setGroqKey: (val: string) => void;
  groqKeyMasked: boolean;
  setGroqKeyMasked: (masked: boolean) => void;
  geminiKey: string;
  setGeminiKey: (val: string) => void;
  geminiKeyMasked: boolean;
  setGeminiKeyMasked: (masked: boolean) => void;
  onSaveKey: (keyName: string, value: string, onSaved: () => void) => void;
  models: ModelInfo[];
  downloadedModels: string[];
  parakeetModels: ModelInfo[];
  downloadedParakeetModels: string[];
  downloadingModel: string | null;
  downloadProgress: DownloadProgress | null;
  onDownloadModel: (name: string) => void;
  onSelectDownloadedModel: (m: ModelInfo) => void;
  onDownloadParakeetModel: (name: string) => void;
  onSelectDownloadedParakeetModel: (m: ModelInfo) => void;
  inputDevices: string[];
  appVersion: string;
  pendingUpdate: UpdateInfo | null;
  checkingUpdate: boolean;
  installingUpdate: boolean;
  updateCheckMsg: string;
  onRunUpdateCheck: () => void;
  onInstallUpdate: () => void;
  saving: boolean;
  onResetAppData: () => void;
  trackTimeout: (fn: () => void, ms: number) => void;
}) {
  const [showParakeetLangs, setShowParakeetLangs] = useState(false);
  const [installShortcutMsg, setInstallShortcutMsg] = useState<string | null>(
    null,
  );
  const [iosLog, setIosLog] = useState<string | null>(null);
  const [iosLogStatus, setIosLogStatus] = useState<string>("");
  const [desktopLog, setDesktopLog] = useState<string | null>(null);
  const [desktopLogStatus, setDesktopLogStatus] = useState<string>("");

  const providerOptions = isIos ? IOS_PROVIDER_OPTIONS : PROVIDER_OPTIONS;
  const keychainLabel = isIos
    ? "Stored securely in iOS Keychain"
    : "Stored securely in macOS Keychain";

  const micOptions = [
    { value: "", label: "System Default" },
    ...inputDevices.map((d) => ({ value: d, label: d })),
  ];

  async function pickModel() {
    const path = await openDialog({
      filters: [{ name: "GGML Model", extensions: ["bin"] }],
    });
    if (path) {
      setConfig({ ...config, local_whisper_model_path: path as string });
    }
  }

  async function loadIosLog() {
    try {
      const text = await invoke<string>("read_ios_log");
      setIosLog(text || "(log is empty, no events recorded yet)");
    } catch (e) {
      setIosLog(`Failed to read log: ${e}`);
    }
  }

  async function copyIosLog() {
    if (!iosLog) return;
    try {
      await navigator.clipboard.writeText(iosLog);
      setIosLogStatus("Copied.");
      trackTimeout(() => setIosLogStatus(""), 1500);
    } catch (e) {
      setIosLogStatus(`Copy failed: ${e}`);
    }
  }

  async function clearIosLog() {
    try {
      await invoke("clear_ios_log");
      setIosLog("");
      setIosLogStatus("Log cleared.");
      trackTimeout(() => setIosLogStatus(""), 1500);
    } catch (e) {
      setIosLogStatus(`Clear failed: ${e}`);
    }
  }

  async function loadDesktopLog() {
    try {
      const text = await invoke<string>("read_recent_logs");
      setDesktopLog(text || "(log is empty, no events recorded yet)");
    } catch (e) {
      setDesktopLog(`Failed to read log: ${e}`);
    }
  }

  async function copyDesktopLog() {
    if (!desktopLog) return;
    try {
      await navigator.clipboard.writeText(desktopLog);
      setDesktopLogStatus("Copied.");
      trackTimeout(() => setDesktopLogStatus(""), 1500);
    } catch (e) {
      setDesktopLogStatus(`Copy failed: ${e}`);
    }
  }

  async function openLogFolder() {
    try {
      await invoke("open_log_dir");
    } catch (e) {
      setDesktopLogStatus(`Couldn't open folder: ${e}`);
      trackTimeout(() => setDesktopLogStatus(""), 2500);
    }
  }

  return (
    <>
      {/* Transcription section */}
      <section className="section-group">
        <h2 className="section-label">Transcription</h2>
        <div className="settings-card">
          <div className="settings-row">
            <div className="row-label">
              <span className="row-title">Provider</span>
              <span className="row-desc">
                {PROVIDER_META[config.provider]?.desc}
              </span>
            </div>
            <div className="row-control">
              <NativeSelect
                ariaLabel="Transcription Provider"
                value={config.provider}
                options={providerOptions}
                onChange={(provider) => setConfig({ ...config, provider })}
              />
            </div>
          </div>

          {/* OpenAI fields */}
          {config.provider === "open_a_i" && (
            <>
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">API Key</span>
                  <span className="row-desc">{keychainLabel}</span>
                </div>
                <div className="row-control key-row">
                  <input
                    className="row-input key-input"
                    type={openaiKeyMasked ? "password" : "text"}
                    value={openaiKey}
                    onChange={(e) => setOpenaiKey(e.target.value)}
                    placeholder="sk-..."
                    onFocus={() => {
                      if (openaiKeyMasked) setOpenaiKey("");
                      setOpenaiKeyMasked(false);
                    }}
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() =>
                      onSaveKey("openai_api_key", openaiKey, () => {
                        setOpenaiKey(MASKED_KEY);
                        setOpenaiKeyMasked(true);
                      })
                    }
                  >
                    Save
                  </button>
                </div>
              </div>
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">API URL</span>
                </div>
                <div className="row-control">
                  <input
                    className="row-input"
                    type="text"
                    maxLength={2048}
                    value={config.openai_api_url}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        openai_api_url: e.target.value,
                      })
                    }
                  />
                </div>
              </div>
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">Model</span>
                </div>
                <div className="row-control">
                  <NativeSelect
                    ariaLabel="OpenAI Model"
                    value={config.openai_model}
                    options={[
                      { value: "whisper-1", label: "whisper-1" },
                      {
                        value: "gpt-4o-transcribe",
                        label: "gpt-4o-transcribe",
                      },
                      {
                        value: "gpt-4o-mini-transcribe",
                        label: "gpt-4o-mini-transcribe",
                      },
                    ]}
                    onChange={(openai_model) =>
                      setConfig({ ...config, openai_model })
                    }
                  />
                </div>
              </div>
            </>
          )}

          {/* Groq fields */}
          {config.provider === "groq" && (
            <>
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">API Key</span>
                  <span className="row-desc">{keychainLabel}</span>
                </div>
                <div className="row-control key-row">
                  <input
                    className="row-input key-input"
                    type={groqKeyMasked ? "password" : "text"}
                    value={groqKey}
                    onChange={(e) => setGroqKey(e.target.value)}
                    placeholder="gsk_..."
                    onFocus={() => {
                      if (groqKeyMasked) setGroqKey("");
                      setGroqKeyMasked(false);
                    }}
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() =>
                      onSaveKey("groq_api_key", groqKey, () => {
                        setGroqKey(MASKED_KEY);
                        setGroqKeyMasked(true);
                      })
                    }
                  >
                    Save
                  </button>
                </div>
              </div>
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">API URL</span>
                </div>
                <div className="row-control">
                  <input
                    className="row-input"
                    type="text"
                    maxLength={2048}
                    value={config.groq_api_url}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        groq_api_url: e.target.value,
                      })
                    }
                  />
                </div>
              </div>
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">Model</span>
                </div>
                <div className="row-control">
                  <NativeSelect
                    ariaLabel="Groq Model"
                    value={config.groq_model}
                    options={[
                      {
                        value: "whisper-large-v3-turbo",
                        label: "whisper-large-v3-turbo",
                      },
                      {
                        value: "whisper-large-v3",
                        label: "whisper-large-v3",
                      },
                      {
                        value: "distil-whisper-large-v3-en",
                        label: "distil-whisper-large-v3-en",
                      },
                    ]}
                    onChange={(groq_model) =>
                      setConfig({ ...config, groq_model })
                    }
                  />
                </div>
              </div>
            </>
          )}

          {/* Gemini fields */}
          {config.provider === "gemini" && (
            <>
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">API Key</span>
                  <span className="row-desc">{keychainLabel}</span>
                </div>
                <div className="row-control key-row">
                  <input
                    className="row-input key-input"
                    type={geminiKeyMasked ? "password" : "text"}
                    value={geminiKey}
                    onChange={(e) => setGeminiKey(e.target.value)}
                    placeholder="AIza..."
                    onFocus={() => {
                      if (geminiKeyMasked) setGeminiKey("");
                      setGeminiKeyMasked(false);
                    }}
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() =>
                      onSaveKey("gemini_api_key", geminiKey, () => {
                        setGeminiKey(MASKED_KEY);
                        setGeminiKeyMasked(true);
                      })
                    }
                  >
                    Save
                  </button>
                </div>
              </div>
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">Model</span>
                  <span className="row-desc">
                    gemini-3.5-transcribe is Google&apos;s dedicated
                    speech-to-text model for dictation.
                  </span>
                </div>
                <div className="row-control">
                  <NativeSelect
                    ariaLabel="Gemini Model"
                    value={config.gemini_model}
                    options={[
                      {
                        value: "gemini-3.5-transcribe",
                        label: "gemini-3.5-transcribe",
                      },
                      {
                        value: "gemini-3.7-flash",
                        label: "gemini-3.7-flash",
                      },
                      {
                        value: "gemini-3.5-flash-lite",
                        label: "gemini-3.5-flash-lite",
                      },
                    ]}
                    onChange={(gemini_model) =>
                      setConfig({ ...config, gemini_model })
                    }
                  />
                </div>
              </div>
            </>
          )}

          {/* Language row */}
          {config.provider === "parakeet" ? (
            <div className="settings-row">
              <div className="row-label">
                <span className="row-title">Language</span>
                <span className="row-desc">
                  Auto-detected across 25 European languages
                </span>
              </div>
              <div className="row-control">
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => setShowParakeetLangs((v) => !v)}
                >
                  {showParakeetLangs ? "Hide list" : "25 languages"}
                </button>
              </div>
            </div>
          ) : (
            <div className="settings-row">
              <div className="row-label">
                <span className="row-title">Language</span>
                <span className="row-desc">Leave empty to auto-detect</span>
              </div>
              <div className="row-control">
                <input
                  className="row-input row-input--sm"
                  type="text"
                  maxLength={35}
                  value={config.language ?? ""}
                  placeholder="Auto (en, fa, de…)"
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      language: e.target.value || null,
                    })
                  }
                />
              </div>
            </div>
          )}
          {config.provider === "parakeet" && showParakeetLangs && (
            <div className="parakeet-langs-row">
              {PARAKEET_LANGUAGES.join(" · ")}
              <br />
              Non-European languages (Farsi, Arabic, Chinese, Japanese…) are not
              supported, use Whisper or Groq for those.
            </div>
          )}
        </div>
      </section>

      {/* Local Whisper model catalog */}
      {config.provider === "local_whisper" && (
        <section className="section-group">
          <h2 className="section-label">On-Device Models</h2>
          <div className="settings-card">
            {models.map((m) => {
              const isDownloaded = downloadedModels.includes(m.name);
              const isActive = !!config.local_whisper_model_path?.includes(
                m.filename,
              );
              const isDownloading = downloadingModel === m.name;
              const progress = isDownloading ? downloadProgress : null;
              const pct =
                progress && progress.total > 0
                  ? Math.round((progress.downloaded / progress.total) * 100)
                  : 0;
              return (
                <div
                  key={m.name}
                  className={`settings-row model-row${isActive ? " active" : ""}`}
                >
                  <div className="row-label">
                    <span className="row-title">
                      {m.name}
                      <span className="size-tag">
                        {formatNumber(m.size_mb)} MB
                      </span>
                    </span>
                    <span className="row-desc">{m.description}</span>
                  </div>
                  <div className="row-control">
                    {isActive && (
                      <span className="badge-active">
                        <IconCheck size={11} /> Active
                      </span>
                    )}
                    {isDownloaded && !isActive && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => onSelectDownloadedModel(m)}
                      >
                        Use
                      </button>
                    )}
                    {!isDownloaded && !isDownloading && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => onDownloadModel(m.name)}
                      >
                        Download
                      </button>
                    )}
                    {isDownloading && (
                      <div className="download-progress">
                        <div className="progress-bar">
                          <div
                            className="progress-fill"
                            style={{
                              transform: `scaleX(${pct / 100})`,
                            }}
                          />
                        </div>
                        <span className="progress-pct">{pct}%</span>
                        <button
                          type="button"
                          className="icon-btn"
                          onClick={() => invoke("abort_model_download")}
                          title="Abort"
                          aria-label="Abort download"
                        >
                          <IconClose />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
            {!isIos && (
              <div className="settings-row model-custom-row">
                <span className="model-custom-label">Custom model</span>
                <div className="row-control model-custom-controls">
                  <input
                    className="model-path-input"
                    type="text"
                    value={
                      config.local_whisper_model_path
                        ? truncateMiddle(config.local_whisper_model_path, 48)
                        : ""
                    }
                    title={config.local_whisper_model_path ?? undefined}
                    placeholder="No model selected"
                    readOnly
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={pickModel}
                  >
                    Browse…
                  </button>
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Parakeet model catalog (macOS only) */}
      {!isIos && config.provider === "parakeet" && (
        <section className="section-group">
          <h2 className="section-label">On-Device Models</h2>
          <div className="settings-card">
            {parakeetModels.length === 0 && (
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-desc">
                    No Parakeet models available.
                  </span>
                </div>
              </div>
            )}
            {parakeetModels.map((m) => {
              const isDownloaded = downloadedParakeetModels.includes(m.name);
              const isActive = config.parakeet_model_path === m.filename;
              const isDownloading = downloadingModel === m.name;
              const progress = isDownloading ? downloadProgress : null;
              const pct =
                progress && progress.total > 0
                  ? Math.round((progress.downloaded / progress.total) * 100)
                  : 0;
              return (
                <div
                  key={m.name}
                  className={`settings-row model-row${isActive ? " active" : ""}`}
                >
                  <div className="row-label">
                    <span className="row-title">
                      {m.name}
                      <span className="size-tag">
                        {formatNumber(m.size_mb)} MB
                      </span>
                    </span>
                    <span className="row-desc">{m.description}</span>
                  </div>
                  <div className="row-control">
                    {isActive && (
                      <span className="badge-active">
                        <IconCheck size={11} /> Active
                      </span>
                    )}
                    {isDownloaded && !isActive && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => onSelectDownloadedParakeetModel(m)}
                      >
                        Use
                      </button>
                    )}
                    {!isDownloaded && !isDownloading && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => onDownloadParakeetModel(m.name)}
                      >
                        Download
                      </button>
                    )}
                    {isDownloading && (
                      <div className="download-progress">
                        <div className="progress-bar">
                          <div
                            className="progress-fill"
                            style={{
                              transform: `scaleX(${pct / 100})`,
                            }}
                          />
                        </div>
                        <span className="progress-pct">{pct}%</span>
                        <button
                          type="button"
                          className="icon-btn"
                          onClick={() => invoke("abort_model_download")}
                          title="Abort"
                          aria-label="Abort download"
                        >
                          <IconClose />
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Recording section */}
      <section className="section-group">
        <h2 className="section-label">Recording</h2>
        <div className="settings-card">
          {!isIos && (
            <>
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">Global Hotkey</span>
                  <span className="row-desc">
                    Trigger dictation from any macOS app
                  </span>
                </div>
                <div className="row-control">
                  <NativeSelect
                    ariaLabel="Global Hotkey"
                    value={config.hotkey}
                    options={HOTKEY_OPTIONS}
                    onChange={(hotkey) => setConfig({ ...config, hotkey })}
                  />
                </div>
              </div>
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">Activation Mode</span>
                </div>
                <div className="row-control">
                  <NativeSegmented
                    ariaLabel="Activation Mode"
                    value={config.recording_mode}
                    options={[
                      { value: "press_and_hold", label: "Hold" },
                      { value: "toggle", label: "Toggle" },
                    ]}
                    onChange={(recording_mode) =>
                      setConfig({ ...config, recording_mode })
                    }
                  />
                </div>
              </div>
            </>
          )}
          <div className="settings-row">
            <div className="row-label">
              <span className="row-title">Microphone</span>
            </div>
            <div className="row-control">
              <NativeSelect
                ariaLabel="Microphone"
                value={config.input_device ?? ""}
                options={micOptions}
                onChange={(val) =>
                  setConfig({ ...config, input_device: val || null })
                }
              />
            </div>
          </div>
        </div>
      </section>

      {/* Preferences section */}
      <section className="section-group">
        <h2 className="section-label">Preferences</h2>
        <div className="settings-card">
          <div className="settings-row">
            <div className="row-label">
              <span className="row-title">Appearance</span>
              <span className="row-desc">
                {isIos
                  ? "Match system or lock to Light or Dark"
                  : "Match macOS or lock to Light or Dark"}
              </span>
            </div>
            <div className="row-control">
              <NativeSegmented
                ariaLabel="Appearance"
                value={theme}
                options={[
                  { value: "system", label: "System" },
                  { value: "light", label: "Light" },
                  { value: "dark", label: "Dark" },
                ]}
                onChange={onThemeChange}
              />
            </div>
          </div>
          {!isIos && (
            <div className="settings-row">
              <div className="row-label">
                <span className="row-title">Edge Orb HUD</span>
                <span className="row-desc">
                  Magnetic edge &amp; corner lens with radial voice halo, drag
                  to snap anywhere
                </span>
              </div>
              <div className="row-control">
                <NativeSwitch
                  ariaLabel="Floating Island"
                  checked={config.show_hud}
                  onChange={(show_hud) => setConfig({ ...config, show_hud })}
                />
              </div>
            </div>
          )}
          <div className="settings-row">
            <div className="row-label">
              <span className="row-title">Completion Sound</span>
              <span className="row-desc">Subtle chime after transcription</span>
            </div>
            <div className="row-control">
              <NativeSwitch
                ariaLabel="Completion Sound"
                checked={config.play_completion_sound}
                onChange={(play_completion_sound) =>
                  setConfig({ ...config, play_completion_sound })
                }
              />
            </div>
          </div>
          <div className="settings-row">
            <div className="row-label">
              <span className="row-title">Save History</span>
              <span className="row-desc">
                Store recent transcriptions locally on disk
              </span>
            </div>
            <div className="row-control">
              <NativeSwitch
                ariaLabel="Save History"
                checked={config.save_history}
                onChange={(save_history) =>
                  setConfig({ ...config, save_history })
                }
              />
            </div>
          </div>
          {config.save_history && (
            <div className="settings-row">
              <div className="row-label">
                <span className="row-title">Keep at most</span>
              </div>
              <div className="row-control">
                <NativeSelect
                  ariaLabel="Keep at most"
                  value={
                    config.max_history_entries !== null
                      ? String(config.max_history_entries)
                      : ""
                  }
                  options={HISTORY_LIMIT_OPTIONS}
                  onChange={(val) =>
                    setConfig({
                      ...config,
                      max_history_entries: val ? Number(val) : null,
                    })
                  }
                />
              </div>
            </div>
          )}
        </div>
      </section>

      {/* Action Button (iOS only) */}
      {isIos && (
        <section className="section-group">
          <h2 className="section-label">Action Button</h2>
          <div className="settings-card">
            <div className="settings-row">
              <div className="row-label">
                <span className="row-title">Install Shortcut</span>
                <span className="row-desc">
                  Adds a Shortcut that records, transcribes, and copies the
                  result to your clipboard. Bind it in iOS Settings → Action
                  Button → Shortcut.
                </span>
              </div>
              <div className="row-control">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={async () => {
                    setInstallShortcutMsg("Opening Shortcuts…");
                    try {
                      await invoke("install_shortcut");
                      setInstallShortcutMsg("Opened Shortcuts.");
                    } catch (e) {
                      setInstallShortcutMsg(`Install failed: ${e}`);
                    }
                  }}
                >
                  Install…
                </button>
              </div>
            </div>
            {installShortcutMsg && (
              <div className="settings-row settings-row--note">
                {installShortcutMsg}
              </div>
            )}
          </div>
        </section>
      )}

      {/* System & Diagnostics section */}
      <section className="section-group">
        <h2 className="section-label">System</h2>
        <div className="settings-card">
          {!isIos && (
            <>
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">
                    Automatic Updates
                    {appVersion && (
                      <span className="size-tag">v{appVersion}</span>
                    )}
                  </span>
                  <span className="row-desc">
                    {updateCheckMsg ||
                      (pendingUpdate
                        ? `Whisp v${pendingUpdate.latest_version} is ready to install.`
                        : "Checks GitHub Releases automatically in the background.")}
                  </span>
                </div>
                <div className="row-control">
                  {pendingUpdate && pendingUpdate.can_auto_update && (
                    <button
                      type="button"
                      className="btn-primary"
                      onClick={onInstallUpdate}
                      disabled={installingUpdate}
                      title={`Update to v${pendingUpdate.latest_version}`}
                    >
                      {installingUpdate ? "Updating…" : "Update"}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={onRunUpdateCheck}
                    disabled={checkingUpdate || installingUpdate}
                  >
                    {checkingUpdate ? "Checking…" : "Check Now"}
                  </button>
                  <NativeSwitch
                    ariaLabel="Automatic Updates"
                    checked={config.auto_check_updates}
                    onChange={(auto_check_updates) =>
                      setConfig({ ...config, auto_check_updates })
                    }
                  />
                </div>
              </div>

              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">Diagnostics Logs</span>
                  <span className="row-desc">
                    Local audio &amp; hotkey trace kept 30 days, nothing is
                    uploaded
                  </span>
                </div>
                <div className="row-control">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() =>
                      desktopLog !== null
                        ? setDesktopLog(null)
                        : void loadDesktopLog()
                    }
                  >
                    {desktopLog !== null ? "Hide Logs" : "View Logs"}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={openLogFolder}
                  >
                    Open Folder
                  </button>
                </div>
              </div>
              {desktopLog !== null && (
                <div className="settings-row settings-row--stacked">
                  <textarea
                    className="log-textarea"
                    readOnly
                    value={desktopLog}
                  />
                  <div className="log-toolbar">
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={copyDesktopLog}
                    >
                      Copy
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => setDesktopLog(null)}
                    >
                      Hide
                    </button>
                    {desktopLogStatus && (
                      <span className="status">{desktopLogStatus}</span>
                    )}
                  </div>
                </div>
              )}
            </>
          )}

          {isIos && (
            <>
              <div className="settings-row">
                <div className="row-label">
                  <span className="row-title">On-device Log</span>
                  <span className="row-desc">
                    Stored locally, nothing is uploaded
                  </span>
                </div>
                <div className="row-control">
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={loadIosLog}
                  >
                    View Logs
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={clearIosLog}
                  >
                    Clear
                  </button>
                </div>
              </div>
              {iosLog !== null && (
                <div className="settings-row settings-row--stacked">
                  <textarea className="log-textarea" readOnly value={iosLog} />
                  <div className="log-toolbar">
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={copyIosLog}
                    >
                      Copy
                    </button>
                    <button
                      type="button"
                      className="btn-ghost"
                      onClick={() => setIosLog(null)}
                    >
                      Hide
                    </button>
                    {iosLogStatus && (
                      <span className="status">{iosLogStatus}</span>
                    )}
                  </div>
                </div>
              )}
            </>
          )}

          <div className="settings-row">
            <div className="row-label">
              <span className="row-title row-title--danger">
                Reset All App Data
              </span>
              <span className="row-desc">
                Removes downloaded models, history, settings, and Keychain keys
              </span>
            </div>
            <div className="row-control">
              <HoldToResetButton
                onConfirm={onResetAppData}
                disabled={saving}
              />
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
