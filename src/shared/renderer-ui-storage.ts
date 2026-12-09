type UiStorage = Pick<Storage, "getItem" | "setItem">;
let webUiStorage: UiStorage | undefined;

export function bindWebUiStorage(storage: UiStorage) {
  webUiStorage = storage;
}

export function rendererUiStorage(): UiStorage | undefined {
  return webUiStorage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
}
