#!/usr/bin/env python3
"""Optional Backend-for-Frontend (BFF) Proxy + Hardened Static Server for Museum Pocket PWA.

Security design:
- Binds strictly to 127.0.0.1 by default (only override BFF_HOST behind a TLS reverse proxy).
- Keeps GEMINI_API_KEY strictly server-side via environment variable (never exposed to browser).
- Validates optional BFF_AUTH_TOKEN in constant time via Authorization Bearer header or WS subprotocol.
- Enforces strict CORS allowlist (never '*'), security headers (CSP, X-Frame-Options, nosniff,
  Referrer-Policy, Permissions-Policy), per-IP rate limiting on all /api/* AI endpoints, and an
  explicit allowlist for static web assets (blocks dotfiles, .git, bff/, and scripts/).
- Implements:
    * GET  /api/health -> strict JSON {"ok": true} for captive-portal detection
    * POST /api/snap   -> Gemini 4 Hydrogen typing + multi-photo + per-artwork history Q&A
    * POST /api/tts    -> Gemini 3.8 Flash TTS studio-quality bilingual speech (24kHz WAV)
    * POST /api/voices -> Optional Gemini Voices API proxy (Voice Replication)
    * WS   /ws/live    -> Gemini 4 Live BidiGenerateContent bidirectional proxy

Usage:
  pip install -r bff/requirements.txt
  export GEMINI_API_KEY="your-key"
  python3 bff/server.py
"""
import asyncio
import base64
import hmac
import logging
import os
import re
import struct
import time
import urllib.parse
from pathlib import Path

from aiohttp import ClientError, ClientSession, ClientTimeout, WSMsgType, web

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
LOGGER = logging.getLogger("museum-pocket-bff")

ROOT = Path(__file__).resolve().parent.parent
GEMINI_API_KEY = os.environ.get("GEMINI_API_KEY", "").strip()
BFF_AUTH_TOKEN = os.environ.get("BFF_AUTH_TOKEN", "").strip()
SNAP_MODEL = os.environ.get("GEMINI_SNAP_MODEL", "gemini-4-hydrogen").strip()
SNAP_OVERLOAD_FALLBACKS = ("gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite")
TTS_MODEL = os.environ.get("GEMINI_TTS_MODEL", "gemini-3.8-flash-tts").strip()
ASR_MODEL = os.environ.get("GEMINI_ASR_MODEL", "gemini-3.5-transcribe").strip()
PUBLIC_GEMINI_WS = (
    "wss://generativelanguage.googleapis.com/ws/"
    "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
)
PUBLIC_GEMINI_HTTP = "https://generativelanguage.googleapis.com/v1beta/models"
PUBLIC_GEMINI_INTERACTIONS = "https://generativelanguage.googleapis.com/v1beta/interactions"
PUBLIC_GEMINI_VOICES = "https://generativelanguage.googleapis.com/v1beta/voices"

BFF_PORT = int(os.environ.get("BFF_PORT", "8787"))
_DEFAULT_ORIGINS = (
    f"http://127.0.0.1:{BFF_PORT},http://localhost:{BFF_PORT},"
    "http://127.0.0.1:8787,http://localhost:8787,"
    "http://127.0.0.1:8080,http://localhost:8080"
)
ALLOWED_ORIGINS = {
    o.strip()
    for o in os.environ.get("ALLOWED_ORIGINS", _DEFAULT_ORIGINS).split(",")
    if o.strip()
}

# Only explicitly allowlisted static web root files and directories are ever served
PUBLIC_STATIC_FILES = {"index.html", "manifest.webmanifest", "sw.js"}
PUBLIC_STATIC_DIRS = {"src", "assets", "museums"}
ALLOWED_WS_SUBPROTOCOLS = {"museum-bff.v1", "louvre-bff.v1", "orsay-bff.v1"}
SAFE_TTS_AUDIO_MIMES = frozenset({
    "audio/wav",
    "audio/x-wav",
    "audio/mpeg",
    "audio/mp3",
    "audio/ogg",
    "audio/webm",
    "audio/flac",
    "audio/mp4",
    "audio/aac",
})

CSP_HEADER = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self'; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "form-action 'self'; "
    "frame-ancestors 'none'; "
    "img-src 'self' data: blob: https://upload.wikimedia.org https://commons.wikimedia.org https://thumb.wikimedia.org; "
    "media-src 'self' blob: data:; "
    "connect-src 'self' https://generativelanguage.googleapis.com wss://generativelanguage.googleapis.com "
    "http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*;"
)

