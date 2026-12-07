#!/usr/bin/env python3
"""Builds compact on-device offline visual fingerprints for all 180 Louvre masterpieces.

Computes lighting-robust color grids (full + inner 72% crop), HSV palette histograms,
and 64-bit structural dHash from Wikimedia Commons Public Domain thumbnails, storing all
180 entries in ~75 KB JSON (data/visual_fingerprints.json) for <25ms zero-network matching
on any phone via Canvas2D (src/engine/local-vision.js).

Usage:
  cd ~/louvre-guide-pwa
  uv run --with pillow python3 scripts/build_visual_index.py
"""
import asyncio
import base64
import io
import json
import math
import urllib.request
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
DATA_PATH = ROOT / "data" / "masterpieces.json"
OUT_PATH = ROOT / "data" / "visual_fingerprints.json"
UA = "LouvrePocketGuide/2.0 (Offline Educational Museum PWA; Wikimedia PD-Art Thumbnail Indexer)"


def extract_grid_b64(img: Image.Image, size: int) -> str:
    small = img.resize((size, size), Image.Resampling.BILINEAR).convert("RGB")
    raw = bytes(small.tobytes())
    return base64.b64encode(raw).decode("ascii")


def extract_hsv_hist_b64(img: Image.Image) -> str:
    small = img.resize((32, 32), Image.Resampling.BILINEAR).convert("RGB")
    h_bins = [0.0] * 16
    s_bins = [0.0] * 4
    v_bins = [0.0] * 4
    px = list(small.getdata())
    n = max(1, len(px))
    for r, g, b in px:
        rf, gf, bf = r / 255.0, g / 255.0, b / 255.0
        mx = max(rf, gf, bf)
        mn = min(rf, gf, bf)
        df = mx - mn
        if df == 0:
            h = 0.0
        elif mx == rf:
            h = (60 * ((gf - bf) / df) + 360) % 360
        elif mx == gf:
            h = (60 * ((bf - rf) / df) + 120) % 360
        else:
            h = (60 * ((rf - gf) / df) + 240) % 360
        s = 0.0 if mx == 0 else df / mx
        v = mx
        h_bins[min(15, int(h / 22.5))] += 1.0
        s_bins[min(3, int(s * 4))] += 1.0
        v_bins[min(3, int(v * 4))] += 1.0
    vec = [min(255, int(round(c / n * 255))) for c in (h_bins + s_bins + v_bins)]
    return base64.b64encode(bytes(vec)).decode("ascii")


def extract_dhash_hex(img: Image.Image) -> str:
    gray = img.resize((9, 8), Image.Resampling.BILINEAR).convert("L")
    px = list(gray.getdata())
    bits = 0
    for y in range(8):
        row = y * 9
        for x in range(8):
            bits = (bits << 1) | (1 if px[row + x] > px[row + x + 1] else 0)
    return f"{bits:016x}"


def compute_fingerprint(raw_bytes: bytes) -> dict:
    im = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
    w, h = im.size
    ar = round(w / max(1, h), 2)
    # Center 72% crop matches gallery photos with frames/walls cleanly
    cx0, cy0 = int(w * 0.14), int(h * 0.14)
    inner = im.crop((cx0, cy0, max(cx0 + 8, w - cx0), max(cy0 + 8, h - cy0)))
    return {
        "ar": ar,
        "g": extract_grid_b64(im, 8),
        "g2": extract_grid_b64(inner, 6),
        "h": extract_hsv_hist_b64(inner),
        "dh": extract_dhash_hex(im),
        "dh2": extract_dhash_hex(inner),
    }


def fetch_sync(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.read()


async def main():
    items = json.loads(DATA_PATH.read_text(encoding="utf-8"))
    existing = {}
    if OUT_PATH.is_file():
        try:
            old = json.loads(OUT_PATH.read_text(encoding="utf-8"))
            for row in old.get("items") or []:
                existing[row["id"]] = row
        except Exception:
            pass

    sem = asyncio.Semaphore(1)
    results = dict(existing)
    failed = []
    todo = [a for a in items if a["id"] not in results and (a.get("thumb") or "").startswith("https://")]
    print(f"Resuming visual fingerprints: {len(results)} cached, {len(todo)} remaining...")

    async def process_item(art):
        aid = art["id"]
        url = art.get("thumb") or ""
        async with sem:
            for attempt in range(4):
                try:
                    raw = await asyncio.to_thread(fetch_sync, url)
                    fp = compute_fingerprint(raw)
                    results[aid] = {"id": aid, "r": str(art.get("room") or ""), **fp}
                    await asyncio.sleep(0.42)
                    return
                except Exception as exc:
                    msg = str(exc)
                    if attempt == 3:
                        failed.append((aid, msg))
                        return
                    backoff = (2.5 * (attempt + 1)) if "429" in msg else (0.7 * (attempt + 1))
                    await asyncio.sleep(backoff)

    for art in todo:
        await process_item(art)
        if len(results) % 25 == 0:
            ordered = [results[a["id"]] for a in items if a["id"] in results]
            OUT_PATH.write_text(json.dumps({"version": 1, "count": len(ordered), "items": ordered}, separators=(",", ":")), encoding="utf-8")
    ordered = [results[a["id"]] for a in items if a["id"] in results]
    payload = {
        "version": 1,
        "count": len(ordered),
        "items": ordered,
    }
    OUT_PATH.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    print(f"Visual fingerprints built: {len(ordered)}/{len(items)} ({OUT_PATH.stat().st_size // 1024} KB), failed={len(failed)}")
    if failed:
        print("Sample failures:", failed[:5])


if __name__ == "__main__":
    asyncio.run(main())
