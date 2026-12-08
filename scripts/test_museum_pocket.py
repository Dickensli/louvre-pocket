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
import os
import py_compile
import re
import shutil
import socket
import subprocess
import sys
import tempfile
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
    assert "buildRangeResponse" in sw_txt and "isValidAssetResponse" in sw_txt and "isValidAudioResponse" in sw_txt, (
        "sw.js missing HTTP 206 Range / Content-Type anti-poisoning guards"
    )
    assert 'match[1] === "" && match[2] === ""' in sw_txt, "sw.js missing invalid bytes=- Range guard"
    assert "event.waitUntil(" in sw_txt, "sw.js missing event.waitUntil for background caching"
    assert "ALLOWED_THUMB_HOSTS" in sw_txt, "sw.js missing Wikimedia thumbnail host allowlist"
    ver_js = (ROOT / "src" / "version.js").read_text(encoding="utf-8")
    mv_app = re.search(r'export const APP_VERSION\s*=\s*"([^"]+)"', ver_js)
    mv_sw = re.search(r'const CACHE_VERSION\s*=\s*"([^"]+)"', sw_txt)
    assert mv_app and mv_sw and mv_app.group(1) == mv_sw.group(1), (
        f"Version mismatch: APP_VERSION={mv_app and mv_app.group(1)!r} vs CACHE_VERSION={mv_sw and mv_sw.group(1)!r}"
    )
    print(f"  [PASS] sw.js PRECACHE_ASSETS: {len(assets)}/{len(assets)} exist on disk + Range/206, Content-Type & waitUntil guards")


