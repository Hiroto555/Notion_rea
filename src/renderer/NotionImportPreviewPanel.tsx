import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { FolderSearch } from "lucide-react";
import {
  previewNotionImport,
  type NotionEntry,
  type NotionImportPreview,
  type PreviewIssue,
} from "../import/notion-preview";
import { FILE_MAX_BYTES } from "../shared/limits";
import { DialogFrame } from "./Modal";

const issueLabels: Record<PreviewIssue["code"], string> = {
  "invalid-path": "無効なパス",
  "path-conflict": "パスの重複・競合",
  "invalid-encoding": "読み取れない文字コード",
  "invalid-markdown": "Markdown の解析エラー",
  "unsupported-html": "未対応の HTML",
  "invalid-reference": "無効な参照",
  "missing-target": "リンク先が見つかりません",
  "missing-attachment": "欠損添付",
  "external-attachment": "外部の添付は取得しません",
  "invalid-csv": "CSV の形式エラー",
  "row-width": "見出しと列数が異なります",
  "unsupported-column": "未対応列",
  "formula-not-exported": "数式の定義は CSV に含まれません",
  "relation-not-exported": "リレーションの設定は CSV に含まれません",
  "rollup-not-exported": "ロールアップの設定は CSV に含まれません",
};

export async function previewNotionFiles(files: readonly File[], signal?: AbortSignal) {
  if (files.length && files.every((file) => /\.zip$/i.test(file.name)))
    throw new Error("ZIP を展開してからフォルダを選んでください。");
  if (files.reduce((sum, file) => sum + file.size, 0) > FILE_MAX_BYTES)
    throw new Error(`合計 ${FILE_MAX_BYTES / 1_000_000} MB 以下に分けて選択してください。`);

  const entries: NotionEntry[] = [];
  for (const file of files) {
    // The picker includes the selected folder itself, not part of the export.
    const path = file.webkitRelativePath?.replace(/^[^/]+\//, "") || file.name;
    const bytes = await file.arrayBuffer().catch(() => {
      throw new Error(`${path} を読み込めませんでした。`);
    });
    signal?.throwIfAborted();
    entries.push({ path, content: new Uint8Array(bytes) });
  }
  return previewNotionImport(entries, { enabled: true });
}

export function previewWithAttachment(
  preview: NotionImportPreview,
  file: NotionEntry,
  attachment: boolean,
) {
  const entries = preview.sources.map((source) =>
    source === file && !source.directory ? { ...source, attachment } : source,
  );
  return previewNotionImport(entries, { enabled: true });
}

export function NotionImportReport({ preview }: { preview: NotionImportPreview }) {
  const { counts, issues } = preview;
  const [visible, setVisible] = useState(50);
  return (
    <section>
      <h4>再現件数（{preview.sources.length} ファイルを確認）</h4>
      <dl style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 8 }}>
        {Object.entries({
          フォルダ: counts.folders,
          ページ: counts.pages,
          リンク: counts.links,
          表: counts.tables,
          "CSV 行": counts.csvRows,
          添付: counts.attachments,
        }).map(([label, count]) => (
          <div key={label} style={{ background: "var(--sidebar)", padding: 10, borderRadius: 6 }}>
            <dt style={{ color: "var(--muted)" }}>{label}</dt>
            <dd style={{ margin: 0, fontWeight: 600, fontSize: 18 }}>{count}</dd>
          </div>
        ))}
      </dl>
      <h4>未再現項目（{issues.length} 件）</h4>
      {preview.workspace.databases.length > 0 && (
        <p>CSV の制約も含みます。列の型は推測せず、未対応列も元の値を保持します。</p>
      )}
      {issues.length === 0 ? (
        <p>未再現項目はありません。</p>
      ) : (
        <ul style={{ paddingLeft: 20 }}>
          {issues.slice(0, visible).map(({ code, path, column, row, value }, index) => (
            <li key={index} style={{ marginBottom: 8 }}>
              <strong>{issueLabels[code]}</strong>
              <div style={{ whiteSpace: "pre-wrap", color: "var(--text-soft)" }}>
                {path}
                {row !== undefined && ` ・ ${row} 行目`}
                {column !== undefined && ` ・ ${column} 列目`}
                {value !== undefined && ` 「${value}」`}
              </div>
            </li>
          ))}
        </ul>
      )}
      {visible < issues.length && (
        <button onClick={() => setVisible(visible + 50)}>
          さらに表示（残り {issues.length - visible} 件）
        </button>
      )}
    </section>
  );
}

function NotionImportPreviewPanel({ onClose }: { onClose: () => void }) {
  const folder = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<NotionImportPreview | null>(null);
  const [error, setError] = useState("");
  useEffect(() => () => pending.current?.abort(), []);

  async function inspect(event: ChangeEvent<HTMLInputElement>) {
    const selected = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    if (!selected.length || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    setPreview(null);
    try {
      setPreview(await previewNotionFiles(selected, controller.signal));
    } catch (error) {
      if (!controller.signal.aborted)
        setError(error instanceof Error ? error.message : "試し取り込みに失敗しました。");
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  return (
    <DialogFrame modal={false} name="Notion の試し取り込み" className="modal" onClose={onClose}>
      <div className="modal-header">
        <h3>Notion の試し取り込み</h3>
        <button className="modal-close" onClick={onClose}>
          閉じる
        </button>
      </div>
      <div style={{ padding: "0 20px 20px", overflowWrap: "anywhere", lineHeight: 1.6 }}>
        <p>空の領域で試します。現在のワークスペースや元ファイルは変更しません。</p>
        <p>
          Notion の ZIP を展開し、Markdown・CSV・添付を含むフォルダを選んでください（合計{" "}
          {FILE_MAX_BYTES / 1_000_000} MB まで）。ファイルを個別に選ぶと階層は反映されません。
        </p>
        <input ref={folder} type="file" hidden {...{ webkitdirectory: "" }} onChange={inspect} />
        <input ref={files} type="file" hidden multiple onChange={inspect} />
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <button
            className="primary"
            data-initial-focus
            disabled={busy}
            onClick={() => folder.current?.click()}
          >
            フォルダを選んで試す
          </button>
          <button disabled={busy} onClick={() => files.current?.click()}>
            ファイルを選んで試す
          </button>
        </div>
        <div role="status">
          {busy && "読み込み中…"}
          {preview && `確認が完了しました。未再現項目は ${preview.issues.length} 件です。`}
        </div>
        {error && <p role="alert">{error}</p>}
        {preview && (
          <>
            <details>
              <summary tabIndex={0}>添付として扱う Markdown・CSV を指定</summary>
              <p>
                書き出しだけでは添付か判別できません。チェックしたファイルはページや表として解析しません。
              </p>
              <div style={{ maxHeight: "20vh", overflow: "auto" }}>
                {preview.sources.map((file, index) =>
                  !file.directory && /\.(md|markdown|csv)$/i.test(file.path) ? (
                    <label key={index} style={{ display: "block" }}>
                      <input
                        type="checkbox"
                        checked={!!file.attachment}
                        onChange={(event) =>
                          setPreview(previewWithAttachment(preview, file, event.target.checked))
                        }
                      />
                      {file.path}
                    </label>
                  ) : null,
                )}
              </div>
            </details>
            <NotionImportReport preview={preview} />
          </>
        )}
      </div>
    </DialogFrame>
  );
}

export function NotionImportPreviewButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <FolderSearch size={16} />
        Notion を試し取り込み
      </button>
      {open && <NotionImportPreviewPanel onClose={() => setOpen(false)} />}
    </>
  );
}
