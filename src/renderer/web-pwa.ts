export type WebPwaState = "preparing" | "unavailable" | "prepared" | "ready" | "update";

type WebPwaOptions = {
  pageUrl: string;
  secureContext: boolean;
  serviceWorker?: ServiceWorkerContainer;
  onState(state: WebPwaState): void;
};

export async function watchWebPwa({ pageUrl, secureContext, serviceWorker, onState }: WebPwaOptions) {
  const scope = new URL("./", pageUrl);
  if (!secureContext || !serviceWorker || !/^https?:$/.test(scope.protocol)) {
    onState("unavailable");
    return;
  }
  const script = new URL("sw.js", scope).href;
  onState("preparing");
  try {
    const registration = await serviceWorker.register(script, { scope: scope.href, updateViaCache: "none" });
    const publish = () => {
      if (registration.waiting && registration.active) onState("update");
      else if (registration.active?.state === "activated")
        onState(serviceWorker.controller?.scriptURL === script ? "ready" : "prepared");
      else if (registration.installing?.state !== "redundant" &&
               (registration.installing || registration.active || registration.waiting))
        onState("preparing");
      else onState("unavailable");
    };
    const watched = new WeakSet<ServiceWorker>();
    const watch = () => {
      for (const worker of [registration.installing, registration.waiting, registration.active]) {
        if (!worker || watched.has(worker)) continue;
        watched.add(worker);
        worker.addEventListener("statechange", watch);
      }
      publish();
    };
    registration.addEventListener("updatefound", watch);
    serviceWorker.addEventListener("controllerchange", watch);
    watch();
  } catch {
    onState("unavailable");
  }
}
