import { useState } from "react";
import { IconClose } from "../components/Icons";
import { DICT_PAGE_SIZE, formatNumber, type DictEntry } from "../types";

export function DictionaryTab({
  dictEntries,
  onAddEntry,
  onRemoveEntry,
}: {
  dictEntries: DictEntry[];
  onAddEntry: (from: string, to: string) => Promise<boolean>;
  onRemoveEntry: (from: string) => void;
}) {
  const [dictFrom, setDictFrom] = useState("");
  const [dictTo, setDictTo] = useState("");
  const [dictSearch, setDictSearch] = useState("");
  const [visibleDictCount, setVisibleDictCount] = useState(DICT_PAGE_SIZE);

  const filteredDictEntries = dictEntries.filter(
    (e) =>
      dictSearch.trim() === "" ||
      e.from.toLowerCase().includes(dictSearch.trim().toLowerCase()) ||
      e.to.toLowerCase().includes(dictSearch.trim().toLowerCase()),
  );

  async function submitAdd() {
    if (!dictFrom.trim()) return;
    const ok = await onAddEntry(dictFrom.trim(), dictTo.trim());
    if (ok) {
      setDictFrom("");
      setDictTo("");
    }
  }

  return (
    <section className="section-group">
      <div className="dict-add-row">
        <input
          className="row-input"
          type="text"
          maxLength={120}
          placeholder="Spoken phrase (e.g. whisp rs)"
          value={dictFrom}
          onChange={(e) => setDictFrom(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void submitAdd()}
        />
        <input
          className="row-input"
          type="text"
          maxLength={120}
          placeholder="Replacement (empty deletes word)"
          value={dictTo}
          onChange={(e) => setDictTo(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void submitAdd()}
        />
        <button type="button" className="btn-primary" onClick={submitAdd}>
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
          <div className="empty-state-title">No substitutions yet</div>
          <div className="empty-state-desc">
            Add word substitutions applied after every transcription. Matches
            whole words.
          </div>
        </div>
      ) : filteredDictEntries.length === 0 ? (
        <div className="settings-card empty-state">
          <div className="empty-state-title">No matching substitutions</div>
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
          {filteredDictEntries.slice(0, visibleDictCount).map((entry) => (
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
                onClick={() => onRemoveEntry(entry.from)}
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
                onClick={() => setVisibleDictCount((c) => c + DICT_PAGE_SIZE)}
              >
                Show{" "}
                {formatNumber(
                  Math.min(
                    DICT_PAGE_SIZE,
                    filteredDictEntries.length - visibleDictCount,
                  ),
                )}{" "}
                more (
                {formatNumber(filteredDictEntries.length - visibleDictCount)}{" "}
                remaining)
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
