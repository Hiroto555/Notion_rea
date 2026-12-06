import { X } from "lucide-react";
import type { WorkspaceInsights } from "./workspace-insights";
import { tagColor } from "./page-tags";

export interface WorkspaceInsightsModalProps {
  insights: WorkspaceInsights;
  onSelectPage: (pageId: string) => void;
  onSelectTag?: (tag: string) => void;
  onClose: () => void;
}

export function WorkspaceInsightsModal({
  insights,
  onSelectPage,
  onSelectTag,
  onClose,
}: WorkspaceInsightsModalProps) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal insights-modal"
        role="dialog"
        aria-modal="true"
        aria-label="ワークスペース統計"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <h2>ワークスペース統計・インサイト</h2>
          <button
            type="button"
            aria-label="ワークスペース統計を閉じる"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        <div className="insights-grid">
          <div className="insight-card">
            <span className="insight-label">ページ / DB</span>
            <strong className="insight-value">
              {insights.pageCount} / {insights.databaseCount}
            </strong>
          </div>
          <div className="insight-card">
            <span className="insight-label">総文字数</span>
            <strong className="insight-value">
              {insights.totalCharacters.toLocaleString()}
            </strong>
          </div>
          <div className="insight-card">
            <span className="insight-label">総ブロック数</span>
            <strong className="insight-value">
              {insights.totalBlocks.toLocaleString()}
            </strong>
          </div>
          <div className="insight-card">
            <span className="insight-label">お気に入り / ロック</span>
            <strong className="insight-value">
              {insights.favoriteCount} / {insights.lockedCount}
            </strong>
          </div>
        </div>
        {insights.topTags.length > 0 && (
          <div className="insights-section">
            <h3>よく使われているタグ</h3>
            <div className="insights-tags">
              {insights.topTags.map((item) => (
                <button
                  key={item.tag}
                  type="button"
                  className="page-tag-pill"
                  style={{ borderColor: tagColor(item.tag), color: tagColor(item.tag) }}
                  onClick={() => {
                    onSelectTag?.(item.tag);
                    onClose();
                  }}
                >
                  #{item.tag} ({item.count})
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="insights-section">
          <h3>最近更新されたページ</h3>
          <div className="insights-recent-list">
            {insights.recentlyUpdated.map((item) => (
              <button
                key={item.id}
                type="button"
                className="insights-recent-row"
                onClick={() => {
                  onSelectPage(item.id);
                  onClose();
                }}
              >
                <span>
                  {item.icon} {item.title}
                </span>
                <small>
                  {item.updatedAt
                    ? new Date(item.updatedAt).toLocaleDateString("ja-JP")
                    : ""}
                </small>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
