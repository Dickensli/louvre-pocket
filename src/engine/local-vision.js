/**
 * On-Device Offline Visual Artwork Recognizer (Zero Dependencies, <25ms)
 *
 * Matches a captured JPEG camera snapshot or uploaded gallery photo against pre-computed
 * visual fingerprints (`museums/<id>/data/visual_fingerprints.json`) of the active museum's masterpieces using:
 * 1. Mean-centered RGB spatial grids (8x8 full + 6x6 inner-72% crop — handles warm museum lighting & frames)
 * 2. HSV color-palette histogram intersection (rotation/shift invariant)
 * 3. 64-bit structural gradient dHash (composition & luminance layout)
 * 4. Aspect-ratio compatibility + current-room spatial prior boost
 */

import { resolveMuseumPath } from "../museum-registry.js";

const indexCaches = new Map();
const indexPromises = new Map();

function b64ToBytes(b64) {
  if (typeof b64 !== "string" || !b64) return new Uint8Array(0);
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch (_err) {
    return new Uint8Array(0);
  }
}

function hexToBigInt(hex) {
  try {
    return BigInt(`0x${hex}`);
  } catch (_e) {
    return 0n;
  }
}

function popcount64(x) {
  let v = x;
  let c = 0;
  while (v > 0n) {
    v &= v - 1n;
    c += 1;
  }
  return c;
}

function loadVisualIndex(museumConfig) {
  const key = museumConfig?.id || "louvre";
  if (indexCaches.has(key)) return Promise.resolve(indexCaches.get(key));
  if (!indexPromises.has(key)) {
    const url = resolveMuseumPath(museumConfig, "data/visual_fingerprints.json");
    const promise = fetch(url)
      .then((resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.json();
      })
      .then((data) => {
        const list = (data.items || [])
          .filter((row) => row && row.id && row.g && row.g2 && row.h)
          .map((row) => ({
            id: row.id,
            r: String(row.r || ""),
            ar: Number(row.ar) || 1,
            g: b64ToBytes(row.g),
            g2: b64ToBytes(row.g2),
            h: b64ToBytes(row.h),
            dh: hexToBigInt(row.dh),
            dh2: hexToBigInt(row.dh2),
          }));
        if (list.length > 0) {
          indexCaches.set(key, list);
        } else {
          indexPromises.delete(key);
        }
        return list;
      })
      .catch(() => {
        indexPromises.delete(key);
        return [];
      });
    indexPromises.set(key, promise);
  }
  return indexPromises.get(key);
}

function loadBase64Image(jpegBase64) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("无法解析拍摄图片"));
    img.src = jpegBase64.startsWith("data:")
      ? jpegBase64
      : `data:image/jpeg;base64,${jpegBase64}`;
  });
}

function sampleRgbGrid(img, sx, sy, sw, sh, size) {
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, size, size);
  const data = ctx.getImageData(0, 0, size, size).data;
  const out = new Uint8Array(size * size * 3);
  for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
    out[j] = data[i];
    out[j + 1] = data[i + 1];
    out[j + 2] = data[i + 2];
  }
  return out;
}

function computeHsvHist(img, sx, sy, sw, sh) {
  const rgb = sampleRgbGrid(img, sx, sy, sw, sh, 32);
  const hBins = new Float32Array(16);
  const sBins = new Float32Array(4);
  const vBins = new Float32Array(4);
  const n = 32 * 32;
  for (let i = 0; i < rgb.length; i += 3) {
    const r = rgb[i] / 255;
    const g = rgb[i + 1] / 255;
    const b = rgb[i + 2] / 255;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const df = mx - mn;
    let h = 0;
    if (df !== 0) {
      if (mx === r) h = (60 * ((g - b) / df) + 360) % 360;
      else if (mx === g) h = (60 * ((b - r) / df) + 120) % 360;
      else h = (60 * ((r - g) / df) + 240) % 360;
    }
    const s = mx === 0 ? 0 : df / mx;
    const v = mx;
    hBins[Math.min(15, Math.floor(h / 22.5))] += 1;
    sBins[Math.min(3, Math.floor(s * 4))] += 1;
    vBins[Math.min(3, Math.floor(v * 4))] += 1;
  }
  const out = new Uint8Array(24);
  for (let i = 0; i < 16; i += 1) out[i] = Math.min(255, Math.round((hBins[i] / n) * 255));
  for (let i = 0; i < 4; i += 1) out[16 + i] = Math.min(255, Math.round((sBins[i] / n) * 255));
  for (let i = 0; i < 4; i += 1) out[20 + i] = Math.min(255, Math.round((vBins[i] / n) * 255));
  return out;
}

