const scope = self.registration.scope;
const prefix = `folio-web:${encodeURIComponent(scope)}:`;
const cacheName = prefix + PRECACHE.version;
const index = new URL("index.html", scope).href;
const assets = new Map(PRECACHE.entries.map(([name, integrity]) => [
  new URL(name, scope).href, integrity,
]));

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const alreadyCached = await caches.has(cacheName);
    try {
      const cache = await caches.open(cacheName);
      await cache.addAll([...assets].map(([url, integrity]) =>
        new Request(url, { cache: "reload", credentials: "omit", redirect: "error", integrity })));
    } catch (error) {
      // A rollback can install the active version again. addAll is atomic.
      if (!alreadyCached) await caches.delete(cacheName);
      throw error;
    }
  })());
});

self.addEventListener("activate", (event) => {
  // The browser waits for old controlled tabs to close. Never skipWaiting or claim.
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith(prefix) && key !== cacheName) await caches.delete(key);
    }
  })());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || request.headers.has("range")) return;
  const url = new URL(request.url);
  if (!/^https?:$/.test(url.protocol) || url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    url.search = "";
    if (url.href !== scope && url.href !== index) return;
  } else if (!assets.has(url.href)) return;
  const key = request.mode === "navigate" ? index : url.href;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    return (await cache.match(key)) ?? fetch(request);
  })());
});
