import { invoke } from "@tauri-apps/api/core";
import type { MobileRecordingState, Tab } from "../types";
import { IconDict, IconHistory, IconSettings, IconShield } from "./Icons";

export function IosBottomBar({
  tab,
  setTab,
  mobileRecording,
  microphone,
}: {
  tab: Tab;
  setTab: (tab: Tab) => void;
  mobileRecording: MobileRecordingState;
  microphone: boolean | null;
}) {
  return (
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
  );
}
