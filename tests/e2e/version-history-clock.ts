import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";

/** Simulate the two-minute production snapshot interval in a disposable fixture. */
export function elapseVersionInterval(folder: string, pageId: string): void {
  const history = new DatabaseSync(join(folder, "workspace.sqlite"));
  try {
    history.prepare("UPDATE versions SET createdAt = createdAt - 120001 WHERE pageId = ?").run(pageId);
  } finally {
    history.close();
  }
}
