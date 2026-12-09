import { getCurrentWindow } from "@tauri-apps/api/window";

export interface AppConfig {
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
   *  handler: set_config preserves the stored value and ignores whatever this
   *  form sends, so it is never clobbered by an unrelated settings change. */
  hud_position: [number, number] | null;
  auto_check_updates: boolean;
}

export interface UpdateInfo {
  current_version: string;
  latest_version: string;
  release_url: string;
  release_notes: string;
  published_at: string | null;
  zip_download_url: string | null;
  sha256_url: string | null;
  can_auto_update: boolean;
}

export interface UpdateProgress {
  stage: "downloading" | "verifying" | "installing" | "restarting";
  downloaded: number;
  total: number;
}

export interface HistoryEntry {
  id: string;
  text: string;
  source_app: string | null;
  provider: string;
  word_count: number;
  char_count: number;
  created_at: string;
}

export interface HistoryPage {
  entries: HistoryEntry[];
  total: number;
}

export interface DictEntry {
  from: string;
  to: string;
}

export interface ModelInfo {
  name: string;
  filename: string;
  size_mb: number;
  description: string;
}

export interface DownloadProgress {
  model_name: string;
  downloaded: number;
  total: number;
}

export type Tab = "settings" | "history" | "dictionary" | "permissions";
export type ThemePreference = "system" | "light" | "dark";
export type MobileRecordingState = "idle" | "recording" | "processing";

export const HISTORY_PAGE_SIZE = 50;
export const DICT_PAGE_SIZE = 50;

// Placeholder shown in an API-key field when a key is already stored, so we
// never render the real secret. It is NOT a valid key: saveKey() refuses to
// persist it, so clicking "Save" without retyping cannot overwrite the real key.
export const MASKED_KEY = "••••••••";

export const PROVIDER_META: Record<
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

export const PROVIDER_OPTIONS: Array<{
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

export const IOS_PROVIDER_OPTIONS = PROVIDER_OPTIONS.filter(
  (opt) => opt.value !== "parakeet",
);

export const HOTKEY_OPTIONS: Array<{
  value: AppConfig["hotkey"];
  label: string;
}> = [
  { value: "right_command", label: "Right ⌘" },
  { value: "left_option", label: "Left ⌥" },
  { value: "right_option", label: "Right ⌥" },
  { value: "left_command", label: "Left ⌘" },
  { value: "right_control", label: "Right ⌃" },
  { value: "fn", label: "Fn / Globe" },
];

export const HISTORY_LIMIT_OPTIONS = [
  { value: "", label: "Unlimited" },
  { value: "100", label: "100 entries" },
  { value: "250", label: "250 entries" },
  { value: "500", label: "500 entries" },
  { value: "1000", label: "1,000 entries" },
];

export const PARAKEET_LANGUAGES = [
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

export const TAB_TITLES: Record<Tab, string> = {
  settings: "Settings",
  history: "History",
  dictionary: "Dictionary",
  permissions: "Permissions",
};

export const MAC_NAV_ORDER: Tab[] = [
  "settings",
  "history",
  "dictionary",
  "permissions",
];

const numberFmt = new Intl.NumberFormat();
const pluralRules = new Intl.PluralRules("en-US");
const dateTimeFmt = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

export function safeNonNegativeInt(n: number): number {
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

export function formatNumber(n: number): string {
  return numberFmt.format(safeNonNegativeInt(n));
}

export function formatWordCount(count: number): string {
  const safe = safeNonNegativeInt(count);
  const noun = pluralRules.select(safe) === "one" ? "word" : "words";
  return `${numberFmt.format(safe)} ${noun}`;
}

export function formatHistoryTimestamp(iso: string): string {
  const date = new Date(iso);
  const ms = date.getTime();
  if (!Number.isFinite(ms) || ms <= 0) {
    return "Unknown date";
  }
  return dateTimeFmt.format(date);
}

export function truncateMiddle(value: string, maxLen = 48): string {
  if (value.length <= maxLen) return value;
  const sep = "…";
  const keep = maxLen - sep.length;
  const head = Math.max(8, Math.floor(keep * 0.38));
  const tail = keep - head;
  return `${value.slice(0, head)}${sep}${value.slice(-tail)}`;
}

export function readStoredTheme(): ThemePreference {
  const stored = localStorage.getItem("whisp_theme");
  return stored === "light" || stored === "dark" ? stored : "system";
}

export function syncNativeWindowTheme(theme: ThemePreference) {
  try {
    void getCurrentWindow()
      .setTheme(theme === "system" ? null : theme)
      .catch(() => {});
  } catch {
    // Non-Tauri browser preview or mobile target: no native desktop window.
  }
}

export function applyTheme(theme: ThemePreference) {
  if (theme === "light" || theme === "dark") {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("whisp_theme", theme);
  } else {
    delete document.documentElement.dataset.theme;
    localStorage.removeItem("whisp_theme");
  }
  syncNativeWindowTheme(theme);
}

export function formatUpdateStage(p: UpdateProgress | null): string {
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
