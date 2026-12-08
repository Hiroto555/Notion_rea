import { useState } from "react";
import type { SyncedBlock } from "./synced-blocks";

export interface SyncedBlocksPanelProps {
  blocks: readonly SyncedBlock[];
  canInsert: boolean;
  onSaveAndSync: (input: { id?: string; name: string; content: string }) => void;
  onInsert: (block: SyncedBlock) => void;
  onDelete: (id: string) => void;
}

export function SyncedBlocksPanel({
  blocks,
  canInsert,
  onSaveAndSync,
  onInsert,
  onDelete,
}: SyncedBlocksPanelProps) {
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [name, setName] = useState("");
  const [content, setContent] = useState("");
  const [open, setOpen] = useState(false);

  return (
    <section className="inspector-section synced-blocks-panel" aria-label="同期ブロック">
      <div className="comments-header">
        <span className="inspector-label">同期ブロック ({blocks.length})</span>
        <button
          type="button"
          className="comments-toggle-resolved"
          onClick={() => {
            setOpen((v) => !v);
            setEditingId(undefined);
            setName("");
            setContent("");
          }}
        >
          {open ? "閉じる" : "＋新規"}
        </button>
      </div>
      {open && (
        <form
          className="synced-block-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!name.trim() || !content.trim()) return;
            onSaveAndSync({ id: editingId, name, content });
            setEditingId(undefined);
            setName("");
            setContent("");
            setOpen(false);
          }}
        >
          <input
            type="text"
            aria-label="同期ブロック名"
            placeholder="名前（例: 共通フッター）"
            value={name}
            onChange={(e) => setName(e.target.value)}
            required
          />
          <textarea
            aria-label="同期ブロック本文"
            placeholder="複数ページで同期する内容…"
            rows={3}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            required
          />
          <button type="submit" disabled={!name.trim() || !content.trim()}>
            {editingId ? "更新して全ページ同期" : "作成"}
          </button>
        </form>
      )}
      {blocks.length === 0 ? (
        <p className="comments-empty">共通ブロックを作成して複数ページに同期できます</p>
      ) : (
        <div className="synced-blocks-list">
          {blocks.map((block) => (
            <div key={block.id} className="synced-block-card">
              <strong>🔁 {block.name}</strong>
              <p>{block.content.slice(0, 80)}</p>
              <div className="comment-actions">
                <button
                  type="button"
                  disabled={!canInsert}
                  onClick={() => onInsert(block)}
                >
                  挿入
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setEditingId(block.id);
                    setName(block.name);
                    setContent(block.content);
                    setOpen(true);
                  }}
                >
                  編集・同期
                </button>
                <button type="button" onClick={() => onDelete(block.id)}>
                  削除
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
