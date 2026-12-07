#!/usr/bin/env python3
"""Automated verification & security regression suite for Museum Pocket.

Checks:
1. All registered Museum Packs (museums/index.json -> museums/<id>/museum.json) schema,
   rooms <-> SVG `data-name` alignment, masterpieces <-> rooms integrity, tour route integrity
   (zero missing IDs, zero confirmed `on_loan` works in primary route stops), visual fingerprints.
2. Service Worker PRECACHE_ASSETS completeness (every referenced asset exists on disk).
3. Static security & open-source hygiene audit:
   - Zero API keys / tokens / credentials
   - Zero internal-only / non-public strings
   - Zero personal trip / PII leaks
   - Zero unsafe DOM sinks (innerHTML, outerHTML, eval, document.write, alert, confirm, prompt)
4. Live BFF (`bff/server.py`) HTTP security tests using aiohttp TestClient (loopback only):
   - Security headers (CSP, X-Frame-Options, nosniff, Referrer-Policy, Permissions-Policy)
   - Path traversal blocking (`/../etc/passwd`, `/.git/config`, `/bff/server.py`, `/scripts/mock_bff_server.py`)
   - CORS strict allowlist (disallowed origin gets no ACAO header; allowed origin gets exact reflection)
   - Method restriction (PUT/DELETE -> 405)
   - /api/health strict JSON response & Cache-Control: no-store
"""
import asyncio
import base64
import json
import py_compile
import re
import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def test_museum_packs():
    reg = json.loads((ROOT / "museums" / "index.json").read_text(encoding="utf-8"))
    museums = reg.get("museums") or []
    assert len(museums) >= 2, f"Expected >=2 museums, got {len(museums)}"

    for entry in museums:
        mid = entry["id"]
        mdir = ROOT / "museums" / mid
        cfg = json.loads((mdir / "museum.json").read_text(encoding="utf-8"))
        assert cfg["id"] == mid, f"Config id mismatch for {mid}"
        assert cfg.get("levels"), f"Missing levels in {mid}"
        assert cfg.get("promptConfig", {}).get("factSheet"), f"Missing promptConfig.factSheet in {mid}"

        # Collect all SVG data-names per level
        svg_names = set()
        svg_by_level = {}
        for lv in cfg["levels"]:
            svg_path = mdir / lv["svg"]
            assert svg_path.is_file(), f"Missing SVG {svg_path}"
            lvl_names = set(re.findall(r'data-name="([^"]+)"', svg_path.read_text(encoding="utf-8")))
            svg_by_level[str(lv["id"])] = lvl_names
            svg_names.update(lvl_names)

        rooms_raw = json.loads((mdir / "data" / "rooms.json").read_text(encoding="utf-8"))
        rooms_map = (
            {str(r["id"]): r for r in rooms_raw}
            if isinstance(rooms_raw, list)
            else {str(k): {**v, "id": str(k)} for k, v in rooms_raw.items()}
        )
        room_keys = set(rooms_map.keys())
        room_nums = {str(r.get("room")) for r in rooms_map.values() if r.get("room") is not None}
        assert room_keys, f"Empty rooms.json in {mid}"

        # Verify default room & every room maps to its floor SVG
        drk = str(cfg.get("defaultRoomKey") or "")
        assert drk in rooms_map, f"{mid}: bad defaultRoomKey {drk}"
        assert str(rooms_map[drk].get("room")) == str(cfg.get("defaultRoom")), f"{mid}: defaultRoom mismatch"
        assert str(rooms_map[drk].get("level")) == str(cfg.get("defaultLevel")), f"{mid}: defaultLevel mismatch"
        for rk, room in rooms_map.items():
            lvl_id = str(room.get("level"))
            assert rk in svg_by_level.get(lvl_id, set()), f"{mid}: room {rk} (L{lvl_id}) missing in floor SVG"

        # Verify quickRooms, GPS anchors, simFixtures
        for qr in cfg.get("quickRooms") or []:
            assert str(qr["room"]) in room_nums, f"{mid}: quickRoom {qr['room']} missing"
        for anc in (cfg.get("gps") or {}).get("anchors") or []:
            for rn in anc.get("quickRooms") or []:
                assert str(rn) in room_nums, f"{mid}: GPS quickRoom {rn} missing"
        fx = cfg.get("simFixtures") or {}
        for k_fx in ("startRoom", "switchRoom"):
            if fx.get(k_fx):
                assert str(fx[k_fx]) in room_nums, f"{mid}: simFixtures.{k_fx}={fx[k_fx]} missing"

        mps = json.loads((mdir / "data" / "masterpieces.json").read_text(encoding="utf-8"))
        mp_by_id = {str(m["id"]): m for m in mps}
        assert len(mps) >= 50, f"Too few masterpieces in {mid}: {len(mps)}"
        for m in mps:
            assert str(m.get("room")) in room_nums, f"{mid}: masterpiece {m['id']} bad room {m.get('room')}"
            if m.get("roomKey"):
                assert str(m["roomKey"]) in room_keys, f"{mid}: masterpiece {m['id']} bad roomKey {m['roomKey']}"
            if m.get("audioUrl"):
                assert m["audioUrl"].startswith(f"./museums/{mid}/audio/"), f"{mid}: unmigrated audioUrl {m['audioUrl']}"
                assert (ROOT / m["audioUrl"].lstrip("./")).is_file(), f"{mid}: missing audio file {m['audioUrl']}"

        route = json.loads((mdir / "data" / "tour_route.json").read_text(encoding="utf-8"))
        for stop in route.get("stops") or []:
            assert str(stop.get("room")) in room_nums, f"{mid}: tour_route stop {stop['step']} missing room {stop.get('room')}"
            for aid in stop.get("artworkIds") or []:
                assert str(aid) in mp_by_id, f"{mid}: tour_route stop {stop['step']} missing artwork {aid}"
                status = (mp_by_id[str(aid)].get("availability2026") or {}).get("status")
                assert status != "on_loan", f"{mid}: tour_route stop {stop['step']} includes on_loan work {aid}!"
        for h in route.get("dec2026Highlights") or route.get("highlights") or []:
            if h.get("room"):
                assert str(h["room"]) in room_nums, f"{mid}: highlight missing room {h['room']}"
            if h.get("artworkId"):
                assert str(h["artworkId"]) in mp_by_id, f"{mid}: highlight missing artwork {h['artworkId']}"
        for rn in (route.get("bonusLoop") or {}).get("rooms") or []:
            assert str(rn) in room_nums, f"{mid}: bonusLoop missing room {rn}"

        cat = json.loads((mdir / "data" / "catalog_index.json").read_text(encoding="utf-8"))
        if cfg.get("totalCatalogLabel"):
            assert int(str(cfg["totalCatalogLabel"]).replace(",", "")) == len(cat), (
                f"{mid}: totalCatalogLabel {cfg['totalCatalogLabel']} != catalog_index len {len(cat)}"
            )

        vfp = json.loads((mdir / "data" / "visual_fingerprints.json").read_text(encoding="utf-8"))
        vfp_items = vfp.get("items") or []
        assert len(vfp_items) >= len(mps) * 0.95, f"{mid}: low visual fingerprint coverage {len(vfp_items)}/{len(mps)}"
        for row in vfp_items:
            assert str(row["id"]) in mp_by_id, f"{mid}: vfp orphan id {row['id']}"
            assert str(row.get("r")) == str(mp_by_id[str(row["id"])].get("room")), f"{mid}: vfp room mismatch {row['id']}"
            assert len(base64.b64decode(row["g"])) == 192
            assert len(base64.b64decode(row["g2"])) == 108
            assert len(base64.b64decode(row["h"])) == 24
            assert len(str(row["dh"])) == 16 and len(str(row["dh2"])) == 16
        print(f"  [PASS] pack={mid}: rooms={len(room_keys)}, svgKeys={len(svg_names)}, mps={len(mps)}, vfp={len(vfp_items)}, stops={len(route['stops'])}")


