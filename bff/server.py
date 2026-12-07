#!/usr/bin/env python3
"""Optional 3P BFF Proxy + Local Static Server for Louvre Pocket PWA (v2 — Gemini 4 + TTS).

Security design:
- Binds strictly to 127.0.0.1 by default (override host only behind HTTPS reverse proxy).
- Keeps GEMINI_API_KEY strictly server-side via environment variable (never exposed to browser).
- Validates optional BFF_AUTH_TOKEN via Authorization Bearer header or WebSocket subprotocol.
- Implements:
    * GET  /api/health -> strict JSON {"ok": true} for captive-portal detection
    * POST /api/snap   -> Gemini 4 Hydrogen typing + multi-photo + per-artwork history Q&A
    * POST /api/tts    -> Gemini 3.8 Flash TTS studio-quality bilingual speech (24kHz WAV)
    * WS   /ws/live    -> Gemini 4 Live BidiGenerateContent bidirectional proxy

Usage:
  pip install -r bff/requirements.txt
  export GEMINI_API_KEY="your-key"
  python3 bff/server.py
"""
import asyncio
import base64
import os
import struct
import time
import urllib.parse
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, WSMsgType, web

ROOT = Path(__file__).resolve().parent.parent
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "").strip()
BFF_AUTH_TOKEN = os.environ.get("BFF_AUTH_TOKEN", "").strip()
SNAP_MODEL = os.environ.get("GEMINI_SNAP_MODEL", "gemini-4-hydrogen").strip()
TTS_MODEL = os.environ.get("GEMINI_TTS_MODEL", "gemini-3.8-flash-tts").strip()
PUBLIC_GEMINI_WS = (
    "wss://generativelanguage.googleapis.com/ws/"
    "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
)
PUBLIC_GEMINI_HTTP = "https://generativelanguage.googleapis.com/v1beta/models"
PUBLIC_GEMINI_INTERACTIONS = "https://generativelanguage.googleapis.com/v1beta/interactions"
PUBLIC_GEMINI_VOICES = "https://generativelanguage.googleapis.com/v1beta/voices"

ALLOWED_ORIGINS = {
    o.strip()
    for o in os.environ.get(
        "ALLOWED_ORIGINS",
        "http://127.0.0.1:8787,http://localhost:8787,http://127.0.0.1:8080,http://localhost:8080",
    ).split(",")
    if o.strip()
}

# Simple in-memory IP rate limit for HTTP AI endpoints (30 req/min)
_RATE_WINDOW = {}


def _check_rate_limit(peer: str, limit: int = 30) -> bool:
    now = time.monotonic()
    hits = [t for t in _RATE_WINDOW.get(peer, []) if now - t < 60.0]
    if len(hits) >= limit:
        _RATE_WINDOW[peer] = hits
        return False
    hits.append(now)
    _RATE_WINDOW[peer] = hits
    return True


def _cors_headers(request: web.Request) -> dict:
    origin = request.headers.get("Origin", "")
    if origin and origin in ALLOWED_ORIGINS:
        return {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Vary": "Origin",
        }
    return {}


def _is_authorized_http(request: web.Request) -> bool:
    if not BFF_AUTH_TOKEN:
        return True
    auth = request.headers.get("Authorization", "")
    return auth == f"Bearer {BFF_AUTH_TOKEN}"


def _is_authorized_ws(request: web.Request) -> tuple[bool, str | None]:
    raw_protos = request.headers.get("Sec-WebSocket-Protocol", "")
    protos = [p.strip() for p in raw_protos.split(",") if p.strip()]
    selected = "louvre-bff.v1" if "louvre-bff.v1" in protos else None
    if not BFF_AUTH_TOKEN:
        return True, selected
    expected = f"bearer.{BFF_AUTH_TOKEN}"
    return (expected in protos), selected


def _pcm24k_to_wav(pcm_bytes: bytes, sample_rate: int = 24000) -> bytes:
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + len(pcm_bytes),
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        sample_rate,
        sample_rate * 2,
        2,
        16,
        b"data",
        len(pcm_bytes),
    )
    return header + pcm_bytes


async def handle_options(request: web.Request) -> web.Response:
    return web.Response(status=204, headers=_cors_headers(request))


async def handle_health(request: web.Request) -> web.Response:
    payload = {
        "ok": True,
        "mode": "3p-bff",
        "liveReady": bool(GEMINI_API_KEY),
        "snapModel": SNAP_MODEL,
        "ttsModel": TTS_MODEL,
        "timestamp": int(time.time()),
    }
    return web.json_response(payload, headers=_cors_headers(request))


