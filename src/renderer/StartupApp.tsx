import { ErrorBoundary, RenderingRecovery } from "./ErrorBoundary";
import { useEffect, useState } from "react";
import { App } from "./App";
import { ReadOnlyWorkspace } from "./ReadOnlyWorkspace";
import { resolveStartupRoute, type RootBindings } from "./host-bindings";

export function StartupApp({ host }: { host: RootBindings }) {
  const backup = () => host.files.request<string | null>({type: "backup"});
  return <ErrorBoundary backup={backup} salvage={host.salvageOnStartup}><StartupContent host={host} backup={backup} /></ErrorBoundary>;
}

function StartupContent({host, backup}: {
  host: RootBindings; backup: () => Promise<string | null>;
}) {
  const [route, setRoute] = useState<Awaited<ReturnType<typeof resolveStartupRoute>>>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    resolveStartupRoute(host)
      .then((value) => {
        if (active) setRoute(value);
      })
      .catch(() => {
        if (active)
          setError("起動状態を確認できません。Folioを再起動してください。");
      });
    return () => {
      active = false;
    };
  }, [host]);
  if (error)
    return (
      <main className="loading" role="alert">
        {error}
        <RenderingRecovery backup={backup} salvage={host.salvageOnStartup} />
      </main>
    );
  if (!route)
    return <main className="loading">ワークスペースを確認しています…</main>;
  return route.mode === "readOnly" ? (
    <ReadOnlyWorkspace status={route.status} api={route.api} />
  ) : (
    <App
      api={route.api}
      host={host}
      syncMessage={route.status.syncMessage}
      experimentalSharedUi={route.status.experimentalSharedUi}
    />
  );
}
