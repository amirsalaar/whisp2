import { useState } from "react";
import App from "../App";
import {
  buildDataset,
  type BreakUiDataset,
  type BreakUiMode,
} from "./breakUiFixtures";

const MODES: Array<{ id: BreakUiMode; label: string }> = [
  { id: "demo", label: "Demo" },
  { id: "worst", label: "Worst case" },
  { id: "empty", label: "Empty" },
  { id: "one", label: "One" },
  { id: "huge", label: "1,000 rows" },
];

function readModeFromUrl(): BreakUiMode {
  const raw = new URLSearchParams(window.location.search).get("data");
  if (
    raw === "demo" ||
    raw === "worst" ||
    raw === "empty" ||
    raw === "one" ||
    raw === "huge"
  ) {
    return raw;
  }
  return "demo";
}

function readPlatformFromUrl(): "macos" | "ios" {
  return new URLSearchParams(window.location.search).get("platform") === "ios"
    ? "ios"
    : "macos";
}

function applyUrlEnvParams() {
  const params = new URLSearchParams(window.location.search);
  const onboarding = params.get("onboarding");
  if (onboarding === "1") {
    localStorage.removeItem("whisp_onboarding_done");
  } else {
    localStorage.setItem("whisp_onboarding_done", "1");
  }
  const dir = params.get("dir");
  if (dir === "rtl") {
    document.documentElement.dir = "rtl";
  } else if (dir === "ltr") {
    document.documentElement.dir = "ltr";
  }
  const theme = params.get("theme");
  if (theme === "dark" || theme === "light") {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("whisp_theme", theme);
  }
}

interface TauriCallbackEntry {
  cb: (payload: unknown) => void;
  once: boolean;
}

const callbacks = new Map<number, TauriCallbackEntry>();
const listeners = new Map<string, Set<number>>();
let nextCbId = 1;
let activeDataset: BreakUiDataset = buildDataset("demo");
let activePlatform: "macos" | "ios" = "macos";

function emitMockEvent(eventName: string, payload: unknown) {
  const ids = listeners.get(eventName);
  if (!ids) return;
  for (const id of ids) {
    const entry = callbacks.get(id);
    if (!entry) continue;
    entry.cb({ event: eventName, id, payload });
    if (entry.once) callbacks.delete(id);
  }
}

export function installDevTauriMock(
  mode: BreakUiMode,
  platform: "macos" | "ios",
) {
  activeDataset = buildDataset(mode);
  activePlatform = platform;

  const w = window as unknown as Record<string, unknown>;
  w.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener(event: string, eventId: number) {
      listeners.get(event)?.delete(eventId);
      callbacks.delete(eventId);
    },
  };

  w.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "settings" },
      currentWebview: { label: "settings", windowLabel: "settings" },
    },
    transformCallback(cb: (payload: unknown) => void, once = false) {
      const id = nextCbId++;
      callbacks.set(id, { cb, once });
      return id;
    },
    unregisterCallback(id: number) {
      callbacks.delete(id);
    },
    async invoke(cmd: string, args: Record<string, unknown> = {}) {
      if (cmd === "plugin:event|listen") {
        const ev = String(args.event ?? "");
        const handlerId = Number(args.handler ?? 0);
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)!.add(handlerId);
        return handlerId;
      }
      if (cmd === "plugin:event|unlisten") {
        const ev = String(args.event ?? "");
        const eventId = Number(args.eventId ?? 0);
        listeners.get(ev)?.delete(eventId);
        callbacks.delete(eventId);
        return null;
      }
      if (cmd.startsWith("plugin:window|")) {
        return null;
      }
      if (cmd === "plugin:dialog|open") {
        return activeDataset.config.local_whisper_model_path;
      }

      switch (cmd) {
        case "get_platform":
          return activePlatform;
        case "get_config":
          return structuredClone(activeDataset.config);
        case "set_config": {
          const incoming = args.config as BreakUiDataset["config"];
          if (
            incoming?.language &&
            incoming.language.trim().length > 35
          ) {
            throw new Error("Language code is too long.");
          }
          activeDataset.config = structuredClone(incoming);
          return null;
        }
        case "get_api_key": {
          const name = String(args.keyName ?? "");
          return activeDataset.apiKeys[name] ?? null;
        }
        case "set_api_key": {
          const name = String(args.keyName ?? "");
          activeDataset.apiKeys[name] = "••••••••";
          return null;
        }
        case "list_whisper_models":
          return structuredClone(activeDataset.models);
        case "get_downloaded_models":
          return [...activeDataset.downloadedModels];
        case "list_parakeet_models":
          return structuredClone(activeDataset.parakeetModels);
        case "get_downloaded_parakeet_models":
          return [...activeDataset.downloadedParakeetModels];
        case "download_whisper_model":
        case "download_parakeet_model": {
          const modelName = String(args.modelName ?? "");
          emitMockEvent("model_download_progress", {
            model_name: modelName,
            downloaded: 64,
            total: 100,
          });
          await new Promise((r) => setTimeout(r, 400));
          return `${modelName}.bin`;
        }
        case "abort_model_download":
          return null;
        case "list_audio_input_devices":
          return [...activeDataset.inputDevices];
        case "get_app_version":
          return activeDataset.appVersion;
        case "get_pending_update":
          return structuredClone(activeDataset.pendingUpdate);
        case "check_for_updates":
          return structuredClone(activeDataset.pendingUpdate);
        case "install_update":
          if (activeDataset.updateInstallError) {
            throw activeDataset.updateInstallError;
          }
          emitMockEvent("update_download_progress", {
            stage: "downloading",
            downloaded: 62,
            total: 100,
          });
          return null;
        case "skip_update_version":
          activeDataset.pendingUpdate = null;
          return null;
        case "open_release_url":
        case "open_log_dir":
        case "open_microphone_settings":
        case "open_accessibility_settings":
        case "open_input_monitoring_settings":
        case "request_microphone":
        case "request_input_monitoring":
        case "install_shortcut":
          return null;
        case "check_microphone":
          return activeDataset.permissions.microphone;
        case "check_accessibility":
          return activeDataset.permissions.accessibility;
        case "check_input_monitoring":
          return activeDataset.permissions.inputMonitoring;
        case "get_history": {
          // Matches Rust `store::list(&state.db, limit.unwrap_or(100))`
          const limit =
            typeof args.limit === "number" ? args.limit : 100;
          return structuredClone(activeDataset.history.slice(0, limit));
        }
        case "get_history_page": {
          const limit =
            typeof args.limit === "number" ? Math.max(1, Math.min(500, args.limit)) : 50;
          const offset =
            typeof args.offset === "number" ? Math.max(0, args.offset) : 0;
          const query =
            typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
          const filtered = query
            ? activeDataset.history.filter(
                (e) =>
                  e.text.toLowerCase().includes(query) ||
                  (e.source_app ?? "").toLowerCase().includes(query),
              )
            : activeDataset.history;
          return {
            entries: structuredClone(filtered.slice(offset, offset + limit)),
            total: filtered.length,
          };
        }
        case "delete_history_entry": {
          const id = String(args.id ?? "");
          activeDataset.history = activeDataset.history.filter(
            (e) => e.id !== id,
          );
          return null;
        }
        case "clear_history":
          activeDataset.history = [];
          return null;
        case "get_dictionary":
          return structuredClone(activeDataset.dictionary);
        case "add_dictionary_entry": {
          const from = String(args.from ?? "");
          const to = String(args.to ?? "");
          const existing = activeDataset.dictionary.find(
            (e) => e.from === from,
          );
          if (existing) existing.to = to;
          else activeDataset.dictionary.push({ from, to });
          return null;
        }
        case "remove_dictionary_entry": {
          const from = String(args.from ?? "");
          activeDataset.dictionary = activeDataset.dictionary.filter(
            (e) => e.from !== from,
          );
          return null;
        }
        case "read_recent_logs":
          return activeDataset.desktopLog;
        case "read_ios_log":
          return activeDataset.iosLog;
        case "clear_ios_log":
          activeDataset.iosLog = "";
          return null;
        case "reset_app_data":
          activeDataset = buildDataset("empty");
          return null;
        case "start_recording_mobile":
          emitMockEvent("recording_state_changed", "recording");
          return null;
        case "stop_recording_mobile":
          emitMockEvent("recording_state_changed", "idle");
          emitMockEvent(
            "transcription_result",
            activeDataset.history[0]?.text ?? "Copied text",
          );
          return null;
        default:
          return null;
      }
    },
  };
}

