// Museum Pocket Service Worker — Multi-Museum Offline-First Cache + Audio/TTS Preservation
const CACHE_VERSION = "museum-pocket-v1-r3";
const THUMB_CACHE = "museum-thumbs-v1";
const AUDIO_CACHE = "museum-audio-v1";
const TTS_CACHE = "museum-tts-v1";
const ALLOWED_THUMB_HOSTS = new Set([
  "upload.wikimedia.org",
  "commons.wikimedia.org",
  "thumb.wikimedia.org",
]);

async function buildRangeResponse(fullResp, rangeHeader) {
  const buf = await fullResp.arrayBuffer();
  const total = buf.byteLength;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader || "").trim());
  if (!match || !total) {
    return new Response(buf, {
      status: 200,
      headers: {
        "Content-Type": fullResp.headers.get("content-type") || "audio/mpeg",
        "Accept-Ranges": "bytes",
        "Content-Length": String(total),
      },
    });
  }
  let start = match[1] === "" ? 0 : Number.parseInt(match[1], 10);
  let end = match[2] === "" ? total - 1 : Number.parseInt(match[2], 10);
  if (match[1] === "" && match[2] !== "") {
    const suffixLen = Number.parseInt(match[2], 10);
    start = Math.max(0, total - suffixLen);
    end = total - 1;
  }
  if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start >= total || start > end) {
    return new Response("", {
      status: 416,
      headers: { "Content-Range": `bytes */${total}` },
    });
  }
  end = Math.min(end, total - 1);
  const slice = buf.slice(start, end + 1);
  return new Response(slice, {
    status: 206,
    statusText: "Partial Content",
    headers: {
      "Content-Type": fullResp.headers.get("content-type") || "audio/mpeg",
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes ${start}-${end}/${total}`,
      "Content-Length": String(slice.byteLength),
    },
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PRECACHE_ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./assets/icons/icon.svg",
  "./assets/icons/icon-192.png",
  "./assets/icons/icon-512.png",
  "./assets/icons/icon-maskable-512.png",
  "./museums/index.json",
  "./museums/louvre/museum.json",
  "./museums/louvre/maps/niveau-1.svg",
  "./museums/louvre/maps/niveau0.svg",
  "./museums/louvre/maps/niveau1.svg",
  "./museums/louvre/maps/niveau2.svg",
  "./museums/louvre/data/manifest.json",
  "./museums/louvre/data/rooms.json",
  "./museums/louvre/data/masterpieces.json",
  "./museums/louvre/data/tour_route.json",
  "./museums/louvre/data/catalog_index.json",
  "./museums/louvre/data/visual_fingerprints.json",
  "./museums/orsay/museum.json",
  "./museums/orsay/maps/niveau0.svg",
  "./museums/orsay/maps/niveau2.svg",
  "./museums/orsay/maps/niveau5.svg",
  "./museums/orsay/data/manifest.json",
  "./museums/orsay/data/rooms.json",
  "./museums/orsay/data/masterpieces.json",
  "./museums/orsay/data/tour_route.json",
  "./museums/orsay/data/catalog_index.json",
  "./museums/orsay/data/visual_fingerprints.json",
  "./src/styles/tokens.css",
  "./src/styles/app.css",
  "./src/app.js",
  "./src/museum-registry.js",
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
  "./src/ui/sim-panel.js",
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
        const urls = event.data.urls.slice(0, 400);
        const audioPathRx = /^\.\/(?:museums\/[a-z0-9_-]+\/audio|assets\/audio)\/[A-Za-z0-9_.-]+\.mp3$/;
        for (const u of urls) {
          if (typeof u !== "string" || u.includes("..") || !audioPathRx.test(u)) continue;
          try {
            const hit = await cache.match(u);
            if (hit) {
              done += 1;
              continue;
            }
            const resp = await fetch(u);
            if (resp && resp.status === 200) {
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
        const urls = event.data.urls.slice(0, 200);
        for (const u of urls) {
          if (typeof u !== "string") continue;
          let parsedThumb;
          try {
            parsedThumb = new URL(u);
          } catch (_urlErr) {
            continue;
          }
          if (parsedThumb.protocol !== "https:" || !ALLOWED_THUMB_HOSTS.has(parsedThumb.hostname)) continue;
          try {
            const existing = await cache.match(u);
            if (existing) {
              done += 1;
              continue;
            }
            try {
              const resp = await fetch(u, { mode: "cors", credentials: "omit" });
              const ct = (resp.headers.get("content-type") || "").toLowerCase();
              if (resp.status === 200 && ct.startsWith("image/")) {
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
  if (ALLOWED_THUMB_HOSTS.has(url.hostname)) {
    event.respondWith(
      caches.open(THUMB_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        try {
          const resp = await fetch(req);
          const ct = (resp.headers.get("content-type") || "").toLowerCase();
          if (resp && (resp.type === "opaque" || (resp.status === 200 && ct.startsWith("image/")))) {
            cache.put(req, resp.clone()).catch(() => {});
          }
          return resp;
        } catch (_err) {
          return new Response("", { status: 504 });
        }
      })
    );
    return;
  }

  // Local pre-generated offline MP3 guides across all museum packs -> dedicated AUDIO_CACHE
  // Properly handles HTTP Range (206 Partial Content) requests from <audio> elements without crashing cache.put!
  if (
    url.origin === self.location.origin &&
    url.pathname.includes("/audio/") &&
    url.pathname.endsWith(".mp3")
  ) {
    event.respondWith(
      caches.open(AUDIO_CACHE).then(async (cache) => {
        const rangeHeader = req.headers.get("range");
        const cacheKeyUrl = url.origin + url.pathname;
        const hit = await cache.match(cacheKeyUrl);
        if (hit) {
          return rangeHeader ? buildRangeResponse(hit, rangeHeader) : hit;
        }
        try {
          const net = await fetch(req);
          if (net && net.status === 200) {
            cache.put(cacheKeyUrl, net.clone()).catch(() => {});
            return rangeHeader ? buildRangeResponse(net, rangeHeader) : net;
          }
          if (net && net.status === 206) {
            // Background-fetch the full 200 file so subsequent offline plays & seeks work seamlessly
            fetch(cacheKeyUrl)
              .then((full) => {
                if (full && full.status === 200) {
                  cache.put(cacheKeyUrl, full).catch(() => {});
                }
              })
              .catch(() => {});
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
          const cacheKey = req.mode === "navigate" ? "./index.html" : req;
          const cached = await cache.match(cacheKey, { ignoreSearch: true });
          const netPromise = fetch(req, { cache: "no-cache" })
            .then((net) => {
              if (net && net.status === 200) {
                cache.put(cacheKey, net.clone()).catch(() => {});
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

    // Large static museum pack data / SVG floorplans / icons -> Cache-first for zero-latency offline use
    event.respondWith(
      caches.open(CACHE_VERSION).then(async (cache) => {
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return hit;
        try {
          const net = await fetch(req);
          if (net && net.status === 200) {
            cache.put(req, net.clone()).catch(() => {});
          }
          return net;
        } catch (_err) {
          return new Response("Offline", { status: 503 });
        }
      })
    );
  }
});
