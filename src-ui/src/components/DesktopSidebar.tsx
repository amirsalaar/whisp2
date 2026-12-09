import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MAC_NAV_ORDER, type Tab, type UpdateInfo } from "../types";
import { IconDict, IconHistory, IconSettings, IconShield } from "./Icons";

export function DesktopSidebar({
  tab,
  setTab,
  hasConfig,
  hasMissingPermissions,
  pendingUpdate,
  appVersion,
  onShowUpdateBanner,
}: {
  tab: Tab;
  setTab: (tab: Tab) => void;
  hasConfig: boolean;
  hasMissingPermissions: boolean;
  pendingUpdate: UpdateInfo | null;
  appVersion: string;
  onShowUpdateBanner: () => void;
}) {
  const navBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [navPill, setNavPill] = useState<{ top: number; height: number }>({
    top: 0,
    height: 32,
  });
  const [navReady, setNavReady] = useState(false);

  const activeNavIdx = MAC_NAV_ORDER.indexOf(tab);

  useLayoutEffect(() => {
    if (!hasConfig) return;
    const el = navBtnRefs.current[activeNavIdx];
    if (!el) return;
    setNavPill({ top: el.offsetTop, height: el.offsetHeight });
  }, [activeNavIdx, hasConfig]);

  useEffect(() => {
    if (!hasConfig) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setNavReady(true));
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [hasConfig]);

  return (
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
              onClick={onShowUpdateBanner}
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
  );
}