export function shouldUseDevHarness(): boolean {
  const hasRealTauri =
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window &&
    !new URLSearchParams(window.location.search).has("data");
  return !hasRealTauri;
}

export function DevDataHarness() {
  const [mode, setMode] = useState<BreakUiMode>(() => {
    applyUrlEnvParams();
    const initial = readModeFromUrl();
    installDevTauriMock(initial, readPlatformFromUrl());
    return initial;
  });

  const selectMode = (next: BreakUiMode) => {
    const url = new URL(window.location.href);
    url.searchParams.set("data", next);
    window.history.replaceState(null, "", url.toString());
    installDevTauriMock(next, readPlatformFromUrl());
    setMode(next);
  };

  const platform = readPlatformFromUrl();

  return (
    <>
      <App key={mode} />
      <div
        role="group"
        aria-label="Dev data fixture switcher"
        style={{
          position: "fixed",
          ...(platform === "ios" ? { top: 6 } : { bottom: 10 }),
          left: "50%",
          transform: "translateX(-50%)",
          zIndex: 9999,
          display: "inline-flex",
          alignItems: "center",
          gap: 2,
          padding: 3,
          borderRadius: 999,
          maxWidth: "calc(100vw - 12px)",
          overflowX: "auto",
          background: "rgba(229, 231, 235, 0.94)",
          border: "1px solid rgba(17, 24, 39, 0.14)",
          boxShadow: "0 4px 16px rgba(0, 0, 0, 0.18)",
          fontFamily:
            "-apple-system, BlinkMacSystemFont, system-ui, sans-serif",
          fontSize: 11,
          lineHeight: 1,
        }}
      >
        {MODES.map((m) => {
          const active = mode === m.id;
          return (
            <button
              key={m.id}
              type="button"
              aria-pressed={active}
              onClick={() => selectMode(m.id)}
              style={{
                border: "none",
                borderRadius: 999,
                padding: "5px 10px",
                background: active ? "#ffffff" : "transparent",
                color: active ? "#111827" : "#4b5563",
                fontFamily: "inherit",
                fontSize: 11,
                fontWeight: active ? 600 : 500,
                boxShadow: active
                  ? "0 1px 2px rgba(0, 0, 0, 0.12)"
                  : "none",
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              {m.label}
            </button>
          );
        })}
      </div>
    </>
  );
}
