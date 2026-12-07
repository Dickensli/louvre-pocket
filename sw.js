// Museum Pocket Service Worker — Multi-Museum Offline-First Cache + Audio/TTS Preservation
const CACHE_VERSION = "museum-pocket-v2-r1";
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
  if (!match || (match[1] === "" && match[2] === "") || !total) {
    return new Response(buf, {
      status: 200,
      headers: {
        "Content-Type": fullResp.headers.get("content-type") || "audio/mpeg",
        "Accept-Ranges": "bytes",
        "Content-Length": String(total),
      },
    });
  }
  let start;
  let end;
  if (match[1] === "" && match[2] !== "") {
    const suffixLen = Number.parseInt(match[2], 10);
    if (Number.isNaN(suffixLen) || suffixLen <= 0) {
      return new Response("", {
        status: 416,
        headers: { "Content-Range": `bytes */${total}` },
      });
    }
    start = Math.max(0, total - suffixLen);
    end = total - 1;
  } else {
    start = Number.parseInt(match[1], 10);
    end = match[2] === "" ? total - 1 : Number.parseInt(match[2], 10);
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

function isSameOriginResponse(resp) {
  if (!resp || resp.type === "opaque" || resp.type === "error") return false;
  if (resp.url) {
    try {
      if (new URL(resp.url).origin !== self.location.origin) return false;
    } catch (_err) {
      return false;
    }
  }
  return true;
}

function isValidAudioResponse(resp, allow206 = false) {
  if (!isSameOriginResponse(resp)) return false;
  const okStatus = resp.status === 200 || (allow206 && resp.status === 206);
  if (!okStatus) return false;
  const ct = (resp.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("text/html")) return false;
  return ct.startsWith("audio/") || ct.includes("octet-stream") || ct === "";
}

async function isValidAssetResponse(url, req, resp) {
  if (!isSameOriginResponse(resp) || resp.status !== 200) return false;
  const ct = (resp.headers.get("content-type") || "").toLowerCase();
  const path = url.pathname.toLowerCase();

  if (path.endsWith(".js") || path.endsWith(".mjs")) {
    return (ct.includes("javascript") || ct.includes("ecmascript")) && !ct.includes("text/html");
  }
  if (path.endsWith(".css")) {
    return ct.includes("text/css") && !ct.includes("text/html");
  }
  if (path.endsWith(".json") || path.endsWith(".webmanifest")) {
    return (
      (ct.includes("json") || (path.endsWith(".webmanifest") && ct.includes("octet-stream"))) &&
      !ct.includes("text/html")
    );
  }
  if (path.endsWith(".svg")) {
    return ct.includes("svg") && !ct.includes("text/html");
  }
  if (/\.(png|jpe?g|webp|ico|gif)$/i.test(path)) {
    return ct.startsWith("image/") && !ct.includes("text/html");
  }
  if (path.endsWith(".mp3") || path.endsWith(".wav")) {
    return isValidAudioResponse(resp, false);
  }
  if ((req && req.mode === "navigate") || path.endsWith("/") || path.endsWith(".html")) {
    if (!ct.includes("text/html")) return false;
    try {
      const html = await resp.clone().text();
      return html.includes('id="walk-stage"');
    } catch (_err) {
      return false;
    }
  }
  return !ct.includes("text/html");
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
  "./src/version.js",
  "./src/museum-registry.js",
  "./src/engine/storage.js",
  "./src/engine/connectivity.js",
  "./src/engine/transport.js",
  "./src/engine/conversation.js",
  "./src/engine/echo-gate.js",
  "./src/engine/gemini-bidi.js",
  "./src/engine/gemini-snap.js",
  "./src/engine/gemini-transcribe.js",
  "./src/engine/gemini-tts.js",
  "./src/engine/local-vision.js",
  "./src/engine/mic.js",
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
  "./src/ui/e2e-panel.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then(async (cache) => {
      for (const asset of PRECACHE_ASSETS) {
        try {
          const req = new Request(asset, { cache: "reload" });
          const resp = await fetch(req);
          if (await isValidAssetResponse(new URL(asset, self.location.href), req, resp)) {
            await cache.put(asset, resp);
          }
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
            if (isValidAudioResponse(resp, false)) {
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
    let finishBgAudio = null;
    event.waitUntil(
      new Promise((resolve) => {
        finishBgAudio = resolve;
      })
    );
    event.respondWith(
      caches.open(AUDIO_CACHE).then(async (cache) => {
        let delegatedBg = false;
        try {
          const rangeHeader = req.headers.get("range");
          const cacheKeyUrl = url.origin + url.pathname;
          const hit = await cache.match(cacheKeyUrl);
          if (hit) {
            return rangeHeader ? buildRangeResponse(hit, rangeHeader) : hit;
          }
          const net = await fetch(req);
          if (isValidAudioResponse(net, false)) {
            cache.put(cacheKeyUrl, net.clone()).catch(() => {});
            return rangeHeader ? buildRangeResponse(net, rangeHeader) : net;
          }
          if (isValidAudioResponse(net, true) && net.status === 206) {
            // Keep SW alive via event.waitUntil while background-caching the full 200 MP3 for offline seeks
            delegatedBg = true;
            fetch(cacheKeyUrl)
              .then((full) => {
                if (isValidAudioResponse(full, false)) {
                  return cache.put(cacheKeyUrl, full).catch(() => {});
                }
              })
              .catch(() => {})
              .finally(() => finishBgAudio && finishBgAudio());
            return net;
          }
          if (net && (net.status === 404 || net.status === 416)) {
            return net;
          }
          return new Response("Offline audio unavailable", { status: 503 });
        } catch (_err) {
          return new Response("Offline audio unavailable", { status: 503 });
        } finally {
          if (!delegatedBg && finishBgAudio) finishBgAudio();
        }
      })
    );
    return;
  }

  // Same-origin app shell HTML/JS/CSS -> Network-First (1.8s fast timeout) so updates apply on 1 refresh,
  // while falling back instantaneously to offline cache inside the museum.
  // Strictly validates HTTP 200 + expected Content-Type to prevent captive-portal cache poisoning & 5xx overrides.
  if (url.origin === self.location.origin) {
    const isAppCode =
      req.mode === "navigate" ||
      url.pathname.endsWith("/") ||
      url.pathname.endsWith("/index.html") ||
      url.pathname.endsWith(".js") ||
      url.pathname.endsWith(".css");

    if (isAppCode) {
      let finishBgRefresh = null;
      event.waitUntil(
        new Promise((resolve) => {
          finishBgRefresh = resolve;
        })
      );
      event.respondWith(
        caches.open(CACHE_VERSION).then(async (cache) => {
          const cacheKey = req.mode === "navigate" ? "./index.html" : req;
          const cached = await cache.match(cacheKey, { ignoreSearch: true });
          const netPromise = fetch(req, { cache: "no-cache" })
            .then(async (net) => {
              if (!(await isValidAssetResponse(url, req, net))) {
                return null;
              }
              await cache.put(cacheKey, net.clone()).catch(() => {});
              return net;
            })
            .catch(() => null);
          netPromise.finally(() => finishBgRefresh && finishBgRefresh());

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
          if (await isValidAssetResponse(url, req, net)) {
            cache.put(req, net.clone()).catch(() => {});
            return net;
          }
          if (net && (net.status === 404 || net.status === 416)) {
            return net;
          }
          return new Response("Offline", { status: 503 });
        } catch (_err) {
          return new Response("Offline", { status: 503 });
        }
      })
    );
  }
});
