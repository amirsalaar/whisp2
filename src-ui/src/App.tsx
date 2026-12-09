import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./App.css";
import Onboarding from "./Onboarding";
import { DesktopSidebar } from "./components/DesktopSidebar";
import { IosBottomBar } from "./components/IosBottomBar";
import { IconCheck } from "./components/NativeControls";
import { PasteReadyDialog } from "./components/PasteReadyDialog";
import { UpdateBanner } from "./components/UpdateBanner";
import { DictionaryTab } from "./tabs/DictionaryTab";
import { HistoryTab } from "./tabs/HistoryTab";
import { PermissionsTab } from "./tabs/PermissionsTab";
import { SettingsTab } from "./tabs/SettingsTab";
import {
  applyTheme,
  HISTORY_PAGE_SIZE,
  MASKED_KEY,
  readStoredTheme,
  syncNativeWindowTheme,
  TAB_TITLES,
  type AppConfig,
  type DictEntry,
  type DownloadProgress,
  type HistoryEntry,
  type HistoryPage,
  type MobileRecordingState,
  type ModelInfo,
  type Tab,
  type ThemePreference,
  type UpdateInfo,
  type UpdateProgress,
} from "./types";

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
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [downloadedModels, setDownloadedModels] = useState<string[]>([]);
  const [parakeetModels, setParakeetModels] = useState<ModelInfo[]>([]);
  const [downloadedParakeetModels, setDownloadedParakeetModels] = useState<
    string[]
  >([]);
  const [downloadingModel, setDownloadingModel] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] =
    useState<DownloadProgress | null>(null);
  const [inputDevices, setInputDevices] = useState<string[]>([]);
  const [platform, setPlatform] = useState<string | null>(null);
  const [mobileRecording, setMobileRecording] =
    useState<MobileRecordingState>("idle");
  const [pasteReady, setPasteReady] = useState<string | null>(null);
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
      const items = await invoke<HistoryEntry[]>("get_history", {
        limit: HISTORY_PAGE_SIZE,
      });
      if (reqId !== historyReqIdRef.current) return;
      setHistory(items);
      setHistoryTotal(items.length);
    }
  }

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

      if (p !== "ios") {
        invoke<ModelInfo[]>("list_parakeet_models").then(setParakeetModels);
        invoke<string[]>("get_downloaded_parakeet_models").then(
          setDownloadedParakeetModels,
        );
        invoke<UpdateInfo | null>("get_pending_update").then((u) => {
          if (u) setPendingUpdate(u);
        });
      }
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
    invoke<string[]>("list_audio_input_devices").then(setInputDevices);
    invoke<string>("get_app_version").then(setAppVersion);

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
      if (text) {
        void navigator.clipboard?.writeText(text).catch(() => {});
      }
      setPasteReady(text);
      void loadHistoryPage(0, historySearchRef.current, false);
      trackTimeout(() => {
        setPasteReady((cur) => (cur === text ? null : cur));
      }, 8000);
    }).then((fn) => unlisteners.push(fn));

    listen<string>("recording_state_changed", (e) => {
      setMobileRecording(e.payload as MobileRecordingState);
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
    if (tab === "dictionary") void loadDictionary();
  }, [tab]);

  async function loadDictionary() {
    invoke<DictEntry[]>("get_dictionary").then(setDictEntries);
  }

  async function addDictionaryEntry(
    from: string,
    to: string,
  ): Promise<boolean> {
    try {
      await invoke("add_dictionary_entry", { from, to });
      await loadDictionary();
      return true;
    } catch (e) {
      showStatus(`Error: ${e}`, "error", 4000);
      return false;
    }
  }

  async function removeDictionaryEntry(from: string) {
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
    } catch (e) {
      setUpdateError(String(e));
    }
  }

  function openReleasePage(url: string) {
    void invoke("open_release_url", { url });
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
        isIos={platform === null ? undefined : isIos}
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

  // iOS has no Parakeet backend, so a config synced from macOS must not leave
  // the Settings picker on a provider that cannot run here.
  const effectiveConfig: AppConfig =
    isIos && config.provider === "parakeet"
      ? { ...config, provider: "local_whisper" }
      : config;

  const hasUnsavedChanges =
    savedConfig !== null &&
    JSON.stringify(effectiveConfig) !== JSON.stringify(savedConfig);

  const hasMissingPermissions =
    microphone === false ||
    (!isIos && (accessibility === false || inputMonitoring === false));

  return (
    <div className={`app${isIos ? " app--ios" : ""}`}>
      <PasteReadyDialog
        text={pasteReady}
        onDismiss={() => setPasteReady(null)}
      />

      {!isIos && (
        <DesktopSidebar
          tab={tab}
          setTab={setTab}
          hasConfig={config !== null}
          hasMissingPermissions={hasMissingPermissions}
          pendingUpdate={pendingUpdate}
          appVersion={appVersion}
          onShowUpdateBanner={() => {
            setUpdateBannerDismissed(false);
            setTab("settings");
          }}
        />
      )}

      {/* Main Shell (Translucent Sticky Header + Scroll Pane + Floating Save Pill) */}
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
                <UpdateBanner
                  pendingUpdate={pendingUpdate}
                  installingUpdate={installingUpdate}
                  updateProgress={updateProgress}
                  updateError={updateError}
                  onDismiss={() => setUpdateBannerDismissed(true)}
                  onInstall={installUpdate}
                  onSkip={skipUpdate}
                  onOpenReleasePage={openReleasePage}
                />
              )}

            {tab === "settings" && (
              <SettingsTab
                isIos={isIos}
                config={effectiveConfig}
                setConfig={setConfig}
                theme={theme}
                onThemeChange={handleThemeChange}
                openaiKey={openaiKey}
                setOpenaiKey={setOpenaiKey}
                openaiKeyMasked={openaiKeyMasked}
                setOpenaiKeyMasked={setOpenaiKeyMasked}
                groqKey={groqKey}
                setGroqKey={setGroqKey}
                groqKeyMasked={groqKeyMasked}
                setGroqKeyMasked={setGroqKeyMasked}
                geminiKey={geminiKey}
                setGeminiKey={setGeminiKey}
                geminiKeyMasked={geminiKeyMasked}
                setGeminiKeyMasked={setGeminiKeyMasked}
                onSaveKey={saveKey}
                models={models}
                downloadedModels={downloadedModels}
                parakeetModels={parakeetModels}
                downloadedParakeetModels={downloadedParakeetModels}
                downloadingModel={downloadingModel}
                downloadProgress={downloadProgress}
                onDownloadModel={downloadModel}
                onSelectDownloadedModel={selectDownloadedModel}
                onDownloadParakeetModel={downloadParakeetModel}
                onSelectDownloadedParakeetModel={selectDownloadedParakeetModel}
                inputDevices={inputDevices}
                appVersion={appVersion}
                pendingUpdate={pendingUpdate}
                checkingUpdate={checkingUpdate}
                installingUpdate={installingUpdate}
                updateCheckMsg={updateCheckMsg}
                onRunUpdateCheck={runUpdateCheck}
                onInstallUpdate={installUpdate}
                saving={saving}
                onResetAppData={() => void resetAppData()}
                trackTimeout={trackTimeout}
              />
            )}

            {tab === "history" && (
              <HistoryTab
                isIos={isIos}
                history={history}
                historyTotal={historyTotal}
                historySearch={historySearch}
                setHistorySearch={setHistorySearch}
                copiedId={copiedId}
                onCopyEntry={copyEntry}
                onDeleteEntry={deleteEntry}
                onClearHistory={clearHistory}
                onLoadMore={() =>
                  void loadHistoryPage(history.length, historySearch, true)
                }
              />
            )}

            {tab === "dictionary" && (
              <DictionaryTab
                dictEntries={dictEntries}
                onAddEntry={addDictionaryEntry}
                onRemoveEntry={removeDictionaryEntry}
              />
            )}

            {tab === "permissions" && (
              <PermissionsTab
                isIos={isIos}
                microphone={microphone}
                accessibility={accessibility}
                inputMonitoring={inputMonitoring}
                checkingPerms={checkingPerms}
                onRefreshPermissions={refreshPermissions}
                trackTimeout={trackTimeout}
              />
            )}

            {isIos && <div className="ios-scroll-spacer" />}
          </div>
        </main>

        {/* Floating Translucent Save Pill */}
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

      {isIos && (
        <IosBottomBar
          tab={tab}
          setTab={setTab}
          mobileRecording={mobileRecording}
          microphone={microphone}
        />
      )}
    </div>
  );
}
