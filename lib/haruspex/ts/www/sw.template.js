const CACHE = HARUSPEX_CACHE_VALUE;
const PREFIX = HARUSPEX_PREFIX_VALUE;
const URLS = HARUSPEX_URLS_VALUE;
const BASE = HARUSPEX_BASE_VALUE;
const INDEX = HARUSPEX_INDEX_VALUE;

self.addEventListener("install", (event) =>
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(URLS))),
);
self.addEventListener("activate", (event) =>
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(PREFIX) && key !== CACHE)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  ),
);
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    event.request.method !== "GET" ||
    url.origin !== self.location.origin ||
    (!URLS.includes(url.pathname) && url.pathname !== BASE)
  )
    return;
  event.respondWith(
    caches
      .open(CACHE)
      .then((cache) =>
        cache
          .match(url.pathname === BASE ? INDEX : url.pathname)
          .then((cached) => cached || fetch(event.request)),
      ),
  );
});
