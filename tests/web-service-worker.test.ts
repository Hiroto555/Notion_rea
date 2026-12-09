import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync(new URL("../web/service-worker.js", import.meta.url), "utf8");
const digest = (content: string) => `sha256-${createHash("sha256").update(content).digest("base64")}`;
type LifecycleEvent = { waitUntil(promise: Promise<void>): void };
type FetchEvent = { request: Request; respondWith(promise: Promise<Response>): void };

function harness(scope: string) {
  const versions = new Map<string, Map<string, Response>>();
  const remote = new Map<string, string>();
  const fetch = vi.fn(async (request: Request) => {
    if (!remote.has(request.url)) throw new Error("offline or missing");
    const content = remote.get(request.url)!;
    if (request.integrity && request.integrity !== digest(content)) throw new Error("integrity mismatch");
    return new Response(content);
  });
  const caches = {
    async open(name: string) {
      if (!versions.has(name)) versions.set(name, new Map());
      const entries = versions.get(name)!;
      return {
        async addAll(requests: Request[]) {
          const batch = await Promise.all(requests.map(async (request) => [request.url, await fetch(request)] as const));
          for (const [url, response] of batch) entries.set(url, response);
        },
        async match(url: string) { return entries.get(url)?.clone(); },
      };
    },
    async has(name: string) { return versions.has(name); },
    async keys() { return [...versions.keys()]; },
    async delete(name: string) { return versions.delete(name); },
  };
  function worker(version: string) {
    const files = {
      "index.html": `Folio ${version}`,
      [`assets/record-${version}.js`]: `record ${version}`,
      "manifest.webmanifest": "manifest",
    };
    remote.clear();
    for (const [name, content] of Object.entries(files))
      remote.set(new URL(name, scope).href, content);
    const lifecycleEvents = new Map<string, (event: LifecycleEvent) => void>();
    let onFetch: ((event: FetchEvent) => void) | undefined;
    runInNewContext(source, {
      URL, Request, caches, fetch,
      PRECACHE: { version, entries: Object.entries(files).map(([key, value]) => [key, digest(value)]) },
      self: {
        registration: { scope }, location: new URL("sw.js", scope),
        addEventListener: (name: string, callback: (event: LifecycleEvent & FetchEvent) => void) => {
          if (name === "fetch") onFetch = callback as (event: FetchEvent) => void;
          else lifecycleEvents.set(name, callback as (event: LifecycleEvent) => void);
        },
        skipWaiting: () => { throw new Error("must not interrupt old tabs"); },
        clients: { claim: () => { throw new Error("must not take over running tabs"); } },
      },
    });
    function lifecycle(event: "install" | "activate") {
      let work: Promise<void> | undefined;
      lifecycleEvents.get(event)!({ waitUntil: (promise) => { work = promise; } });
      expect(work).toBeDefined();
      return work!;
    }
    return {
      cache: `folio-web:${encodeURIComponent(scope)}:${version}`,
      install: () => lifecycle("install"),
      activate: () => lifecycle("activate"),
      request(path: string, options: RequestInit & { navigation?: boolean } = {}) {
        const request = new Request(new URL(path, scope), options);
        if (options.navigation) Object.defineProperty(request, "mode", { value: "navigate" });
        let response: Promise<Response> | undefined;
        onFetch!({ request, respondWith: (promise) => { response = promise; } });
        return response;
      },
    };
  }
  return { caches, worker, fetch, remote };
}

describe("Folio Service Worker", () => {
  it.each(["/", "/apps/folio/"])("serves only the offline shell and built assets at %s", async (mount) => {
    const { worker, remote, fetch } = harness(new URL(mount, "https://folio.test").href);
    const build = worker("one");
    await build.install();
    await build.activate();
    expect(fetch.mock.calls).toHaveLength(3);
    expect(fetch.mock.calls.every(([request]) =>
      request.cache === "reload" && request.credentials === "omit" &&
      request.redirect === "error" && request.integrity.startsWith("sha256-"))).toBe(true);
    remote.clear();
    fetch.mockClear();
    for (const page of ["./", "index.html", "?from=pwa"])
      expect(await (await build.request(page, { navigation: true }))?.text()).toBe("Folio one");
    expect(await (await build.request("assets/record-one.js"))?.text()).toBe("record one");
    for (const excluded of ["https://remote.test/assets/record-one.js", "blob:https://folio.test/id",
      "https://folio.test/other/folio/", "backup.zip", "data/workspace.json", "assets/unlisted.js", "assets/record-one.js?user=1"]) {
      expect(build.request(excluded)).toBeUndefined();
      expect(build.request(excluded, { navigation: true })).toBeUndefined();
    }
    expect(build.request("assets/record-one.js", { method: "POST" })).toBeUndefined();
    expect(build.request("assets/record-one.js", { headers: { Range: "bytes=0-2" } })).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps old clients on old assets until the browser activates the waiting build", async () => {
    const { caches, worker, remote } = harness("https://folio.test/folio/");
    const old = worker("old");
    await old.install();
    await old.activate();
    const otherScope = `folio-web:${encodeURIComponent("https://folio.test/folio/:/")}:foreign`;
    await caches.open(otherScope);
    await caches.open("another-app");
    const next = worker("next");
    await next.install();
    remote.clear();
    expect(await caches.keys()).toContain(old.cache);
    expect(await (await old.request("./", { navigation: true }))?.text()).toBe("Folio old");
    expect(await (await old.request("assets/record-old.js"))?.text()).toBe("record old");
    expect(old.request("assets/record-next.js")).toBeUndefined();

    // Activation is dispatched only after the last old controlled client is gone.
    await next.activate();
    expect(await (await next.request("./", { navigation: true }))?.text()).toBe("Folio next");
    expect(await (await next.request("assets/record-next.js"))?.text()).toBe("record next");
    expect(await caches.keys()).toEqual([otherScope, "another-app", next.cache]);
  });

  it.each(["missing", "wrong content"])("does not replace the active version after a %s response", async (failure) => {
    const { caches, worker, remote } = harness("https://folio.test/folio/");
    const old = worker("old");
    await old.install();
    await old.activate();
    const next = worker("next");
    if (failure === "missing") remote.delete("https://folio.test/folio/assets/record-next.js");
    else remote.set("https://folio.test/folio/index.html", "out-of-sync deploy");
    await expect(next.install()).rejects.toThrow(/offline or missing|integrity mismatch/);
    expect(await caches.keys()).toEqual([old.cache]);
    remote.clear();
    expect(await (await old.request("./", { navigation: true }))?.text()).toBe("Folio old");
    expect(await (await old.request("assets/record-old.js"))?.text()).toBe("record old");
  });

  it("preserves the active cache when reinstalling that version during a failed rollback", async () => {
    const { caches, worker, remote } = harness("https://folio.test/folio/");
    const active = worker("active");
    await active.install();
    await active.activate();
    const waiting = worker("waiting");
    await waiting.install();

    const rollback = worker("active");
    remote.delete("https://folio.test/folio/assets/record-active.js");
    await expect(rollback.install()).rejects.toThrow("offline or missing");
    expect(await caches.keys()).toEqual([active.cache, waiting.cache]);
    remote.clear();
    expect(await (await active.request("./", { navigation: true }))?.text()).toBe("Folio active");
    expect(await (await active.request("assets/record-active.js"))?.text()).toBe("record active");
  });
});
