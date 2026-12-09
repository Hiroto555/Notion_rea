import { describe, expect, it, vi } from "vitest";
import { watchWebPwa } from "../src/renderer/web-pwa";

class Worker extends EventTarget {
  constructor(public scriptURL: string, public state: ServiceWorkerState = "installing") { super(); }
  enter(state: ServiceWorkerState) {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}

function registrationHarness(pageUrl: string, beforeRegister = false) {
  const script = new URL("sw.js", pageUrl).href;
  const worker = new Worker(script);
  const registration = Object.assign(new EventTarget(), {
    installing: beforeRegister ? null : worker as Worker | null,
    active: null as Worker | null,
    waiting: null as Worker | null,
  });
  const client = Object.assign(new EventTarget(), {
    register: vi.fn(async () => registration),
    controller: null as Worker | null,
  });
  const onState = vi.fn();
  const options = { pageUrl, secureContext: true, serviceWorker: client as unknown as ServiceWorkerContainer, onState };
  return { worker, client, registration, onState, options };
}

describe("Folio Web PWA registration", () => {
  it.each(["https://folio.test/", "https://folio.test/products/folio/index.html?app=1", "http://localhost:4173/"])(
    "uses the mount at %s, and distinguishes preparation from control", async (pageUrl) => {
      const { worker, client, registration, onState, options } = registrationHarness(pageUrl);
      await watchWebPwa(options);
      expect(client.register).toHaveBeenCalledWith(new URL("sw.js", pageUrl).href, {
        scope: new URL("./", pageUrl).href, updateViaCache: "none",
      });
      expect(onState).toHaveBeenLastCalledWith("preparing");
      registration.installing = null;
      registration.active = worker;
      worker.enter("activated");
      expect(onState).toHaveBeenLastCalledWith("prepared");
      client.controller = worker;
      client.dispatchEvent(new Event("controllerchange"));
      expect(onState).toHaveBeenLastCalledWith("ready");
    },
  );

  it("announces a waiting update without messaging or reloading old clients", async () => {
    const { worker, client, registration, onState, options } = registrationHarness("https://folio.test/sub/", true);
    registration.active = worker;
    worker.enter("activated");
    client.controller = worker;
    await watchWebPwa(options);
    expect(onState).toHaveBeenLastCalledWith("ready");
    const postMessage = vi.fn();
    const next = Object.assign(new Worker(worker.scriptURL), { postMessage });
    registration.installing = next;
    registration.dispatchEvent(new Event("updatefound"));
    expect(onState).toHaveBeenLastCalledWith("ready");
    registration.installing = null;
    registration.waiting = next;
    next.enter("installed");
    expect(onState).toHaveBeenLastCalledWith("update");
    expect(client.controller).toBe(worker);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("reports failed first installs and avoids registering in insecure contexts", async () => {
    const { worker, client, registration, onState, options } = registrationHarness("https://folio.test/");
    await watchWebPwa({ ...options, secureContext: false });
    expect(client.register).not.toHaveBeenCalled();
    expect(onState).toHaveBeenLastCalledWith("unavailable");
    await watchWebPwa(options);
    registration.installing = null;
    worker.enter("redundant");
    expect(onState).toHaveBeenLastCalledWith("unavailable");
  });
});
