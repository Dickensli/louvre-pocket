// Louvre Pocket Guide Service Worker (v3) — Auto-Updating Offline-First Cache + Audio/TTS Preservation
const CACHE_VERSION = "louvre-pocket-v2026-12-16-v3-r4";
const THUMB_CACHE = "louvre-thumbs-v1";
const AUDIO_CACHE = "louvre-audio-v2";
const TTS_CACHE = "louvre-tts-v1";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PRECACHE_ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./assets/icons/icon.svg",
  "./assets/icons/icon-192.png",
  "./assets/icons/icon-512.png",
  "./assets/icons/icon-maskable-512.png",
  "./assets/maps/niveau-1.svg",
  "./assets/maps/niveau0.svg",
  "./assets/maps/niveau1.svg",
  "./assets/maps/niveau2.svg",
  "./data/manifest.json",
  "./data/rooms.json",
  "./data/masterpieces.json",
  "./data/tour_route.json",
  "./data/catalog_index.json",
  "./data/visual_fingerprints.json",
  "./src/styles/tokens.css",
  "./src/styles/app.css",
  "./src/app.js",
  "./src/engine/storage.js",
  "./src/engine/connectivity.js",
  "./src/engine/transport.js",
  "./src/engine/gemini-bidi.js",
  "./src/engine/gemini-snap.js",
  "./src/engine/gemini-tts.js",
  "./src/engine/local-vision.js",
  "./src/engine/audio-worklet.js",
  "./src/engine/audio-player.js",
  "./src/engine/camera-lens.js",
  "./src/engine/positioning.js",
  "./src/engine/catalog.js",
  "./src/ui/dom.js",
  "./src/ui/walk-stage.js",
  "./src/ui/locator-drawer.js",
  "./src/ui/map-view.js",
  "./src/ui/tour-view.js",
  "./src/ui/footprint-view.js",
  "./src/ui/settings-modal.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then(async (cache) => {
      for (const asset of PRECACHE_ASSETS) {
        try {
          await cache.add(new Request(asset, { cache: "reload" }));
        } catch (_err) {
          // Allow partial install during dev; verify step reports exact coverage
        }
      }
      await self.skipWaiting();
    })
  );
});

