import { useState } from "react";
import { PAGE_COVER_PRESETS, resolveCoverPreset } from "./page-covers";

interface PageCoverBarProps {
  coverId: string | undefined;
  locked?: boolean;
  onSelectCover: (coverId: string) => void;
  onRemoveCover: () => void;
}

export function PageCoverBar({
  coverId,
  locked = false,
  onSelectCover,
  onRemoveCover,
}: PageCoverBarProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const preset = resolveCoverPreset(coverId);
  if (!preset) return null;

  return (
    <div
      className="page-cover-banner"
      style={{ background: preset.background }}
      data-cover-id={preset.id}
    >
      {!locked && (
        <div className="page-cover-actions">
          <button
            type="button"
            className="page-cover-btn"
            onClick={() => setPickerOpen((open) => !open)}
          >
            カバーを変更
          </button>
          <button
            type="button"
            className="page-cover-btn"
            onClick={() => {
              setPickerOpen(false);
              onRemoveCover();
            }}
          >
            削除
          </button>
        </div>
      )}
      {pickerOpen && !locked && (
        <div className="page-cover-picker" role="listbox" aria-label="カバーを選択">
          {PAGE_COVER_PRESETS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={item.id === preset.id}
              className={
                "page-cover-swatch" + (item.id === preset.id ? " active" : "")
              }
              style={{ background: item.background }}
              title={item.label}
              onClick={() => {
                onSelectCover(item.id);
                setPickerOpen(false);
              }}
            >
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
