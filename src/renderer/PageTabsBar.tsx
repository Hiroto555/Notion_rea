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
  onNewPage: () => void;
}

export function PageTabsBar({
  tabs,
  activeId,
  onSelect,
  onClose,
  onNewPage,
}: PageTabsBarProps) {
  if (tabs.length <= 1) return null;
  return (
    <div className="page-tabs-bar" role="tablist" aria-label="開いているページタブ">
      {tabs.map((tab) => {
        const isActive = tab.id === activeId;
        return (
          <div
            key={tab.id}
            role="tab"
            aria-selected={isActive}
            className={"page-tab-item" + (isActive ? " is-active" : "")}
          >
            <button
              type="button"
              className="page-tab-btn"
              onClick={() => onSelect(tab.id)}
              title={tab.title || "無題"}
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
        title="新しいページ"
        onClick={onNewPage}
      >
        <Plus size={13} />
      </button>
    </div>
  );
}