self.addEventListener("activate", (event) => {
  const keep = new Set([CACHE_VERSION, THUMB_CACHE, AUDIO_CACHE, TTS_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !keep.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", (event) => {
  if (!event.data || typeof event.data !== "object") return;

  if (event.data.type === "VERIFY_OFFLINE_PACK") {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(CACHE_VERSION);
        let matchedAssets = 0;
        for (const asset of PRECACHE_ASSETS) {
          const hit = await cache.match(asset, { ignoreSearch: true });
          if (hit) matchedAssets += 1;
        }
        const [thumbCache, audioCache, ttsCache] = await Promise.all([
          caches.open(THUMB_CACHE),
          caches.open(AUDIO_CACHE),
          caches.open(TTS_CACHE),
        ]);
        const [thumbKeys, audioKeys, ttsKeys] = await Promise.all([
          thumbCache.keys(),
          audioCache.keys(),
          ttsCache.keys(),
        ]);
        if (event.source) {
          event.source.postMessage({
            type: "OFFLINE_PACK_STATUS",
            cacheVersion: CACHE_VERSION,
            cachedAssets: matchedAssets,
            expectedAssets: PRECACHE_ASSETS.length,
            cachedThumbs: thumbKeys.length,
            cachedAudio: audioKeys.length,
            cachedTts: ttsKeys.length,
            ready: matchedAssets === PRECACHE_ASSETS.length,
          });
        }
      })()
    );
  }

  if (event.data.type === "PREFETCH_AUDIO" && Array.isArray(event.data.urls)) {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(AUDIO_CACHE);
        let done = 0;
        const urls = event.data.urls.slice(0, 200);
        for (const u of urls) {
          if (typeof u !== "string" || !u.startsWith("./assets/audio/")) continue;
          try {
            const hit = await cache.match(u);
            if (hit) {
              done += 1;
              continue;
            }
            const resp = await fetch(u);
            if (resp && resp.ok) {
              await cache.put(u, resp);
              done += 1;
            }
          } catch (_err) {
            // Skip failed clip cleanly
          }
        }
        if (event.source) {
          event.source.postMessage({
            type: "AUDIO_PREFETCH_DONE",
            cached: done,
            total: urls.length,
          });
        }
      })()
    );
  }

  if (event.data.type === "PREFETCH_THUMBS" && Array.isArray(event.data.urls)) {
    event.waitUntil(
      (async () => {
        const cache = await caches.open(THUMB_CACHE);
        let done = 0;
        const urls = event.data.urls.slice(0, 180);
        for (const u of urls) {
          if (typeof u !== "string" || !u.startsWith("https://")) continue;
          try {
            const existing = await cache.match(u);
            if (existing) {
              done += 1;
              continue;
            }
            try {
              const resp = await fetch(u, { mode: "cors", credentials: "omit" });
              const ct = (resp.headers.get("content-type") || "").toLowerCase();
              if (resp.ok && ct.startsWith("image/")) {
                await cache.put(u, resp);
                done += 1;
              }
            } catch (_corsErr) {
              try {
                const opaque = await fetch(u, { mode: "no-cors" });
                if (opaque && opaque.type === "opaque") {
                  await cache.put(u, opaque);
                  done += 1;
                }
              } catch (_e2) {
                // Skip offline/transient failure cleanly
              }
            }
            await sleep(90);
          } catch (_e) {
            // Skip offline/transient failure cleanly
          }
        }
        if (event.source) {
          event.source.postMessage({
            type: "THUMBS_PREFETCH_DONE",
            cached: done,
            total: urls.length,
          });
        }
      })()
    );
  }
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Never cache live API / health / TTS generation probes
  if (
    url.pathname.includes("/api/") ||
    url.hostname === "generativelanguage.googleapis.com"
  ) {
    return;
  }

  // Wikimedia Commons PD thumbnails -> Cache-first
  if (
    url.hostname === "upload.wikimedia.org" ||
    url.hostname === "commons.wikimedia.org" ||
    url.hostname === "thumb.wikimedia.org"
  ) {
    event.respondWith(
      caches.open(THUMB_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        try {
          const resp = await fetch(req);
          const ct = (resp.headers.get("content-type") || "").toLowerCase();
          if (resp && (resp.type === "opaque" || (resp.ok && ct.startsWith("image/")))) {
            cache.put(req, resp.clone());
          }
          return resp;
        } catch (_err) {
          return new Response("", { status: 504 });
        }
      })
    );
    return;
  }

  // Local pre-generated offline MP3 guides -> dedicated AUDIO_CACHE
  if (url.origin === self.location.origin && url.pathname.includes("/assets/audio/")) {
    event.respondWith(
      caches.open(AUDIO_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        try {
          const net = await fetch(req);
          if (net && net.ok) {
            cache.put(req, net.clone());
          }
          return net;
        } catch (_err) {
          return new Response("Offline audio unavailable", { status: 503 });
        }
      })
    );
    return;
  }

  // Same-origin app shell HTML/JS/CSS -> Network-First (1.8s fast timeout) so updates apply on 1 refresh,
  // while falling back instantaneously to offline cache inside the museum.
  if (url.origin === self.location.origin) {
    const isAppCode =
      req.mode === "navigate" ||
      url.pathname.endsWith("/") ||
      url.pathname.endsWith("/index.html") ||
      url.pathname.endsWith(".js") ||
      url.pathname.endsWith(".css");

    if (isAppCode) {
      event.respondWith(
        caches.open(CACHE_VERSION).then(async (cache) => {
          const cached = await cache.match(req, { ignoreSearch: true });
          const netPromise = fetch(req, { cache: "no-cache" })
            .then((net) => {
              if (net && net.ok) {
                cache.put(req, net.clone());
              }
              return net;
            })
            .catch(() => null);

          if (!cached) {
            const net = await netPromise;
            if (net) return net;
            if (req.mode === "navigate") {
              const fallback = await cache.match("./index.html");
              if (fallback) return fallback;
            }
            return new Response("Offline", { status: 503 });
          }

          // Race network against a 1.8s museum timeout so slow/captive networks never block UI load
          const raced = await Promise.race([
            netPromise,
            sleep(1800).then(() => null),
          ]);
          return raced || cached;
        })
      );
      return;
    }

    // Large static Louvre data / SVG floorplans / icons -> Cache-first for zero-latency offline use
    event.respondWith(
      caches.open(CACHE_VERSION).then(async (cache) => {
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return hit;
        try {
          const net = await fetch(req);
          if (net && net.ok) {
            cache.put(req, net.clone());
          }
          return net;
        } catch (_err) {
          return new Response("Offline", { status: 503 });
        }
      })
    );
  }
});
