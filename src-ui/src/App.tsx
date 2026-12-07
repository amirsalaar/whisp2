import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import "./App.css";
import Onboarding from "./Onboarding";
import {
  HoldToResetButton,
  IconCheck,
  NativeSegmented,
  NativeSelect,
  NativeSwitch,
} from "./components/NativeControls";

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

interface HistoryPage {
  entries: HistoryEntry[];
  total: number;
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

const HISTORY_PAGE_SIZE = 50;
const DICT_PAGE_SIZE = 50;

const numberFmt = new Intl.NumberFormat();
const pluralRules = new Intl.PluralRules("en-US");
const dateTimeFmt = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

function safeNonNegativeInt(n: number): number {
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function formatNumber(n: number): string {
  return numberFmt.format(safeNonNegativeInt(n));
}

function formatWordCount(count: number): string {
  const safe = safeNonNegativeInt(count);
  const noun = pluralRules.select(safe) === "one" ? "word" : "words";
  return `${numberFmt.format(safe)} ${noun}`;
}

function formatHistoryTimestamp(iso: string): string {
  const date = new Date(iso);
  const ms = date.getTime();
  if (!Number.isFinite(ms) || ms <= 0) {
    return "Unknown date";
  }
  return dateTimeFmt.format(date);
}

function truncateMiddle(value: string, maxLen = 48): string {
  if (value.length <= maxLen) return value;
  const sep = "…";
  const keep = maxLen - sep.length;
  const head = Math.max(8, Math.floor(keep * 0.38));
  const tail = keep - head;
  return `${value.slice(0, head)}${sep}${value.slice(-tail)}`;
}

function readStoredTheme(): ThemePreference {
  const stored = localStorage.getItem("whisp_theme");
  return stored === "light" || stored === "dark" ? stored : "system";
}

function syncNativeWindowTheme(theme: ThemePreference) {
  try {
    void getCurrentWindow()
      .setTheme(theme === "system" ? null : theme)
      .catch(() => {});
  } catch {
    // Non-Tauri browser preview or mobile target — no native desktop window.
  }
}

function applyTheme(theme: ThemePreference) {
  if (theme === "light" || theme === "dark") {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("whisp_theme", theme);
  } else {
    delete document.documentElement.dataset.theme;
    localStorage.removeItem("whisp_theme");
  }
  syncNativeWindowTheme(theme);
}

// Placeholder shown in an API-key field when a key is already stored, so we
// never render the real secret. It is NOT a valid key — saveKey() refuses to
// persist it, so clicking "Save" without retyping can't overwrite the real key
// with these bullets (which is what produced Groq/OpenAI 401 "Invalid API Key").
const MASKED_KEY = "••••••••";

const PROVIDER_META: Record<
  AppConfig["provider"],
  { label: string; kind: "Local" | "Cloud"; desc: string }
> = {
  parakeet: {
    label: "Local Parakeet",
    kind: "Local",
    desc: "On-device · Fast · 25 European languages",
  },
  local_whisper: {
    label: "Local Whisper",
    kind: "Local",
    desc: "On-device · 99 languages · Metal GPU",
  },
  groq: {
    label: "Groq Whisper",
    kind: "Cloud",
    desc: "Ultra-low latency · Cloud API",
  },
  open_a_i: {
    label: "OpenAI Whisper",
    kind: "Cloud",
    desc: "High accuracy · OpenAI Speech API",
  },
  gemini: {
    label: "Google Gemini",
    kind: "Cloud",
    desc: "Dedicated speech-to-text & multimodal models",
  },
};

const PROVIDER_OPTIONS: Array<{
  value: AppConfig["provider"];
  label: string;
  meta: string;
}> = (
  ["parakeet", "local_whisper", "groq", "open_a_i", "gemini"] as const
).map((id) => ({
  value: id,
  label: PROVIDER_META[id].label,
  meta: PROVIDER_META[id].kind,
}));

const HOTKEY_OPTIONS: Array<{ value: AppConfig["hotkey"]; label: string }> = [
  { value: "right_command", label: "Right ⌘" },
  { value: "left_option", label: "Left ⌥" },
  { value: "right_option", label: "Right ⌥" },
  { value: "left_command", label: "Left ⌘" },
  { value: "right_control", label: "Right ⌃" },
  { value: "fn", label: "Fn / Globe" },
];

const HISTORY_LIMIT_OPTIONS = [
  { value: "", label: "Unlimited" },
  { value: "100", label: "100 entries" },
  { value: "250", label: "250 entries" },
  { value: "500", label: "500 entries" },
  { value: "1000", label: "1,000 entries" },
];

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

// ── Nav icons (uniform 1.45px stroke weight) ──────────────
function IconSettings() {
  return (
    <svg
      className="nav-icon"
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path
        d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        opacity="0.5"
      />
      <circle cx="5.5" cy="4.5" r="1.6" fill="currentColor" />
      <circle cx="10.5" cy="8" r="1.6" fill="currentColor" />
      <circle cx="6.5" cy="11.5" r="1.6" fill="currentColor" />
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
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.45" />
      <path
        d="M8 5v3.2l2.1 1.4"
        stroke="currentColor"
        strokeWidth="1.45"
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
      aria-hidden="true"
    >
      <rect
        x="3"
        y="2.25"
        width="10"
        height="11.5"
        rx="1.75"
        stroke="currentColor"
        strokeWidth="1.45"
      />
      <path
        d="M5.6 5.6h4.8M5.6 8h4.8M5.6 10.4h3"
        stroke="currentColor"
        strokeWidth="1.45"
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
      aria-hidden="true"
    >
      <path
        d="M8 1.8L2.8 3.7v3.9c0 2.9 2.2 5.1 5.2 6.4 3-1.3 5.2-3.5 5.2-6.4V3.7L8 1.8z"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinejoin="round"
      />
      <path
        d="M5.75 8.1l1.5 1.5 3-3"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconClose() {
  return (
    <svg
      width="12"
      height="12"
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

const TAB_TITLES: Record<Tab, string> = {
  settings: "Settings",
  history: "History",
  dictionary: "Dictionary",
  permissions: "Permissions",
};

const MAC_NAV_ORDER: Tab[] = ["settings", "history", "dictionary", "permissions"];

export default function App() {
  const [showOnboarding, setShowOnboarding] = useState(
    () => localStorage.getItem("whisp_onboarding_done") !== "1",
  );
  const [tab, setTab] = useState<Tab>("settings");
  const [theme, setTheme] = useState<ThemePreference>(() => readStoredTheme());

  useEffect(() => {
    syncNativeWindowTheme(theme);
  }, [theme]);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [savedConfig, setSavedConfig] = useState<AppConfig | null>(null);
  const [openaiKey, setOpenaiKey] = useState("");
  const [openaiKeyMasked, setOpenaiKeyMasked] = useState(true);
  const [groqKey, setGroqKey] = useState("");
  const [groqKeyMasked, setGroqKeyMasked] = useState(true);
  const [geminiKey, setGeminiKey] = useState("");
  const [geminiKeyMasked, setGeminiKeyMasked] = useState(true);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const historyReqIdRef = useRef(0);
  const historySearchRef = useRef("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [accessibility, setAccessibility] = useState<boolean | null>(null);
  const [microphone, setMicrophone] = useState<boolean | null>(null);
  const [inputMonitoring, setInputMonitoring] = useState<boolean | null>(null);
  const [checkingPerms, setCheckingPerms] = useState(false);
  const [historySearch, setHistorySearch] = useState("");
  const [statusToast, setStatusToast] = useState<{
    text: string;
    kind: "success" | "error";
  } | null>(null);
  const [dictEntries, setDictEntries] = useState<DictEntry[]>([]);
  const [dictFrom, setDictFrom] = useState("");
  const [dictTo, setDictTo] = useState("");
  const [dictSearch, setDictSearch] = useState("");
  const [visibleDictCount, setVisibleDictCount] = useState(DICT_PAGE_SIZE);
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
  const [mobileRecording, setMobileRecording] = useState<
    "idle" | "recording" | "processing"
  >("idle");
  const [pasteReady, setPasteReady] = useState<string | null>(null);
  const [installShortcutMsg, setInstallShortcutMsg] = useState<string | null>(
    null,
  );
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
  const [expandedHistoryIds, setExpandedHistoryIds] = useState<Set<string>>(
    () => new Set(),
  );

  const showStatus = (
    text: string,
    kind: "success" | "error" = "success",
    durationMs?: number,
  ) => {
    setStatusToast({ text, kind });
    if (durationMs && durationMs > 0) {
      trackTimeout(() => {
        setStatusToast((cur) => (cur?.text === text ? null : cur));
      }, durationMs);
    }
  };

  async function loadHistoryPage(
    offset: number,
    query: string,
    append: boolean,
  ) {
    const reqId = ++historyReqIdRef.current;
    try {
      const page = await invoke<HistoryPage>("get_history_page", {
        limit: HISTORY_PAGE_SIZE,
        offset,
        query: query.trim() || null,
      });
      if (reqId !== historyReqIdRef.current) return;
      setHistoryTotal(page.total);
      setHistory((prev) =>
        append ? [...prev, ...page.entries] : page.entries,
      );
    } catch {
      // Fallback for older backends without get_history_page
      const items = await invoke<HistoryEntry[]>("get_history", {
        limit: HISTORY_PAGE_SIZE,
      });
      if (reqId !== historyReqIdRef.current) return;
      setHistory(items);
      setHistoryTotal(items.length);
    }
  }

  const toggleHistoryExpand = (id: string) => {
    setExpandedHistoryIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const isIos = platform === "ios";

  // Sliding sidebar indicator state (macOS)
  const navBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [navPill, setNavPill] = useState<{ top: number; height: number }>({
    top: 0,
    height: 32,
  });
  const [navReady, setNavReady] = useState(false);

  const activeNavIdx = MAC_NAV_ORDER.indexOf(tab);
  const hasConfig = config !== null;

  useLayoutEffect(() => {
    if (isIos || !hasConfig) return;
    const el = navBtnRefs.current[activeNavIdx];
    if (!el) return;
    setNavPill({ top: el.offsetTop, height: el.offsetHeight });
  }, [activeNavIdx, isIos, hasConfig]);

  useEffect(() => {
    if (isIos || !hasConfig) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setNavReady(true));
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [isIos, hasConfig]);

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
      void loadHistoryPage(0, historySearchRef.current, false);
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
    historySearchRef.current = historySearch;
    if (tab === "history") {
      void loadHistoryPage(0, historySearch, false);
    }
  }, [tab, historySearch]);

  useEffect(() => {
    if (tab === "dictionary") loadDictionary();
  }, [tab]);

  async function loadDictionary() {
    invoke<DictEntry[]>("get_dictionary").then(setDictEntries);
  }

  async function addEntry() {
    if (!dictFrom.trim()) return;
    try {
      await invoke("add_dictionary_entry", {
        from: dictFrom.trim(),
        to: dictTo.trim(),
      });
      setDictFrom("");
      setDictTo("");
      await loadDictionary();
    } catch (e) {
      showStatus(`Error: ${e}`, "error", 4000);
    }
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
      showStatus("Settings saved", "success", 2200);
    } catch (e) {
      showStatus(`Error: ${e}`, "error", 4500);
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
      showStatus("Enter your API key first", "error", 2200);
      return;
    }
    try {
      await invoke("set_api_key", { keyName, value: trimmed });
      onSaved();
      showStatus("API key saved", "success", 2000);
    } catch (e) {
      showStatus(`Error: ${e}`, "error", 4500);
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
        showStatus(`Download failed: ${e}`, "error", 4000);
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
        showStatus(`Download failed: ${e}`, "error", 4000);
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
    setHistoryTotal(0);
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
    setSaving(true);
    try {
      await invoke("reset_app_data");
      const fresh = await invoke<AppConfig>("get_config");
      setConfig(fresh);
      setSavedConfig(fresh);
      setHistory([]);
      setHistoryTotal(0);
      setOpenaiKey("");
      setGroqKey("");
      setGeminiKey("");
      setDownloadedModels([]);
      setDownloadedParakeetModels([]);
      showStatus("All data cleared", "success", 2500);
    } catch (e) {
      showStatus(`Reset failed: ${e}`, "error", 4500);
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
    setHistoryTotal((t) => Math.max(0, t - 1));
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

  const hasMissingPermissions =
    microphone === false ||
    (!isIos && (accessibility === false || inputMonitoring === false));

  const filteredDictEntries = dictEntries.filter(
    (e) =>
      dictSearch.trim() === "" ||
      e.from.toLowerCase().includes(dictSearch.trim().toLowerCase()) ||
      e.to.toLowerCase().includes(dictSearch.trim().toLowerCase()),
  );

  const micOptions = [
    { value: "", label: "System Default" },
    ...inputDevices.map((d) => ({ value: d, label: d })),
  ];

  const updatePct =
    updateProgress && updateProgress.total > 0
      ? Math.min(1, updateProgress.downloaded / updateProgress.total)
      : updateProgress?.stage === "verifying" ||
          updateProgress?.stage === "installing" ||
          updateProgress?.stage === "restarting"
        ? 1
        : 0.2;

  return (
    <div className={`app${isIos ? " app--ios" : ""}`}>
      <Dialog.Root
        open={pasteReady !== null}
        onOpenChange={(open) => {
          if (!open) setPasteReady(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="paste-ready-backdrop" />
          <Dialog.Viewport className="paste-ready-overlay">
            <Dialog.Popup className="paste-ready-card">
              <div className="paste-ready-check" aria-hidden="true">
                ✓
              </div>
              <Dialog.Title>Copied to clipboard</Dialog.Title>
              <div className="paste-ready-preview" dir="auto">
                {pasteReady}
              </div>
              <Dialog.Description className="paste-ready-hint">
                Open your app, long-press the text field, tap <b>Paste</b>.
              </Dialog.Description>
              <Dialog.Close className="paste-ready-done">Done</Dialog.Close>
            </Dialog.Popup>
          </Dialog.Viewport>
        </Dialog.Portal>
      </Dialog.Root>

      {/* ── Frosted macOS Sidebar ── */}
      {!isIos && (
        <aside className="sidebar" aria-label="Main navigation">
          <div className="sidebar-drag-headroom" data-tauri-drag-region />
          <div className="brand" data-tauri-drag-region>
            <span className="brand-badge">
              <svg
                className="brand-icon"
                width="15"
                height="15"
                viewBox="0 0 22 22"
                xmlns="http://www.w3.org/2000/svg"
                aria-hidden="true"
              >
                <rect
                  x="3.5"
                  y="12.5"
                  width="2.2"
                  height="5.5"
                  rx="1.1"
                  fill="currentColor"
                  opacity="0.55"
                />
                <rect
                  x="7"
                  y="8"
                  width="2.2"
                  height="10"
                  rx="1.1"
                  fill="currentColor"
                  opacity="0.8"
                />
                <rect
                  x="10.5"
                  y="3.5"
                  width="2.2"
                  height="15"
                  rx="1.1"
                  fill="currentColor"
                />
                <rect
                  x="14"
                  y="8"
                  width="2.2"
                  height="10"
                  rx="1.1"
                  fill="currentColor"
                  opacity="0.8"
                />
                <rect
                  x="17.5"
                  y="12.5"
                  width="2.2"
                  height="5.5"
                  rx="1.1"
                  fill="currentColor"
                  opacity="0.55"
                />
              </svg>
            </span>
            <span className="brand-name">Whisp</span>
          </div>

          <nav className={`sidebar-nav${navReady ? " is-ready" : ""}`}>
            <span
              className="sidebar-nav-indicator"
              aria-hidden="true"
              style={{
                height: `${navPill.height}px`,
                transform: `translateY(${navPill.top}px)`,
              }}
            />
            <button
              ref={(n) => {
                navBtnRefs.current[0] = n;
              }}
              type="button"
              className={`nav-item${tab === "settings" ? " active" : ""}`}
              onClick={() => setTab("settings")}
            >
              <IconSettings />
              <span>Settings</span>
            </button>
            <button
              ref={(n) => {
                navBtnRefs.current[1] = n;
              }}
              type="button"
              className={`nav-item${tab === "history" ? " active" : ""}`}
              onClick={() => setTab("history")}
            >
              <IconHistory />
              <span>History</span>
            </button>
            <button
              ref={(n) => {
                navBtnRefs.current[2] = n;
              }}
              type="button"
              className={`nav-item${tab === "dictionary" ? " active" : ""}`}
              onClick={() => setTab("dictionary")}
            >
              <IconDict />
              <span>Dictionary</span>
            </button>
            <button
              ref={(n) => {
                navBtnRefs.current[3] = n;
              }}
              type="button"
              className={`nav-item${tab === "permissions" ? " active" : ""}`}
              onClick={() => setTab("permissions")}
            >
              <IconShield />
              <span>Permissions</span>
              {hasMissingPermissions && (
                <span className="nav-dot" aria-label="Action needed" />
              )}
            </button>
          </nav>

          {(pendingUpdate || appVersion) && (
            <div className="sidebar-footer">
              {pendingUpdate ? (
                <button
                  type="button"
                  className="sidebar-update-pill"
                  onClick={() => {
                    setUpdateBannerDismissed(false);
                    setTab("settings");
                  }}
                  title={`Whisp v${pendingUpdate.latest_version} is available`}
                >
                  <span className="sidebar-update-dot" />
                  <span className="sidebar-update-text">
                    v{pendingUpdate.latest_version} ready
                  </span>
                </button>
              ) : (
                appVersion && (
                  <span className="sidebar-version" title={`v${appVersion}`}>
                    v{appVersion}
                  </span>
                )
              )}
            </div>
          )}
        </aside>
      )}

      {/* ── Main Shell (Translucent Sticky Header + Scroll Pane + Floating Save Pill) ── */}
      <div className="content-shell">
        {!isIos && (
          <header className="content-header" data-tauri-drag-region>
            <h1 className="content-header-title" data-tauri-drag-region>
              {TAB_TITLES[tab]}
            </h1>
            {statusToast && (
              <span
                className={`header-status-pill${statusToast.kind === "error" ? " header-status-pill--error" : ""}`}
                role={statusToast.kind === "error" ? "alert" : "status"}
                title={statusToast.text}
              >
                {statusToast.kind === "success" && <IconCheck size={11} />}
                <span className="header-status-text">{statusToast.text}</span>
              </span>
            )}
          </header>
        )}

        <main className="content">
          <div className="content-inner">
            {isIos && (
              <div className="page-header">
                <h1 className="page-title">{TAB_TITLES[tab]}</h1>
                {statusToast && (
                  <span
                    className={`header-status-pill${statusToast.kind === "error" ? " header-status-pill--error" : ""}`}
                    role={statusToast.kind === "error" ? "alert" : "status"}
                    title={statusToast.text}
                  >
                    {statusToast.kind === "success" && <IconCheck size={11} />}
                    <span className="header-status-text">
                      {statusToast.text}
                    </span>
                  </span>
                )}
              </div>
            )}

            {tab === "settings" &&
              !isIos &&
              pendingUpdate &&
              !updateBannerDismissed && (
              <section className="update-banner">
                <div className="update-banner-top">
                  <div className="update-banner-heading">
                    <span className="update-pill">Update</span>
                    <strong className="update-banner-title">
                      Whisp v{pendingUpdate.latest_version}
                    </strong>
                    <span className="update-banner-from">
                      from v{pendingUpdate.current_version}
                    </span>
                  </div>
                  {!installingUpdate && (
                    <button
                      type="button"
                      className="icon-btn"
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
                    ? "Downloads the release, verifies the SHA-256 checksum, and restarts Whisp automatically."
                    : "Auto-install isn't available from this location (dev build or read-only volume) — download from GitHub."}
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
                        style={{ transform: `scaleX(${updatePct})` }}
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
                        type="button"
                        className="btn-primary"
                        onClick={installUpdate}
                      >
                        Update &amp; Restart
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() =>
                          openReleasePage(pendingUpdate.release_url)
                        }
                      >
                        Download v{pendingUpdate.latest_version} ↗
                      </button>
                    )}
                    {pendingUpdate.release_notes && (
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setShowReleaseNotes((v) => !v)}
                      >
                        {showReleaseNotes ? "Hide Notes" : "Release Notes"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => openReleasePage(pendingUpdate.release_url)}
                    >
                      Release Page ↗
                    </button>
                    <span className="update-actions-spacer" />
                    <button
                      type="button"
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
                      type="button"
                      className="link-btn"
                      onClick={() => openReleasePage(pendingUpdate.release_url)}
                    >
                      Download manually ↗
                    </button>
                  </div>
                )}
              </section>
            )}

            {/* ── Settings tab ── */}
            {tab === "settings" && (
              <>
                {/* Transcription section */}
                <section className="section-group">
                  <h2 className="section-label">Transcription</h2>
                  <div className="settings-card">
                    <div className="settings-row">
                      <div className="row-label">
                        <span className="row-title">Provider</span>
                        <span className="row-desc">
                          {PROVIDER_META[config.provider].desc}
                        </span>
                      </div>
                      <div className="row-control">
                        <NativeSelect
                          ariaLabel="Transcription Provider"
                          value={config.provider}
                          options={PROVIDER_OPTIONS}
                          onChange={(provider) =>
                            setConfig({ ...config, provider })
                          }
                        />
                      </div>
                    </div>

                    {/* OpenAI fields */}
                    {config.provider === "open_a_i" && (
                      <>
                        <div className="settings-row">
                          <div className="row-label">
                            <span className="row-title">API Key</span>
                            <span className="row-desc">
                              Stored securely in macOS Keychain
                            </span>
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
                            <span className="row-desc">
                              Stored securely in macOS Keychain
                            </span>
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
                            <span className="row-desc">
                              Stored securely in macOS Keychain
                            </span>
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
                          <span className="row-desc">
                            Leave empty to auto-detect
                          </span>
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
                        Non-European languages (Farsi, Arabic, Chinese,
                        Japanese…) are not supported — use Whisper or Groq for
                        those.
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
                        const isActive =
                          !!config.local_whisper_model_path?.includes(
                            m.filename,
                          );
                        const isDownloading = downloadingModel === m.name;
                        const progress = isDownloading
                          ? downloadProgress
                          : null;
                        const pct =
                          progress && progress.total > 0
                            ? Math.round(
                                (progress.downloaded / progress.total) * 100,
                              )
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
                                  onClick={() => selectDownloadedModel(m)}
                                >
                                  Use
                                </button>
                              )}
                              {!isDownloaded && !isDownloading && (
                                <button
                                  type="button"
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
                                      style={{
                                        transform: `scaleX(${pct / 100})`,
                                      }}
                                    />
                                  </div>
                                  <span className="progress-pct">{pct}%</span>
                                  <button
                                    type="button"
                                    className="icon-btn"
                                    onClick={() =>
                                      invoke("abort_model_download")
                                    }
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
                      <div className="settings-row model-custom-row">
                        <span className="model-custom-label">Custom model</span>
                        <div className="row-control model-custom-controls">
                          <input
                            className="model-path-input"
                            type="text"
                            value={
                              config.local_whisper_model_path
                                ? truncateMiddle(
                                    config.local_whisper_model_path,
                                    48,
                                  )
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
                    </div>
                  </section>
                )}

                {/* Parakeet model catalog */}
                {config.provider === "parakeet" && (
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
                        const isDownloaded = downloadedParakeetModels.includes(
                          m.name,
                        );
                        const isActive =
                          config.parakeet_model_path === m.filename;
                        const isDownloading = downloadingModel === m.name;
                        const progress = isDownloading
                          ? downloadProgress
                          : null;
                        const pct =
                          progress && progress.total > 0
                            ? Math.round(
                                (progress.downloaded / progress.total) * 100,
                              )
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
                                  onClick={() =>
                                    selectDownloadedParakeetModel(m)
                                  }
                                >
                                  Use
                                </button>
                              )}
                              {!isDownloaded && !isDownloading && (
                                <button
                                  type="button"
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
                                      style={{
                                        transform: `scaleX(${pct / 100})`,
                                      }}
                                    />
                                  </div>
                                  <span className="progress-pct">{pct}%</span>
                                  <button
                                    type="button"
                                    className="icon-btn"
                                    onClick={() =>
                                      invoke("abort_model_download")
                                    }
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
                              onChange={(hotkey) =>
                                setConfig({ ...config, hotkey })
                              }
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
                          Match macOS or lock to Light or Dark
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
                          onChange={handleThemeChange}
                        />
                      </div>
                    </div>
                    {!isIos && (
                      <div className="settings-row">
                        <div className="row-label">
                          <span className="row-title">Edge Orb HUD</span>
                          <span className="row-desc">
                            Magnetic edge &amp; corner lens with radial voice halo — drag to snap anywhere
                          </span>
                        </div>
                        <div className="row-control">
                          <NativeSwitch
                            ariaLabel="Floating Island"
                            checked={config.show_hud}
                            onChange={(show_hud) =>
                              setConfig({ ...config, show_hud })
                            }
                          />
                        </div>
                      </div>
                    )}
                    <div className="settings-row">
                      <div className="row-label">
                        <span className="row-title">Completion Sound</span>
                        <span className="row-desc">
                          Subtle chime after transcription
                        </span>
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
                            Adds a Shortcut that records, transcribes, and
                            copies the result to your clipboard. Bind it in iOS
                            Settings → Action Button → Shortcut.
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
                                onClick={installUpdate}
                                disabled={installingUpdate}
                                title={`Update to v${pendingUpdate.latest_version}`}
                              >
                                {installingUpdate ? "Updating…" : "Update"}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn-secondary"
                              onClick={runUpdateCheck}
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
                              Local audio &amp; hotkey trace kept 30 days —
                              nothing is uploaded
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
                                <span className="status">
                                  {desktopLogStatus}
                                </span>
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
                              Stored locally — nothing is uploaded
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
                            <textarea
                              className="log-textarea"
                              readOnly
                              value={iosLog}
                            />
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
                          Removes downloaded models, history, settings, and
                          Keychain keys
                        </span>
                      </div>
                      <div className="row-control">
                        <HoldToResetButton
                          onConfirm={() => void resetAppData()}
                          disabled={saving}
                        />
                      </div>
                    </div>
                  </div>
                </section>
              </>
            )}

            {/* ── History tab ── */}
            {tab === "history" && (
              <section className="section-group">
                <div className="history-header">
                  <input
                    className="search-input"
                    type="search"
                    placeholder="Search transcriptions or apps…"
                    value={historySearch}
                    onChange={(e) => setHistorySearch(e.target.value)}
                  />
                  {(history.length > 0 || historyTotal > 0) && (
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={clearHistory}
                    >
                      Clear All
                    </button>
                  )}
                </div>
                {history.length === 0 ? (
                  <div className="settings-card empty-state">
                    {historySearch.trim() !== "" ? (
                      <>
                        <div className="empty-state-title">
                          No matching transcriptions
                        </div>
                        <div className="empty-state-desc">
                          No transcriptions match &ldquo;
                          {historySearch.trim()}&rdquo;.
                        </div>
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => setHistorySearch("")}
                        >
                          Clear Search
                        </button>
                      </>
                    ) : (
                      <>
                        <div className="empty-state-title">
                          No transcriptions yet
                        </div>
                        <div className="empty-state-desc">
                          {isIos
                            ? "Tap record and speak — your transcriptions will appear here."
                            : "Hold your hotkey and speak — your transcriptions will appear here."}
                        </div>
                      </>
                    )}
                  </div>
                ) : (
                  <div className="settings-card">
                    {history.map((entry) => {
                      const hasText = entry.text.trim().length > 0;
                      const isLong =
                        entry.text.length > 240 ||
                        entry.text.split("\n").length > 4;
                      const isExpanded = expandedHistoryIds.has(entry.id);
                      return (
                        <div key={entry.id} className="history-entry">
                          <div
                            dir="auto"
                            className={`entry-text${!hasText ? " entry-text--empty" : ""}${isLong && !isExpanded ? " entry-text--clamped" : ""}`}
                          >
                            {hasText ? entry.text : "(Empty transcription)"}
                          </div>
                          {isLong && (
                            <button
                              type="button"
                              className="entry-expand-btn"
                              onClick={() => toggleHistoryExpand(entry.id)}
                              aria-expanded={isExpanded}
                            >
                              {isExpanded ? "Show less" : "Show more"}
                            </button>
                          )}
                          <div className="entry-meta">
                            <span className="entry-meta-item">
                              {formatHistoryTimestamp(entry.created_at)}
                            </span>
                            <span className="entry-meta-item">
                              {formatWordCount(entry.word_count)}
                            </span>
                            {entry.source_app && (
                              <span
                                className="app-pill"
                                title={entry.source_app}
                              >
                                {entry.source_app}
                              </span>
                            )}
                            <div className="entry-meta-actions">
                              <button
                                type="button"
                                className="btn-ghost"
                                disabled={!hasText}
                                onClick={() => copyEntry(entry.id, entry.text)}
                              >
                                {copiedId === entry.id ? "Copied ✓" : "Copy"}
                              </button>
                              <button
                                type="button"
                                className="icon-btn"
                                onClick={() => deleteEntry(entry.id)}
                                aria-label="Delete entry"
                              >
                                <IconClose />
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })}
                    {historyTotal > history.length && (
                      <div className="history-load-more">
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() =>
                            void loadHistoryPage(
                              history.length,
                              historySearch,
                              true,
                            )
                          }
                        >
                          Show{" "}
                          {formatNumber(
                            Math.min(
                              HISTORY_PAGE_SIZE,
                              historyTotal - history.length,
                            ),
                          )}{" "}
                          more ({formatNumber(historyTotal - history.length)}{" "}
                          remaining)
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* ── Dictionary tab ── */}
            {tab === "dictionary" && (
              <section className="section-group">
                <div className="dict-add-row">
                  <input
                    className="row-input"
                    type="text"
                    maxLength={120}
                    placeholder="Spoken phrase (e.g. whisp rs)"
                    value={dictFrom}
                    onChange={(e) => setDictFrom(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && addEntry()}
                  />
                  <input
                    className="row-input"
                    type="text"
                    maxLength={120}
                    placeholder="Replacement (empty deletes word)"
                    value={dictTo}
                    onChange={(e) => setDictTo(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && addEntry()}
                  />
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={addEntry}
                  >
                    Add
                  </button>
                </div>
                {dictEntries.length > DICT_PAGE_SIZE && (
                  <div className="history-header">
                    <input
                      className="search-input"
                      type="search"
                      placeholder="Filter substitutions…"
                      value={dictSearch}
                      onChange={(e) => {
                        setDictSearch(e.target.value);
                        setVisibleDictCount(DICT_PAGE_SIZE);
                      }}
                    />
                  </div>
                )}
                {dictEntries.length === 0 ? (
                  <div className="settings-card empty-state">
                    <div className="empty-state-title">
                      No substitutions yet
                    </div>
                    <div className="empty-state-desc">
                      Add word substitutions applied after every transcription.
                      Matches whole words.
                    </div>
                  </div>
                ) : filteredDictEntries.length === 0 ? (
                  <div className="settings-card empty-state">
                    <div className="empty-state-title">
                      No matching substitutions
                    </div>
                    <div className="empty-state-desc">
                      No entries match &ldquo;{dictSearch.trim()}&rdquo;.
                    </div>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => setDictSearch("")}
                    >
                      Clear Filter
                    </button>
                  </div>
                ) : (
                  <div className="settings-card">
                    {filteredDictEntries
                      .slice(0, visibleDictCount)
                      .map((entry) => (
                        <div key={entry.from} className="settings-row dict-entry">
                          <div className="dict-pair">
                            <span className="dict-from" dir="auto">
                              {entry.from}
                            </span>
                            <span className="dict-arrow" aria-hidden="true">
                              →
                            </span>
                            {entry.to ? (
                              <span className="dict-to" dir="auto">
                                {entry.to}
                              </span>
                            ) : (
                              <span className="dict-deleted">(deleted)</span>
                            )}
                          </div>
                          <button
                            type="button"
                            className="icon-btn"
                            onClick={() => removeEntry(entry.from)}
                            aria-label={`Remove ${entry.from}`}
                          >
                            <IconClose />
                          </button>
                        </div>
                      ))}
                    {filteredDictEntries.length > visibleDictCount && (
                      <div className="history-load-more">
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() =>
                            setVisibleDictCount((c) => c + DICT_PAGE_SIZE)
                          }
                        >
                          Show{" "}
                          {formatNumber(
                            Math.min(
                              DICT_PAGE_SIZE,
                              filteredDictEntries.length - visibleDictCount,
                            ),
                          )}{" "}
                          more (
                          {formatNumber(
                            filteredDictEntries.length - visibleDictCount,
                          )}{" "}
                          remaining)
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* ── Permissions tab ── */}
            {tab === "permissions" && (
              <>
                <p className="page-subtitle">
                  {isIos
                    ? "Whisp needs microphone access to record audio."
                    : "Whisp needs system access to record audio, detect global hotkeys, and inject transcribed text."}
                </p>

                <section className="section-group">
                  <h2 className="section-label">System Access</h2>
                  <div className="settings-card">
                    {/* Microphone */}
                    <div className="settings-row settings-row--perm">
                      <div className="perm-top">
                        <div className="row-label">
                          <span className="row-title">Microphone Access</span>
                          <span className="row-desc">
                            Captures speech from your selected input device for
                            transcription.
                          </span>
                        </div>
                        <PermissionBadge
                          granted={microphone}
                          checking={checkingPerms}
                        />
                      </div>
                      <div className="permission-actions">
                        <button
                          type="button"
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
                          type="button"
                          className="btn-ghost"
                          onClick={() => invoke("open_microphone_settings")}
                        >
                          Open Settings ↗
                        </button>
                        <button
                          type="button"
                          className="btn-ghost"
                          onClick={refreshPermissions}
                          disabled={checkingPerms}
                        >
                          {checkingPerms ? "Checking…" : "Refresh"}
                        </button>
                      </div>
                    </div>

                    {/* Accessibility — macOS only */}
                    {!isIos && (
                      <div className="settings-row settings-row--perm">
                        <div className="perm-top">
                          <div className="row-label">
                            <span className="row-title">
                              Accessibility Access
                            </span>
                            <span className="row-desc">
                              Detects global hotkeys (CGEventTap) and injects
                              transcribed text into the focused app.
                            </span>
                          </div>
                          <PermissionBadge
                            granted={accessibility}
                            checking={checkingPerms}
                          />
                        </div>
                        <div className="permission-actions">
                          <button
                            type="button"
                            className="btn-secondary"
                            onClick={() =>
                              invoke("open_accessibility_settings")
                            }
                          >
                            Open Settings ↗
                          </button>
                          <button
                            type="button"
                            className="btn-ghost"
                            onClick={refreshPermissions}
                            disabled={checkingPerms}
                          >
                            {checkingPerms ? "Checking…" : "Refresh"}
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Input Monitoring — macOS only */}
                    {!isIos && (
                      <div className="settings-row settings-row--perm">
                        <div className="perm-top">
                          <div className="row-label">
                            <span className="row-title">Input Monitoring</span>
                            <span className="row-desc">
                              Keeps macOS from silently disabling the global
                              hotkey listener.
                            </span>
                          </div>
                          <PermissionBadge
                            granted={inputMonitoring}
                            checking={checkingPerms}
                          />
                        </div>
                        <div className="permission-actions">
                          <button
                            type="button"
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
                            type="button"
                            className="btn-ghost"
                            onClick={() =>
                              invoke("open_input_monitoring_settings")
                            }
                          >
                            Open Settings ↗
                          </button>
                          <button
                            type="button"
                            className="btn-ghost"
                            onClick={refreshPermissions}
                            disabled={checkingPerms}
                          >
                            {checkingPerms ? "Checking…" : "Refresh"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </section>
              </>
            )}

            {isIos && <div className="ios-scroll-spacer" />}
          </div>
        </main>

        {/* ── Floating Translucent Save Pill ── */}
        {tab === "settings" && hasUnsavedChanges && (
          <div className="save-pill" role="status">
            <span className="save-pill-label">
              <span className="sidebar-update-dot" />
              Unsaved changes
            </span>
            <div className="save-pill-actions">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => savedConfig && setConfig(savedConfig)}
                disabled={saving}
              >
                Discard
              </button>
              <button
                type="button"
                className="btn-primary"
                onClick={saveConfig}
                disabled={saving}
              >
                {saving ? "Saving…" : "Save Changes"}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ── iOS bottom bar ── */}
      {isIos && (
        <div className="ios-bottom-bar">
          <div className="ios-record-section">
            <button
              type="button"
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
                <svg
                  viewBox="0 0 24 24"
                  fill="currentColor"
                  width="28"
                  height="28"
                >
                  <path d="M12 1a4 4 0 0 1 4 4v6a4 4 0 0 1-8 0V5a4 4 0 0 1 4-4zm-1 16.93A8.001 8.001 0 0 1 4 10H2a10 10 0 0 0 9 9.95V22h2v-2.05A10 10 0 0 0 22 10h-2a8 8 0 0 1-7 7.93z" />
                </svg>
              )}
            </button>
            <span className="ios-record-label">
              {mobileRecording === "processing"
                ? "Transcribing…"
                : mobileRecording === "recording"
                  ? "Tap to stop"
                  : "Tap to record"}
            </span>
          </div>
          <div className="ios-tab-strip">
            <button
              type="button"
              className={`ios-tab-btn${tab === "settings" ? " active" : ""}`}
              onClick={() => setTab("settings")}
            >
              <IconSettings />
              <span>Settings</span>
            </button>
            <button
              type="button"
              className={`ios-tab-btn${tab === "history" ? " active" : ""}`}
              onClick={() => setTab("history")}
            >
              <IconHistory />
              <span>History</span>
            </button>
            <button
              type="button"
              className={`ios-tab-btn${tab === "dictionary" ? " active" : ""}`}
              onClick={() => setTab("dictionary")}
            >
              <IconDict />
              <span>Dictionary</span>
            </button>
            <button
              type="button"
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
