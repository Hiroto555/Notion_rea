import { useState } from "react";
import type { PageComment } from "./page-comments";

export interface PageCommentsPanelProps {
  comments: readonly PageComment[];
  onAdd: (body: string) => void;
  onReply: (commentId: string, body: string) => void;
  onToggleResolve: (commentId: string) => void;
  onDelete: (commentId: string) => void;
}

export function PageCommentsPanel({
  comments,
  onAdd,
  onReply,
  onToggleResolve,
  onDelete,
}: PageCommentsPanelProps) {
  const [draft, setDraft] = useState("");
  const [showResolved, setShowResolved] = useState(false);
  const [replyOpenId, setReplyOpenId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState("");

  const openCount = comments.filter((c) => !c.resolved).length;
  const visible = comments.filter((c) => (showResolved ? true : !c.resolved));

  return (
    <div className="comments-panel" aria-label="ページコメント">
      <div className="comments-header">
        <span className="inspector-label">
          コメント ({openCount})
        </span>
        {comments.some((c) => c.resolved) && (
          <button
            type="button"
            className="comments-toggle-resolved"
            onClick={() => setShowResolved((v) => !v)}
          >
            {showResolved ? "未解決のみ" : "解決済みも表示"}
          </button>
        )}
      </div>
      <form
        className="comments-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!draft.trim()) return;
          onAdd(draft);
          setDraft("");
        }}
      >
        <input
          type="text"
          aria-label="コメントを追加"
          placeholder="コメントを入力…"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button type="submit" disabled={!draft.trim()}>
          投稿
        </button>
      </form>
      {visible.length === 0 ? (
        <p className="comments-empty">未解決のコメントはありません</p>
      ) : (
        <div className="comments-list">
          {visible.map((c) => (
            <div
              key={c.id}
              className={"comment-card" + (c.resolved ? " is-resolved" : "")}
            >
              {c.quote && <blockquote className="comment-quote">{c.quote}</blockquote>}
              <p className="comment-body">{c.body}</p>
              <div className="comment-meta">
                <small>{new Date(c.createdAt).toLocaleString("ja-JP")}</small>
                <div className="comment-actions">
                  <button
                    type="button"
                    onClick={() => {
                      setReplyOpenId((id) => (id === c.id ? null : c.id));
                      setReplyDraft("");
                    }}
                  >
                    返信
                  </button>
                  <button type="button" onClick={() => onToggleResolve(c.id)}>
                    {c.resolved ? "再開" : "解決"}
                  </button>
                  <button type="button" onClick={() => onDelete(c.id)}>
                    削除
                  </button>
                </div>
              </div>
              {c.replies.length > 0 && (
                <div className="comment-replies">
                  {c.replies.map((rep) => (
                    <div key={rep.id} className="comment-reply">
                      <span>{rep.body}</span>
                      <small>{new Date(rep.createdAt).toLocaleTimeString("ja-JP")}</small>
                    </div>
                  ))}
                </div>
              )}
              {replyOpenId === c.id && (
                <form
                  className="comments-form comments-reply-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!replyDraft.trim()) return;
                    onReply(c.id, replyDraft);
                    setReplyDraft("");
                    setReplyOpenId(null);
                  }}
                >
                  <input
                    type="text"
                    aria-label="返信を入力"
                    placeholder="返信…"
                    value={replyDraft}
                    onChange={(e) => setReplyDraft(e.target.value)}
                  />
                  <button type="submit" disabled={!replyDraft.trim()}>
                    送信
                  </button>
                </form>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
