// cache only the app shell; live peer and inbox data stays online-only.
const CACHE = "hello-shell-hello-haruspex-v1";

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) =>
    cache.addAll(["/", "/manifest.webmanifest", "/icon.svg"]),
  ));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) =>
    Promise.all(keys
      .filter((key) => key.startsWith("hello-shell-") && key !== CACHE)
      .map((key) => caches.delete(key))),
  ));
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(caches.match(event.request).then((cached) =>
    cached ?? fetch(event.request),
  ));
});
