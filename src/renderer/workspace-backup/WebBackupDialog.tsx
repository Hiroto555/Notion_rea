import { useRef, useState } from "react";
import type { HostServices } from "../host-bindings";
import { DialogFrame } from "../Modal";

export function WebBackupDialog({ files, prepare, close }: {
  files: NonNullable<HostServices["webFiles"]>;
  prepare: () => Promise<void>;
  close: () => void;
}) {
  const working = useRef(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [file, setFile] = useState<File>();
  const [restored, setRestored] = useState<string>();
  async function act(action: () => Promise<void>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setNotice("");
    setError("");
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "操作を完了できませんでした。"); }
    finally { working.current = false; setBusy(false); }
  }
  const switchTo = (name: string) => act(async () => {
    await prepare();
    await files.activateRestored(name);
  });
  return <DialogFrame modal name="Web バックアップと復元" onClose={() => { if (!working.current) close(); }}>
    <h2>Web バックアップと復元</h2>
    <p>ページ・データベース・履歴・設定・復旧記録と添付を保存します。デスクトップ版とは互換性がありません。</p>
    <div className="dialog-list">
      <button disabled={busy} onClick={() => void act(async () => {
        await prepare();
        await files.downloadBackup();
        setNotice("ダウンロードを開始しました。");
      })}>完全バックアップをダウンロード</button>
      <button disabled={busy} onClick={() => void act(async () => {
        const selected = await files.chooseBackup();
        if (selected) { setFile(selected); setRestored(undefined); }
      })}>バックアップを選ぶ</button>
      {file && !restored && <button disabled={busy} onClick={() => void act(async () => {
        await prepare();
        setRestored(await files.verifyAndRestore(file));
        setNotice("検証して別のワークスペースに復元しました。現在のデータはそのままです。");
      })}>{file.name} を検証して復元</button>}
      {restored && <button disabled={busy} onClick={() => void switchTo(restored)}>復元したワークスペースを開く</button>}
      {files.previousWorkspace && <button disabled={busy} onClick={() => void switchTo(files.previousWorkspace!)}>切替前のワークスペースに戻る</button>}
    </div>
    {busy && <p role="status">処理中…</p>}
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </DialogFrame>;
}
