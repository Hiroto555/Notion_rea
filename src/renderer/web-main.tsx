import React from "react";
import { createRoot } from "react-dom/client";
import { bindWebUiStorage } from "../shared/renderer-ui-storage";
import { StartupApp } from "./StartupApp";
import { WebPwaStatus } from "./WebPwaStatus";
import { browserFilePort } from "./web-browser-files";
import { createWebHost } from "./web-host";
import { watchWebPwa } from "./web-pwa";
import "./styles.css";
import "./web.css";

const root = createRoot(document.getElementById("root")!);
const pwaStatus = createRoot(document.getElementById("web-pwa-status")!);
void watchWebPwa({
  pageUrl: window.location.href, secureContext: window.isSecureContext,
  serviceWorker: window.isSecureContext ? navigator.serviceWorker : undefined,
  onState: (state) => pwaStatus.render(<WebPwaStatus state={state} />),
});
function alert(message: string) {
  const node = document.getElementById("web-status") ?? document.createElement("p");
  node.id = "web-status";
  node.className = "web-status";
  node.setAttribute("role", "alert");
  node.textContent = message;
  if (!node.isConnected) document.body.append(node);
}
root.render(<main className="loading">ワークスペースを確認しています…</main>);

void (async () => {
  const { host, ui } = await createWebHost({
    filePort: browserFilePort, storage: window.localStorage,
    reload: () => window.location.reload(),
    onVersionChange: () => alert("ワークスペースが更新されました。未保存の変更を退避してから再読み込みしてください。"),
    reportUiFailure: () => alert("画面設定を保存できません。変更はこのタブに保持されています。"),
  });
  bindWebUiStorage(ui);
  root.render(<React.StrictMode><StartupApp host={host} /></React.StrictMode>);
})().catch((error) => {
  root.render(<main className="loading" role="alert">
    <h1>Folio Web を開けませんでした</h1>
    <p>{error instanceof Error ? error.message : "ブラウザの保存設定を確認してください。"}</p>
  </main>);
});
