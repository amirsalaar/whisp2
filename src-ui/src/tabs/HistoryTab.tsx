import { useState } from "react";
import { IconClose } from "../components/Icons";
import {
  formatHistoryTimestamp,
  formatNumber,
  formatWordCount,
  HISTORY_PAGE_SIZE,
  type HistoryEntry,
} from "../types";

export function HistoryTab({
  isIos,
  history,
  historyTotal,
  historySearch,
  setHistorySearch,
  copiedId,
  onCopyEntry,
  onDeleteEntry,
  onClearHistory,
  onLoadMore,
}: {
  isIos: boolean;
  history: HistoryEntry[];
  historyTotal: number;
  historySearch: string;
  setHistorySearch: (q: string) => void;
  copiedId: string | null;
  onCopyEntry: (id: string, text: string) => void;
  onDeleteEntry: (id: string) => void;
  onClearHistory: () => void;
  onLoadMore: () => void;
}) {
  const [expandedHistoryIds, setExpandedHistoryIds] = useState<Set<string>>(
    () => new Set(),
  );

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

  return (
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
            onClick={onClearHistory}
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
                No transcriptions match &ldquo;{historySearch.trim()}&rdquo;.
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
              <div className="empty-state-title">No transcriptions yet</div>
              <div className="empty-state-desc">
                {isIos
                  ? "Tap record and speak, your transcriptions will appear here."
                  : "Hold your hotkey and speak, your transcriptions will appear here."}
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="settings-card">
          {history.map((entry) => {
            const hasText = entry.text.trim().length > 0;
            const isLong =
              entry.text.length > 240 || entry.text.split("\n").length > 4;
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
                    <span className="app-pill" title={entry.source_app}>
                      {entry.source_app}
                    </span>
                  )}
                  <div className="entry-meta-actions">
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={!hasText}
                      onClick={() => onCopyEntry(entry.id, entry.text)}
                    >
                      {copiedId === entry.id ? "Copied ✓" : "Copy"}
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => onDeleteEntry(entry.id)}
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
                onClick={onLoadMore}
              >
                Show{" "}
                {formatNumber(
                  Math.min(HISTORY_PAGE_SIZE, historyTotal - history.length),
                )}{" "}
                more ({formatNumber(historyTotal - history.length)} remaining)
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
