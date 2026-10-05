// Setlist Manager - Service Worker
// Cache-first strategy for the app shell so the app opens and works fully offline.
// All actual data (songs, setlists, PDFs) lives in IndexedDB, not here.

const CACHE_NAME = "songbase-shell-v26";
const SHELL_FILES = [
  "./index.html",
  "./styles.css",
  "./app.js",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];
// PDF.js is loaded from cdnjs and used to render song PDFs on stage.
// Precached separately (non-fatal if it fails) so PDF rendering keeps
// working fully offline after the first successful, online load.
// Each entry carries a Subresource Integrity hash (matching the `integrity`
// attributes on the <script> tags in index.html) so a compromised or
// tampered CDN response is rejected instead of silently cached and run.
const CDN_FILES = [
  { url: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js",
    integrity: "sha512-q+4liFwdPC/bNdhUpZx6aXDx/h77yEQtn4I1slHydcbZK34nLaR3cAeYSJshoxIOq3mjEf7xJE8YWIUHMn+oCQ==" },
  { url: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js",
    integrity: "sha512-NNuF+svYnI7fHo2z2hZWxFjgZTBhXUQRKeLZcIHhN0WJ8i7lhR90ujrWD+LFlAwnMQXoNHaQW0+CwKy9E4BWog==" },
  { url: "https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js",
    integrity: "sha512-qZvrmS2ekKPF2mSznTQsxqPgnpkI4DNTlrdUmTzrDgektczlKNRRhy5X5AAOnx5S09ydFYWWNSfcEqDTTHgtNA==" },
  { url: "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js",
    integrity: "sha512-r22gChDnGvBylk90+2e/ycr3RVrDi8DIOkIGNhJlKfuyQM4tIRAI062MaV8sfjQKYVGjOBaZBOA87z+IhZE9DA==" },
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) =>
        cache.addAll(SHELL_FILES).then(() =>
          Promise.all(CDN_FILES.map(({ url, integrity }) =>
            cache.add(new Request(url, { integrity, mode: "cors" })).catch(() => {})
          ))
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  // Only handle GET requests for same-origin shell files; everything else (none expected) falls through to network.
  if (event.request.method !== "GET") return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        // Opportunistically cache anything same-origin we successfully fetch.
        if (response && response.ok && event.request.url.startsWith(self.location.origin)) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      }).catch(() => cached);
    })
  );
});
