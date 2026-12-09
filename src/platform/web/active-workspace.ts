const key = "folio.web-workspace.v1";
const initial = "folio-web";
const isName = (value: unknown): value is string =>
  typeof value === "string" && (value === initial || /^folio-web-restored-[a-f0-9-]{36}$/.test(value));

export function readWebSelection(storage: Pick<Storage, "getItem">) {
  const raw = storage.getItem(key);
  if (raw === null) return { current: initial, previous: undefined, fresh: true };
  const selection = JSON.parse(raw);
  if (!selection || !isName(selection.current) ||
      (selection.previous !== undefined && (!isName(selection.previous) || selection.previous === selection.current)))
    throw new Error("ワークスペースの選択を確認できません。元データは変更していません。");
  return { current: selection.current as string, previous: selection.previous as string | undefined, fresh: false };
}

export function writeWebSelection(storage: Pick<Storage, "getItem" | "setItem">, current: string, next: string) {
  if (readWebSelection(storage).current !== current || !isName(next))
    throw new Error("別のタブでワークスペースが変更されました。再読み込みしてください。");
  storage.setItem(key, JSON.stringify({ current: next, ...(current === next ? {} : { previous: current }) }));
}
