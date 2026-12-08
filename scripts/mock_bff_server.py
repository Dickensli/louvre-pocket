#!/usr/bin/env python3
"""Zero-Dependency Mock Gemini 4 Live + Hydrogen Snap + Gemini 3.8 TTS + Fault-Injection Server (v2).

100% Python standard library (asyncio + RFC6455 WebSocket) — zero pip/npm installs required.
Tests the entire Museum Pocket PWA end-to-end in a real browser without an API key:
  - Gemini 4 Live WS lifecycle: setupComplete, thinkingConfig, sessionResumptionUpdate,
    mid-session BidiGenerateContentContextUpdate (contextUpdate.systemInstruction),
    realtimeInput.text, interactionStatus ("IN_PROGRESS" -> "IDLE"), streaming outputTranscription,
    and 24kHz PCM audio output
  - Gemini 4 Hydrogen multi-turn typing + photo Q&A (/api/snap with matchedArtworkId)
  - Gemini 3.8 Flash TTS synthesis (/api/tts returning valid 24kHz WAV audio)
  - Live fault injection via POST /api/sim/fault (normal | slow | captive | goaway | drop | reset)

Usage:
  python3 scripts/mock_bff_server.py
  Open http://127.0.0.1:8792/?sim=1
"""
import asyncio
import base64
import hashlib
import json
import math
import mimetypes
import os
import re
import struct
import time
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOST = os.environ.get("MOCK_HOST", "127.0.0.1")
PORT = int(os.environ.get("MOCK_PORT", "8792"))
WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

STATE = {
    "healthMode": "normal",  # normal | slow | captive
    "sessionCount": 0,
    "resumedSessions": 0,
    "contextUpdates": 0,
    "videoFrames": 0,
    "audioChunks": 0,
    "textQuestions": 0,
    "snapCalls": 0,
    "ttsCalls": 0,
    "generateCalls": 0,
    "transcribeCalls": 0,
    "clientContentTurns": 0,
    "lastModel": "",
    "lastThinkingLevel": "",
    "lastRoomContext": "",
    "lastHandle": "",
    "activeWsWriters": set(),
}


def synth_pcm24k_bytes(duration_s: float = 0.35, freq: float = 528.0) -> bytes:
    """Synthesizes a soft warm museum-bell 24kHz Int16 PCM clip."""
    sr = 24000
    n = int(sr * duration_s)
    buf = bytearray(n * 2)
    for i in range(n):
        t = i / sr
        env = math.exp(-t * 6.5) * min(1.0, t * 40.0)
        val = int(
            4200
            * env
            * (0.7 * math.sin(2 * math.pi * freq * t) + 0.3 * math.sin(2 * math.pi * freq * 1.5 * t))
        )
        struct.pack_into("<h", buf, i * 2, max(-32768, min(32767, val)))
    return bytes(buf)


def synth_pcm24k_chime(duration_s: float = 0.28, freq: float = 528.0) -> str:
    return base64.b64encode(synth_pcm24k_bytes(duration_s, freq)).decode("ascii")


def synth_pcm24k_tone(duration_s: float = 0.12, amp: float = 0.2, freq: float = 528.0) -> str:
    """Synthesizes a steady 24kHz Int16 PCM tone clip for Live streaming + echo-gate testing."""
    sr = 24000
    n = int(sr * duration_s)
    buf = bytearray(n * 2)
    scale = int(32767 * amp)
    for i in range(n):
        t = i / sr
        val = int(scale * math.sin(2 * math.pi * freq * t))
        struct.pack_into("<h", buf, i * 2, max(-32768, min(32767, val)))
    return base64.b64encode(bytes(buf)).decode("ascii")


def synth_wav24k(duration_s: float = 0.55, freq: float = 440.0) -> bytes:
    pcm = synth_pcm24k_bytes(duration_s, freq)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + len(pcm),
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        24000,
        48000,
        2,
        16,
        b"data",
        len(pcm),
    )
    return header + pcm


def ws_encode_frame(payload: bytes, opcode: int = 0x1) -> bytes:
    header = bytearray([0x80 | opcode])
    n = len(payload)
    if n < 126:
        header.append(n)
    elif n < 65536:
        header.append(126)
        header.extend(struct.pack("!H", n))
    else:
        header.append(127)
        header.extend(struct.pack("!Q", n))
    return bytes(header) + payload


async def ws_send_json(writer: asyncio.StreamWriter, obj: dict, lock: asyncio.Lock | None = None):
    data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    frame = ws_encode_frame(data, opcode=0x1)
    if lock is not None:
        async with lock:
            writer.write(frame)
            await writer.drain()
    else:
        writer.write(frame)
        await writer.drain()


