import { useState } from "react";
import { Search } from "lucide-react";
import { composing } from "../shared/keyboard";

export type PageFindBarProps = {
  query: string;
  label: string;
  onQueryChange: (query: string) => void;
  onStep: (direction: 1 | -1) => void;
  onShow: () => void;
  onClose: () => void;
  isComposing: () => boolean;
  canReplace?: boolean;
  onReplaceOne?: (replacement: string) => void;
  onReplaceAll?: (replacement: string) => void;
};

export function PageFindBar({
  query,
  label,
  onQueryChange,
  onStep,
  onShow,
  onClose,
  isComposing,
  canReplace = false,
  onReplaceOne,
  onReplaceAll,
}: PageFindBarProps) {
  const [showReplace, setShowReplace] = useState(false);
  const [replacement, setReplacement] = useState("");
  return (
    <div className="page-find-wrap">
      <div className="page-find">
        <Search size={14} />
        <input
          autoFocus
          aria-label="ページ内検索"
          placeholder="ページ内を検索"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.defaultPrevented || composing(event.nativeEvent, isComposing())) return;
            if (event.key === "Enter") {
              event.preventDefault();
              onStep(event.shiftKey ? -1 : 1);
            }
            if (event.key === "Escape") {
              event.preventDefault();
              onClose();
            }
          }}
        />
        <span>{label}</span>
        <button
          type="button"
          aria-label="前の一致"
          title="前の一致 (⇧Enter)"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onStep(-1)}
        >
          前へ
        </button>
        <button
          type="button"
          aria-label="次の一致"
          title="次の一致 (Enter)"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onStep(1)}
        >
          次へ
        </button>
        <button type="button" onClick={onShow}>
          表示
        </button>
        {canReplace && onReplaceOne && onReplaceAll && (
          <button
            type="button"
            aria-expanded={showReplace}
            onClick={() => setShowReplace((v) => !v)}
          >
            置換
          </button>
        )}
        <button
          type="button"
          aria-label="ページ内検索を閉じる"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      {showReplace && canReplace && onReplaceOne && onReplaceAll && (
        <div className="page-find page-replace-row">
          <input
            aria-label="置換後のテキスト"
            placeholder="置換後のテキスト"
            value={replacement}
            onChange={(event) => setReplacement(event.target.value)}
            onKeyDown={(event) => {
              if (event.defaultPrevented || composing(event.nativeEvent, isComposing())) return;
              if (event.key === "Enter") {
                event.preventDefault();
                onReplaceOne(replacement);
              }
              if (event.key === "Escape") {
                event.preventDefault();
                onClose();
              }
            }}
          />
          <button
            type="button"
            disabled={!query}
            onClick={() => onReplaceOne(replacement)}
          >
            置換
          </button>
          <button
            type="button"
            disabled={!query}
            onClick={() => onReplaceAll(replacement)}
          >
            すべて置換
          </button>
        </div>
      )}
    </div>
  );
}
