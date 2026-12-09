import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isAttachmentReference, type RecordAttachmentActions } from "../shared/assets";

export function AttachmentField({ value, id, ariaLabel, disabled, actions, onChange }: {
  value: unknown;
  id?: string;
  ariaLabel?: string;
  disabled: boolean;
  actions?: RecordAttachmentActions;
  onChange: (value: string | null) => void;
}) {
  const url = isAttachmentReference(value) ? value : null;
  const hasValue = value !== undefined && value !== null;
  const [info, setInfo] = useState<{url: string; name: string | null}>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inProgress = useRef(false);
  const generation = useRef(0);

  useLayoutEffect(() => () => { generation.current++; }, [value, disabled, actions]);
  useEffect(() => {
    if (!url || !actions) return;
    let current = true;
    void actions.info(url).then(
      ({name}) => { if (current) setInfo({url, name}); },
      () => { if (current) setInfo({url, name: null}); },
    );
    return () => { current = false; };
  }, [url, actions]);

  async function run(action: (isCurrent: () => boolean) => Promise<void>) {
    if (inProgress.current) return;
    inProgress.current = true;
    const started = generation.current;
    const isCurrent = () => generation.current === started;
    setBusy(true);
    setError("");
    try {
      await action(isCurrent);
    } catch (cause) {
      if (isCurrent()) setError(cause instanceof Error ? cause.message : "添付を処理できませんでした。");
    } finally {
      inProgress.current = false;
      setBusy(false);
    }
  }

  const name = info?.url === url ? info.name : undefined;
  return (
    <div className="r3-attachment-field" role="group" aria-label={ariaLabel}>
      {url && actions ? (
        <button type="button" disabled={busy || name === null}
          title={name ? `${name} をダウンロード` : "添付をダウンロード"}
          onClick={() => void run(async () => { await actions.download(url); })}>
          {name === null ? "添付が見つかりません" : name ?? "添付ファイル"}
        </button>
      ) : hasValue ? <span>{url ? "添付ファイル" : "無効な添付"}</span> : null}
      {!disabled && actions && (
        <>
          <button type="button" id={id} disabled={busy}
            onClick={() => void run(async (isCurrent) => {
              const file = await actions.pick();
              if (file && isCurrent()) onChange(file.url);
            })}>
            {hasValue ? "差し替え" : "ファイルを添付"}
          </button>
          {hasValue && (
            <button type="button" disabled={busy} onClick={() => { setError(""); onChange(null); }}>
              解除
            </button>
          )}
        </>
      )}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