async def handle_snap(request: web.Request) -> web.Response:
    headers = _cors_headers(request)
    if not _is_authorized_http(request):
        return web.json_response({"ok": False, "error": "Unauthorized"}, status=401, headers=headers)
    if not GEMINI_API_KEY:
        return web.json_response(
            {"ok": False, "error": "Server GEMINI_API_KEY is not configured"},
            status=503,
            headers=headers,
        )
    peer = request.remote or "127.0.0.1"
    if not _check_rate_limit(peer):
        return web.json_response({"ok": False, "error": "Rate limit exceeded"}, status=429, headers=headers)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "Invalid JSON body"}, status=400, headers=headers)

    prompt = str(body.get("prompt") or "").strip()[:1200]
    sys_inst = str(body.get("systemInstruction") or "").strip()[:4500]
    images = []
    if isinstance(body.get("imagesBase64"), list):
        images.extend(str(x).strip() for x in body["imagesBase64"][:3] if x)
    single_img = str(body.get("imageBase64") or "").strip()
    if single_img and single_img not in images:
        images.insert(0, single_img)

    if sum(len(x) for x in images) > 900_000:
        return web.json_response({"ok": False, "error": "Image payload too large"}, status=413, headers=headers)

    history = []
    for turn in (body.get("history") or [])[-6:]:
        role = turn.get("role")
        parts = turn.get("parts") or []
        if role in ("user", "model") and parts and isinstance(parts[0], dict):
            txt = str(parts[0].get("text") or "").strip()[:800]
            if txt:
                history.append({"role": role, "parts": [{"text": txt}]})

    user_parts = [{"inlineData": {"mimeType": "image/jpeg", "data": b64}} for b64 in images[:3]]
    user_parts.append({"text": prompt or "请简要介绍这件卢浮宫展品的核心看点。"})

    upstream_body = {
        "contents": [*history, {"role": "user", "parts": user_parts}],
        "generationConfig": {"temperature": 0.65, "maxOutputTokens": 560},
    }
    if sys_inst:
        upstream_body["systemInstruction"] = {"parts": [{"text": sys_inst}]}

    url = f"{PUBLIC_GEMINI_HTTP}/{urllib.parse.quote(SNAP_MODEL)}:generateContent"
    timeout = ClientTimeout(total=20)
    async with ClientSession(timeout=timeout) as session:
        async with session.post(
            url,
            headers={"Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY},
            json=upstream_body,
        ) as resp:
            if resp.status != 200:
                return web.json_response(
                    {"ok": False, "error": f"Upstream returned {resp.status}"},
                    status=502,
                    headers=headers,
                )
            data = await resp.json()
            answer = "".join(
                p.get("text", "")
                for p in data.get("candidates", [{}])[0].get("content", {}).get("parts", [])
                if not p.get("thought")
            ).strip()
            return web.json_response({"ok": True, "answer": answer}, headers=headers)


async def handle_tts(request: web.Request) -> web.Response:
    headers = _cors_headers(request)
    if not _is_authorized_http(request):
        return web.json_response({"ok": False, "error": "Unauthorized"}, status=401, headers=headers)
    if not GEMINI_API_KEY:
        return web.json_response(
            {"ok": False, "error": "Server GEMINI_API_KEY is not configured"},
            status=503,
            headers=headers,
        )
    peer = request.remote or "127.0.0.1"
    if not _check_rate_limit(peer):
        return web.json_response({"ok": False, "error": "Rate limit exceeded"}, status=429, headers=headers)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "Invalid JSON body"}, status=400, headers=headers)

    text = str(body.get("text") or "").strip()[:1800]
    if not text:
        return web.json_response({"ok": False, "error": "Empty text"}, status=400, headers=headers)

    lang = "en" if str(body.get("lang") or "zh") == "en" else "zh"
    voice_name = str(body.get("voiceName") or ("Aoede" if lang == "en" else "Leda")).strip()[:160]
    style = str(body.get("style") or "").strip()[:300] or (
        "Warm, engaging, unhurried museum curator chatting naturally with a solo visitor wearing earbuds."
        if lang == "en"
        else "温柔自然、有呼吸感、像懂艺术史的朋友在耳边轻声聊天的博物馆讲解语气，不要播音腔。"
    )

    upstream_body = {
        "model": TTS_MODEL,
        "input": [
            {
                "type": "user_input",
                "content": [
                    {
                        "type": "text",
                        "text": text,
                        "annotations": [{"type": "speech_metadata", "style": style}],
                    }
                ],
            }
        ],
        "response_format": {"type": "audio"},
        "generation_config": {
            "speech_config": [{"voice": voice_name}],
        },
    }

    timeout = ClientTimeout(total=30)
    async with ClientSession(timeout=timeout) as session:
        async with session.post(
            PUBLIC_GEMINI_INTERACTIONS,
            headers={"Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY},
            json=upstream_body,
        ) as resp:
            if resp.status != 200:
                return web.json_response(
                    {"ok": False, "error": f"Upstream TTS returned {resp.status}"},
                    status=502,
                    headers=headers,
                )
            data = await resp.json()
            audio_part = None
            for step in reversed(data.get("steps") or []):
                if step.get("type") != "model_output":
                    continue
                for c in step.get("content") or []:
                    if c.get("type") == "audio" and c.get("data"):
                        audio_part = c
                        break
                if audio_part:
                    break
            if not audio_part:
                return web.json_response({"ok": False, "error": "No audio returned"}, status=502, headers=headers)
            raw = base64.b64decode(audio_part["data"])
            mime = str(audio_part.get("mime_type") or audio_part.get("mimeType") or "audio/wav").lower()
            if raw.startswith(b"RIFF"):
                return web.Response(body=raw, content_type="audio/wav", headers=headers)
            if "pcm" in mime or "l16" in mime:
                return web.Response(body=_pcm24k_to_wav(raw, 24000), content_type="audio/wav", headers=headers)
            return web.Response(body=raw, content_type=mime or "audio/wav", headers=headers)


async def handle_voices(request: web.Request) -> web.Response:
    headers = _cors_headers(request)
    if not _is_authorized_http(request):
        return web.json_response({"ok": False, "error": "Unauthorized"}, status=401, headers=headers)
    if not GEMINI_API_KEY:
        return web.json_response(
            {"ok": False, "error": "Server GEMINI_API_KEY is not configured"},
            status=503,
            headers=headers,
        )
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "Invalid JSON body"}, status=400, headers=headers)

    timeout = ClientTimeout(total=60)
    async with ClientSession(timeout=timeout) as session:
        async with session.post(
            PUBLIC_GEMINI_VOICES,
            headers={"Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY},
            json=body,
        ) as resp:
            data = await resp.json()
            return web.json_response(data, status=resp.status, headers=headers)


async def handle_ws_live(request: web.Request) -> web.WebSocketResponse:
    ok_auth, selected_proto = _is_authorized_ws(request)
    if not ok_auth or not GEMINI_API_KEY:
        raise web.HTTPUnauthorized(text="Missing authorization or server API key")

    client_ws = web.WebSocketResponse(heartbeat=20.0, protocols=[selected_proto] if selected_proto else ())
    await client_ws.prepare(request)

    upstream_url = f"{PUBLIC_GEMINI_WS}?key={urllib.parse.quote(GEMINI_API_KEY)}"
    async with ClientSession() as session:
        try:
            async with session.ws_connect(upstream_url, heartbeat=15.0) as upstream_ws:
                async def c2u():
                    async for msg in client_ws:
                        if msg.type == WSMsgType.TEXT:
                            await upstream_ws.send_str(msg.data)
                        elif msg.type == WSMsgType.BINARY:
                            await upstream_ws.send_bytes(msg.data)
                        elif msg.type in (WSMsgType.CLOSE, WSMsgType.ERROR):
                            break

                async def u2c():
                    async for msg in upstream_ws:
                        if msg.type == WSMsgType.TEXT:
                            await client_ws.send_str(msg.data)
                        elif msg.type == WSMsgType.BINARY:
                            await client_ws.send_bytes(msg.data)
                        elif msg.type in (WSMsgType.CLOSE, WSMsgType.ERROR):
                            break

                done, pending = await asyncio.wait(
                    [asyncio.create_task(c2u()), asyncio.create_task(u2c())],
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for task in pending:
                    task.cancel()
        except Exception:
            await client_ws.close(code=1011, message=b"Upstream connection failed")

    return client_ws


def create_app() -> web.Application:
    app = web.Application(client_max_size=12 * 1024 * 1024)
    app.router.add_route("OPTIONS", "/api/{tail:.*}", handle_options)
    app.router.add_get("/api/health", handle_health)
    app.router.add_post("/api/snap", handle_snap)
    app.router.add_post("/api/tts", handle_tts)
    app.router.add_post("/api/voices", handle_voices)
    app.router.add_get("/ws/live", handle_ws_live)

    async def serve_index(_req: web.Request):
        return web.FileResponse(ROOT / "index.html")

    app.router.add_get("/", serve_index)
    app.router.add_static("/", ROOT, show_index=False)
    return app


if __name__ == "__main__":
    host = os.environ.get("BFF_HOST", "127.0.0.1")
    port = int(os.environ.get("BFF_PORT", "8787"))
    print(f"Louvre Pocket 3P BFF v2 listening on http://{host}:{port} (liveReady={bool(GEMINI_API_KEY)}, snap={SNAP_MODEL}, tts={TTS_MODEL})")
    web.run_app(create_app(), host=host, port=port, print=None)