function computeDhash(img, sx, sy, sw, sh) {
  const c = document.createElement("canvas");
  c.width = 9;
  c.height = 8;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, 9, 8);
  const data = ctx.getImageData(0, 0, 9, 8).data;
  const gray = new Float32Array(72);
  for (let i = 0, j = 0; i < data.length; i += 4, j += 1) {
    gray[j] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  let bits = 0n;
  for (let y = 0; y < 8; y += 1) {
    const row = y * 9;
    for (let x = 0; x < 8; x += 1) {
      bits = (bits << 1n) | (gray[row + x] > gray[row + x + 1] ? 1n : 0n);
    }
  }
  return bits;
}

function normalizedGridSim(a, b) {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i += 1) {
    meanA += a[i];
    meanB += b[i];
  }
  meanA /= n;
  meanB /= n;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  let l1 = 0;
  for (let i = 0; i < n; i += 1) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    dot += da * db;
    normA += da * da;
    normB += db * db;
    l1 += Math.abs(a[i] - b[i]);
  }
  const cos = normA > 1 && normB > 1 ? (dot / Math.sqrt(normA * normB) + 1) / 2 : 0.5;
  const l1Sim = 1 - l1 / (n * 255);
  return 0.65 * cos + 0.35 * l1Sim;
}

function histIntersection(a, b) {
  let sumH = 0;
  let sumSV = 0;
  for (let i = 0; i < 16; i += 1) sumH += Math.min(a[i], b[i]);
  for (let i = 16; i < 24; i += 1) sumSV += Math.min(a[i], b[i]);
  return 0.6 * (sumH / 255) + 0.4 * (sumSV / 510);
}

function dhashSim(a, b) {
  return 1 - popcount64(a ^ b) / 64;
}

export async function identifyArtworkLocally(jpegBase64, catalog, currentRoom) {
  const index = await loadVisualIndex(catalog?.museumConfig);
  if (!index.length) {
    return {
      ok: false,
      error: "本地视觉指纹索引尚未加载，请先保持联网缓存一次或切到 API 识图。",
      matches: [],
    };
  }

  let img;
  try {
    img = await loadBase64Image(jpegBase64);
  } catch (err) {
    return { ok: false, error: err.message, matches: [] };
  }

  const w = img.naturalWidth || img.width || 1;
  const h = img.naturalHeight || img.height || 1;
  const ar = w / Math.max(1, h);

  // Extract full-frame + center-72% crop features to handle phone camera margins/frames
  const cx = Math.round(w * 0.14);
  const cy = Math.round(h * 0.14);
  const cw = Math.max(8, w - cx * 2);
  const ch = Math.max(8, h - cy * 2);

  const qFull = sampleRgbGrid(img, 0, 0, w, h, 8);
  const qInner = sampleRgbGrid(img, cx, cy, cw, ch, 6);
  const qHist = computeHsvHist(img, cx, cy, cw, ch);
  const qDh = computeDhash(img, 0, 0, w, h);
  const qDh2 = computeDhash(img, cx, cy, cw, ch);

  const curRoomNum = currentRoom ? String(currentRoom.room) : "";
  const curWing = currentRoom ? String(currentRoom.wing || "") : "";
  const curLevel = currentRoom ? String(currentRoom.level || "") : "";

  const scored = [];
  for (const fp of index) {
    const art = catalog.getMasterpieceById(fp.id);
    if (!art) continue;

    const simFull = normalizedGridSim(qFull, fp.g);
    const simInner = normalizedGridSim(qInner, fp.g2);
    const simHist = histIntersection(qHist, fp.h);
    const simStruct = Math.max(dhashSim(qDh, fp.dh), dhashSim(qDh2, fp.dh2));
    const arPenalty = Math.min(0.08, Math.abs(Math.log(Math.max(0.25, ar / Math.max(0.25, fp.ar)))) * 0.06);

    let roomBoost = 0;
    const inCurrentRoom = curRoomNum && fp.r === curRoomNum;
    if (inCurrentRoom) {
      roomBoost = 0.14;
    } else if (curWing && art.wing === curWing && String(art.level) === curLevel) {
      roomBoost = 0.04;
    }

    const rawScore =
      0.32 * simFull +
      0.28 * simInner +
      0.22 * simHist +
      0.18 * simStruct -
      arPenalty +
      roomBoost;

    scored.push({
      artwork: art,
      score: rawScore,
      visualScore: rawScore - roomBoost,
      inCurrentRoom: Boolean(inCurrentRoom),
    });
  }

  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 3).map((m) => ({
    ...m,
    confidencePct: Math.max(15, Math.min(99, Math.round((m.score - 0.35) * 145))),
  }));

  return {
    ok: top.length > 0,
    matches: top,
    autoLockRecommended:
      top.length > 0 && top[0].confidencePct >= 68 && top[0].visualScore >= 0.68,
  };
}
