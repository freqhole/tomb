const CACHE = "hello-shell-hello-pwa-v3";

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) =>
    cache.addAll(["/", "/manifest.webmanifest", "/favicon.ico", "/favicon-16.png",
      "/favicon-32.png", "/favicon-48.png", "/apple-touch-icon.png",
      "/icon-192.png", "/icon-512.png", "/icon-maskable-512.png"]),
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
