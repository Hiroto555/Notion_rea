import type { ReadingPreferences } from "./reading-preferences";

interface ReadingPrefsMenuProps {
  prefs: ReadingPreferences;
  onChange: (patch: Partial<ReadingPreferences>) => void;
  onCloseMenu?: () => void;
}

const FONT_CHOICES = [
  ["sans", "サンセリフ"],
  ["serif", "セリフ"],
  ["mono", "等幅"],
] as const;

export function ReadingPrefsMenu({
  prefs,
  onChange,
  onCloseMenu,
}: ReadingPrefsMenuProps) {
  return (
    <div className="reading-prefs-group" role="group" aria-label="書体と表示設定">
      <div className="reading-font-picker" role="radiogroup" aria-label="書体">
        {FONT_CHOICES.map(([fontId, label]) => (
          <button
            key={fontId}
            type="button"
            role="radio"
            aria-checked={prefs.font === fontId}
            className={
              "reading-font-btn" + (prefs.font === fontId ? " active" : "")
            }
            onClick={() => onChange({ font: fontId })}
          >
            {label}
          </button>
        ))}
      </div>
      <button
        type="button"
        aria-pressed={prefs.smallText}
        onClick={() => onChange({ smallText: !prefs.smallText })}
      >
        小さい文字 {prefs.smallText ? "ON" : "OFF"}
      </button>
      <button
        type="button"
        aria-pressed={prefs.focusMode}
        onClick={() => {
          onCloseMenu?.();
          onChange({ focusMode: !prefs.focusMode });
        }}
      >
        集中モード (⌘⇧F) {prefs.focusMode ? "ON" : "OFF"}
      </button>
    </div>
  );
}
