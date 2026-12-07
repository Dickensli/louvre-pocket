#!/usr/bin/env python3
"""Builds compact on-device offline visual fingerprints for any Museum Pocket pack.

Computes lighting-robust RGB grids (full + inner 72% crop), HSV palette histograms,
and 64-bit structural dHash from Wikimedia Commons Public Domain thumbnails, saving
into `museums/<id>/data/visual_fingerprints.json` for <25ms zero-network phone matching.

Usage:
  uv run --with pillow python3 scripts/build_visual_index.py --museum louvre
  uv run --with pillow python3 scripts/build_visual_index.py --museum orsay
  uv run --with pillow python3 scripts/build_visual_index.py --museum all
"""
import argparse
import asyncio
import base64
import io
import json
import urllib.error
import urllib.request
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
MUSEUMS_DIR = ROOT / "museums"
UA = "MuseumPocket/1.0 (https://github.com/Dickensli/museum-pocket; offline-museum-indexer) Python-urllib/3"


def extract_grid_b64(img: Image.Image, size: int) -> str:
    small = img.resize((size, size), Image.Resampling.BILINEAR).convert("RGB")
    return base64.b64encode(bytes(small.tobytes())).decode("ascii")


def extract_hsv_hist_b64(img: Image.Image) -> str:
    small = img.resize((32, 32), Image.Resampling.BILINEAR).convert("RGB")
    raw = small.tobytes()
    h_bins = [0.0] * 16
    s_bins = [0.0] * 4
    v_bins = [0.0] * 4
    n = max(1, len(raw) // 3)
    for i in range(0, len(raw), 3):
        rf, gf, bf = raw[i] / 255.0, raw[i + 1] / 255.0, raw[i + 2] / 255.0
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
    px = gray.tobytes()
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
    with urllib.request.urlopen(req, timeout=15) as resp:
        return resp.read()


async def build_for_museum(museum_id: str):
    data_path = MUSEUMS_DIR / museum_id / "data" / "masterpieces.json"
    out_path = MUSEUMS_DIR / museum_id / "data" / "visual_fingerprints.json"
    items = json.loads(data_path.read_text(encoding="utf-8"))
    existing = {}
    if out_path.is_file():
        try:
            old = json.loads(out_path.read_text(encoding="utf-8"))
            for row in old.get("items") or []:
                existing[row["id"]] = row
        except Exception:
            pass

    results = dict(existing)
    failed = []
    todo = [a for a in items if a["id"] not in results and (a.get("thumb") or "").startswith("https://")]
    print(f"[{museum_id}] Resuming visual fingerprints: {len(results)} cached, {len(todo)} remaining...", flush=True)

    for idx, art in enumerate(todo, 1):
        aid = art["id"]
        url = art.get("thumb") or ""
        for attempt in range(4):
            try:
                raw = await asyncio.to_thread(fetch_sync, url)
                fp = compute_fingerprint(raw)
                results[aid] = {"id": aid, "r": str(art.get("room") or ""), **fp}
                await asyncio.sleep(1.1)
                break
            except urllib.error.HTTPError as exc:
                retry_after = exc.headers.get("Retry-After") if exc.headers else None
                if attempt == 3:
                    failed.append((aid, f"HTTP {exc.code}: {exc.reason}"))
                    break
                if exc.code == 429:
                    wait_s = float(retry_after) if (retry_after and retry_after.isdigit()) else (4.0 * (attempt + 1))
                    await asyncio.sleep(min(20.0, wait_s))
                elif exc.code == 404 and "/500px-" in url:
                    url = url.replace("/500px-", "/330px-")
                    await asyncio.sleep(0.8)
                else:
                    await asyncio.sleep(1.2 * (attempt + 1))
            except Exception as exc:
                if attempt == 3:
                    failed.append((aid, str(exc)))
                    break
                await asyncio.sleep(1.2 * (attempt + 1))

        if idx % 10 == 0 or idx == len(todo):
            ordered = [results[a["id"]] for a in items if a["id"] in results]
            out_path.write_text(json.dumps({"version": 1, "count": len(ordered), "items": ordered}, separators=(",", ":")), encoding="utf-8")
            print(f"[{museum_id}] [{idx}/{len(todo)}] cached={len(ordered)}/{len(items)}, failed={len(failed)}", flush=True)

    ordered = [results[a["id"]] for a in items if a["id"] in results]
    out_path.write_text(json.dumps({"version": 1, "count": len(ordered), "items": ordered}, separators=(",", ":")), encoding="utf-8")
    print(f"[{museum_id}] Done: {len(ordered)}/{len(items)} ({out_path.stat().st_size // 1024} KB), failed={len(failed)}", flush=True)


async def main():
    parser = argparse.ArgumentParser(description="Build offline visual fingerprints for Museum Pocket packs")
    parser.add_argument("--museum", default="all", help="Museum ID (louvre, orsay) or 'all'")
    args = parser.parse_args()
    reg = json.loads((MUSEUMS_DIR / "index.json").read_text(encoding="utf-8"))
    ids = [m["id"] for m in reg.get("museums", [])] if args.museum == "all" else [args.museum]
    for mid in ids:
        await build_for_museum(mid)


if __name__ == "__main__":
    asyncio.run(main())
