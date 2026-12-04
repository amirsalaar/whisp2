import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import "./App.css";
import Onboarding from "./Onboarding";

interface AppConfig {
  provider: "open_a_i" | "groq" | "gemini" | "local_whisper" | "parakeet";
  recording_mode: "press_and_hold" | "toggle";
  hotkey:
    | "left_option"
    | "right_option"
    | "left_command"
    | "right_command"
    | "right_control"
    | "fn";
  openai_api_url: string;
  openai_model: string;
  groq_api_url: string;
  groq_model: string;
  gemini_model: string;
  play_completion_sound: boolean;
  save_history: boolean;
  show_hud: boolean;
  language: string | null;
  max_history_entries: number | null;
  local_whisper_model_path: string | null;
  parakeet_model_path: string | null;
  input_device: string | null;
  /** Where the user dragged the floating island. Owned by the island's own drag
   *  handler — `set_config` preserves the stored value and ignores whatever this
   *  form sends, so it's never clobbered by an unrelated settings change. */
  hud_position: [number, number] | null;
  auto_check_updates: boolean;
}

interface UpdateInfo {
  current_version: string;
  latest_version: string;
  release_url: string;
  release_notes: string;
  published_at: string | null;
  zip_download_url: string | null;
  sha256_url: string | null;
  can_auto_update: boolean;
}

interface UpdateProgress {
  stage: "downloading" | "verifying" | "installing" | "restarting";
  downloaded: number;
  total: number;
}

interface HistoryEntry {
  id: string;
  text: string;
  source_app: string | null;
  provider: string;
  word_count: number;
  char_count: number;
  created_at: string;
}

interface DictEntry {
  from: string;
  to: string;
}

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

type Tab = "settings" | "history" | "dictionary" | "permissions";
type ThemePreference = "system" | "light" | "dark";

function readStoredTheme(): ThemePreference {
  const stored = localStorage.getItem("whisp_theme");
  return stored === "light" || stored === "dark" ? stored : "system";
}

function applyTheme(theme: ThemePreference) {
  if (theme === "light" || theme === "dark") {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("whisp_theme", theme);
  } else {
    delete document.documentElement.dataset.theme;
    localStorage.removeItem("whisp_theme");
  }
}

// Placeholder shown in an API-key field when a key is already stored, so we
// never render the real secret. It is NOT a valid key — saveKey() refuses to
// persist it, so clicking "Save" without retyping can't overwrite the real key
// with these bullets (which is what produced Groq/OpenAI 401 "Invalid API Key").
const MASKED_KEY = "••••••••";

// The 25 languages Parakeet-TDT-0.6b-v3 supports (all European). The model
// auto-detects among these — there is no way to force a language — so this list
// is display-only. It is static model metadata (a property of the ONNX weights),
// which is why it lives here and not behind a backend command.
const PARAKEET_LANGUAGES = [
  "Bulgarian",
  "Croatian",
  "Czech",
  "Danish",
  "Dutch",
  "English",
  "Estonian",
  "Finnish",
  "French",
  "German",
  "Greek",
  "Hungarian",
  "Italian",
  "Latvian",
  "Lithuanian",
  "Maltese",
  "Polish",
  "Portuguese",
  "Romanian",
  "Russian",
  "Slovak",
  "Slovenian",
  "Spanish",
  "Swedish",
  "Ukrainian",
];

// ── Toggle component ──────────────────────────────────────
function Toggle({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="toggle">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="toggle-track" />
    </label>
  );
}

