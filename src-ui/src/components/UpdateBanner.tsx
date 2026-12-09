import { useState } from "react";
import {
  formatUpdateStage,
  type UpdateInfo,
  type UpdateProgress,
} from "../types";
import { IconClose } from "./Icons";

export function UpdateBanner({
  pendingUpdate,
  installingUpdate,
  updateProgress,
  updateError,
  onDismiss,
  onInstall,
  onSkip,
  onOpenReleasePage,
}: {
  pendingUpdate: UpdateInfo;
  installingUpdate: boolean;
  updateProgress: UpdateProgress | null;
  updateError: string | null;
  onDismiss: () => void;
  onInstall: () => void;
  onSkip: (version: string) => void;
  onOpenReleasePage: (url: string) => void;
}) {
  const [showReleaseNotes, setShowReleaseNotes] = useState(false);

  const updatePct =
    updateProgress && updateProgress.total > 0
      ? Math.min(1, updateProgress.downloaded / updateProgress.total)
      : updateProgress?.stage === "verifying" ||
          updateProgress?.stage === "installing" ||
          updateProgress?.stage === "restarting"
        ? 1
        : 0.2;

  return (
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
            onClick={onDismiss}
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
          : "Auto-install isn't available from this location (dev build or read-only volume), download from GitHub."}
      </p>
      {pendingUpdate.release_notes && showReleaseNotes && (
        <pre className="update-notes-box">{pendingUpdate.release_notes}</pre>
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
            <button type="button" className="btn-primary" onClick={onInstall}>
              Update &amp; Restart
            </button>
          ) : (
            <button
              type="button"
              className="btn-primary"
              onClick={() => onOpenReleasePage(pendingUpdate.release_url)}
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
            onClick={() => onOpenReleasePage(pendingUpdate.release_url)}
          >
            Release Page ↗
          </button>
          <span className="update-actions-spacer" />
          <button
            type="button"
            className="btn-ghost"
            onClick={() => onSkip(pendingUpdate.latest_version)}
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
            onClick={() => onOpenReleasePage(pendingUpdate.release_url)}
          >
            Download manually ↗
          </button>
        </div>
      )}
    </section>
  );
}
