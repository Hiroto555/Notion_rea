import { useEffect, useState } from "react";
import type { StoragePressureSnapshot } from "../shared/storage-pressure";
import type { StorageReadPort } from "../shared/app-api";

/** The panel's retained observation, for display-only callers. `error` means
 * the manual check itself failed. `undefined` means nothing has been observed
 * yet — it is never a save authorization or a success proof. */
export type StoragePressureObservation =
  | "ready"
  | "blocked"
  | "unknown"
  | "error"
  | undefined;

function bytes(value: number | null): string {
  if (value === null) return "未確認";
  const gib = value / 1024 ** 3;
  return gib >= 1
    ? `${gib.toFixed(1)} GiB`
    : `${Math.floor(value / 1024 ** 2)} MiB`;
}

/** Manual observation only; no polling or filesystem tree scans on render. */
export function StoragePressurePanel({
  storage,
  onObservation,
  estimateOnly = false,
}: {
  storage: StorageReadPort;
  /** Optional display-only mirror of the last manual observation. It is called
   * only when the retained state changes, never triggers a read itself, and
   * must never be treated as save authorization or evidence of success. */
  onObservation?: (state: StoragePressureObservation) => void;
  estimateOnly?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<StoragePressureSnapshot>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const observation: StoragePressureObservation =
    snapshot?.state ?? (error ? "error" : undefined);
  useEffect(() => {
    onObservation?.(observation);
  }, [observation, onObservation]);
  async function refresh() {
    if (busy) return;
    setBusy(true);
    setError("");
    setSnapshot(undefined);
    try {
      setSnapshot(await storage.readPressure());
    } catch {
      setError(
        "空き容量を確認できませんでした。時間をおいて再確認してください。",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="inspector-section" aria-label="保存先の空き容量">
      <h3 className="inspector-label">保存先の空き容量</h3>
      <p className="subtle">{estimateOnly ? "ブラウザの保存容量の目安です。保存の可否を保証しません。" : "保存先ディスク全体の空き容量を表示します。"}</p>
      <button type="button" disabled={busy} onClick={() => void refresh()}>
        {busy ? "確認中…" : snapshot ? "空き容量を再確認" : "空き容量を確認"}
      </button>
      {error && <p role="status">{error}</p>}
      {snapshot && (
        <div role="status">
          <dl>
            <dt>空き容量</dt>
            <dd>{bytes(snapshot.availableBytes)}</dd>
            {!estimateOnly && <><dt>保存に残す余裕</dt>
            <dd>{bytes(snapshot.reserveBytes)}</dd></>}
            <dt>確認日時</dt>
            <dd>{new Date(snapshot.checkedAt).toLocaleString("ja-JP")}</dd>
          </dl>
          {!estimateOnly && <p>
            {snapshot.state === "ready"
              ? "確認時点では、保存用の空き容量があります。"
              : snapshot.state === "blocked"
                ? "空き容量が少ないため、新しい保存を停止しています。"
                : "空き容量を確認できないため、新しい保存を停止しています。"}
          </p>}
          {snapshot.state !== "ready" && (
            <p>
              編集中の入力がある場合はアプリを閉じず、空き容量を確保して保存結果を確認してください。未保存の入力は書き出して保全できます。
            </p>
          )}
        </div>
      )}
    </section>
  );
}
