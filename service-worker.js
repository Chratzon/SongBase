// Setlist Manager - Service Worker
// App shell (same-origin files): NETWORK-FIRST with a short timeout, cache
// as offline fallback — so a new upload reaches installed PWAs on the next
// start instead of being hidden behind the old cache forever.
// CDN libraries (pinned versions, never change): cache-first.
// All actual data (songs, setlists, PDFs) lives in IndexedDB, not here.

// The number after "-v" is the BUILD NUMBER shown in App-Info — bump it
// with every upload, that's the single place the version lives.
const CACHE_NAME = "songbase-shell-v28";
const NETWORK_TIMEOUT_MS = 3500;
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
        // cache: "reload" bypasses the browser's HTTP cache, otherwise the
        // new SW could precache the OLD app.js still sitting in HTTP cache.
        cache.addAll(SHELL_FILES.map((u) => new Request(u, { cache: "reload" }))).then(() =>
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

// Lets the page trigger activation of a waiting worker explicitly.
self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
  // App-Info asks the running worker which build it is.
  if (event.data === "GET_VERSION" && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ cacheName: CACHE_NAME });
  }
});

function networkFirst(request) {
  return caches.open(CACHE_NAME).then((cache) => {
    const network = fetch(request, { cache: "no-cache" }).then((response) => {
      if (response && response.ok) cache.put(request, response.clone());
      return response;
    });
    const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_TIMEOUT_MS));
    // Whichever comes first: fresh network response, or (after the timeout
    // / on network error) the cached copy. Stage use must never hang.
    return Promise.race([network.catch(() => null), timeout]).then((res) =>
      res || cache.match(request, { ignoreSearch: true })
        .then((cached) => cached || (request.mode === "navigate" ? cache.match("./index.html") : null))
        .then((cached) => cached || network)
    );
  });
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);

  if (url.origin === self.location.origin) {
    event.respondWith(networkFirst(event.request));
    return;
  }

  // Cross-origin (CDN libraries): cache-first, they are version-pinned.
  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});