# Simple in-memory per-(IP, endpoint) rate limit for HTTP/WS AI endpoints
_RATE_WINDOW: dict[tuple[str, str], list[float]] = {}


def _check_rate_limit(peer: str, bucket: str = "default", limit: int = 30) -> bool:
    now = time.monotonic()
    # Periodically evict stale peer entries to prevent unbounded memory growth
    if len(_RATE_WINDOW) > 512:
        for k in [key for key, ts in _RATE_WINDOW.items() if not ts or now - ts[-1] >= 60.0]:
            _RATE_WINDOW.pop(k, None)
    key = (peer, bucket)
    hits = [t for t in _RATE_WINDOW.get(key, []) if now - t < 60.0]
    if len(hits) >= limit:
        _RATE_WINDOW[key] = hits
        return False
    hits.append(now)
    _RATE_WINDOW[key] = hits
    return True


def _is_allowed_origin(request: web.Request, origin: str) -> bool:
    if not origin:
        return False
    if origin in ALLOWED_ORIGINS:
        return True
    try:
        parsed = urllib.parse.urlsplit(origin)
        if parsed.scheme in ("http", "https") and parsed.hostname in ("127.0.0.1", "localhost"):
            if origin == f"{request.scheme}://{request.host}":
                return True
    except Exception:
        return False
    return False


def _cors_headers(request: web.Request) -> dict[str, str]:
    origin = request.headers.get("Origin", "").strip()
    if _is_allowed_origin(request, origin):
        return {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Vary": "Origin",
        }
    return {}


def _check_post_csrf(request: web.Request, headers: dict[str, str]) -> web.Response | None:
    if "Origin" in request.headers:
        origin = request.headers.get("Origin", "").strip()
        if not _is_allowed_origin(request, origin):
            return web.json_response({"ok": False, "error": "Disallowed Origin"}, status=403, headers=headers)
    sec_fetch_site = request.headers.get("Sec-Fetch-Site", "").strip().lower()
    if sec_fetch_site == "cross-site":
        origin = request.headers.get("Origin", "").strip()
        if not _is_allowed_origin(request, origin):
            return web.json_response({"ok": False, "error": "Cross-site POST forbidden"}, status=403, headers=headers)
    content_type = (request.content_type or "").strip().lower()
    if content_type != "application/json":
        return web.json_response(
            {"ok": False, "error": "Content-Type must be application/json"},
            status=415,
            headers=headers,
        )
    return None


def _is_authorized_http(request: web.Request) -> bool:
    if not BFF_AUTH_TOKEN:
        return True
    auth = request.headers.get("Authorization", "")
    return hmac.compare_digest(auth, f"Bearer {BFF_AUTH_TOKEN}")


def _is_authorized_ws(request: web.Request) -> tuple[bool, str | None]:
    raw_protos = request.headers.get("Sec-WebSocket-Protocol", "")
    protos = [p.strip() for p in raw_protos.split(",") if p.strip()]
    selected = next((p for p in protos if p in ALLOWED_WS_SUBPROTOCOLS), None)
    if not BFF_AUTH_TOKEN:
        return True, selected
    expected = f"bearer.{BFF_AUTH_TOKEN}"
    ok = any(hmac.compare_digest(p, expected) for p in protos)
    return ok, selected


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


@web.middleware
async def security_headers_middleware(request: web.Request, handler):
    if request.method not in ("GET", "POST", "OPTIONS", "HEAD"):
        return web.json_response({"ok": False, "error": "Method not allowed"}, status=405)
    try:
        resp = await handler(request)
    except web.HTTPException as exc:
        resp = exc
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("X-Frame-Options", "DENY")
    resp.headers.setdefault("Referrer-Policy", "no-referrer")
    resp.headers.setdefault(
        "Permissions-Policy",
        "camera=(self), microphone=(self), geolocation=(self)",
    )
    resp.headers.setdefault("Content-Security-Policy", CSP_HEADER)
    if request.path.startswith("/api/"):
        resp.headers.setdefault("Cache-Control", "no-store")
    return resp


async def handle_options(request: web.Request) -> web.Response:
    return web.Response(status=204, headers=_cors_headers(request))