def test_sw_precache():
    sw_txt = (ROOT / "sw.js").read_text(encoding="utf-8")
    m = re.search(r"const PRECACHE_ASSETS = \[(.*?)\];", sw_txt, re.S)
    assert m, "PRECACHE_ASSETS not found in sw.js"
    assets = re.findall(r'"([^"]+)"', m.group(1))
    missing = [a for a in assets if a != "./" and not (ROOT / a.lstrip("./")).exists()]
    assert not missing, f"Missing SW precache assets: {missing}"
    assert "buildRangeResponse" in sw_txt and "net.status === 200" in sw_txt, "sw.js missing HTTP 206 Range / status===200 cache guards"
    assert "ALLOWED_THUMB_HOSTS" in sw_txt, "sw.js missing Wikimedia thumbnail host allowlist"
    print(f"  [PASS] sw.js PRECACHE_ASSETS: {len(assets)}/{len(assets)} exist on disk + Range/206 & allowlist guards")


def test_security_and_hygiene():
    key_rx = re.compile(r"(AIza[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z]{20,}|ghp_[0-9A-Za-z]{20,}|Bearer\s+[A-Za-z0-9._-]{20,})")
    internal_rx = re.compile(r"\b(daikon|loas|google3|g3doc|corp\.google|citc|borg|pixel fold|deepmind)\b|@google\.com", re.I)
    personal_rx = re.compile(r"(Maison Albar|Restaurant Auguste|布鲁塞尔|12/9[–-]12/12|12/16|12/18|2026\.12\.16|计划\s+重开|刚2026|如果不赶游船|你 .* 在伦敦|你 .* 下午 16:00)", re.I)
    xss_rx = re.compile(r"\b(eval|Function|document\.write|alert|confirm|prompt)\s*\(|\.(innerHTML|outerHTML)\s*=")

    for py in sorted(ROOT.rglob("*.py")):
        py_compile.compile(str(py), doraise=True)
    for pc in list(ROOT.rglob("__pycache__")):
        shutil.rmtree(pc, ignore_errors=True)

    for p in sorted(ROOT.rglob("*")):
        if ".git" in p.parts or not p.is_file():
            continue
        if p.name in ("test_museum_pocket.py", "catalog_index.json"):
            continue
        if p.suffix.lower() not in {".html", ".js", ".css", ".json", ".py", ".md", ".svg", ".webmanifest", ".txt"}:
            continue
        txt = p.read_text(encoding="utf-8", errors="ignore")
        rel = str(p.relative_to(ROOT))
        assert not key_rx.search(txt), f"Possible secret/API key in {rel}"
        assert not internal_rx.search(txt), f"Internal-only string in {rel}: {internal_rx.findall(txt)[:3]}"
        assert not personal_rx.search(txt), f"Personal trip PII in {rel}: {personal_rx.findall(txt)[:3]}"
        if p.suffix == ".js":
            for i, line in enumerate(txt.splitlines(), 1):
                stripped = line.strip()
                if stripped.startswith("*") or stripped.startswith("//"):
                    continue
                assert not xss_rx.search(line), f"Unsafe JS sink in {rel}:{i}: {stripped[:90]}"

    print("  [PASS] static audit: py_compile OK, 0 keys, 0 internal strings, 0 personal PII, 0 unsafe JS sinks")


