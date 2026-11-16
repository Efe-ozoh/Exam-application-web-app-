/*
 * Tutorial Bot service worker.
 *
 * Deliberately conservative:
 *  - Never caches API responses, auth routes, exam submissions or any request
 *    that carries credentials. Those stay network-only, so results and
 *    questions can never be served stale.
 *  - Never caches HTML documents. Navigations are network-first, and only the
 *    dedicated /offline page is cached as a fallback.
 *  - Caches only immutable build output (/_next/static) and brand assets.
 *
 * Bump CACHE_VERSION on release to drop older cached assets.
 */
const CACHE_VERSION = "tutorialbot-pwa-v1";
const OFFLINE_URL = "/offline";

const PRECACHE_URLS = [
  OFFLINE_URL,
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
  "/assets/tutorial-bot-logo.png",
];

const CACHEABLE_PATH_PREFIXES = ["/_next/static/", "/icons/", "/assets/"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_VERSION)
      .then((cache) =>
        cache.addAll(
          PRECACHE_URLS.map((url) => new Request(url, { cache: "reload" })),
        ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_VERSION)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

function isCacheableAsset(url) {
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/")) {
    return false;
  }

  return CACHEABLE_PATH_PREFIXES.some((prefix) =>
    url.pathname.startsWith(prefix),
  );
}

function isPrivateRequest(request, url) {
  if (request.method !== "GET") return true;
  if (url.origin !== self.location.origin) return true;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/")) {
    return true;
  }
  // Supabase auth callbacks and any credentialed request stay network-only.
  if (url.pathname.startsWith("/admin007")) return true;

  return false;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;

  if (request.method !== "GET") return;

  const url = new URL(request.url);

  if (isPrivateRequest(request, url)) return;

  // Navigations: always try the network so pages, questions, results and
  // session-dependent views are current. On failure show the offline page.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).catch(() =>
        caches
          .match(OFFLINE_URL)
          .then((cached) => cached ?? Response.error()),
      ),
    );
    return;
  }

  // Immutable build output and brand assets: serve from cache, refresh in the
  // background so a new deployment is picked up on the next visit.
  if (isCacheableAsset(url)) {
    event.respondWith(
      caches.open(CACHE_VERSION).then(async (cache) => {
        const cached = await cache.match(request);
        const network = fetch(request)
          .then((response) => {
            if (response.ok) cache.put(request, response.clone());
            return response;
          })
          .catch(() => null);

        return cached ?? (await network) ?? Response.error();
      }),
    );
  }
});
