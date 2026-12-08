import { useState } from "react";
import { Plus, X } from "lucide-react";

export interface PageTabItem {
  id: string;
  title: string;
  icon: string;
}

export interface PageTabsBarProps {
  tabs: readonly PageTabItem[];
  activeId: string;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onReorder?: (sourceId: string, targetId: string) => void;
  onNewPage: () => void;
}

export function PageTabsBar({
  tabs,
  activeId,
  onSelect,
  onClose,
  onReorder,
  onNewPage,
}: PageTabsBarProps) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);

  if (tabs.length <= 1) return null;
  return (
    <div className="page-tabs-bar" role="tablist" aria-label="開いているページタブ">
      {tabs.map((tab) => {
        const isActive = tab.id === activeId;
        const isOver = overId === tab.id && dragId !== null && dragId !== tab.id;
        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={isActive}
            draggable={!!onReorder}
            onDragStart={(e) => {
              setDragId(tab.id);
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", tab.id);
            }}
            onDragOver={(e) => {
              if (!dragId || dragId === tab.id) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              setOverId(tab.id);
            }}
            onDragLeave={() => {
              if (overId === tab.id) setOverId(null);
            }}
            onDrop={(e) => {
              e.preventDefault();
              const source = dragId || e.dataTransfer.getData("text/plain");
              if (source && source !== tab.id) onReorder?.(source, tab.id);
              setDragId(null);
              setOverId(null);
            }}
            onDragEnd={() => {
              setDragId(null);
              setOverId(null);
            }}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                onClose(tab.id);
              }
            }}
            className={
              "page-tab-item" +
              (isActive ? " is-active" : "") +
              (isOver ? " is-drop-target" : "")
            }
          >
            <button
              type="button"
              className="page-tab-btn"
              onClick={() => onSelect(tab.id)}
              title={`${tab.title || "無題"}（ドラッグで並び替え・中クリックで閉じる）`}
            >
              <span className="page-tab-icon">{tab.icon || "📄"}</span>
              <span className="page-tab-title">{tab.title || "無題"}</span>
            </button>
            <button
              type="button"
              className="page-tab-close"
              aria-label={`タブ ${tab.title || "無題"} を閉じる`}
              onClick={(e) => {
                e.stopPropagation();
                onClose(tab.id);
              }}
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
      <button
        type="button"
        className="page-tab-add"
        aria-label="新しいタブでページを作成"
        title="新しいページ (⌘N)"
        onClick={onNewPage}
      >
        <Plus size={13} />
      </button>
    </div>
  );
}