async def ws_read_frame(reader: asyncio.StreamReader):
    """Reads a single RFC6455 client-to-server WebSocket frame."""
    try:
        b1, b2 = await reader.readexactly(2)
        opcode = b1 & 0x0F
        masked = (b2 & 0x80) != 0
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack("!H", await reader.readexactly(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", await reader.readexactly(8))[0]
        if length > 2 * 1024 * 1024:
            return None, None
        mask = await reader.readexactly(4) if masked else b"\x00\x00\x00\x00"
        raw = await reader.readexactly(length) if length else b""
    except (asyncio.IncompleteReadError, ConnectionError):
        return None, None
    if masked:
        raw = bytes(raw[i] ^ mask[i % 4] for i in range(length))
    return opcode, raw


def extract_context_headline(si_text: str) -> str:
    for line in str(si_text or "").splitlines():
        if "当前聚焦作品：" in line or "当前展厅：" in line:
            return line[:72]
    lines = [ln.strip() for ln in str(si_text or "").splitlines() if ln.strip()]
    return lines[-1][:72] if lines else ""


def build_curator_reply(prompt: str, has_image: bool, room_ctx: str, thinking_level: str = "LOW") -> str:
    ctx_note = f"（SI 上下文：{room_ctx[:56]}）" if room_ctx else ""
    img_note = f"已结合画面（累计 {STATE['videoFrames']} 帧）与思考模式 {thinking_level or 'MINIMAL'}：" if has_image else ""
    q = (prompt or "").strip()
    if "705" in q or "阿波罗" in q or "珠宝" in q:
        return f"{img_note}2026 年实况提醒：705 室阿波罗长廊已撤除王室珠宝展柜，现在最值得抬头看路易十四镀金灰泥拱顶与德拉克洛瓦的《阿波罗斩杀巨蟒》。{ctx_note}"
    if "卡耶博特" in q or "林荫大道" in q or "奥赛" in room_ctx or "32" in room_ctx:
        return f"{img_note}你正看着奥赛 32 室 2026/12 新挂法国国宝《从高处俯瞰林荫大道》！① 垂直俯拍几乎取消地平线，把巴黎行人和礼帽压成几何圆点；② 同期《煎饼磨坊的舞会》借展伦敦国家美术馆，今天主角就在这幅卡耶博特与德加《小舞者》上。{ctx_note}"
    if "蒙娜丽莎" in q or "711" in q or "微笑" in q or "Mona Lisa" in q or "711" in room_ctx:
        return f"{img_note}你正对着 711 室焦点《蒙娜丽莎》！凑近看嘴角与眼角的明暗过渡——达·芬奇用几十层半透明薄釉做出「渐隐法」(Sfumato)，余光扫过时微笑会更明显；转身 180 度就是委罗内塞巨画《迦拿的婚礼》。{ctx_note}"
    if "维米尔" in q or "837" in q or "花边" in q:
        return f"{img_note}837 室《织花边的女工》只有杂志大小，留意前景散落的红白丝线被画成柔焦，那是维米尔借鉴 17 世纪光学暗箱营造的景深。{ctx_note}"
    return f"{img_note}收到问题「{q[:40] or '识别当前展品'}」[Mock Gemini 4 模拟回复]：建议先看画面前景光影对比与人物视线引导，已验证双语 SI 与 24kHz 音频通道正常。{ctx_note}"


def extract_image_tag(b64_data: str) -> str:
    if not b64_data:
        return ""
    try:
        raw = base64.b64decode(re.sub(r"\s+", "", b64_data), validate=False)
    except Exception:
        return ""
    m = re.search(rb"E2E:(\d{4})", raw[-64:])
    return m.group(1).decode("ascii") if m else ""


def mock_answer(
    question: str,
    context_texts: list[str],
    image_tags: list[str],
    has_image: bool = False,
    room_ctx: str = "",
    thinking_level: str = "low",
) -> str:
    q = str(question or "").strip()
    if re.search(r"记住暗号是[^\s，。！？,.!?“”\"']+", q):
        return "记住了。"
    if "暗号" in q:
        for t in reversed(context_texts):
            m = re.search(r"暗号是([^\s，。！？,.!?“”\"']+)", str(t))
            if m:
                return f"你让我记住的暗号是{m.group(1)}。"
        return "我还没有看到你设置过暗号。"
    if "数字" in q:
        if image_tags:
            return f"图里的四位数字是 {image_tags[-1]}。"
        for t in reversed(context_texts):
            m = re.search(r"四位数字是\s*(\d{4})", str(t))
            if m:
                return f"你之前发的图里四位数字是 {m.group(1)}。"
        return "我还没有看到你发的图片。"
    if "二十秒" in q:
        piece = "请看画面前景的光影层次与人物构图，金色的笔触引导视线穿过整个展厅空间。"
        return piece * 16
    if "markdown" in q.lower():
        return "**加粗标题**\n- 第一点\n- 第二点"
    return build_curator_reply(q, has_image or bool(image_tags), room_ctx, thinking_level.upper())


async def handle_ws(reader: asyncio.StreamReader, writer: asyncio.StreamWriter, headers: dict):
    key = headers.get("sec-websocket-key", "")
    accept = base64.b64encode(hashlib.sha1((key + WS_MAGIC).encode()).digest()).decode()
    raw_protos = headers.get("sec-websocket-protocol", "")
    selected = next(
        (p for p in ("museum-bff.v1", "louvre-bff.v1", "orsay-bff.v1") if p in raw_protos),
        "",
    )
    proto_line = f"Sec-WebSocket-Protocol: {selected}\r\n" if selected else ""

    handshake = (
        "HTTP/1.1 101 Switching Protocols\r\n"
        "Upgrade: websocket\r\n"
        "Connection: Upgrade\r\n"
        f"Sec-WebSocket-Accept: {accept}\r\n"
        f"{proto_line}\r\n"
    )
    writer.write(handshake.encode("ascii"))
    await writer.drain()

    STATE["sessionCount"] += 1
    STATE["activeWsWriters"].add(writer)
    session_id = STATE["sessionCount"]
    handle = f"mock-g4-handle-s{session_id}-{int(time.time()) % 10000}"
    session_thinking = "MINIMAL"

    conn = {
        "context_texts": [],
        "last_frame_tag": "",
        "speaking_task": None,
        "is_speaking": False,
        "speech_chunks": 0,
        "silent_chunks": 0,
        "barge_loud_chunks": 0,
        "ws_lock": asyncio.Lock(),
    }

    async def cancel_speaking(send_interrupted: bool = True):
        task = conn["speaking_task"]
        if task is None:
            return
        was_speaking = conn["is_speaking"]
        conn["speaking_task"] = None
        conn["is_speaking"] = False
        if not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass
        if send_interrupted and was_speaking:
            await ws_send_json(writer, {"serverContent": {"interrupted": True}}, conn["ws_lock"])

    async def run_live_reply(user_text: str, is_audio_turn: bool = False, extra_tags: list[str] | None = None):
        try:
            conn["is_speaking"] = True
            STATE["textQuestions"] += 1
            tags = list(extra_tags) if extra_tags else ([conn["last_frame_tag"]] if conn["last_frame_tag"] else [])
            reply = mock_answer(
                user_text,
                conn["context_texts"],
                tags,
                has_image=bool(tags or STATE["videoFrames"] > 0),
                room_ctx=STATE["lastRoomContext"],
                thinking_level=session_thinking.lower(),
            )
            if user_text:
                conn["context_texts"].append(user_text)
            if reply:
                conn["context_texts"].append(reply)

            await ws_send_json(
                writer,
                {"sessionResumptionUpdate": {"newHandle": handle, "resumable": False}},
                conn["ws_lock"],
            )

            if session_thinking in ("LOW", "MEDIUM", "HIGH"):
                await ws_send_json(writer, {"serverContent": {"interactionStatus": "IN_PROGRESS"}}, conn["ws_lock"])
                await asyncio.sleep(0.10)

            if reply.endswith("。") and len(reply) > 1:
                main_reply, late_tail = reply[:-1], "。"
            else:
                main_reply, late_tail = reply, "。"
            pieces = [main_reply[i : i + 8] for i in range(0, len(main_reply), 8)] or [main_reply]

            in1 = ""
            in2 = ""
            if is_audio_turn and user_text:
                mid = max(1, len(user_text) // 2)
                in1, in2 = user_text[:mid], user_text[mid:]
                await ws_send_json(writer, {"serverContent": {"inputTranscription": {"text": in1}}}, conn["ws_lock"])

            for idx, ch in enumerate(pieces):
                await ws_send_json(
                    writer,
                    {
                        "serverContent": {
                            "outputTranscription": {"text": ch},
                            "modelTurn": {
                                "parts": [
                                    {
                                        "inlineData": {
                                            "mimeType": "audio/pcm;rate=24000",
                                            "data": synth_pcm24k_tone(duration_s=0.12, amp=0.2, freq=528.0),
                                        }
                                    }
                                ]
                            },
                        }
                    },
                    conn["ws_lock"],
                )
                if is_audio_turn and idx == 0 and in2:
                    await ws_send_json(
                        writer,
                        {"serverContent": {"inputTranscription": {"text": in2}}},
                        conn["ws_lock"],
                    )
                await asyncio.sleep(0.12)

            conn["is_speaking"] = False
            await ws_send_json(
                writer,
                {"sessionResumptionUpdate": {"newHandle": handle, "resumable": True}},
                conn["ws_lock"],
            )
            done_sc = {"generationComplete": True, "turnComplete": True}
            if session_thinking in ("LOW", "MEDIUM", "HIGH"):
                done_sc["interactionStatus"] = "IDLE"
            await ws_send_json(writer, {"serverContent": done_sc}, conn["ws_lock"])

            await asyncio.sleep(0.15)
            await ws_send_json(
                writer,
                {"serverContent": {"outputTranscription": {"text": late_tail}}},
                conn["ws_lock"],
            )
        except asyncio.CancelledError:
            raise
        except Exception:
            conn["is_speaking"] = False

    async def start_reply(user_text: str, is_audio_turn: bool = False, extra_tags: list[str] | None = None):
        await cancel_speaking(send_interrupted=True)
        conn["speaking_task"] = asyncio.create_task(
            run_live_reply(user_text, is_audio_turn=is_audio_turn, extra_tags=extra_tags)
        )

    try:
        while True:
            opcode, raw = await ws_read_frame(reader)
            if opcode is None or opcode == 0x8:
                break
            if opcode == 0x9:
                async with conn["ws_lock"]:
                    writer.write(ws_encode_frame(raw, opcode=0xA))
                    await writer.drain()
                continue
            if opcode not in (0x1, 0x2):
                continue

            try:
                msg = json.loads(raw.decode("utf-8"))
            except Exception:
                continue
            if not isinstance(msg, dict):
                continue

            if "setup" in msg:
                setup = msg.get("setup")
                if not isinstance(setup, dict):
                    continue
                STATE["lastModel"] = str(setup.get("model") or "")
                gen_cfg = setup.get("generationConfig")
                if not isinstance(gen_cfg, dict):
                    gen_cfg = {}
                think_cfg = gen_cfg.get("thinkingConfig")
                if not isinstance(think_cfg, dict):
                    think_cfg = {}
                session_thinking = str(think_cfg.get("thinkingLevel") or "MINIMAL")
                STATE["lastThinkingLevel"] = session_thinking
                res_cfg = setup.get("sessionResumption")
                prev_handle = res_cfg.get("handle") if isinstance(res_cfg, dict) else None
                if prev_handle:
                    STATE["resumedSessions"] += 1
                si_obj = setup.get("systemInstruction")
                sys_parts = si_obj.get("parts") if isinstance(si_obj, dict) else None
                first_part = sys_parts[0] if isinstance(sys_parts, list) and sys_parts and isinstance(sys_parts[0], dict) else {}
                STATE["lastRoomContext"] = extract_context_headline(first_part.get("text", ""))
                STATE["lastHandle"] = handle
                await ws_send_json(writer, {"setupComplete": {}}, conn["ws_lock"])
                await ws_send_json(
                    writer,
                    {"sessionResumptionUpdate": {"newHandle": handle, "resumable": True}},
                    conn["ws_lock"],
                )
                continue

            if "contextUpdate" in msg:
                cu = msg.get("contextUpdate")
                if not isinstance(cu, dict):
                    continue
                si_obj = cu.get("systemInstruction")
                sys_parts = si_obj.get("parts") if isinstance(si_obj, dict) else None
                first_part = sys_parts[0] if isinstance(sys_parts, list) and sys_parts and isinstance(sys_parts[0], dict) else {}
                STATE["contextUpdates"] += 1
                STATE["lastRoomContext"] = extract_context_headline(first_part.get("text", ""))
                continue

            if "realtimeInput" in msg:
                ri = msg.get("realtimeInput")
                if not isinstance(ri, dict):
                    continue
                if "video" in ri and isinstance(ri["video"], dict):
                    STATE["videoFrames"] += 1
                    vtag = extract_image_tag(str(ri["video"].get("data") or ""))
                    if vtag:
                        conn["last_frame_tag"] = vtag
                if "audio" in ri and isinstance(ri["audio"], dict):
                    STATE["audioChunks"] += 1
                    try:
                        raw_pcm = base64.b64decode(str(ri["audio"].get("data") or ""), validate=False)
                    except Exception:
                        raw_pcm = b""
                    n_samples = len(raw_pcm) // 2
                    if n_samples > 0:
                        samples = struct.unpack(f"<{n_samples}h", raw_pcm[: n_samples * 2])
                        rms = math.sqrt(sum((s / 32768.0) ** 2 for s in samples) / n_samples)
                    else:
                        rms = 0.0

                    if conn["is_speaking"]:
                        if rms > 0.03:
                            conn["barge_loud_chunks"] += 1
                        else:
                            conn["barge_loud_chunks"] = 0
                        if conn["barge_loud_chunks"] >= 2:
                            conn["barge_loud_chunks"] = 0
                            await cancel_speaking(send_interrupted=True)
                            conn["speech_chunks"] = 2
                            conn["silent_chunks"] = 0
                    else:
                        if rms > 0.02:
                            conn["speech_chunks"] += 1
                            conn["silent_chunks"] = 0
                        elif conn["speech_chunks"] >= 5:
                            conn["silent_chunks"] += 1
                            if conn["silent_chunks"] >= 8:
                                conn["speech_chunks"] = 0
                                conn["silent_chunks"] = 0
                                await start_reply("这幅画是谁画的", is_audio_turn=True)
                        else:
                            conn["speech_chunks"] = 0
                if ri.get("audioStreamEnd") and not conn["is_speaking"] and conn["speech_chunks"] >= 5:
                    conn["speech_chunks"] = 0
                    conn["silent_chunks"] = 0
                    await start_reply("这幅画是谁画的", is_audio_turn=True)
                if ri.get("text"):
                    await start_reply(str(ri["text"]), is_audio_turn=False)
                continue

            if "clientContent" in msg:
                cc = msg.get("clientContent")
                if not isinstance(cc, dict):
                    continue
                turns = cc.get("turns")
                last_user_text = ""
                turn_tags = []
                if isinstance(turns, list):
                    STATE["clientContentTurns"] += len(turns)
                    for t in turns:
                        if not isinstance(t, dict):
                            continue
                        parts = t.get("parts")
                        if not isinstance(parts, list):
                            continue
                        for p in parts:
                            if not isinstance(p, dict):
                                continue
                            if isinstance(p.get("text"), str) and p["text"].strip():
                                conn["context_texts"].append(p["text"])
                                if t.get("role", "user") == "user":
                                    last_user_text = p["text"]
                            inline = p.get("inlineData")
                            if isinstance(inline, dict) and isinstance(inline.get("data"), str):
                                tag = extract_image_tag(inline["data"])
                                if tag:
                                    conn["last_frame_tag"] = tag
                                    turn_tags.append(tag)
                if not cc.get("turnComplete", False):
                    continue
                await start_reply(last_user_text, is_audio_turn=False, extra_tags=turn_tags)
    finally:
        await cancel_speaking(send_interrupted=False)
        STATE["activeWsWriters"].discard(writer)
        try:
            writer.close()
        except Exception:
            pass


async def send_http(
    writer: asyncio.StreamWriter,
    status: int,
    content_type: str,
    body: bytes,
    extra_headers: dict | None = None,
    head_only: bool = False,
):
    reason = {
        200: "OK",
        204: "No Content",
        400: "Bad Request",
        403: "Forbidden",
        404: "Not Found",
        405: "Method Not Allowed",
        413: "Payload Too Large",
        415: "Unsupported Media Type",
        500: "Internal Server Error",
    }.get(status, "OK")
    hdrs = {
        "Content-Type": content_type,
        "Content-Length": str(len(body)),
        "Connection": "close",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": f"http://{HOST}:{PORT}",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, x-goog-api-key",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    }
    if extra_headers:
        hdrs.update(extra_headers)
    head = (
        f"HTTP/1.1 {status} {reason}\r\n"
        + "".join(f"{k}: {v}\r\n" for k, v in hdrs.items())
        + "\r\n"
    )
    writer.write(head.encode("ascii") + (b"" if head_only else body))
    await writer.drain()


async def handle_client(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
    try:
        req_line = await reader.readline()
        if not req_line:
            writer.close()
            return
        parts = req_line.decode("latin1").strip().split()
        if len(parts) < 2:
            writer.close()
            return
        method, raw_path = parts[0], parts[1]
        parsed = urllib.parse.urlsplit(raw_path)
        path = parsed.path

        headers = {}
        while True:
            line = await reader.readline()
            if not line or line in (b"\r\n", b"\n"):
                break
            if b":" in line:
                k, v = line.decode("latin1").split(":", 1)
                headers[k.strip().lower()] = v.strip()

        ws_bidi_path = "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
        if path in ("/ws/live", ws_bidi_path) and headers.get("upgrade", "").lower() == "websocket":
            origin = headers.get("origin", "")
            allowed_ws_origins = {f"http://{HOST}:{PORT}", f"http://localhost:{PORT}"}
            if origin and origin not in allowed_ws_origins:
                await send_http(writer, 403, "text/plain", b"Disallowed Origin")
                return
            if path == ws_bidi_path:
                qs = urllib.parse.parse_qs(parsed.query)
                if not (qs.get("key") and qs["key"][0].strip()):
                    await send_http(
                        writer,
                        403,
                        "application/json; charset=utf-8",
                        json.dumps({"error": {"code": 403, "message": "API key required", "status": "PERMISSION_DENIED"}}).encode("utf-8"),
                    )
                    return
            await handle_ws(reader, writer, headers)
            return

        try:
            content_len = int(headers.get("content-length", "0") or "0")
        except ValueError:
            await send_http(writer, 400, "text/plain", b"Bad Content-Length")
            return
        if content_len < 0 or content_len > 12 * 1024 * 1024:
            await send_http(writer, 413, "text/plain", b"Payload Too Large")
            return
        body = await reader.readexactly(content_len) if content_len > 0 else b""
        is_head = method == "HEAD"

        if method == "OPTIONS":
            await send_http(writer, 204, "text/plain", b"")
            return

        if method == "POST" and path.startswith("/api/"):
            allowed_post_origins = {f"http://{HOST}:{PORT}", f"http://localhost:{PORT}"}
            req_origin = headers.get("origin", "").strip()
            if "origin" in headers and req_origin not in allowed_post_origins:
                await send_http(writer, 403, "application/json; charset=utf-8", b'{"ok":false,"error":"Disallowed Origin"}')
                return
            sec_fetch_site = headers.get("sec-fetch-site", "").strip().lower()
            if sec_fetch_site == "cross-site" and req_origin not in allowed_post_origins:
                await send_http(writer, 403, "application/json; charset=utf-8", b'{"ok":false,"error":"Cross-site POST forbidden"}')
                return
            raw_ct = headers.get("content-type", "").split(";", 1)[0].strip().lower()
            if raw_ct != "application/json":
                await send_http(writer, 415, "application/json; charset=utf-8", b'{"ok":false,"error":"Content-Type must be application/json"}')
                return

        if path == "/api/health" and method in ("GET", "HEAD"):
            mode = STATE["healthMode"]
            if mode == "captive":
                html = b"<!doctype html><html><body><h1>Louvre_Wifi_Gratuit - Captive Portal Login</h1></body></html>"
                await send_http(writer, 200, "text/html; charset=utf-8", html, head_only=is_head)
                return
            if mode == "slow":
                await asyncio.sleep(2.7)
            payload = {
                "ok": True,
                "mode": "mock-gemini4-bff",
                "healthMode": mode,
                "liveReady": mode != "slow",
                "stats": {
                    "sessionCount": STATE["sessionCount"],
                    "resumedSessions": STATE["resumedSessions"],
                    "contextUpdates": STATE["contextUpdates"],
                    "activeWs": len(STATE["activeWsWriters"]),
                    "videoFrames": STATE["videoFrames"],
                    "audioChunks": STATE["audioChunks"],
                    "textQuestions": STATE["textQuestions"],
                    "snapCalls": STATE["snapCalls"],
                    "ttsCalls": STATE["ttsCalls"],
                    "generateCalls": STATE["generateCalls"],
                    "transcribeCalls": STATE["transcribeCalls"],
                    "clientContentTurns": STATE["clientContentTurns"],
                    "lastModel": STATE["lastModel"],
                    "lastThinkingLevel": STATE["lastThinkingLevel"],
                    "lastHandle": STATE["lastHandle"],
                },
            }
            await send_http(
                writer,
                200,
                "application/json; charset=utf-8",
                json.dumps(payload).encode("utf-8"),
                head_only=is_head,
            )
            return

        if path == "/api/sim/fault" and method == "POST":
            try:
                req_data = json.loads(body.decode("utf-8") or "{}")
            except Exception:
                await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"Invalid JSON"}')
                return
            if not isinstance(req_data, dict):
                await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"JSON body must be an object"}')
                return
            action = str(req_data.get("action") or "normal")
            if action in ("normal", "slow", "captive"):
                STATE["healthMode"] = action
            elif action == "goaway":
                for w in list(STATE["activeWsWriters"]):
                    try:
                        await ws_send_json(w, {"goAway": {"timeLeft": "5s"}})
                    except Exception:
                        pass
            elif action == "drop":
                for w in list(STATE["activeWsWriters"]):
                    try:
                        w.close()
                    except Exception:
                        pass
            elif action == "reset":
                STATE["healthMode"] = "normal"
                STATE["videoFrames"] = 0
                STATE["audioChunks"] = 0
                STATE["textQuestions"] = 0
                STATE["snapCalls"] = 0
                STATE["ttsCalls"] = 0
                STATE["generateCalls"] = 0
                STATE["transcribeCalls"] = 0
                STATE["clientContentTurns"] = 0
                STATE["resumedSessions"] = 0
                STATE["contextUpdates"] = 0
            await send_http(
                writer,
                200,
                "application/json; charset=utf-8",
                json.dumps({"ok": True, "action": action, "healthMode": STATE["healthMode"]}).encode("utf-8"),
            )
            return

        if path == "/api/snap" and method == "POST":
            STATE["snapCalls"] += 1
            if STATE["healthMode"] == "captive":
                await send_http(writer, 200, "text/html; charset=utf-8", b"<html><body>Louvre Wi-Fi Portal</body></html>")
                return
            try:
                req_data = json.loads(body.decode("utf-8") or "{}")
            except Exception:
                await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"Invalid JSON"}')
                return
            if not isinstance(req_data, dict):
                await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"JSON body must be an object"}')
                return
            raw_imgs = req_data.get("imagesBase64")
            if raw_imgs is not None and not isinstance(raw_imgs, list):
                await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"imagesBase64 must be a list"}')
                return
            raw_hist = req_data.get("history")
            if raw_hist is not None and not isinstance(raw_hist, list):
                await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"history must be a list"}')
                return
            prompt = str(req_data.get("prompt") or "")
            imgs = [str(x) for x in (raw_imgs or []) if x]
            img_b64 = str(req_data.get("imageBase64") or (imgs[0] if imgs else ""))
            hist_len = len(raw_hist or [])
            kb = round(len(img_b64) * 3 / 4 / 1024, 1) if img_b64 else 0
            room_ctx = extract_context_headline(req_data.get("systemInstruction") or f"Room {req_data.get('room', '')}")
            ans = build_curator_reply(prompt, bool(img_b64), room_ctx, "HYDROGEN")
            if img_b64:
                ans = f"[Gemini 4 Hydrogen 图解 · 收到 {kb} KB JPEG · 历史 {hist_len} 轮] " + ans
            else:
                ans = f"[Gemini 4 Hydrogen 问答 · 历史 {hist_len} 轮] " + ans
            matched_id = ""
            req_room = str(req_data.get("room") or "")
            if req_room == "711" and ("蒙娜丽莎" in ans or img_b64):
                matched_id = "cl010062370"
            elif req_room == "32" and ("卡耶博特" in ans or img_b64):
                matched_id = "caillebotte_boulevard_2026"
            await send_http(
                writer,
                200,
                "application/json; charset=utf-8",
                json.dumps({"ok": True, "answer": ans, "matchedArtworkId": matched_id}, ensure_ascii=False).encode("utf-8"),
            )
            return

        if path == "/api/tts" and method == "POST":
            STATE["ttsCalls"] += 1
            if STATE["healthMode"] == "captive":
                await send_http(writer, 200, "text/html; charset=utf-8", b"<html><body>Louvre Wi-Fi Portal</body></html>")
                return
            if body:
                try:
                    req_data = json.loads(body.decode("utf-8"))
                except Exception:
                    await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"Invalid JSON"}')
                    return
                if not isinstance(req_data, dict):
                    await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"JSON body must be an object"}')
                    return
            wav = synth_wav24k(duration_s=0.55, freq=493.88)
            await send_http(writer, 200, "audio/wav", wav)
            return

        if path == "/api/transcribe" and method == "POST":
            if STATE["healthMode"] == "captive":
                await send_http(writer, 200, "text/html; charset=utf-8", b"<html><body>Louvre Wi-Fi Portal</body></html>")
                return
            try:
                req_data = json.loads(body.decode("utf-8") or "{}")
            except Exception:
                await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"Invalid JSON"}')
                return
            if not isinstance(req_data, dict):
                await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"JSON body must be an object"}')
                return
            raw_audio = req_data.get("audioBase64")
            mime_type = str(req_data.get("mimeType") or "").strip().lower()
            if not isinstance(raw_audio, str) or not raw_audio.strip() or mime_type != "audio/wav":
                await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"Invalid audioBase64 or mimeType"}')
                return
            STATE["transcribeCalls"] += 1
            await send_http(
                writer,
                200,
                "application/json; charset=utf-8",
                json.dumps({"ok": True, "text": "这幅画是谁画的"}, ensure_ascii=False).encode("utf-8"),
            )
            return

        if path == "/api/voices" and method == "POST":
            if body:
                try:
                    req_data = json.loads(body.decode("utf-8"))
                except Exception:
                    await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"Invalid JSON"}')
                    return
                if not isinstance(req_data, dict):
                    await send_http(writer, 400, "application/json; charset=utf-8", b'{"ok":false,"error":"JSON body must be an object"}')
                    return
            payload = {
                "id": "voice_mock_replicated_demo",
                "type": "replicated",
                "display_name": "Mock Replicated Voice",
                "expire_time": "2027-12-06T00:00:00Z",
            }
            await send_http(
                writer,
                200,
                "application/json; charset=utf-8",
                json.dumps(payload).encode("utf-8"),
            )
            return

        if path == "/v1beta/models" and method == "GET":
            qs = urllib.parse.parse_qs(parsed.query)
            api_key = headers.get("x-goog-api-key", "").strip() or (qs.get("key", [""])[0].strip())
            if not api_key:
                await send_http(
                    writer,
                    403,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 403, "message": "API key required", "status": "PERMISSION_DENIED"}}).encode("utf-8"),
                )
                return
            models_payload = {
                "models": [
                    {"name": "models/gemini-4-hydrogen"},
                    {"name": "models/gemini-3.6-flash"},
                    {"name": "models/gemini-3.5-flash"},
                    {"name": "models/gemini-3.5-flash-lite"},
                    {"name": "models/gemini-4-live"},
                    {"name": "models/gemini-3.8-flash-tts"},
                    {"name": "models/gemini-3.5-transcribe"},
                ]
            }
            await send_http(writer, 200, "application/json; charset=utf-8", json.dumps(models_payload).encode("utf-8"))
            return

        if path.startswith("/v1beta/models/") and path.endswith(":generateContent") and method == "POST":
            qs = urllib.parse.parse_qs(parsed.query)
            api_key = headers.get("x-goog-api-key", "").strip() or (qs.get("key", [""])[0].strip())
            if not api_key:
                await send_http(
                    writer,
                    403,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 403, "message": "API key required", "status": "PERMISSION_DENIED"}}).encode("utf-8"),
                )
                return
            model_raw = urllib.parse.unquote(path[len("/v1beta/models/") : -len(":generateContent")])
            model_name = model_raw[len("models/") :] if model_raw.startswith("models/") else model_raw
            known_models = {
                "gemini-4-hydrogen",
                "gemini-3.6-flash",
                "gemini-3.5-flash",
                "gemini-3.5-flash-lite",
                "gemini-4-live",
                "gemini-3.8-flash-tts",
                "gemini-3.5-transcribe",
            }
            if model_name not in known_models:
                await send_http(
                    writer,
                    404,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 404, "message": f"models/{model_name} is not found", "status": "NOT_FOUND"}}).encode("utf-8"),
                )
                return
            try:
                req_data = json.loads(body.decode("utf-8") or "{}")
            except Exception:
                await send_http(
                    writer,
                    400,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 400, "message": "Invalid JSON body", "status": "INVALID_ARGUMENT"}}).encode("utf-8"),
                )
                return
            if not isinstance(req_data, dict):
                await send_http(
                    writer,
                    400,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 400, "message": "JSON body must be an object", "status": "INVALID_ARGUMENT"}}).encode("utf-8"),
                )
                return
            contents = req_data.get("contents")
            if (
                not isinstance(contents, list)
                or not contents
                or not all(isinstance(c, dict) for c in contents)
                or contents[0].get("role") != "user"
                or contents[-1].get("role") != "user"
            ):
                await send_http(
                    writer,
                    400,
                    "application/json; charset=utf-8",
                    json.dumps(
                        {
                            "error": {
                                "code": 400,
                                "message": "contents must be a non-empty list whose first and last roles are user",
                                "status": "INVALID_ARGUMENT",
                            }
                        }
                    ).encode("utf-8"),
                )
                return
            gen_cfg = req_data.get("generationConfig")
            if gen_cfg is None:
                gen_cfg = {}
            if not isinstance(gen_cfg, dict):
                await send_http(
                    writer,
                    400,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 400, "message": "generationConfig must be an object", "status": "INVALID_ARGUMENT"}}).encode("utf-8"),
                )
                return
            think_cfg = gen_cfg.get("thinkingConfig")
            if think_cfg is not None and not isinstance(think_cfg, dict):
                await send_http(
                    writer,
                    400,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 400, "message": "thinkingConfig must be an object", "status": "INVALID_ARGUMENT"}}).encode("utf-8"),
                )
                return
            thinking_level = str((think_cfg or {}).get("thinkingLevel") or "high").strip().lower()
            if thinking_level == "minimal":
                await send_http(
                    writer,
                    400,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 400, "message": "thinkingLevel minimal is not supported", "status": "INVALID_ARGUMENT"}}).encode("utf-8"),
                )
                return
            thinking_costs = {"high": 2000, "medium": 1000, "low": 300}
            if thinking_level not in thinking_costs:
                await send_http(
                    writer,
                    400,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 400, "message": f"Invalid thinkingLevel: {thinking_level}", "status": "INVALID_ARGUMENT"}}).encode("utf-8"),
                )
                return
            raw_max = gen_cfg.get("maxOutputTokens", 65536)
            if not isinstance(raw_max, int) or isinstance(raw_max, bool) or raw_max <= 0:
                await send_http(
                    writer,
                    400,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 400, "message": "maxOutputTokens must be a positive integer", "status": "INVALID_ARGUMENT"}}).encode("utf-8"),
                )
                return

            STATE["generateCalls"] += 1
            if raw_max < thinking_costs[thinking_level] + 60:
                await send_http(
                    writer,
                    200,
                    "application/json; charset=utf-8",
                    json.dumps({"candidates": [{"content": {"role": "model"}, "finishReason": "MAX_TOKENS", "index": 0}]}).encode("utf-8"),
                )
                return

            context_texts = []
            image_tags = []
            has_img = False
            for turn in contents[:-1]:
                parts = turn.get("parts")
                if not isinstance(parts, list):
                    continue
                for p in parts:
                    if not isinstance(p, dict):
                        continue
                    if isinstance(p.get("text"), str) and p["text"].strip():
                        context_texts.append(p["text"])
                    inline = p.get("inlineData")
                    if isinstance(inline, dict) and isinstance(inline.get("data"), str) and inline["data"]:
                        has_img = True
                        tag = extract_image_tag(inline["data"])
                        if tag:
                            image_tags.append(tag)
            last_parts = contents[-1].get("parts")
            if not isinstance(last_parts, list):
                last_parts = []
            q_parts = []
            for p in last_parts:
                if not isinstance(p, dict):
                    continue
                if isinstance(p.get("text"), str):
                    q_parts.append(p["text"])
                inline = p.get("inlineData")
                if isinstance(inline, dict) and isinstance(inline.get("data"), str) and inline["data"]:
                    has_img = True
                    tag = extract_image_tag(inline["data"])
                    if tag:
                        image_tags.append(tag)
            si = req_data.get("systemInstruction")
            si_parts = si.get("parts") if isinstance(si, dict) else []
            si_text = str(si_parts[0].get("text") or "") if isinstance(si_parts, list) and si_parts and isinstance(si_parts[0], dict) else ""
            room_ctx = extract_context_headline(si_text)
            ans = mock_answer(
                "\n".join(q_parts),
                context_texts,
                image_tags,
                has_image=has_img,
                room_ctx=room_ctx,
                thinking_level=thinking_level,
            )
            await send_http(
                writer,
                200,
                "application/json; charset=utf-8",
                json.dumps(
                    {
                        "candidates": [
                            {
                                "content": {"role": "model", "parts": [{"text": ans}]},
                                "finishReason": "STOP",
                                "index": 0,
                            }
                        ]
                    },
                    ensure_ascii=False,
                ).encode("utf-8"),
            )
            return

        if path == "/v1beta/interactions" and method == "POST":
            qs = urllib.parse.parse_qs(parsed.query)
            api_key = headers.get("x-goog-api-key", "").strip() or (qs.get("key", [""])[0].strip())
            if not api_key:
                await send_http(
                    writer,
                    403,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 403, "message": "API key required", "status": "PERMISSION_DENIED"}}).encode("utf-8"),
                )
                return
            try:
                req_data = json.loads(body.decode("utf-8") or "{}")
            except Exception:
                await send_http(
                    writer,
                    400,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 400, "message": "Invalid JSON body", "status": "INVALID_ARGUMENT"}}).encode("utf-8"),
                )
                return
            if not isinstance(req_data, dict):
                await send_http(
                    writer,
                    400,
                    "application/json; charset=utf-8",
                    json.dumps({"error": {"code": 400, "message": "JSON body must be an object", "status": "INVALID_ARGUMENT"}}).encode("utf-8"),
                )
                return
            model_raw = str(req_data.get("model") or "")
            model_name = model_raw[len("models/") :] if model_raw.startswith("models/") else model_raw
            if model_name == "gemini-3.5-transcribe":
                inp = req_data.get("input")
                ok_wav = False
                if isinstance(inp, list) and inp and isinstance(inp[0], dict) and inp[0].get("type") == "audio":
                    b64_wav = inp[0].get("data")
                    if isinstance(b64_wav, str) and b64_wav.strip():
                        try:
                            raw_wav = base64.b64decode(re.sub(r"\s+", "", b64_wav), validate=False)
                            ok_wav = len(raw_wav) >= 12 and raw_wav[:4] == b"RIFF" and raw_wav[8:12] == b"WAVE"
                        except Exception:
                            ok_wav = False
                if not ok_wav:
                    await send_http(
                        writer,
                        400,
                        "application/json; charset=utf-8",
                        json.dumps({"error": {"code": 400, "message": "input[0] must be audio with RIFF/WAVE data", "status": "INVALID_ARGUMENT"}}).encode("utf-8"),
                    )
                    return
                STATE["transcribeCalls"] += 1
                await send_http(
                    writer,
                    200,
                    "application/json; charset=utf-8",
                    json.dumps(
                        {
                            "status": "completed",
                            "steps": [
                                {
                                    "type": "model_output",
                                    "content": [{"type": "text", "text": "这幅画是谁画的"}],
                                }
                            ],
                        },
                        ensure_ascii=False,
                    ).encode("utf-8"),
                )
                return
            if model_name == "gemini-3.8-flash-tts":
                STATE["ttsCalls"] += 1
                wav_b64 = base64.b64encode(synth_wav24k(duration_s=0.45, freq=493.88)).decode("ascii")
                await send_http(
                    writer,
                    200,
                    "application/json; charset=utf-8",
                    json.dumps(
                        {
                            "status": "completed",
                            "steps": [
                                {
                                    "type": "model_output",
                                    "content": [{"type": "audio", "data": wav_b64, "mime_type": "audio/wav"}],
                                }
                            ],
                        }
                    ).encode("utf-8"),
                )
                return
            await send_http(
                writer,
                400,
                "application/json; charset=utf-8",
                json.dumps({"error": {"code": 400, "message": "Unsupported interactions model or input", "status": "INVALID_ARGUMENT"}}).encode("utf-8"),
            )
            return

        if method not in ("GET", "HEAD"):
            await send_http(writer, 405, "application/json; charset=utf-8", b'{"ok":false,"error":"Method not allowed"}')
            return

        # Serve static PWA files strictly from allowlisted web assets (blocks dotfiles, .git, bff/, scripts/)
        if "\x00" in path:
            await send_http(writer, 404, "text/plain", b"Not Found", head_only=is_head)
            return
        clean_path = urllib.parse.unquote(path).lstrip("/")
        if "\x00" in clean_path or "\\" in clean_path or len(clean_path) > 1024:
            await send_http(writer, 404, "text/plain", b"Not Found", head_only=is_head)
            return
        rel = "index.html" if not clean_path else clean_path
        parts = Path(rel).parts
        allowed_files = {"index.html", "manifest.webmanifest", "sw.js"}
        allowed_dirs = {"src", "assets", "museums"}
        ok_part = bool(parts) and not any(
            p in ("..", ".", "")
            or p.startswith(".")
            or len(p.encode("utf-8", errors="ignore")) > 255
            for p in parts
        )
        if ok_part:
            ok_part = (parts[0] in allowed_files) if len(parts) == 1 else (parts[0] in allowed_dirs)
        target = None
        if ok_part:
            try:
                cand = (ROOT / rel).resolve()
                if str(cand).startswith(str(ROOT.resolve()) + os.sep) and cand.is_file():
                    target = cand
            except (ValueError, OSError):
                target = None
        if not target:
            await send_http(writer, 404, "text/plain", b"Not Found", head_only=is_head)
            return
        mime, _ = mimetypes.guess_type(str(target))
        if target.suffix == ".webmanifest":
            mime = "application/manifest+json"
        elif target.suffix == ".js":
            mime = "application/javascript; charset=utf-8"
        elif target.suffix == ".svg":
            mime = "image/svg+xml"
        elif target.suffix == ".mp3":
            mime = "audio/mpeg"
        await send_http(
            writer,
            200,
            mime or "application/octet-stream",
            target.read_bytes(),
            head_only=is_head,
        )
    except Exception:
        try:
            await send_http(writer, 500, "application/json; charset=utf-8", b'{"ok":false,"error":"Internal mock server error"}')
        except Exception:
            pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def main():
    server = await asyncio.start_server(handle_client, HOST, PORT)
    print(f"Museum Pocket Mock Gemini 4 Live + TTS + Fault Server ready at http://{HOST}:{PORT}/?sim=1")
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
