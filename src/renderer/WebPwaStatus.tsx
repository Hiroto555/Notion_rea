import { useEffect, useState } from "react";
import { checkOfflineReadiness, OfflineReadinessPanel, selectedWorkspace, type OfflineReport } from "./OfflineReadinessPanel";
import type { WebPwaState } from "./web-pwa";

export function WebPwaStatus({ state }: { state: WebPwaState }) {
  const [workspaceId] = useState(selectedWorkspace);
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<OfflineReport | null>(null);
  useEffect(() => {
    if (!open || report) return;
    const controller = new AbortController();
    void checkOfflineReadiness(workspaceId, controller.signal).then(next => {
      if (!controller.signal.aborted) setReport(next);
    });
    return () => controller.abort();
  }, [workspaceId, open, report]);

  useEffect(() => {
    if (!open) return;
    const changed = () => {
      if (selectedWorkspace() !== workspaceId) {
        setOpen(false);
        setReport(null);
      }
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [workspaceId, open]);

  return <>
    <PwaMessage state={state} />
    <div>
      <button type="button" aria-expanded={open} onClick={() => { setReport(null); setOpen(!open); }}>
        {open ? "持ち出し準備を閉じる" : "持ち出し準備を確認"}
      </button>
      {open && <OfflineReadinessPanel report={report} shellReady={state === "ready"} retry={() => setReport(null)} />}
    </div>
  </>;
}

function PwaMessage({ state }: { state: WebPwaState }) {
  switch (state) {
    case "preparing":
      return <>オフラインの準備中です。初回はオンラインのままお待ちください。</>;
    case "unavailable":
      return <>オフラインで開く準備ができていません。対応ブラウザでオンラインの状態で開き直してください。</>;
    case "prepared":
      return <>オフラインの準備ができました。開き直すとオフラインで使えます。</>;
    case "update":
      return <>
        <span>Folio の更新が待機中です。</span>
        <details>
          <summary>再起動して更新する手順</summary>
          <p>保存が完了し、結果を確認できてから、Folio のタブとアプリのウィンドウをすべて閉じて開き直してください。未保存・結果未確認の間は、開いたまま作業を続けられます。</p>
        </details>
      </>;
    case "ready":
      return null;
  }
}