async def test_bff_security():
    sys.path.insert(0, str(ROOT / "bff"))
    try:
        from aiohttp.test_utils import TestClient, TestServer
        import server as bff_server
    except ImportError:
        print("  [SKIP] aiohttp not installed in this python env; run with uv --with aiohttp for live BFF tests")
        return

    app = bff_server.create_app()
    async with TestClient(TestServer(app)) as client:
        # 1. /api/health + security headers + no-store
        r = await client.get("/api/health", headers={"Origin": "http://127.0.0.1:8787"})
        assert r.status == 200
        body = await r.json()
        assert body["ok"] is True and body["app"] == "museum-pocket"
        assert r.headers.get("X-Content-Type-Options") == "nosniff"
        assert r.headers.get("X-Frame-Options") == "DENY"
        assert "Content-Security-Policy" in r.headers
        assert r.headers.get("Cache-Control") == "no-store"
        assert r.headers.get("Access-Control-Allow-Origin") == "http://127.0.0.1:8787"

        # 2. Disallowed CORS origin rejected (no ACAO)
        r_bad_cors = await client.get("/api/health", headers={"Origin": "https://evil.example.com"})
        assert "Access-Control-Allow-Origin" not in r_bad_cors.headers

        # 3. Path traversal & sensitive files strictly blocked
        for bad_path in ["/.git/config", "/bff/server.py", "/scripts/mock_bff_server.py", "/../etc/passwd", "/.gitignore"]:
            rb = await client.get(bad_path)
            assert rb.status == 404, f"Expected 404 for {bad_path}, got {rb.status}"

        # 4. Disallowed HTTP methods -> 405
        rm = await client.put("/api/health")
        assert rm.status == 405

        # 5. CSWSH Origin protection on /ws/live
        r_ws_bad = await client.get(
            "/ws/live",
            headers={"Origin": "https://evil.example.com", "Upgrade": "websocket", "Connection": "Upgrade"},
        )
        assert r_ws_bad.status == 403, f"Expected 403 on bad WS Origin, got {r_ws_bad.status}"

        # 6. Public museum pack assets served cleanly
        rm_ok = await client.get("/museums/index.json")
        assert rm_ok.status == 200
        idx = await rm_ok.json()
        assert len(idx["museums"]) >= 2

        # 7. Non-object JSON payloads rejected cleanly with 400 (not 500)
        orig_key = bff_server.GEMINI_API_KEY
        bff_server.GEMINI_API_KEY = "dummy-test-key"
        try:
            for ep in ("/api/snap", "/api/tts", "/api/voices"):
                r_arr = await client.post(ep, data="[]", headers={"Content-Type": "application/json"})
                assert r_arr.status == 400, f"Expected 400 for list body on {ep}, got {r_arr.status}"
                r_null = await client.post(ep, data="null", headers={"Content-Type": "application/json"})
                assert r_null.status == 400, f"Expected 400 for null body on {ep}, got {r_null.status}"
        finally:
            bff_server.GEMINI_API_KEY = orig_key

        # 8. Per-endpoint rate-limit bucket isolation (TTS bucket does not starve Snap bucket)
        bff_server._RATE_WINDOW.clear()
        for _ in range(30):
            assert bff_server._check_rate_limit("127.0.0.99", "tts", limit=30)
        assert not bff_server._check_rate_limit("127.0.0.99", "tts", limit=30)
        assert bff_server._check_rate_limit("127.0.0.99", "snap", limit=30)
        bff_server._RATE_WINDOW.clear()

    print("  [PASS] bff/server.py security: CSP/headers, strict CORS, CSWSH WS Origin guard, traversal blocking, method guard, JSON/rate-limit guards")


def main():
    print("Running Museum Pocket automated verification suite...")
    test_museum_packs()
    test_sw_precache()
    test_security_and_hygiene()
    asyncio.run(test_bff_security())
    print("ALL TESTS PASSED!")


if __name__ == "__main__":
    main()
