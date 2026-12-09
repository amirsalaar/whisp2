import { invoke } from "@tauri-apps/api/core";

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

export function PermissionsTab({
  isIos,
  microphone,
  accessibility,
  inputMonitoring,
  checkingPerms,
  onRefreshPermissions,
  trackTimeout,
}: {
  isIos: boolean;
  microphone: boolean | null;
  accessibility: boolean | null;
  inputMonitoring: boolean | null;
  checkingPerms: boolean;
  onRefreshPermissions: () => void;
  trackTimeout: (fn: () => void, ms: number) => void;
}) {
  return (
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
              <PermissionBadge granted={microphone} checking={checkingPerms} />
            </div>
            <div className="permission-actions">
              <button
                type="button"
                className="btn-secondary"
                disabled={microphone === true}
                onClick={async () => {
                  await invoke("request_microphone");
                  trackTimeout(() => onRefreshPermissions(), 1000);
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
                onClick={onRefreshPermissions}
                disabled={checkingPerms}
              >
                {checkingPerms ? "Checking…" : "Refresh"}
              </button>
            </div>
          </div>

          {/* Accessibility (macOS only) */}
          {!isIos && (
            <div className="settings-row settings-row--perm">
              <div className="perm-top">
                <div className="row-label">
                  <span className="row-title">Accessibility Access</span>
                  <span className="row-desc">
                    Detects global hotkeys (CGEventTap) and injects transcribed
                    text into the focused app.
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
                  onClick={() => invoke("open_accessibility_settings")}
                >
                  Open Settings ↗
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={onRefreshPermissions}
                  disabled={checkingPerms}
                >
                  {checkingPerms ? "Checking…" : "Refresh"}
                </button>
              </div>
            </div>
          )}

          {/* Input Monitoring (macOS only) */}
          {!isIos && (
            <div className="settings-row settings-row--perm">
              <div className="perm-top">
                <div className="row-label">
                  <span className="row-title">Input Monitoring</span>
                  <span className="row-desc">
                    Keeps macOS from silently disabling the global hotkey
                    listener.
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
                    trackTimeout(() => onRefreshPermissions(), 1000);
                  }}
                >
                  Grant Access
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={() => invoke("open_input_monitoring_settings")}
                >
                  Open Settings ↗
                </button>
                <button
                  type="button"
                  className="btn-ghost"
                  onClick={onRefreshPermissions}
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
  );
}