def test_security_and_hygiene():
    key_rx = re.compile(r"(AIza[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z._-]{20,}|sk-[0-9A-Za-z]{20,}|ghp_[0-9A-Za-z]{20,}|Bearer\s+[A-Za-z0-9._-]{20,})")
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

        # 3. Path traversal, sensitive files, null-byte & overlong paths strictly blocked (404, never 500)
        for bad_path in [
            "/.git/config",
            "/bff/server.py",
            "/scripts/mock_bff_server.py",
            "/../etc/passwd",
            "/.gitignore",
            "/src/app.js%00.png",
            "/museums/louvre/data/rooms.json%00",
            "/src/" + ("a" * 300) + ".js",
        ]:
            rb = await client.get(bad_path)
            assert rb.status == 404, f"Expected 404 for {bad_path[:48]}, got {rb.status}"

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
            for ep in ("/api/snap", "/api/tts", "/api/transcribe", "/api/voices"):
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

        # 9. Malformed nested JSON shapes, malformed upstream shapes, and WS 1008 close-code propagation
        from aiohttp import web

        upstream_state = {"snap": {"candidates": [{"content": {"parts": [{"text": "ok"}]}}]}, "tts": {"steps": []}}

        async def mock_gen(req):
            if "gemini-4-hydrogen" in req.path and upstream_state.get("hydrogen_503"):
                return web.json_response({"error": {"code": 503, "message": "Overloaded"}}, status=503)
            return web.json_response(upstream_state["snap"])

        async def mock_tts(_req):
            return web.json_response(upstream_state["tts"])

        async def mock_ws(req):
            ws = web.WebSocketResponse()
            await ws.prepare(req)
            await ws.close(code=1008, message=b"Policy violation")
            return ws

        up_app = web.Application()
        up_app.router.add_post("/{tail:.*}", mock_gen)
        up_app.router.add_get("/ws", mock_ws)
        tts_app = web.Application()
        tts_app.router.add_post("/interactions", mock_tts)

        orig_key = bff_server.GEMINI_API_KEY
        orig_http = bff_server.PUBLIC_GEMINI_HTTP
        orig_inter = bff_server.PUBLIC_GEMINI_INTERACTIONS
        orig_ws = bff_server.PUBLIC_GEMINI_WS
        async with TestServer(up_app) as up_srv, TestServer(tts_app) as tts_srv:
            bff_server.GEMINI_API_KEY = "dummy-test-key"
            bff_server.PUBLIC_GEMINI_HTTP = str(up_srv.make_url("/models"))
            bff_server.PUBLIC_GEMINI_INTERACTIONS = str(tts_srv.make_url("/interactions"))
            bff_server.PUBLIC_GEMINI_WS = str(up_srv.make_url("/ws")).replace("http://", "ws://")
            try:
                bff_server._RATE_WINDOW.clear()
                for payload in (
                    {"prompt": "hi", "history": 123},
                    {"prompt": "hi", "history": "abc"},
                    {"prompt": "hi", "imagesBase64": 123},
                    {"prompt": "hi", "history": [None]},
                    {"prompt": "hi", "history": [{"role": "user", "parts": 123}]},
                    {"prompt": "hi", "history": [{"role": "user", "parts": {"text": "x"}}]},
                ):
                    rs = await client.post("/api/snap", json=payload)
                    assert rs.status < 500, f"Unexpected 5xx ({rs.status}) on /api/snap payload {payload}"

                upstream_state["snap"] = {"candidates": [{"content": "not-a-dict"}]}
                rs_bad_up = await client.post("/api/snap", json={"prompt": "hi"})
                assert rs_bad_up.status in (200, 502), f"Unexpected {rs_bad_up.status} on non-dict upstream content"

                upstream_state["hydrogen_503"] = True
                upstream_state["snap"] = {"candidates": [{"content": {"parts": [{"text": "fallback ok"}]}}]}
                try:
                    rs_503_fb = await client.post("/api/snap", json={"prompt": "hi"})
                    assert rs_503_fb.status == 200, f"Expected 200 failover on 503, got {rs_503_fb.status}"
                    rs_503_body = await rs_503_fb.json()
                    assert rs_503_body.get("ok") is True and rs_503_body.get("answer") == "fallback ok"
                finally:
                    upstream_state["hydrogen_503"] = False

                upstream_state["tts"] = {"steps": [None]}
                rt_bad1 = await client.post("/api/tts", json={"text": "hello"})
                assert rt_bad1.status == 502, f"Expected 502 on null TTS step, got {rt_bad1.status}"

                upstream_state["tts"] = {"steps": [{"type": "model_output", "content": [None]}]}
                rt_bad2 = await client.post("/api/tts", json={"text": "hello"})
                assert rt_bad2.status == 502, f"Expected 502 on null TTS content, got {rt_bad2.status}"

                # Cross-site simple-POST CSRF (disallowed Origin or non-JSON Content-Type) strictly rejected
                for ep, raw_body in (
                    ("/api/snap", '{"prompt":"hi"}'),
                    ("/api/tts", '{"text":"hello"}'),
                    ("/api/transcribe", '{"audioBase64":"dGVzdA==","mimeType":"audio/wav"}'),
                    ("/api/voices", '{"voice":{}}'),
                ):
                    r_csrf = await client.post(
                        ep,
                        data=raw_body,
                        headers={"Origin": "https://evil.example.com", "Content-Type": "text/plain"},
                    )
                    assert r_csrf.status == 403, f"Expected 403 on cross-site POST {ep}, got {r_csrf.status}"
                    r_ct = await client.post(ep, data=raw_body, headers={"Content-Type": "text/plain"})
                    assert r_ct.status == 415, f"Expected 415 on text/plain POST {ep}, got {r_ct.status}"

                # /api/tts must block non-audio upstream MIME (text/html) & CRLF header injection
                for bad_mime in ("text/html", "audio/wav\r\nX-Injected: 1", "notamime"):
                    upstream_state["tts"] = {
                        "steps": [{
                            "type": "model_output",
                            "content": [{
                                "type": "audio",
                                "data": base64.b64encode(b"not-riff-bytes").decode("ascii"),
                                "mime_type": bad_mime,
                            }],
                        }]
                    }
                    rt_mime = await client.post("/api/tts", json={"text": "hello"})
                    assert rt_mime.status == 502, f"Expected 502 on unsafe TTS mime {bad_mime!r}, got {rt_mime.status}"
                    assert "X-Injected" not in rt_mime.headers

                # /api/tts must reject invalid or empty upstream base64 with 502 (never 200 0-byte audio)
                for bad_b64 in ("!!!!", "   ", "not*valid*b64"):
                    upstream_state["tts"] = {
                        "steps": [{
                            "type": "model_output",
                            "content": [{
                                "type": "audio",
                                "data": bad_b64,
                                "mime_type": "audio/wav",
                            }],
                        }]
                    }
                    rt_b64 = await client.post("/api/tts", json={"text": "hello"})
                    assert rt_b64.status == 502, f"Expected 502 on invalid TTS base64 {bad_b64!r}, got {rt_b64.status}"

                # /ws/live must allow same-origin custom loopback port and propagate upstream close code 1008
                same_origin = f"http://127.0.0.1:{client.server.port}"
                async with client.ws_connect(
                    "/ws/live",
                    headers={"Origin": same_origin},
                    protocols=("museum-bff.v1",),
                ) as ws:
                    await ws.receive(timeout=3)
                    assert ws.close_code == 1008, f"Expected propagated WS close code 1008, got {ws.close_code}"
            finally:
                bff_server.GEMINI_API_KEY = orig_key
                bff_server.PUBLIC_GEMINI_HTTP = orig_http
                bff_server.PUBLIC_GEMINI_INTERACTIONS = orig_inter
                bff_server.PUBLIC_GEMINI_WS = orig_ws
                bff_server._RATE_WINDOW.clear()

    print("  [PASS] bff/server.py security: CSP/headers, strict CORS, CSWSH WS Origin guard, traversal blocking, method guard, JSON/upstream/WS-1008/rate-limit guards")