// ── Nav icons (uniform 1.5px stroke weight) ───────────────
function IconSettings() {
  return (
    <svg
      className="nav-icon"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle cx="8" cy="8" r="2.1" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M12.7 6.5l.8-1.4-1.4-1.4-1.4.8A4 4 0 009 3.8L8.7 2h-1.4L7 3.8a4 4 0 00-1.7.7l-1.4-.8L2.5 5.1l.8 1.4A4 4 0 002.6 8c0 .38.05.75.15 1.1l-.75 1.35 1.4 1.4 1.35-.75c.52.35 1.1.6 1.72.73L6.8 13.8h2.4l.3-1.97c.62-.13 1.2-.38 1.72-.73l1.35.75 1.4-1.4-.75-1.35A4 4 0 0013.4 8c0-.54-.1-1.06-.27-1.5h-.43z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconHistory() {
  return (
    <svg
      className="nav-icon"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M8 5.2V8l1.8 1.6"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconDict() {
  return (
    <svg
      className="nav-icon"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect
        x="3"
        y="2"
        width="10"
        height="12"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconShield() {
  return (
    <svg
      className="nav-icon"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path
        d="M8 1.75L2.75 3.75v3.9c0 2.9 2.2 5.1 5.25 6.35 3.05-1.25 5.25-3.45 5.25-6.35v-3.9L8 1.75z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M5.75 8.1l1.5 1.5 3-3"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconClose() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path
        d="M4.5 4.5l7 7M11.5 4.5l-7 7"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export default function App() {
  const [showOnboarding, setShowOnboarding] = useState(
    () => localStorage.getItem("whisp_onboarding_done") !== "1",
  );
  const [tab, setTab] = useState<Tab>("settings");
  const [theme, setTheme] = useState<ThemePreference>(() => readStoredTheme());
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [savedConfig, setSavedConfig] = useState<AppConfig | null>(null);
  const [openaiKey, setOpenaiKey] = useState("");
  const [openaiKeyMasked, setOpenaiKeyMasked] = useState(true);
  const [groqKey, setGroqKey] = useState("");
  const [groqKeyMasked, setGroqKeyMasked] = useState(true);
  const [geminiKey, setGeminiKey] = useState("");
  const [geminiKeyMasked, setGeminiKeyMasked] = useState(true);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [accessibility, setAccessibility] = useState<boolean | null>(null);
  const [microphone, setMicrophone] = useState<boolean | null>(null);
  const [inputMonitoring, setInputMonitoring] = useState<boolean | null>(null);
  const [checkingPerms, setCheckingPerms] = useState(false);
  const [historySearch, setHistorySearch] = useState("");
  const [statusMsg, setStatusMsg] = useState("");
  const [dictEntries, setDictEntries] = useState<DictEntry[]>([]);
  const [dictFrom, setDictFrom] = useState("");
  const [dictTo, setDictTo] = useState("");
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [downloadedModels, setDownloadedModels] = useState<string[]>([]);
  const [parakeetModels, setParakeetModels] = useState<ModelInfo[]>([]);
  const [downloadedParakeetModels, setDownloadedParakeetModels] = useState<
    string[]
  >([]);
  const [downloadingModel, setDownloadingModel] = useState<string | null>(null);
  const [showParakeetLangs, setShowParakeetLangs] = useState(false);
  const [downloadProgress, setDownloadProgress] =
    useState<DownloadProgress | null>(null);
  const [inputDevices, setInputDevices] = useState<string[]>([]);
  const [platform, setPlatform] = useState<string | null>(null);
  const [mobileRecording, setMobileRecording] = useState<"idle" | "recording" | "processing">("idle");
  const [pasteReady, setPasteReady] = useState<string | null>(null);
  const [installShortcutMsg, setInstallShortcutMsg] = useState<string | null>(null);
  const [iosLog, setIosLog] = useState<string | null>(null);
  const [iosLogStatus, setIosLogStatus] = useState<string>("");
  const [desktopLog, setDesktopLog] = useState<string | null>(null);
  const [desktopLogStatus, setDesktopLogStatus] = useState<string>("");
  const [appVersion, setAppVersion] = useState<string>("");
  const [pendingUpdate, setPendingUpdate] = useState<UpdateInfo | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateCheckMsg, setUpdateCheckMsg] = useState("");
  const [installingUpdate, setInstallingUpdate] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgress | null>(
    null,
  );
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [showReleaseNotes, setShowReleaseNotes] = useState(false);

  const isIos = platform === "ios";

  const timersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const trackTimeout = (fn: () => void, ms: number) => {
    const id = setTimeout(() => {
      timersRef.current.delete(id);
      fn();
    }, ms);
    timersRef.current.add(id);
    return id;
  };

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      timers.forEach(clearTimeout);
      timers.clear();
    };
  }, []);

  async function refreshPermissions() {
    setCheckingPerms(true);
    try {
      if (platform === "ios") {
        const m = await invoke<boolean>("check_microphone");
        setMicrophone(m);
        setAccessibility(null);
        setInputMonitoring(null);
      } else {
        const [a, m, im] = await Promise.all([
          invoke<boolean>("check_accessibility"),
          invoke<boolean>("check_microphone"),
          invoke<boolean>("check_input_monitoring"),
        ]);
        setAccessibility(a);
        setMicrophone(m);
        setInputMonitoring(im);
      }
    } finally {
      setCheckingPerms(false);
    }
  }

  useEffect(() => {
    invoke<string>("get_platform").then((p) => {
      setPlatform(p);
      // Trigger initial permission check once platform is known.
      // The focus listener alone misses the case where the window already has focus on open.
      invoke<boolean>("check_microphone").then((m) => {
        setMicrophone(m);
        if (p !== "ios") {
          Promise.all([
            invoke<boolean>("check_accessibility"),
            invoke<boolean>("check_input_monitoring"),
          ]).then(([a, im]) => {
            setAccessibility(a);
            setInputMonitoring(im);
          });
        } else {
          setAccessibility(null);
          setInputMonitoring(null);
        }
      });
    });
    invoke<AppConfig>("get_config").then((c) => {
      setConfig(c);
      setSavedConfig(c);
    });
    invoke<string | null>("get_api_key", { keyName: "openai_api_key" }).then(
      (k) => k && setOpenaiKey(MASKED_KEY),
    );
    invoke<string | null>("get_api_key", { keyName: "groq_api_key" }).then(
      (k) => k && setGroqKey(MASKED_KEY),
    );
    invoke<string | null>("get_api_key", { keyName: "gemini_api_key" }).then(
      (k) => k && setGeminiKey(MASKED_KEY),
    );
    invoke<ModelInfo[]>("list_whisper_models").then(setModels);
    invoke<string[]>("get_downloaded_models").then(setDownloadedModels);
    invoke<ModelInfo[]>("list_parakeet_models").then(setParakeetModels);
    invoke<string[]>("get_downloaded_parakeet_models").then(
      setDownloadedParakeetModels,
    );
    invoke<string[]>("list_audio_input_devices").then(setInputDevices);
    invoke<string>("get_app_version").then(setAppVersion);
    invoke<UpdateInfo | null>("get_pending_update").then((u) => {
      if (u) setPendingUpdate(u);
    });

    const onFocus = () => refreshPermissions();
    window.addEventListener("focus", onFocus);

    const unlisteners: Array<() => void> = [];

    listen<DownloadProgress>("model_download_progress", (e) => {
      setDownloadProgress(e.payload);
    }).then((fn) => unlisteners.push(fn));

    listen<UpdateInfo>("update_available", (e) => {
      setPendingUpdate(e.payload);
      setUpdateBannerDismissed(false);
      setUpdateCheckMsg("");
      setUpdateError(null);
    }).then((fn) => unlisteners.push(fn));

    listen<UpdateProgress>("update_download_progress", (e) => {
      setUpdateProgress(e.payload);
    }).then((fn) => unlisteners.push(fn));

    listen("trigger_update_check", () => {
      setTab("settings");
      setUpdateBannerDismissed(false);
      setCheckingUpdate(true);
      setUpdateCheckMsg("Checking for updates…");
      setUpdateError(null);
      invoke<UpdateInfo | null>("check_for_updates")
        .then((u) => {
          setPendingUpdate(u);
          setUpdateCheckMsg(
            u ? `Update v${u.latest_version} available.` : "You're up to date.",
          );
        })
        .catch((err) => {
          setUpdateCheckMsg(`Update check failed: ${err}`);
        })
        .finally(() => setCheckingUpdate(false));
    }).then((fn) => unlisteners.push(fn));

    listen<string>("transcription_result", (e) => {
      const text = e.payload;
      setPasteReady(text);
      invoke<HistoryEntry[]>("get_history", { limit: 100 }).then(setHistory);
      trackTimeout(() => {
        setPasteReady((cur) => (cur === text ? null : cur));
      }, 8000);
    }).then((fn) => unlisteners.push(fn));

    listen<string>("recording_state_changed", (e) => {
      setMobileRecording(e.payload as "idle" | "recording" | "processing");
    }).then((fn) => unlisteners.push(fn));

    return () => {
      window.removeEventListener("focus", onFocus);
      unlisteners.forEach((fn) => fn());
    };
  }, []);

  useEffect(() => {
    if (tab === "history")
      invoke<HistoryEntry[]>("get_history", { limit: 100 }).then(setHistory);
    if (tab === "dictionary") loadDictionary();
  }, [tab]);

  async function loadDictionary() {
    invoke<DictEntry[]>("get_dictionary").then(setDictEntries);
  }

  async function addEntry() {
    if (!dictFrom.trim()) return;
    await invoke("add_dictionary_entry", {
      from: dictFrom.trim(),
      to: dictTo.trim(),
    });
    setDictFrom("");
    setDictTo("");
    await loadDictionary();
  }

  async function removeEntry(from: string) {
    await invoke("remove_dictionary_entry", { from });
    await loadDictionary();
  }

  async function saveConfig() {
    if (!config) return;
    setSaving(true);
    try {
      await invoke("set_config", { config });
      setSavedConfig(config);
      setStatusMsg("Settings saved.");
      trackTimeout(() => setStatusMsg(""), 2200);
    } catch (e) {
      setStatusMsg(`Error: ${e}`);
    } finally {
      setSaving(false);
    }
  }

  function handleThemeChange(next: ThemePreference) {
    setTheme(next);
    applyTheme(next);
  }

  async function saveKey(keyName: string, value: string, onSaved: () => void) {
    // Never persist the masked placeholder or an empty value — doing so would
    // overwrite the real stored key with junk and cause a 401 on the next call.
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === MASKED_KEY) {
      setStatusMsg("Enter your API key first.");
      trackTimeout(() => setStatusMsg(""), 2000);
      return;
    }
    try {
      await invoke("set_api_key", { keyName, value: trimmed });
      onSaved();
      setStatusMsg("API key saved.");
      trackTimeout(() => setStatusMsg(""), 2000);
    } catch (e) {
      setStatusMsg(`Error: ${e}`);
    }
  }

  async function pickModel() {
    const path = await openDialog({
      filters: [{ name: "GGML Model", extensions: ["bin"] }],
    });
    if (path && config)
      setConfig({ ...config, local_whisper_model_path: path as string });
  }

  async function downloadModel(name: string) {
    if (!config) return;
    setDownloadingModel(name);
    setDownloadProgress(null);
    try {
      const path = await invoke<string>("download_whisper_model", {
        modelName: name,
      });
      setDownloadedModels((prev) => [...prev, name]);
      const updated = { ...config, local_whisper_model_path: path };
      setConfig(updated);
      await invoke("set_config", { config: updated });
      setSavedConfig(updated);
    } catch (e) {
      if (String(e) !== "Download aborted") {
        setStatusMsg(`Download failed: ${e}`);
        trackTimeout(() => setStatusMsg(""), 4000);
      }
    } finally {
      setDownloadingModel(null);
      setDownloadProgress(null);
    }
  }

  async function selectDownloadedModel(m: ModelInfo) {
    if (!config) return;
    const updated = { ...config, local_whisper_model_path: m.filename };
    setConfig(updated);
    await invoke("set_config", { config: updated });
    setSavedConfig(updated);
  }

  async function downloadParakeetModel(name: string) {
    if (!config) return;
    setDownloadingModel(name);
    setDownloadProgress(null);
    try {
      const dir = await invoke<string>("download_parakeet_model", {
        modelName: name,
      });
      setDownloadedParakeetModels((prev) => [...prev, name]);
      const updated = { ...config, parakeet_model_path: dir };
      setConfig(updated);
      await invoke("set_config", { config: updated });
      setSavedConfig(updated);
    } catch (e) {
      if (String(e) !== "Download aborted") {
        setStatusMsg(`Download failed: ${e}`);
        trackTimeout(() => setStatusMsg(""), 4000);
      }
    } finally {
      setDownloadingModel(null);
      setDownloadProgress(null);
    }
  }

  async function selectDownloadedParakeetModel(m: ModelInfo) {
    if (!config) return;
    const updated = { ...config, parakeet_model_path: m.filename };
    setConfig(updated);
    await invoke("set_config", { config: updated });
    setSavedConfig(updated);
  }

  async function clearHistory() {
    await invoke("clear_history");
    setHistory([]);
  }

  async function runUpdateCheck() {
    setCheckingUpdate(true);
    setUpdateCheckMsg("");
    setUpdateError(null);
    try {
      const info = await invoke<UpdateInfo | null>("check_for_updates");
      setPendingUpdate(info);
      if (info) {
        setUpdateBannerDismissed(false);
        setUpdateCheckMsg(`Whisp v${info.latest_version} is available.`);
      } else {
        setUpdateCheckMsg(
          appVersion
            ? `Whisp v${appVersion} is up to date.`
            : "You're up to date.",
        );
      }
    } catch (e) {
      setUpdateCheckMsg(`Update check failed: ${e}`);
    } finally {
      setCheckingUpdate(false);
    }
  }

  async function installUpdate() {
    setInstallingUpdate(true);
    setUpdateError(null);
    setUpdateProgress({ stage: "downloading", downloaded: 0, total: 0 });
    try {
      await invoke("install_update");
    } catch (e) {
      setUpdateError(String(e));
      setInstallingUpdate(false);
      setUpdateProgress(null);
    }
  }

  async function skipUpdate(version: string) {
    try {
      await invoke("skip_update_version", { version });
      setPendingUpdate(null);
      setUpdateBannerDismissed(true);
      setShowReleaseNotes(false);
    } catch (e) {
      setUpdateError(String(e));
    }
  }

  function openReleasePage(url: string) {
    void invoke("open_release_url", { url });
  }

  function formatUpdateStage(p: UpdateProgress | null): string {
    if (!p) return "Preparing update…";
    switch (p.stage) {
      case "downloading": {
        if (p.total > 0) {
          const pct = Math.min(100, Math.round((p.downloaded / p.total) * 100));
          return `Downloading update… ${pct}%`;
        }
        return "Downloading update…";
      }
      case "verifying":
        return "Verifying SHA-256 checksum…";
      case "installing":
        return "Installing Whisp…";
      case "restarting":
        return "Restarting Whisp…";
      default:
        return "Updating…";
    }
  }

  async function resetAppData() {
    const confirmed = window.confirm(
      "This will permanently delete:\n\n" +
        "• All downloaded Whisper models\n" +
        "• All transcription history\n" +
        "• All settings and API keys\n\n" +
        "The app will return to a fresh-install state. Continue?",
    );
    if (!confirmed) return;
    setSaving(true);
    try {
      await invoke("reset_app_data");
      const fresh = await invoke<AppConfig>("get_config");
      setConfig(fresh);
      setSavedConfig(fresh);
      setHistory([]);
      setOpenaiKey("");
      setGroqKey("");
      setGeminiKey("");
      setDownloadedModels([]);
      setStatusMsg("All data cleared.");
      trackTimeout(() => setStatusMsg(""), 2500);
    } catch (e) {
      setStatusMsg(`Reset failed: ${e}`);
    } finally {
      setSaving(false);
    }
  }

  async function loadIosLog() {
    try {
      const text = await invoke<string>("read_ios_log");
      setIosLog(text || "(log is empty — no events recorded yet)");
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
      setDesktopLog(text || "(log is empty — no events recorded yet)");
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

  async function copyEntry(id: string, text: string) {
    await navigator.clipboard.writeText(text);
    setCopiedId(id);
    trackTimeout(() => setCopiedId(null), 1500);
  }

  async function deleteEntry(id: string) {
    await invoke("delete_history_entry", { id });
    setHistory((h) => h.filter((e) => e.id !== id));
  }

  if (showOnboarding) {
    return (
      <Onboarding
        onComplete={() => {
          localStorage.setItem("whisp_onboarding_done", "1");
          setShowOnboarding(false);
          invoke<AppConfig>("get_config").then((c) => {
      setConfig(c);
      setSavedConfig(c);
    });
        }}
      />
    );
  }

  if (!config) return <div className="loading">Loading…</div>;

  const hasUnsavedChanges =
    savedConfig !== null &&
    JSON.stringify(config) !== JSON.stringify(savedConfig);

  const filteredHistory = history.filter(
    (e) =>
      historySearch === "" ||
      e.text.toLowerCase().includes(historySearch.toLowerCase()),
  );

  return (
    <div className={`app${isIos ? " app--ios" : ""}`}>
      {pasteReady !== null && (
        <div className="paste-ready-overlay" onClick={() => setPasteReady(null)}>
          <div className="paste-ready-card" onClick={(e) => e.stopPropagation()}>
            <div className="paste-ready-check">✓</div>
            <h2>Copied to clipboard</h2>
            <div className="paste-ready-preview">{pasteReady}</div>
            <p className="paste-ready-hint">
              Open your app, long-press the text field, tap <b>Paste</b>.
            </p>
            <button
              className="paste-ready-done"
              onClick={() => setPasteReady(null)}
            >
              Done
            </button>
          </div>
        </div>
      )}
      {/* ── Sidebar (macOS only) ── */}
      {!isIos && <nav className="sidebar">
        <div className="brand">
          <svg
            className="brand-icon"
            width="22"
            height="22"
            viewBox="0 0 22 22"
            xmlns="http://www.w3.org/2000/svg"
          >
            <rect
              x="4"
              y="14"
              width="2"
              height="5"
              rx="1"
              fill="currentColor"
            />
            <rect
              x="7"
              y="9"
              width="2"
              height="10"
              rx="1"
              fill="currentColor"
            />
            <rect
              x="10"
              y="3"
              width="2"
              height="16"
              rx="1"
              fill="currentColor"
            />
            <rect
              x="13"
              y="9"
              width="2"
              height="10"
              rx="1"
              fill="currentColor"
            />
            <rect
              x="16"
              y="14"
              width="2"
              height="5"
              rx="1"
              fill="currentColor"
            />
          </svg>
          <span className="brand-name">Whisp</span>
        </div>
        <div className="sidebar-nav">
          <button
            className={`nav-item ${tab === "settings" ? "active" : ""}`}
            onClick={() => setTab("settings")}
          >
            <IconSettings /> Settings
          </button>
          <button
            className={`nav-item ${tab === "history" ? "active" : ""}`}
            onClick={() => setTab("history")}
          >
            <IconHistory /> History
          </button>
          <button
            className={`nav-item ${tab === "dictionary" ? "active" : ""}`}
            onClick={() => setTab("dictionary")}
          >
            <IconDict /> Dictionary
          </button>
          <button
            className={`nav-item ${tab === "permissions" ? "active" : ""}`}
            onClick={() => setTab("permissions")}
          >
            <span className="nav-icon-wrap">
              <IconShield />
              {(microphone === false ||
                (!isIos &&
                  (accessibility === false ||
                    inputMonitoring === false))) && (
                <span className="nav-badge" />
              )}
            </span>
            Permissions
          </button>
        </div>
        <div className="sidebar-footer">
          {pendingUpdate ? (
            <button
              className="sidebar-update-pill"
              onClick={() => {
                setUpdateBannerDismissed(false);
                setTab("settings");
              }}
              title={`Whisp v${pendingUpdate.latest_version} is available`}
            >
              <span className="sidebar-update-dot" />
              Update v{pendingUpdate.latest_version}
            </button>
          ) : (
            appVersion && <span className="sidebar-version">v{appVersion}</span>
          )}
        </div>
      </nav>}

      {/* ── Content ── */}
      <main className="content">
        <div className="content-inner">
        {!isIos && pendingUpdate && !updateBannerDismissed && (
          <div className="update-banner">
            <div className="update-banner-top">
              <div className="update-banner-heading">
                <span className="update-pill">New release</span>
                <strong className="update-banner-title">
                  Whisp v{pendingUpdate.latest_version} is available
                </strong>
              </div>
              {!installingUpdate && (
                <button
                  className="btn-ghost update-dismiss-btn"
                  onClick={() => setUpdateBannerDismissed(true)}
                  title="Remind me later"
                  aria-label="Remind me later"
                >
                  <IconClose />
                </button>
              )}
            </div>
            <p className="update-banner-desc">
              {pendingUpdate.can_auto_update
                ? `You're on v${pendingUpdate.current_version}. Auto-update is recommended — it downloads the release, verifies the SHA-256 checksum, and restarts Whisp automatically.`
                : `You're on v${pendingUpdate.current_version}. Auto-install isn't available from this location (dev build or read-only volume) — download the release from GitHub.`}
            </p>
            {pendingUpdate.release_notes && showReleaseNotes && (
              <pre className="update-notes-box">
                {pendingUpdate.release_notes}
              </pre>
            )}
            {installingUpdate ? (
              <div className="update-progress-wrap">
                <div className="progress-bar">
                  <div
                    className="progress-fill"
                    style={{
                      width:
                        updateProgress && updateProgress.total > 0
                          ? `${Math.min(
                              100,
                              Math.round(
                                (updateProgress.downloaded /
                                  updateProgress.total) *
                                  100,
                              ),
                            )}%`
                          : updateProgress?.stage === "verifying" ||
                              updateProgress?.stage === "installing" ||
                              updateProgress?.stage === "restarting"
                            ? "100%"
                            : "20%",
                    }}
                  />
                </div>
                <span className="update-progress-label">
                  {formatUpdateStage(updateProgress)}
                </span>
              </div>
            ) : (
              <div className="update-banner-actions">
                {pendingUpdate.can_auto_update ? (
                  <button
                    className="btn-primary update-cta-btn"
                    onClick={installUpdate}
                  >
                    Update &amp; Restart
                  </button>
                ) : (
                  <button
                    className="btn-primary update-cta-btn"
                    onClick={() => openReleasePage(pendingUpdate.release_url)}
                  >
                    Download v{pendingUpdate.latest_version} ↗
                  </button>
                )}
                {pendingUpdate.release_notes && (
                  <button
                    className="btn-secondary"
                    onClick={() => setShowReleaseNotes((v) => !v)}
                  >
                    {showReleaseNotes ? "Hide Notes" : "What's New"}
                  </button>
                )}
                <button
                  className="btn-secondary"
                  onClick={() => openReleasePage(pendingUpdate.release_url)}
                >
                  Release Page ↗
                </button>
                <span className="update-actions-spacer" />
                <button
                  className="btn-ghost"
                  onClick={() => skipUpdate(pendingUpdate.latest_version)}
                >
                  Skip v{pendingUpdate.latest_version}
                </button>
              </div>
            )}
            {updateError && (
              <div className="update-error-msg">
                Auto-update failed: {updateError}{" "}
                <button
                  className="link-btn"
                  onClick={() => openReleasePage(pendingUpdate.release_url)}
                >
                  Download manually ↗
                </button>
              </div>
            )}
          </div>
        )}
        {/* ── Settings tab ── */}
        {tab === "settings" && (
          <>
            <div className="page-header">
              <h1 className="page-title">Settings</h1>
            </div>

            {/* Transcription section */}
            <div className="section-group">
              <div className="section-label">Transcription</div>
              <div className="settings-card">
                <div className="settings-row">
                  <div className="row-label">
                    <span className="row-title">Provider</span>
                  </div>
                  <div className="row-control">
                    <select
                      className="row-select"
                      value={config.provider}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          provider: e.target.value as AppConfig["provider"],
                        })
                      }
                    >
                      <option value="open_a_i">OpenAI Whisper</option>
                      <option value="groq">Groq Whisper</option>
                      <option value="gemini">Gemini</option>
                      <option value="local_whisper">
                        Local Whisper (on-device)
                      </option>
                      <option value="parakeet">
                        Local Parakeet (on-device)
                      </option>
                    </select>
                  </div>
                </div>

                {/* OpenAI fields */}
                {config.provider === "open_a_i" && (
                  <>
                    <div className="settings-row">
                      <div className="row-label">
                        <span className="row-title">API Key</span>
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
                          className="btn-secondary"
                          onClick={() =>
                            saveKey("openai_api_key", openaiKey, () => {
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
                        <select
                          className="row-select"
                          value={config.openai_model}
                          onChange={(e) =>
                            setConfig({
                              ...config,
                              openai_model: e.target.value,
                            })
                          }
                        >
                          <option value="whisper-1">whisper-1</option>
                          <option value="gpt-4o-transcribe">
                            gpt-4o-transcribe
                          </option>
                          <option value="gpt-4o-mini-transcribe">
                            gpt-4o-mini-transcribe
                          </option>
                        </select>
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
                          className="btn-secondary"
                          onClick={() =>
                            saveKey("groq_api_key", groqKey, () => {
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
                        <select
                          className="row-select"
                          value={config.groq_model}
                          onChange={(e) =>
                            setConfig({ ...config, groq_model: e.target.value })
                          }
                        >
                          <option value="whisper-large-v3-turbo">
                            whisper-large-v3-turbo
                          </option>
                          <option value="whisper-large-v3">
                            whisper-large-v3
                          </option>
                          <option value="distil-whisper-large-v3-en">
                            distil-whisper-large-v3-en
                          </option>
                        </select>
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
                          className="btn-secondary"
                          onClick={() =>
                            saveKey("gemini_api_key", geminiKey, () => {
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
                          gemini-3.5-transcribe is Google's dedicated
                          speech-to-text model — best accuracy for dictation. The
                          flash models are general-purpose and transcribe by
                          prompt.
                        </span>
                      </div>
                      <div className="row-control">
                        <select
                          className="row-select"
                          value={config.gemini_model}
                          onChange={(e) =>
                            setConfig({
                              ...config,
                              gemini_model: e.target.value,
                            })
                          }
                        >
                          <option value="gemini-3.5-transcribe">
                            gemini-3.5-transcribe
                          </option>
                          <option value="gemini-3.7-flash">
                            gemini-3.7-flash
                          </option>
                          <option value="gemini-3.5-flash-lite">
                            gemini-3.5-flash-lite
                          </option>
                        </select>
                      </div>
                    </div>
                  </>
                )}

                {/* Language: Parakeet auto-detects (no forcing API), so show a
                    read-only note there. Every other provider honors the
                    free-text language field. */}
                {config.provider === "parakeet" ? (
                  <div className="settings-row">
                    <div className="row-label">
                      <span className="row-title">Language</span>
                      <span className="row-desc">
                        Auto-detected. Parakeet supports 25 European languages;
                        it can't be forced to a specific one.
                      </span>
                    </div>
                    <div className="row-control">
                      <button
                        type="button"
                        className="btn-ghost"
                        onClick={() => setShowParakeetLangs((v) => !v)}
                      >
                        {showParakeetLangs ? "Hide" : "Show"} supported languages
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="settings-row">
                    <div className="row-label">
                      <span className="row-title">Language</span>
                      <span className="row-desc">
                        Leave empty for auto-detect
                      </span>
                    </div>
                    <div className="row-control">
                      <input
                        className="row-input"
                        type="text"
                        value={config.language ?? ""}
                        placeholder="en, fa, de…"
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
                    {PARAKEET_LANGUAGES.join(", ")}.
                    <br />
                    Non-European languages (Farsi, Arabic, Chinese, Japanese, …)
                    are not supported — use OpenAI Whisper or Groq for those.
                  </div>
                )}
              </div>
            </div>

            {/* Local model catalog */}
            {config.provider === "local_whisper" && (
              <div className="section-group">
                <div className="section-label">Model</div>
                <div className="model-catalog">
                  {models.map((m) => {
                    const isDownloaded = downloadedModels.includes(m.name);
                    const isActive =
                      !!config.local_whisper_model_path?.includes(m.filename);
                    const isDownloading = downloadingModel === m.name;
                    const progress = isDownloading ? downloadProgress : null;
                    const pct =
                      progress && progress.total > 0
                        ? Math.round(
                            (progress.downloaded / progress.total) * 100,
                          )
                        : 0;
                    return (
                      <div
                        key={m.name}
                        className={`model-row${isActive ? " active" : ""}`}
                      >
                        <div className="model-info">
                          <span className="model-name">{m.name}</span>
                          <span className="model-meta">
                            {m.description} · {m.size_mb} MB
                          </span>
                        </div>
                        <div className="model-action">
                          {isActive && (
                            <span className="badge-active">Active</span>
                          )}
                          {isDownloaded && !isActive && (
                            <button
                              className="btn-secondary"
                              onClick={() => selectDownloadedModel(m)}
                            >
                              Use
                            </button>
                          )}
                          {!isDownloaded && !isDownloading && (
                            <button
                              className="btn-secondary"
                              onClick={() => downloadModel(m.name)}
                            >
                              Download
                            </button>
                          )}
                          {isDownloading && (
                            <div className="download-progress">
                              <div className="progress-bar">
                                <div
                                  className="progress-fill"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                              <span className="progress-pct">{pct}%</span>
                              <button
                                className="btn-ghost"
                                onClick={() => invoke("abort_model_download")}
                                title="Abort"
                              >
                                ✕
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="model-custom">
                  <span className="model-custom-label">Custom:</span>
                  <input
                    className="model-path-input"
                    type="text"
                    value={config.local_whisper_model_path ?? ""}
                    placeholder="No model selected"
                    readOnly
                  />
                  <button className="btn-secondary" onClick={pickModel}>
                    Browse…
                  </button>
                </div>
              </div>
            )}

            {/* Parakeet model catalog */}
            {config.provider === "parakeet" && (
              <div className="section-group">
                <div className="section-label">Model</div>
                <div className="model-catalog">
                  {parakeetModels.map((m) => {
                    const isDownloaded = downloadedParakeetModels.includes(
                      m.name,
                    );
                    const isActive =
                      config.parakeet_model_path === m.filename;
                    const isDownloading = downloadingModel === m.name;
                    const progress = isDownloading ? downloadProgress : null;
                    const pct =
                      progress && progress.total > 0
                        ? Math.round(
                            (progress.downloaded / progress.total) * 100,
                          )
                        : 0;
                    return (
                      <div
                        key={m.name}
                        className={`model-row${isActive ? " active" : ""}`}
                      >
                        <div className="model-info">
                          <span className="model-name">{m.name}</span>
                          <span className="model-meta">
                            {m.description} · {m.size_mb} MB
                          </span>
                        </div>
                        <div className="model-action">
                          {isActive && (
                            <span className="badge-active">Active</span>
                          )}
                          {isDownloaded && !isActive && (
                            <button
                              className="btn-secondary"
                              onClick={() => selectDownloadedParakeetModel(m)}
                            >
                              Use
                            </button>
                          )}
                          {!isDownloaded && !isDownloading && (
                            <button
                              className="btn-secondary"
                              onClick={() => downloadParakeetModel(m.name)}
                            >
                              Download
                            </button>
                          )}
                          {isDownloading && (
                            <div className="download-progress">
                              <div className="progress-bar">
                                <div
                                  className="progress-fill"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                              <span className="progress-pct">{pct}%</span>
                              <button
                                className="btn-ghost"
                                onClick={() => invoke("abort_model_download")}
                                title="Abort"
                              >
                                ✕
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Recording section */}
            <div className="section-group">
              <div className="section-label">Recording</div>
              <div className="settings-card">
                {!isIos && (
                  <>
                    <div className="settings-row">
                      <div className="row-label">
                        <span className="row-title">Hotkey</span>
                        <span className="row-desc">Hold to record or toggle</span>
                      </div>
                      <div className="row-control">
                        <select
                          className="row-select"
                          value={config.hotkey}
                          onChange={(e) =>
                            setConfig({
                              ...config,
                              hotkey: e.target.value as AppConfig["hotkey"],
                            })
                          }
                        >
                          <option value="right_command">Right ⌘</option>
                          <option value="left_option">Left ⌥</option>
                          <option value="right_option">Right ⌥</option>
                          <option value="left_command">Left ⌘</option>
                          <option value="right_control">Right ⌃</option>
                          <option value="fn">Fn / Globe 🌐</option>
                        </select>
                      </div>
                    </div>
                    <div className="settings-row">
                      <div className="row-label">
                        <span className="row-title">Mode</span>
                      </div>
                      <div className="row-control">
                        <select
                          className="row-select"
                          value={config.recording_mode}
                          onChange={(e) =>
                            setConfig({
                              ...config,
                              recording_mode: e.target
                                .value as AppConfig["recording_mode"],
                            })
                          }
                        >
                          <option value="press_and_hold">Press and Hold</option>
                          <option value="toggle">Toggle</option>
                        </select>
                      </div>
                    </div>
                  </>
                )}
                <div className="settings-row">
                  <div className="row-label">
                    <span className="row-title">Microphone</span>
                  </div>
                  <div className="row-control">
                    <select
                      className="row-select"
                      value={config.input_device ?? ""}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          input_device: e.target.value || null,
                        })
                      }
                    >
                      <option value="">System Default</option>
                      {inputDevices.map((d) => (
                        <option key={d} value={d}>
                          {d}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>
            </div>

            {/* Preferences section */}
            <div className="section-group">
              <div className="section-label">Preferences</div>
              <div className="settings-card">
                <div className="settings-row">
                  <div className="row-label">
                    <span className="row-title">Appearance</span>
                    <span className="row-desc">
                      Match macOS or lock to Light or Dark
                    </span>
                  </div>
                  <div className="row-control">
                    <div
                      className="segmented"
                      role="radiogroup"
                      aria-label="Appearance"
                    >
                      {(["system", "light", "dark"] as const).map((opt) => (
                        <button
                          key={opt}
                          type="button"
                          role="radio"
                          aria-checked={theme === opt}
                          className={`segmented-btn${theme === opt ? " active" : ""}`}
                          onClick={() => handleThemeChange(opt)}
                        >
                          {opt.charAt(0).toUpperCase() + opt.slice(1)}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
                {!isIos && (
                  <div className="settings-row">
                    <div className="row-label">
                      <span className="row-title">Floating island</span>
                      <span className="row-desc">
                        Live waveform and stop controls — drag it anywhere
                      </span>
                    </div>
                    <div className="row-control">
                      <Toggle
                        checked={config.show_hud}
                        onChange={(v) => setConfig({ ...config, show_hud: v })}
                      />
                    </div>
                  </div>
                )}
                <div className="settings-row">
                  <div className="row-label">
                    <span className="row-title">Completion sound</span>
                    <span className="row-desc">Plays after transcription</span>
                  </div>
                  <div className="row-control">
                    <Toggle
                      checked={config.play_completion_sound}
                      onChange={(v) =>
                        setConfig({ ...config, play_completion_sound: v })
                      }
                    />
                  </div>
                </div>
                <div className="settings-row">
                  <div className="row-label">
                    <span className="row-title">Save history</span>
                  </div>
                  <div className="row-control">
                    <Toggle
                      checked={config.save_history}
                      onChange={(v) =>
                        setConfig({ ...config, save_history: v })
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
                      <select
                        className="row-select"
                        value={config.max_history_entries ?? ""}
                        onChange={(e) =>
                          setConfig({
                            ...config,
                            max_history_entries: e.target.value
                              ? Number(e.target.value)
                              : null,
                          })
                        }
                      >
                        <option value="">Unlimited</option>
                        <option value="100">100 entries</option>
                        <option value="250">250 entries</option>
                        <option value="500">500 entries</option>
                        <option value="1000">1000 entries</option>
                      </select>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {!isIos && (
              <div className="section-group">
                <div className="section-label">Updates</div>
                <div className="settings-card">
                  <div className="settings-row">
                    <div className="row-label">
                      <span className="row-title">
                        Check for updates automatically
                      </span>
                      <span className="row-desc">
                        Notify when a new GitHub release is published and offer
                        one-click auto-update
                      </span>
                    </div>
                    <div className="row-control">
                      <Toggle
                        checked={config.auto_check_updates}
                        onChange={(v) =>
                          setConfig({ ...config, auto_check_updates: v })
                        }
                      />
                    </div>
                  </div>
                  <div className="settings-row">
                    <div className="row-label">
                      <span className="row-title">
                        Version {appVersion ? `v${appVersion}` : "—"}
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
                          className="btn-primary"
                          onClick={installUpdate}
                          disabled={installingUpdate}
                        >
                          {installingUpdate
                            ? "Updating…"
                            : `Update to v${pendingUpdate.latest_version}`}
                        </button>
                      )}
                      <button
                        className="btn-secondary"
                        onClick={runUpdateCheck}
                        disabled={checkingUpdate || installingUpdate}
                      >
                        {checkingUpdate ? "Checking…" : "Check Now"}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {isIos && (
              <div className="section-group">
                <div className="section-label">Action Button</div>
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
              </div>
            )}

            {!isIos && (
              <div className="section-group">
                <div className="section-label">Diagnostics</div>
                <div className="settings-card">
                  <div className="settings-row">
                    <div className="row-label">
                      <span className="row-title">Application logs</span>
                      <span className="row-desc">
                        If something fails, open the logs and paste them into a
                        GitHub issue. Logs are stored locally (kept 30 days) —
                        nothing is uploaded.
                      </span>
                    </div>
                    <div className="row-control">
                      <button className="btn-secondary" onClick={loadDesktopLog}>
                        View Logs
                      </button>
                      <button className="btn-secondary" onClick={openLogFolder}>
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
                          className="btn-secondary"
                          onClick={copyDesktopLog}
                        >
                          Copy
                        </button>
                        <button
                          className="btn-secondary"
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
                </div>
              </div>
            )}

            {isIos && (
              <div className="section-group">
                <div className="section-label">Diagnostics</div>
                <div className="settings-card">
                  <div className="settings-row">
                    <div className="row-label">
                      <span className="row-title">On-device log</span>
                      <span className="row-desc">
                        If recording silently fails (&quot;unknown error&quot; or
                        no transcription), open the log and paste it into a
                        GitHub issue. The log is stored locally — nothing is
                        uploaded.
                      </span>
                    </div>
                    <div className="row-control">
                      <button className="btn-secondary" onClick={loadIosLog}>
                        View Logs
                      </button>
                      <button className="btn-secondary" onClick={clearIosLog}>
                        Clear
                      </button>
                    </div>
                  </div>
                  {iosLog !== null && (
                    <div className="settings-row settings-row--stacked">
                      <textarea
                        className="log-textarea"
                        readOnly
                        value={iosLog}
                      />
                      <div className="log-toolbar">
                        <button className="btn-secondary" onClick={copyIosLog}>
                          Copy
                        </button>
                        <button
                          className="btn-secondary"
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
                </div>
              </div>
            )}

            <div className="section-group">
              <div className="section-label section-label--danger">
                Danger Zone
              </div>
              <div className="settings-card settings-card--danger">
                <div className="settings-row">
                  <div className="row-label">
                    <span className="row-title">Reset all app data</span>
                    <span className="row-desc">
                      Deletes downloaded models, history, settings, and API
                      keys. Returns the app to a fresh-install state.
                    </span>
                  </div>
                  <div className="row-control">
                    <button
                      className="btn-danger"
                      onClick={resetAppData}
                      disabled={saving}
                    >
                      Reset Everything
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {hasUnsavedChanges ? (
              <div className="save-bar" role="status">
                <span className="save-bar-label">
                  <span className="save-bar-dot" />
                  Unsaved changes
                </span>
                <div className="save-bar-actions">
                  <button
                    className="btn-secondary"
                    onClick={() => savedConfig && setConfig(savedConfig)}
                    disabled={saving}
                  >
                    Discard
                  </button>
                  <button
                    className="btn-primary"
                    onClick={saveConfig}
                    disabled={saving}
                  >
                    {saving ? "Saving…" : "Save Settings"}
                  </button>
                </div>
              </div>
            ) : (
              statusMsg && (
                <div className="save-status-row">
                  <span className="status">{statusMsg}</span>
                </div>
              )
            )}
          </>
        )}

        {/* ── History tab ── */}
        {tab === "history" && (
          <>
            <div className="page-header">
              <h1 className="page-title">History</h1>
            </div>
            <div className="history-header">
              <input
                className="search-input"
                type="search"
                placeholder="Search transcriptions…"
                value={historySearch}
                onChange={(e) => setHistorySearch(e.target.value)}
              />
              {history.length > 0 && (
                <button className="btn-secondary" onClick={clearHistory}>
                  Clear All
                </button>
              )}
            </div>
            {filteredHistory.length === 0 ? (
              <div className="empty-state">
                <div className="empty-state-icon">◎</div>
                <div className="empty-state-title">No transcriptions yet</div>
                <div className="empty-state-desc">
                  {isIos
                    ? "Hold the record button and speak — your transcriptions will appear here."
                    : "Hold your hotkey and speak — your transcriptions will appear here."}
                </div>
              </div>
            ) : (
              <ul className="history-list">
                {filteredHistory.map((entry) => (
                  <li key={entry.id} className="history-entry">
                    <div className="entry-text">{entry.text}</div>
                    <div className="entry-meta">
                      <span>{new Date(entry.created_at).toLocaleString()}</span>
                      <span>{entry.word_count}w</span>
                      {entry.source_app && <span>{entry.source_app}</span>}
                      <span className="entry-meta-spacer" />
                      <button
                        className="copy-btn"
                        onClick={() => copyEntry(entry.id, entry.text)}
                      >
                        {copiedId === entry.id ? "✓" : "Copy"}
                      </button>
                      <button
                        className="delete-btn"
                        onClick={() => deleteEntry(entry.id)}
                        aria-label="Delete entry"
                      >
                        <IconClose />
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        {/* ── Dictionary tab ── */}
        {tab === "dictionary" && (
          <>
            <div className="page-header">
              <h1 className="page-title">Dictionary</h1>
            </div>
            <div className="dict-add-row">
              <input
                className="row-input"
                type="text"
                placeholder="From (e.g. whisp rs)"
                value={dictFrom}
                onChange={(e) => setDictFrom(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && addEntry()}
              />
              <input
                className="row-input"
                type="text"
                placeholder="To (e.g. whisp-rs)"
                value={dictTo}
                onChange={(e) => setDictTo(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && addEntry()}
              />
              <button className="btn-primary" onClick={addEntry}>
                Add
              </button>
            </div>
            {dictEntries.length === 0 ? (
              <div className="empty-state">
                <div className="empty-state-icon">→</div>
                <div className="empty-state-title">No substitutions yet</div>
                <div className="empty-state-desc">
                  Add word substitutions applied after every transcription.
                  Matches whole words.
                </div>
              </div>
            ) : (
              <div className="settings-card">
                {dictEntries.map((entry) => (
                  <div key={entry.from} className="dict-entry">
                    <span className="dict-from">{entry.from}</span>
                    <span className="dict-arrow">→</span>
                    <span className="dict-to">{entry.to}</span>
                    <button
                      className="delete-btn delete-btn--end"
                      onClick={() => removeEntry(entry.from)}
                      aria-label={`Remove ${entry.from}`}
                    >
                      <IconClose />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
        {/* ── Permissions tab ── */}
        {tab === "permissions" && (
          <>
            <div className="page-header">
              <h1 className="page-title">Permissions</h1>
              <p className="page-subtitle">
                {isIos
                  ? "Whisp needs microphone access to record audio."
                  : "Whisp needs system access to record audio and detect hotkeys."}
              </p>
            </div>

            {/* Microphone card */}
            <div className="section-group">
              <div className="section-label">Microphone</div>
              <div className="permission-card">
                <div className="permission-header">
                  <div className="permission-title-row">
                    <span className="permission-title">Microphone Access</span>
                    <PermissionBadge
                      granted={microphone}
                      checking={checkingPerms}
                    />
                  </div>
                  <p className="permission-desc">
                    Allows Whisp to capture audio from your microphone for
                    transcription.
                  </p>
                </div>
                <div className="permission-actions">
                  <button
                    className="btn-secondary"
                    disabled={microphone === true}
                    onClick={async () => {
                      await invoke("request_microphone");
                      trackTimeout(() => refreshPermissions(), 1000);
                    }}
                  >
                    Request Access
                  </button>
                  <button
                    className="btn-ghost"
                    onClick={() => invoke("open_microphone_settings")}
                  >
                    Open Settings ↗
                  </button>
                  <button
                    className="btn-ghost"
                    onClick={refreshPermissions}
                    disabled={checkingPerms}
                  >
                    {checkingPerms ? "Checking…" : "Refresh"}
                  </button>
                </div>
                <p className="permission-footer">
                  Required — Whisp cannot record without microphone access.
                </p>
              </div>
            </div>

            {/* Accessibility card — macOS only */}
            {!isIos && (
            <div className="section-group">
              <div className="section-label">Accessibility</div>
              <div className="permission-card">
                <div className="permission-header">
                  <div className="permission-title-row">
                    <span className="permission-title">
                      Accessibility Access
                    </span>
                    <PermissionBadge
                      granted={accessibility}
                      checking={checkingPerms}
                    />
                  </div>
                  <p className="permission-desc">
                    Required to detect global hotkey presses (via CGEventTap)
                    and inject transcribed text into other apps.
                  </p>
                </div>
                <div className="permission-actions">
                  <button
                    className="btn-secondary"
                    onClick={() => invoke("open_accessibility_settings")}
                  >
                    Open Settings ↗
                  </button>
                  <button
                    className="btn-ghost"
                    onClick={refreshPermissions}
                    disabled={checkingPerms}
                  >
                    {checkingPerms ? "Checking…" : "Refresh"}
                  </button>
                </div>
                <p className="permission-footer">
                  After granting access in System Settings, click Refresh —
                  macOS does not notify the app automatically.
                </p>
              </div>
            </div>
            )}

            {/* Input Monitoring card — macOS only */}
            {!isIos && (
            <div className="section-group">
              <div className="section-label">Input Monitoring</div>
              <div className="permission-card">
                <div className="permission-header">
                  <div className="permission-title-row">
                    <span className="permission-title">Input Monitoring</span>
                    <PermissionBadge
                      granted={inputMonitoring}
                      checking={checkingPerms}
                    />
                  </div>
                  <p className="permission-desc">
                    Monitors keyboard events globally to detect when your hotkey
                    is pressed.
                  </p>
                </div>
                <div className="permission-actions">
                  <button
                    className="btn-secondary"
                    disabled={inputMonitoring === true}
                    onClick={async () => {
                      await invoke("request_input_monitoring");
                      trackTimeout(() => refreshPermissions(), 1000);
                    }}
                  >
                    Grant Access
                  </button>
                  <button
                    className="btn-ghost"
                    onClick={() => invoke("open_input_monitoring_settings")}
                  >
                    Open Settings ↗
                  </button>
                  <button
                    className="btn-ghost"
                    onClick={refreshPermissions}
                    disabled={checkingPerms}
                  >
                    {checkingPerms ? "Checking…" : "Refresh"}
                  </button>
                </div>
                <p className="permission-footer">
                  Required — without Input Monitoring, macOS may silently
                  disable the CGEventTap used to detect your hotkey.
                </p>
              </div>
            </div>
            )}
          </>
        )}
        {isIos && <div className="ios-scroll-spacer" />}
        </div>
      </main>

      {/* ── iOS bottom bar ── */}
      {isIos && (
        <div className="ios-bottom-bar">
          {/* Record section */}
          <div className="ios-record-section">
            <button
              className={`ios-record-btn${mobileRecording !== "idle" ? " ios-record-btn--active" : ""}`}
              disabled={mobileRecording === "processing"}
              onClick={async () => {
                if (mobileRecording === "idle") {
                  await invoke("start_recording_mobile").catch(console.error);
                } else if (mobileRecording === "recording") {
                  await invoke("stop_recording_mobile").catch(console.error);
                }
              }}
            >
              {mobileRecording === "processing" ? (
                <span className="ios-record-spinner" />
              ) : mobileRecording === "recording" ? (
                <span className="ios-record-stop" />
              ) : (
                <svg viewBox="0 0 24 24" fill="currentColor" width="28" height="28">
                  <path d="M12 1a4 4 0 0 1 4 4v6a4 4 0 0 1-8 0V5a4 4 0 0 1 4-4zm-1 16.93A8.001 8.001 0 0 1 4 10H2a10 10 0 0 0 9 9.95V22h2v-2.05A10 10 0 0 0 22 10h-2a8 8 0 0 1-7 7.93z"/>
                </svg>
              )}
            </button>
            <span className="ios-record-label">
              {mobileRecording === "processing" ? "Transcribing…" : mobileRecording === "recording" ? "Tap to stop" : "Tap to record"}
            </span>
          </div>
          {/* Tab strip */}
          <div className="ios-tab-strip">
            <button
              className={`ios-tab-btn${tab === "settings" ? " active" : ""}`}
              onClick={() => setTab("settings")}
            >
              <IconSettings />
              <span>Settings</span>
            </button>
            <button
              className={`ios-tab-btn${tab === "history" ? " active" : ""}`}
              onClick={() => setTab("history")}
            >
              <IconHistory />
              <span>History</span>
            </button>
            <button
              className={`ios-tab-btn${tab === "dictionary" ? " active" : ""}`}
              onClick={() => setTab("dictionary")}
            >
              <IconDict />
              <span>Dictionary</span>
            </button>
            <button
              className={`ios-tab-btn${tab === "permissions" ? " active" : ""}`}
              onClick={() => setTab("permissions")}
            >
              <span className="nav-icon-wrap">
                <IconShield />
                {microphone === false && <span className="nav-badge" />}
              </span>
              <span>Permissions</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Permission status badge ────────────────────────────────
function PermissionBadge({
  granted,
  checking,
}: {
  granted: boolean | null;
  checking: boolean;
}) {
  if (checking || granted === null)
    return <span className="status-badge checking">● Checking…</span>;
  if (granted) return <span className="status-badge granted">● Granted</span>;
  return <span className="status-badge required">● Required</span>;
}
