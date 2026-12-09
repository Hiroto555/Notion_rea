import type { WebWorkspace } from "./page-workspace";
import { isWebUiKey } from "./ui-keys";

export async function openWebUiState(workspace: WebWorkspace, reportFailure: () => void) {
  const values = new Map((await workspace.readUi()).map(({ key, value }) => [key, value]));
  const unsaved = new Map<string, string>();
  let queue = Promise.resolve();
  const write = (key: string, value: string) => {
    queue = queue.then(async () => {
      try {
        await workspace.writeUi(key, value);
        if (unsaved.get(key) === value) unsaved.delete(key);
      } catch {
        reportFailure();
      }
    });
  };
  return {
    hasUnsaved: () => unsaved.size > 0,
    getItem: (key: string) => values.get(key) ?? null,
    setItem(key: string, value: string) {
      if (!isWebUiKey(key) || !workspace.writable) throw new Error("この画面設定は保存できません。");
      values.set(key, value);
      unsaved.set(key, value);
      write(key, value);
    },
    async flush() {
      await queue;
      for (const [key, value] of unsaved) write(key, value);
      while (true) {
        const barrier = queue;
        await barrier;
        if (barrier === queue) break;
      }
      if (unsaved.size) throw new Error("画面設定を保存できません。入力は保持しています。");
    },
  };
}