async def handle_health(request: web.Request) -> web.Response:
    payload = {
        "ok": True,
        "mode": "3p-bff",
        "app": "museum-pocket",
        "liveReady": bool(GEMINI_API_KEY),
        "snapModel": SNAP_MODEL,
        "ttsModel": TTS_MODEL,
        "asrModel": ASR_MODEL,
        "timestamp": int(time.time()),
    }
    return web.json_response(payload, headers=_cors_headers(request))


async def handle_snap(request: web.Request) -> web.Response:
    headers = _cors_headers(request)
    csrf_err = _check_post_csrf(request, headers)
    if csrf_err is not None:
        return csrf_err
    if not _is_authorized_http(request):
        return web.json_response({"ok": False, "error": "Unauthorized"}, status=401, headers=headers)
    if not GEMINI_API_KEY:
        return web.json_response(
            {"ok": False, "error": "Server GEMINI_API_KEY is not configured"},
            status=503,
            headers=headers,
        )
    peer = request.remote or "127.0.0.1"
    if not _check_rate_limit(peer, "snap", limit=30):
        return web.json_response({"ok": False, "error": "Rate limit exceeded"}, status=429, headers=headers)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "Invalid JSON body"}, status=400, headers=headers)
    if not isinstance(body, dict):
        return web.json_response({"ok": False, "error": "JSON body must be an object"}, status=400, headers=headers)

    prompt = str(body.get("prompt") or "").strip()[:1200]
    sys_inst = str(body.get("systemInstruction") or "").strip()[:4800]
    raw_images = body.get("imagesBase64")
    if raw_images is not None and not isinstance(raw_images, list):
        return web.json_response({"ok": False, "error": "Field 'imagesBase64' must be a list"}, status=400, headers=headers)
    images = []
    if isinstance(raw_images, list):
        images.extend(str(x).strip() for x in raw_images[:3] if isinstance(x, str) and x.strip())
    single_img = str(body.get("imageBase64") or "").strip() if isinstance(body.get("imageBase64"), str) else ""
    if single_img and single_img not in images:
        images.insert(0, single_img)

    if sum(len(x) for x in images) > 900_000:
        return web.json_response({"ok": False, "error": "Image payload too large"}, status=413, headers=headers)

    raw_history = body.get("history")
    if raw_history is not None and not isinstance(raw_history, list):
        return web.json_response({"ok": False, "error": "Field 'history' must be a list"}, status=400, headers=headers)

    history = []
    for turn in (raw_history or [])[-16:]:
        if not isinstance(turn, dict):
            continue
        role = turn.get("role")
        parts = turn.get("parts")
        if role in ("user", "model") and isinstance(parts, list) and parts and isinstance(parts[0], dict):
            txt = str(parts[0].get("text") or "").strip()[:1200]
            if txt:
                history.append({"role": role, "parts": [{"text": txt}]})

    user_parts = [{"inlineData": {"mimeType": "image/jpeg", "data": b64}} for b64 in images[:3]]
    user_parts.append({"text": prompt or "Please highlight two visual details in this museum artwork."})
    if history and history[-1]["role"] == "user":
        user_parts = history.pop()["parts"] + user_parts

    upstream_body = {
        "contents": [*history, {"role": "user", "parts": user_parts}],
        "generationConfig": {
            "maxOutputTokens": 4096,
            "thinkingConfig": {"thinkingLevel": "low"},
        },
    }
    if sys_inst:
        upstream_body["systemInstruction"] = {"parts": [{"text": sys_inst}]}

    snap_candidates = [SNAP_MODEL] + [m for m in SNAP_OVERLOAD_FALLBACKS if m != SNAP_MODEL]
    timeout = ClientTimeout(total=45)
    retried_400 = False
    retried_max = False
    model_idx = 0
    max_attempts = len(snap_candidates) + 2
    try:
        async with ClientSession(timeout=timeout) as session:
            for _attempt in range(max_attempts):
                active_model = snap_candidates[model_idx]
                url = f"{PUBLIC_GEMINI_HTTP}/{urllib.parse.quote(active_model)}:generateContent"
                async with session.post(
                    url,
                    headers={"Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY},
                    json=upstream_body,
                ) as resp:
                    if resp.status == 503 and model_idx + 1 < len(snap_candidates):
                        LOGGER.warning("Upstream /api/snap 503 overload on %s, failing over", active_model)
                        model_idx += 1
                        continue
                    if resp.status == 400 and not retried_400:
                        retried_400 = True
                        upstream_body["generationConfig"] = {"maxOutputTokens": 8192}
                        continue
                    if resp.status != 200:
                        LOGGER.warning("Upstream /api/snap error status=%s", resp.status)
                        return web.json_response(
                            {"ok": False, "error": f"Upstream returned {resp.status}"},
                            status=502,
                            headers=headers,
                        )
                    data = await resp.json()
                    if not isinstance(data, dict):
                        return web.json_response(
                            {"ok": False, "error": "Invalid upstream response"},
                            status=502,
                            headers=headers,
                        )
                    candidates = data.get("candidates")
                    if not isinstance(candidates, list):
                        candidates = []
                    first_cand = candidates[0] if candidates and isinstance(candidates[0], dict) else {}
                    finish_reason = str(first_cand.get("finishReason") or "")
                    pf = data.get("promptFeedback")
                    block_reason = str(pf.get("blockReason") or "") if isinstance(pf, dict) else ""
                    content = first_cand.get("content")
                    parts = content.get("parts") if isinstance(content, dict) else []
                    if not isinstance(parts, list):
                        parts = []
                    answer = "".join(
                        p.get("text", "")
                        for p in parts
                        if isinstance(p, dict) and not p.get("thought") and isinstance(p.get("text"), str)
                    ).strip()
                    if not answer and finish_reason == "MAX_TOKENS" and not retried_max:
                        retried_max = True
                        upstream_body["generationConfig"]["maxOutputTokens"] = 16384
                        continue
                    if not answer:
                        if block_reason:
                            return web.json_response(
                                {
                                    "ok": False,
                                    "code": "BLOCKED",
                                    "error": f"内容被安全策略拦截（{block_reason}），请换个问法。",
                                },
                                status=502,
                                headers=headers,
                            )
                        return web.json_response(
                            {
                                "ok": False,
                                "code": "EMPTY",
                                "error": f"模型没有给出文字回复（{finish_reason or 'EMPTY'}），请重试或换个问法。",
                            },
                            status=502,
                            headers=headers,
                        )
                    return web.json_response({"ok": True, "answer": answer}, headers=headers)
            return web.json_response(
                {"ok": False, "code": "EMPTY", "error": "模型没有给出文字回复（EMPTY），请重试或换个问法。"},
                status=502,
                headers=headers,
            )
    except asyncio.TimeoutError:
        return web.json_response({"ok": False, "error": "Upstream request timed out"}, status=504, headers=headers)
    except (ClientError, ValueError):
        LOGGER.warning("Upstream /api/snap request failed")
        return web.json_response({"ok": False, "error": "Upstream request failed"}, status=502, headers=headers)


async def handle_tts(request: web.Request) -> web.Response:
    headers = _cors_headers(request)
    csrf_err = _check_post_csrf(request, headers)
    if csrf_err is not None:
        return csrf_err
    if not _is_authorized_http(request):
        return web.json_response({"ok": False, "error": "Unauthorized"}, status=401, headers=headers)
    if not GEMINI_API_KEY:
        return web.json_response(
            {"ok": False, "error": "Server GEMINI_API_KEY is not configured"},
            status=503,
            headers=headers,
        )
    peer = request.remote or "127.0.0.1"
    if not _check_rate_limit(peer, "tts", limit=30):
        return web.json_response({"ok": False, "error": "Rate limit exceeded"}, status=429, headers=headers)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "Invalid JSON body"}, status=400, headers=headers)
    if not isinstance(body, dict):
        return web.json_response({"ok": False, "error": "JSON body must be an object"}, status=400, headers=headers)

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
    try:
        async with ClientSession(timeout=timeout) as session:
            async with session.post(
                PUBLIC_GEMINI_INTERACTIONS,
                headers={"Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY},
                json=upstream_body,
            ) as resp:
                if resp.status != 200:
                    LOGGER.warning("Upstream /api/tts error status=%s", resp.status)
                    return web.json_response(
                        {"ok": False, "error": f"Upstream TTS returned {resp.status}"},
                        status=502,
                        headers=headers,
                    )
                data = await resp.json()
                if not isinstance(data, dict):
                    return web.json_response(
                        {"ok": False, "error": "Invalid upstream TTS response"},
                        status=502,
                        headers=headers,
                    )
                steps = data.get("steps")
                if not isinstance(steps, list):
                    steps = []
                audio_part = None
                for step in reversed(steps):
                    if not isinstance(step, dict) or step.get("type") != "model_output":
                        continue
                    content = step.get("content")
                    if not isinstance(content, list):
                        continue
                    for c in content:
                        if isinstance(c, dict) and c.get("type") == "audio" and isinstance(c.get("data"), str) and c.get("data"):
                            audio_part = c
                            break
                    if audio_part:
                        break
                if not audio_part:
                    return web.json_response({"ok": False, "error": "No audio returned"}, status=502, headers=headers)
                try:
                    b64_clean = re.sub(r"\s+", "", audio_part["data"])
                    raw = base64.b64decode(b64_clean, validate=True)
                except Exception:
                    return web.json_response({"ok": False, "error": "Invalid upstream audio payload"}, status=502, headers=headers)
                if not raw:
                    return web.json_response({"ok": False, "error": "Empty upstream audio payload"}, status=502, headers=headers)
                mime_full = str(audio_part.get("mime_type") or audio_part.get("mimeType") or "audio/wav").lower()
                mime_base = mime_full.split(";", 1)[0].strip()
                if raw.startswith(b"RIFF"):
                    return web.Response(body=raw, content_type="audio/wav", headers=headers)
                if "pcm" in mime_full or "l16" in mime_full:
                    rate_m = re.search(r"rate=(\d+)", mime_full)
                    sr = int(rate_m.group(1)) if rate_m else 24000
                    sr = sr if 8000 <= sr <= 48000 else 24000
                    return web.Response(body=_pcm24k_to_wav(raw, sr), content_type="audio/wav", headers=headers)
                if mime_base not in SAFE_TTS_AUDIO_MIMES:
                    LOGGER.warning("Blocked unsafe upstream /api/tts mime_type=%r", mime_base[:64])
                    return web.json_response(
                        {"ok": False, "error": "Unsupported upstream audio MIME type"},
                        status=502,
                        headers=headers,
                    )
                return web.Response(body=raw, content_type=mime_base, headers=headers)
    except asyncio.TimeoutError:
        return web.json_response({"ok": False, "error": "Upstream TTS timed out"}, status=504, headers=headers)
    except (ClientError, ValueError):
        LOGGER.warning("Upstream /api/tts request failed")
        return web.json_response({"ok": False, "error": "Upstream TTS failed"}, status=502, headers=headers)


async def handle_voices(request: web.Request) -> web.Response:
    headers = _cors_headers(request)
    csrf_err = _check_post_csrf(request, headers)
    if csrf_err is not None:
        return csrf_err
    if not _is_authorized_http(request):
        return web.json_response({"ok": False, "error": "Unauthorized"}, status=401, headers=headers)
    if not GEMINI_API_KEY:
        return web.json_response(
            {"ok": False, "error": "Server GEMINI_API_KEY is not configured"},
            status=503,
            headers=headers,
        )
    peer = request.remote or "127.0.0.1"
    if not _check_rate_limit(peer, "voices", limit=10):
        return web.json_response({"ok": False, "error": "Rate limit exceeded"}, status=429, headers=headers)
    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "Invalid JSON body"}, status=400, headers=headers)
    if not isinstance(body, dict):
        return web.json_response({"ok": False, "error": "JSON body must be an object"}, status=400, headers=headers)

    timeout = ClientTimeout(total=60)
    try:
        async with ClientSession(timeout=timeout) as session:
            async with session.post(
                PUBLIC_GEMINI_VOICES,
                headers={"Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY},
                json=body,
            ) as resp:
                if resp.status >= 400:
                    LOGGER.warning("Upstream /api/voices error status=%s", resp.status)
                    return web.json_response(
                        {"ok": False, "error": f"Upstream Voices API returned {resp.status}"},
                        status=502 if resp.status >= 500 else resp.status,
                        headers=headers,
                    )
                data = await resp.json()
                return web.json_response(data, status=resp.status, headers=headers)
    except asyncio.TimeoutError:
        return web.json_response({"ok": False, "error": "Upstream Voices API timed out"}, status=504, headers=headers)
    except (ClientError, ValueError):
        LOGGER.warning("Upstream /api/voices request failed")
        return web.json_response({"ok": False, "error": "Upstream Voices API failed"}, status=502, headers=headers)


async def handle_transcribe(request: web.Request) -> web.Response:
    headers = _cors_headers(request)
    csrf_err = _check_post_csrf(request, headers)
    if csrf_err is not None:
        return csrf_err
    if not _is_authorized_http(request):
        return web.json_response({"ok": False, "error": "Unauthorized"}, status=401, headers=headers)
    if not GEMINI_API_KEY:
        return web.json_response(
            {"ok": False, "error": "Server GEMINI_API_KEY is not configured"},
            status=503,
            headers=headers,
        )
    peer = request.remote or "127.0.0.1"
    if not _check_rate_limit(peer, "transcribe", limit=20):
        return web.json_response({"ok": False, "error": "Rate limit exceeded"}, status=429, headers=headers)

    try:
        body = await request.json()
    except Exception:
        return web.json_response({"ok": False, "error": "Invalid JSON body"}, status=400, headers=headers)
    if not isinstance(body, dict):
        return web.json_response({"ok": False, "error": "JSON body must be an object"}, status=400, headers=headers)

    raw_audio = body.get("audioBase64")
    if not isinstance(raw_audio, str) or not raw_audio.strip() or len(raw_audio) > 4_000_000:
        return web.json_response(
            {"ok": False, "error": "Field 'audioBase64' must be a non-empty string <= 4,000,000 chars"},
            status=400,
            headers=headers,
        )
    mime_type = str(body.get("mimeType") or "").strip().lower()
    if mime_type != "audio/wav":
        return web.json_response(
            {"ok": False, "error": "Field 'mimeType' must be 'audio/wav'"},
            status=400,
            headers=headers,
        )

    model_id = ASR_MODEL if ASR_MODEL.startswith("models/") else f"models/{ASR_MODEL}"
    upstream_body = {
        "model": model_id,
        "input": [{"type": "audio", "data": raw_audio.strip(), "mime_type": "audio/wav"}],
        "store": False,
    }

    timeout = ClientTimeout(total=30)
    try:
        async with ClientSession(timeout=timeout) as session:
            async with session.post(
                PUBLIC_GEMINI_INTERACTIONS,
                headers={"Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY},
                json=upstream_body,
            ) as resp:
                if resp.status != 200:
                    LOGGER.warning("Upstream /api/transcribe error status=%s", resp.status)
                    return web.json_response(
                        {"ok": False, "error": f"Upstream transcribe returned {resp.status}"},
                        status=502,
                        headers=headers,
                    )
                data = await resp.json()
                if not isinstance(data, dict):
                    return web.json_response(
                        {"ok": False, "error": "Invalid upstream transcribe response"},
                        status=502,
                        headers=headers,
                    )
                steps = data.get("steps")
                if not isinstance(steps, list):
                    steps = []
                parts = []
                for step in steps:
                    if not isinstance(step, dict):
                        continue
                    content = step.get("content")
                    if not isinstance(content, list):
                        continue
                    for c in content:
                        if isinstance(c, dict) and c.get("type") == "text" and isinstance(c.get("text"), str):
                            parts.append(c["text"])
                text = "".join(parts).strip()
                return web.json_response({"ok": True, "text": text}, headers=headers)
    except asyncio.TimeoutError:
        return web.json_response({"ok": False, "error": "Upstream transcribe timed out"}, status=504, headers=headers)
    except (ClientError, ValueError):
        LOGGER.warning("Upstream /api/transcribe request failed")
        return web.json_response({"ok": False, "error": "Upstream transcribe failed"}, status=502, headers=headers)


async def handle_ws_live(request: web.Request) -> web.WebSocketResponse:
    # Enforce strict Origin allowlist (including same-origin custom loopback ports) to prevent CSWSH
    origin = request.headers.get("Origin", "").strip()
    if not _is_allowed_origin(request, origin):
        raise web.HTTPForbidden(text="Disallowed WebSocket Origin")

    peer = request.remote or "127.0.0.1"
    if not _check_rate_limit(peer, "ws_live", limit=15):
        raise web.HTTPTooManyRequests(text="Rate limit exceeded")

    ok_auth, selected_proto = _is_authorized_ws(request)
    if not ok_auth or not GEMINI_API_KEY:
        raise web.HTTPUnauthorized(text="Missing authorization or server API key")

    client_ws = web.WebSocketResponse(
        heartbeat=20.0,
        max_msg_size=1_500_000,
        protocols=[selected_proto] if selected_proto else (),
    )
    await client_ws.prepare(request)

    upstream_url = f"{PUBLIC_GEMINI_WS}?key={urllib.parse.quote(GEMINI_API_KEY)}"
    async with ClientSession() as session:
        try:
            async with session.ws_connect(upstream_url, heartbeat=15.0) as upstream_ws:
                upstream_close = {"code": None, "reason": ""}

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
                        elif msg.type == WSMsgType.CLOSE:
                            if isinstance(msg.data, int):
                                upstream_close["code"] = msg.data
                            if isinstance(msg.extra, str):
                                upstream_close["reason"] = msg.extra
                            break
                        elif msg.type == WSMsgType.ERROR:
                            break

                _done, pending = await asyncio.wait(
                    [asyncio.create_task(c2u()), asyncio.create_task(u2c())],
                    return_when=asyncio.FIRST_COMPLETED,
                )
                for task in pending:
                    task.cancel()
                if pending:
                    await asyncio.gather(*pending, return_exceptions=True)

                # Propagate upstream WS close code (e.g., 1008/4003 auth/model errors) to client cleanly
                if not client_ws.closed:
                    code = upstream_close["code"] if upstream_close["code"] is not None else upstream_ws.close_code
                    if isinstance(code, int) and (
                        code in (1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011)
                        or 3000 <= code <= 4999
                    ):
                        reason_bytes = (upstream_close["reason"] or "").encode("utf-8", errors="ignore")[:123]
                        await client_ws.close(code=code, message=reason_bytes)
                    elif upstream_ws.closed:
                        await client_ws.close(code=1011, message=b"Upstream closed")
        except asyncio.CancelledError:
            raise
        except Exception:
            if not client_ws.closed:
                await client_ws.close(code=1011, message=b"Upstream connection failed")

    return client_ws


def _resolve_safe_static(rel_path: str) -> Path | None:
    if "\x00" in rel_path:
        return None
    clean = urllib.parse.unquote(rel_path).lstrip("/")
    if "\x00" in clean or "\\" in clean or len(clean) > 1024:
        return None
    if not clean:
        clean = "index.html"
    parts = Path(clean).parts
    if (
        not parts
        or any(
            p in ("..", ".", "")
            or p.startswith(".")
            or len(p.encode("utf-8", errors="ignore")) > 255
            for p in parts
        )
    ):
        return None
    if len(parts) == 1:
        if parts[0] not in PUBLIC_STATIC_FILES:
            return None
    elif parts[0] not in PUBLIC_STATIC_DIRS:
        return None

    try:
        candidate = (ROOT / clean).resolve()
        root_resolved = ROOT.resolve()
        # Strict trailing-separator boundary check against traversal & prefix bypasses
        if not str(candidate).startswith(str(root_resolved) + os.sep):
            return None
        if not candidate.is_file():
            return None
    except (ValueError, OSError):
        return None
    return candidate


async def handle_static(request: web.Request) -> web.StreamResponse:
    rel = request.match_info.get("path", "")
    target = _resolve_safe_static(rel)
    if not target:
        raise web.HTTPNotFound(text="Not Found")
    return web.FileResponse(target)


def create_app() -> web.Application:
    app = web.Application(
        client_max_size=12 * 1024 * 1024,
        middlewares=[security_headers_middleware],
    )
    app.router.add_route("OPTIONS", "/api/{tail:.*}", handle_options)
    app.router.add_get("/api/health", handle_health)
    app.router.add_post("/api/snap", handle_snap)
    app.router.add_post("/api/tts", handle_tts)
    app.router.add_post("/api/transcribe", handle_transcribe)
    app.router.add_post("/api/voices", handle_voices)
    app.router.add_get("/ws/live", handle_ws_live)
    app.router.add_get("/", handle_static)
    app.router.add_get("/{path:.+}", handle_static)
    return app


if __name__ == "__main__":
    host = os.environ.get("BFF_HOST", "127.0.0.1")
    port = BFF_PORT
    LOGGER.info(
        "Museum Pocket BFF listening on http://%s:%d (liveReady=%s, snap=%s, tts=%s)",
        host,
        port,
        bool(GEMINI_API_KEY),
        SNAP_MODEL,
        TTS_MODEL,
    )
    if GEMINI_API_KEY and not BFF_AUTH_TOKEN:
        LOGGER.warning(
            "BFF_AUTH_TOKEN is unset; only loopback origins in ALLOWED_ORIGINS may connect. "
            "Set BFF_AUTH_TOKEN before exposing behind a reverse proxy."
        )
    web.run_app(create_app(), host=host, port=port, print=None)