async def test_mock_bff_contract():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]

    async def raw_http(req_bytes: bytes) -> bytes:
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        writer.write(req_bytes)
        await writer.drain()
        data = await asyncio.wait_for(reader.read(65536), timeout=3.0)
        writer.close()
        await writer.wait_closed()
        return data

    env = {**os.environ, "MOCK_HOST": "127.0.0.1", "MOCK_PORT": str(port)}
    proc = subprocess.Popen(
        [sys.executable, str(ROOT / "scripts" / "mock_bff_server.py")],
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        ready = False
        for _ in range(30):
            try:
                r = await raw_http(f"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n".encode())
                if b"200 OK" in r:
                    ready = True
                    break
            except Exception:
                await asyncio.sleep(0.1)
        assert ready, "mock_bff_server failed to boot on ephemeral port"

        # RFC 9110: HEAD /api/health MUST send 0-byte body
        head_resp = await raw_http(f"HEAD /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n".encode())
        assert b"200 OK" in head_resp[:30]
        _, _, head_body = head_resp.partition(b"\r\n\r\n")
        assert head_body == b"", f"HEAD /api/health leaked {len(head_body)}-byte body"

        # Malformed JSON / wrong field types -> HTTP 400 (never empty TCP drop)
        for path, raw_body in (
            ("/api/snap", b"{not-json"),
            ("/api/snap", b'{"prompt":"hi","imagesBase64":123}'),
            ("/api/snap", b'{"prompt":"hi","history":123}'),
            ("/api/sim/fault", b"{not-json"),
            ("/api/sim/fault", b"[]"),
        ):
            req = (
                f"POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
                f"Content-Type: application/json\r\nContent-Length: {len(raw_body)}\r\nConnection: close\r\n\r\n"
            ).encode() + raw_body
            resp = await raw_http(req)
            assert b"400 Bad Request" in resp[:35], f"Expected 400 on POST {path} ({raw_body!r}), got {resp[:50]!r}"

        # Sensitive, traversal, null-byte & overlong paths blocked with 404 (never 500)
        for bad in ("/.git/config", "/bff/server.py", "/%2e%2e/etc/passwd", "/src/app.js%00.png", "/src/" + ("a" * 300) + ".js"):
            rb = await raw_http(f"GET {bad} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n".encode())
            assert b"404 Not Found" in rb[:35], f"Expected 404 for {bad[:48]}, got {rb[:50]!r}"

        # Malformed JSON WS frames, HTTP/1.1 Connection: close keep-alive pooling & POST CSRF checks
        try:
            from aiohttp import ClientSession, WSMsgType
            async with ClientSession() as sess:
                base = f"http://127.0.0.1:{port}"
                # Sequential pooled requests must succeed cleanly (Connection: close advertised)
                async with sess.get(f"{base}/api/health") as r1:
                    assert r1.status == 200
                    assert r1.headers.get("Connection", "").lower() == "close"
                    await r1.json()
                async with sess.post(f"{base}/api/sim/fault", json={"action": "normal"}) as r2:
                    assert r2.status == 200
                    await r2.json()
                # Cross-site / non-JSON POST CSRF protection
                async with sess.post(
                    f"{base}/api/snap",
                    data='{"prompt":"hi"}',
                    headers={"Sec-Fetch-Site": "cross-site", "Content-Type": "application/json"},
                ) as r_xsite:
                    assert r_xsite.status == 403, f"Expected 403 on cross-site POST /api/snap, got {r_xsite.status}"
                async with sess.post(
                    f"{base}/api/snap",
                    data='{"prompt":"hi"}',
                    headers={"Content-Type": "text/plain"},
                ) as r_plain:
                    assert r_plain.status == 415, f"Expected 415 on text/plain POST /api/snap, got {r_plain.status}"

                for bad_frame in ("null", "[]", '{"setup": null}', '{"clientContent": {"turns": [null]}}'):
                    async with sess.ws_connect(
                        f"ws://127.0.0.1:{port}/ws/live",
                        headers={"Origin": f"http://127.0.0.1:{port}"},
                    ) as ws:
                        await ws.send_str(bad_frame)
                        await ws.send_str(json.dumps({"setup": {"model": "models/gemini-4-live"}}))
                        m = await asyncio.wait_for(ws.receive(), timeout=2.0)
                        assert m.type == WSMsgType.TEXT and "setupComplete" in m.data, (
                            f"mock_bff WS failed after {bad_frame}: {m.type} {m.data!r}"
                        )

                # Direct public API emulation contracts (models + generateContent old/new/404)
                async with sess.get(f"{base}/v1beta/models") as r_nokey:
                    assert r_nokey.status == 403, f"Expected 403 on /v1beta/models without key, got {r_nokey.status}"
                async with sess.get(f"{base}/v1beta/models", headers={"x-goog-api-key": "mock-key"}) as r_models:
                    assert r_models.status == 200
                    mdata = await r_models.json()
                    names = {m["name"] for m in mdata.get("models", [])}
                    assert "models/gemini-4-hydrogen" in names and "models/gemini-4-live" in names

                async with sess.post(
                    f"{base}/v1beta/models/gemini-4-hydrogen:generateContent",
                    headers={"x-goog-api-key": "mock-key"},
                    json={"contents": [{"role": "user", "parts": [{"text": "你好"}]}], "generationConfig": {"maxOutputTokens": 560}},
                ) as r_old:
                    assert r_old.status == 200
                    d_old = await r_old.json()
                    c0 = d_old["candidates"][0]
                    assert c0["finishReason"] == "MAX_TOKENS" and not c0.get("content", {}).get("parts")

                async with sess.post(
                    f"{base}/v1beta/models/gemini-4-hydrogen:generateContent",
                    headers={"x-goog-api-key": "mock-key"},
                    json={
                        "contents": [{"role": "user", "parts": [{"text": "请介绍蒙娜丽莎"}]}],
                        "generationConfig": {"maxOutputTokens": 4096, "thinkingConfig": {"thinkingLevel": "low"}},
                    },
                ) as r_new:
                    assert r_new.status == 200
                    d_new = await r_new.json()
                    assert d_new["candidates"][0]["content"]["parts"][0]["text"].strip()

                async with sess.post(
                    f"{base}/v1beta/models/no-such-model:generateContent",
                    headers={"x-goog-api-key": "mock-key"},
                    json={"contents": [{"role": "user", "parts": [{"text": "hi"}]}]},
                ) as r_404:
                    assert r_404.status == 404

                async with sess.post(
                    f"{base}/api/transcribe",
                    json={"audioBase64": "UklGRg==", "mimeType": "audio/wav"},
                ) as r_tx:
                    assert r_tx.status == 200
                    d_tx = await r_tx.json()
                    assert d_tx.get("ok") is True and d_tx.get("text")

                probe_res = subprocess.run(
                    [
                        sys.executable,
                        str(ROOT / "scripts" / "real_api_probe.py"),
                        "--base-url",
                        base,
                    ],
                    env={**os.environ, "GEMINI_API_KEY": "mock-key"},
                    capture_output=True,
                    text=True,
                    timeout=90,
                )
                assert probe_res.returncode == 0, f"real_api_probe against mock failed:\n{probe_res.stdout}\n{probe_res.stderr}"
        except ImportError:
            pass
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except Exception:
            proc.kill()

    print("  [PASS] mock_bff_server.py contract: RFC 9110 HEAD /api/health, 400 on malformed JSON/types, traversal blocking")


def test_frontend_regression_guards():
    storage_js = (ROOT / "src" / "engine" / "storage.js").read_text(encoding="utf-8")
    settings_js = (ROOT / "src" / "ui" / "settings-modal.js").read_text(encoding="utf-8")
    bidi_js = (ROOT / "src" / "engine" / "gemini-bidi.js").read_text(encoding="utf-8")
    mic_js = (ROOT / "src" / "engine" / "mic.js").read_text(encoding="utf-8")
    snap_js = (ROOT / "src" / "engine" / "gemini-snap.js").read_text(encoding="utf-8")
    bff_py = (ROOT / "bff" / "server.py").read_text(encoding="utf-8")
    app_js = (ROOT / "src" / "app.js").read_text(encoding="utf-8")
    walk_js = (ROOT / "src" / "ui" / "walk-stage.js").read_text(encoding="utf-8")
    locator_js = (ROOT / "src" / "ui" / "locator-drawer.js").read_text(encoding="utf-8")
    map_js = (ROOT / "src" / "ui" / "map-view.js").read_text(encoding="utf-8")

    assert "export function sanitizeBffUrl" in storage_js and "new URL(" in storage_js
    assert "function isPlainObject(v)" in storage_js and "!Array.isArray(v)" in storage_js
    assert 'sanitizeBffUrl(rawBff, "")' in settings_js
    assert "this.startPromise === startPromise" in mic_js and "this.gen += 1" in mic_js
    assert "this.setupCompleted = false;" in bidi_js and "if (code === 1000)" in bidi_js
    assert "maxOutputTokens: 4096" in snap_js and 'thinkingLevel: "low"' in snap_js
    assert '"maxOutputTokens": 4096' in bff_py
    assert "preferMatchedChatKey: true" in app_js and "this.openArtwork(target)" in app_js
    assert "getContext: () => this.#captureLiveTurnContext()" in app_js and "this.liveTracker.finalizeAll()" in app_js
    assert "this.audioPlayer.loading" in app_js
    assert "#captureLiveTurnContext()" in app_js
    assert "切换博物馆失败" in app_js
    assert 'capture: "environment"' not in walk_js
    assert "this.openCameraInline({ synthetic: this.cameraSynthetic })" in walk_js
    assert "if (this.asrRec !== rec) return;" in walk_js
    assert 'this.inRoomFilter = "";' in walk_js and "this.ctx.live.disconnect();" in walk_js
    assert "if (myEpoch !== this.liveEpoch) {\n      return false;\n    }" in walk_js
    assert "if (myEpoch !== this.cameraEpoch) {\n      return false;\n    }" in walk_js
    assert "const hadFocusedCatalog = Boolean(this.focusedCatalogItem);" in walk_js
    assert "const mySearch = ++searchEpoch;" in locator_js and 'searchResults = { masterpieces: [], catalog: [] };' in locator_js
    assert "svgTextCache.delete(targetKey);" in map_js and 'ct.includes("text/html")' in map_js
    print("  [PASS] frontend regression guards: URL sanitizer, legacy offlineLock sync, mic/ASR/Live/TTS races, locator swap, in-room filter & SVG cache")


def test_js_logic():
    """Runs scripts/logic_tests.html (pure-logic unit tests) in headless Chrome/Chromium over file://."""
    if os.environ.get("MUSEUM_POCKET_SKIP_JS") == "1":
        print("  [SKIP] JS logic tests (MUSEUM_POCKET_SKIP_JS=1)")
        return
    browser = os.environ.get("CHROME_BIN") or next(
        (p for p in (shutil.which(n) for n in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser")) if p),
        None,
    )
    if not browser:
        print("  [SKIP] JS logic tests: no Chrome/Chromium binary found (set CHROME_BIN)")
        return
    profile = tempfile.mkdtemp(prefix="museum-pocket-logic-")
    try:
        out = subprocess.run(
            [browser, "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-gpu",
             f"--user-data-dir={profile}", "--allow-file-access-from-files", "--virtual-time-budget=5000",
             "--dump-dom", (ROOT / "scripts" / "logic_tests.html").as_uri()],
            capture_output=True, text=True, timeout=90,
        ).stdout
    finally:
        shutil.rmtree(profile, ignore_errors=True)
    m = re.search(r"LOGIC_TESTS: pass=(\d+) fail=(\d+)", out)
    assert m, f"JS logic test page produced no result: {out[-300:]!r}"
    assert int(m.group(2)) == 0, f"JS logic tests failed: {re.findall(r'FAIL [^<]+', out)[:5]}"
    print(f"  [PASS] JS logic tests: {m.group(1)} passed")


def main():
    print("Running Museum Pocket automated verification suite...")
    test_museum_packs()
    test_sw_precache()
    test_security_and_hygiene()
    test_frontend_regression_guards()
    test_js_logic()
    asyncio.run(test_bff_security())
    asyncio.run(test_mock_bff_contract())
    print("ALL TESTS PASSED!")


if __name__ == "__main__":
    main()
