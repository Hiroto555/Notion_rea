import { useState } from "react";
import { tagColor } from "./page-tags";

export interface PageTagsBarProps {
  tags: readonly string[];
  locked?: boolean;
  onAddTag: (tag: string) => void;
  onRemoveTag: (tag: string) => void;
  onSelectTag?: (tag: string) => void;
}

export function PageTagsBar({
  tags,
  locked = false,
  onAddTag,
  onRemoveTag,
  onSelectTag,
}: PageTagsBarProps) {
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");

  const submit = () => {
    const cleaned = draft.trim();
    if (cleaned) onAddTag(cleaned);
    setDraft("");
    setAdding(false);
  };

  return (
    <div className="page-tags-bar" aria-label="ページタグ">
      {tags.map((tag) => {
        const color = tagColor(tag);
        return (
          <span
            key={tag}
            className="page-tag-pill"
            style={{ borderColor: color, color }}
          >
            <button
              type="button"
              className="page-tag-label"
              onClick={() => onSelectTag?.(tag)}
              title={`#${tag} で検索`}
            >
              #{tag}
            </button>
            {!locked && (
              <button
                type="button"
                className="page-tag-remove"
                aria-label={`タグ ${tag} を削除`}
                onClick={() => onRemoveTag(tag)}
              >
                ×
              </button>
            )}
          </span>
        );
      })}
      {!locked &&
        (adding ? (
          <input
            autoFocus
            className="page-tag-input"
            placeholder="タグ名 (Enter)"
            aria-label="新しいタグを追加"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={submit}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") {
                e.preventDefault();
                submit();
              } else if (e.key === "Escape") {
                setDraft("");
                setAdding(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="page-tag-add-btn"
            onClick={() => setAdding(true)}
          >
            + タグ
          </button>
        ))}
    </div>
  );
}
