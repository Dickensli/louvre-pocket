#!/usr/bin/env python3
"""Real-API & Mock-API Contract Probe for Museum Pocket v2.

Tests public Gemini Developer API (or loopback mock_bff_server.py) endpoints directly:
- Models listing (Hydrogen, Live, TTS, Transcribe)
- generateContent text, multi-turn history, image digits, and old vs new thinking config
- Interactions API audio transcription (and Hydrogen fallback) + TTS
- BidiGenerateContent Live WebSocket setup, text turn, seeded recall, photo+text,
  16 kHz PCM audio input + transcription, barge-in -> interrupted, and contextUpdate.

Usage:
  uv run --with aiohttp python3 scripts/real_api_probe.py --key-file /path/to/key --out probe.json
  GEMINI_API_KEY=mock-key python3 scripts/real_api_probe.py --base-url http://127.0.0.1:8792
"""
import argparse
import asyncio
import base64
import json
import os
import re
import struct
import subprocess
import sys
import urllib.parse
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, WSMsgType

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_BASE = "https://generativelanguage.googleapis.com"
SAMPLE_MP3 = ROOT / "museums" / "louvre" / "audio" / "010062370.mp3"

CN_DIGITS = str.maketrans("零〇一二两三四五六七八九０１２３４５６７８９", "0012234567890123456789")
EN_DIGITS = {
    "zero": "0",
    "one": "1",
    "two": "2",
    "three": "3",
    "four": "4",
    "five": "5",
    "six": "6",
    "seven": "7",
    "eight": "8",
    "nine": "9",
}
EN_DIGITS_RX = re.compile(r"\b(zero|one|two|three|four|five|six|seven|eight|nine)\b", re.I)


def mask_secrets(text: str) -> str:
    s = re.sub(r"AIza[0-9A-Za-z_-]{8,}", "AIza***", str(text or ""))
    s = re.sub(r"AQ\.[0-9A-Za-z._-]{10,}", "AQ.***", s)
    return re.sub(r"([?&]key=)[^&\s\"']+", r"\1***", s, flags=re.I)


def normalize_digits(text: str) -> str:
    s = EN_DIGITS_RX.sub(lambda m: EN_DIGITS[m.group(1).lower()], str(text or ""))
    s = s.translate(CN_DIGITS)
    return re.sub(r"[\s,，\-_.。千百十万、]", "", s)


def is_loopback_base(base_url: str) -> bool:
    host = (urllib.parse.urlsplit(base_url).hostname or "").lower()
    return host in ("127.0.0.1", "localhost")


def make_digit_jpeg_bytes(digits: str, append_mock_tag: bool) -> bytes:
    proc = subprocess.run(
        [
            "ffmpeg",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=#10141C:s=400x300",
            "-vf",
            f"drawtext=text='{digits}':fontcolor=white:fontsize=110:x=(w-text_w)/2:y=(h-text_h)/2",
            "-frames:v",
            "1",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "-",
        ],
        capture_output=True,
        check=True,
        timeout=20,
    )
    data = proc.stdout
    if append_mock_tag:
        data += f"E2E:{digits}".encode("ascii")
    return data


def make_speech_wav_16k(seconds: int = 5) -> bytes:
    proc = subprocess.run(
        [
            "ffmpeg",
            "-loglevel",
            "error",
            "-i",
            str(SAMPLE_MP3),
            "-t",
            str(seconds),
            "-ar",
            "16000",
            "-ac",
            "1",
            "-f",
            "wav",
            "-",
        ],
        capture_output=True,
        check=True,
        timeout=20,
    )
    return proc.stdout


def make_speech_pcm16_16k(seconds: int = 4) -> bytes:
    proc = subprocess.run(
        [
            "ffmpeg",
            "-loglevel",
            "error",
            "-i",
            str(SAMPLE_MP3),
            "-t",
            str(seconds),
            "-ar",
            "16000",
            "-ac",
            "1",
            "-f",
            "s16le",
            "-",
        ],
        capture_output=True,
        check=True,
        timeout=20,
    )
    return proc.stdout


def peak_normalize_pcm16(pcm: bytes, target_peak: float = 0.8) -> bytes:
    n = len(pcm) // 2
    if n <= 0:
        return pcm
    samples = struct.unpack(f"<{n}h", pcm[: n * 2])
    max_abs = max(abs(s) for s in samples)
    if max_abs <= 0:
        return pcm
    scale = (32767.0 * target_peak) / max_abs
    out = bytearray(n * 2)
    for i, s in enumerate(samples):
        v = int(round(s * scale))
        struct.pack_into("<h", out, i * 2, max(-32768, min(32767, v)))
    return bytes(out)


def extract_gen_text(data: dict) -> str:
    cands = data.get("candidates") or []
    if not cands:
        return ""
    parts = (cands[0].get("content") or {}).get("parts") or []
    return "".join(p.get("text", "") for p in parts if isinstance(p, dict) and not p.get("thought") and isinstance(p.get("text"), str)).strip()


def extract_inter_text(data: dict) -> str:
    if isinstance(data.get("output_text"), str) and data["output_text"].strip():
        return data["output_text"].strip()
    out = []
    for step in data.get("steps") or []:
        if not isinstance(step, dict):
            continue
        for c in step.get("content") or []:
            if isinstance(c, dict) and c.get("type") == "text" and isinstance(c.get("text"), str):
                out.append(c["text"])
    return "".join(out).strip()


def ws_url_for(base_url: str, key: str) -> str:
    ws_base = re.sub(r"^http", "ws", base_url.rstrip("/"))
    return (
        f"{ws_base}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
        f"?key={urllib.parse.quote(key)}"
    )


def decode_ws_json(msg) -> dict | None:
    if msg.type == WSMsgType.TEXT:
        raw = msg.data
    elif msg.type == WSMsgType.BINARY:
        raw = msg.data.decode("utf-8", errors="replace")
    else:
        return None
    try:
        obj = json.loads(raw)
        return obj if isinstance(obj, dict) else None
    except Exception:
        return None


async def post_generate_with_fallback(
    session: ClientSession,
    base: str,
    headers: dict,
    payload: dict,
    models: tuple[str, ...] = ("gemini-4-hydrogen", "gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite"),
) -> tuple[int, dict, str, list[str], str]:
    skipped_503: list[str] = []
    last_status = 0
    last_data: dict = {}
    last_model = models[-1] if models else ""
    last_err = ""
    for idx, model_name in enumerate(models):
        last_model = model_name
        async with session.post(
            f"{base}/v1beta/models/{model_name}:generateContent",
            headers=headers,
            json=payload,
        ) as r:
            last_status = r.status
            try:
                parsed = await r.json(content_type=None)
                last_data = parsed if isinstance(parsed, dict) else {}
            except Exception:
                last_data = {}
            err_obj = last_data.get("error")
            last_err = str(err_obj.get("message") or "") if isinstance(err_obj, dict) else ""
            if r.status == 503 and idx + 1 < len(models):
                skipped_503.append(model_name)
                continue
            return last_status, last_data, model_name, skipped_503, last_err
    return last_status, last_data, last_model, skipped_503, last_err


def format_model_detail(used_model: str, skipped_503: list[str]) -> str:
    extra = f"model={used_model}"
    if skipped_503:
        extra += f", fallback_from={skipped_503}"
    return extra


async def live_connect_and_setup(session: ClientSession, base_url: str, key: str):
    ws = await session.ws_connect(ws_url_for(base_url, key), heartbeat=15.0)
    try:
        await ws.send_json(
            {
                "setup": {
                    "model": "models/gemini-4-live",
                    "generationConfig": {
                        "responseModalities": ["AUDIO"],
                        "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": "Leda"}}},
                    },
                    "outputAudioTranscription": {},
                    "inputAudioTranscription": {},
                    "systemInstruction": {"parts": [{"text": "你是博物馆向导，请用简短中文回答。"}]},
                }
            }
        )
        while True:
            msg = await asyncio.wait_for(ws.receive(), timeout=15.0)
            if msg.type in (WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.ERROR):
                raise RuntimeError(f"WS closed during setup: {msg.type} code={ws.close_code} {msg.data} {getattr(msg, 'extra', '')}")
            obj = decode_ws_json(msg)
            if obj and "setupComplete" in obj:
                return ws
    except Exception:
        if not ws.closed:
            await ws.close()
        raise


async def collect_live_turn(ws, timeout_s: float = 25.0):
    events = []
    in_text = []
    out_text = []
    audio_chunks = 0
    interrupted = False
    timed_out = False
    deadline = asyncio.get_event_loop().time() + timeout_s
    while True:
        rem = deadline - asyncio.get_event_loop().time()
        if rem <= 0:
            timed_out = True
            break
        try:
            msg = await asyncio.wait_for(ws.receive(), timeout=rem)
        except asyncio.TimeoutError:
            timed_out = True
            break
        if msg.type in (WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.ERROR):
            break
        obj = decode_ws_json(msg)
        if obj is None:
            continue
        sc = obj.get("serverContent")
        if not isinstance(sc, dict):
            continue
        if sc.get("interactionStatus"):
            events.append(f"status:{sc['interactionStatus']}")
        if isinstance(sc.get("inputTranscription"), dict) and sc["inputTranscription"].get("text"):
            events.append("inputTranscription")
            in_text.append(sc["inputTranscription"]["text"])
        mt = sc.get("modelTurn")
        if isinstance(mt, dict) and isinstance(mt.get("parts"), list):
            for p in mt["parts"]:
                if isinstance(p, dict) and p.get("text") and not p.get("thought"):
                    events.append("modelTurn.text")
                    out_text.append(p["text"])
                if isinstance(p, dict) and isinstance(p.get("inlineData"), dict):
                    events.append("modelTurn.audio")
                    audio_chunks += 1
        if isinstance(sc.get("outputTranscription"), dict) and sc["outputTranscription"].get("text"):
            events.append("outputTranscription")
            out_text.append(sc["outputTranscription"]["text"])
        if sc.get("interrupted"):
            events.append("interrupted")
            interrupted = True
            break
        if sc.get("turnComplete") and sc.get("interactionStatus") != "IN_PROGRESS":
            events.append("turnComplete")
            break
    return {
        "events": events,
        "input": "".join(in_text).strip(),
        "output": "".join(out_text).strip(),
        "audio_chunks": audio_chunks,
        "interrupted": interrupted,
        "timed_out": timed_out,
    }


async def run_probe(base_url: str, key: str) -> dict:
    base = base_url.rstrip("/")
    is_mock = is_loopback_base(base)
    headers = {"Content-Type": "application/json", "x-goog-api-key": key}
    results = []

    def record(name: str, required: bool, ok: bool, detail: str):
        status = "PASS" if ok else ("FAIL" if required else "INFO")
        clean = mask_secrets(detail)
        print(f"{status} {name} {clean}")
        results.append({"name": name, "required": required, "ok": ok, "status": status, "detail": clean})

    timeout = ClientTimeout(total=45)
    async with ClientSession(timeout=timeout) as session:
        # 1. models
        try:
            names = set()
            page_token = ""
            last_status = 0
            pages = 0
            for _ in range(10):
                pages += 1
                params = {"pageSize": "1000"}
                if page_token:
                    params["pageToken"] = page_token
                async with session.get(
                    f"{base}/v1beta/models",
                    params=params,
                    headers={"x-goog-api-key": key},
                ) as r:
                    last_status = r.status
                    if r.status != 200:
                        break
                    data = await r.json()
                    for m in data.get("models", []):
                        if isinstance(m, dict):
                            names.add(str(m.get("name", "")).removeprefix("models/"))
                    page_token = str(data.get("nextPageToken") or "").strip()
                    if not page_token:
                        break
            want = {"gemini-4-hydrogen", "gemini-4-live", "gemini-3.8-flash-tts", "gemini-3.5-transcribe"}
            missing = sorted(want - names)
            record(
                "models",
                True,
                last_status == 200 and not missing,
                f"status={last_status}, pages={pages}, count={len(names)}, missing={missing}",
            )
        except Exception as exc:
            record("models", True, False, f"{type(exc).__name__}: {exc or repr(exc)}")

        # 2. text_new
        try:
            status, data, used_model, skipped_503, err_msg = await post_generate_with_fallback(
                session,
                base,
                headers,
                {
                    "contents": [{"role": "user", "parts": [{"text": "请用一句话介绍卢浮宫的《蒙娜丽莎》。"}]}],
                    "generationConfig": {"maxOutputTokens": 4096, "thinkingConfig": {"thinkingLevel": "low"}},
                },
            )
            txt = extract_gen_text(data)
            ok = status == 200 and len(txt) > 5
            detail = f"status={status}, len={len(txt)}, {format_model_detail(used_model, skipped_503)}"
            if not ok and err_msg:
                detail += f", err={err_msg[:100]}"
            record("text_new", True, ok, detail)
        except Exception as exc:
            record("text_new", True, False, str(exc))

        # 3. text_old (informational)
        try:
            status, data, used_model, skipped_503, err_msg = await post_generate_with_fallback(
                session,
                base,
                headers,
                {
                    "contents": [{"role": "user", "parts": [{"text": "请详细介绍卢浮宫《蒙娜丽莎》的历史背景与艺术价值。"}]}],
                    "generationConfig": {"maxOutputTokens": 560},
                },
            )
            txt = extract_gen_text(data)
            fr = (data.get("candidates") or [{}])[0].get("finishReason", "")
            detail = f"status={status}, finishReason={fr}, len={len(txt)}, {format_model_detail(used_model, skipped_503)}"
            if err_msg:
                detail += f", err={err_msg[:100]}"
            record("text_old", False, not txt, detail)
        except Exception as exc:
            record("text_old", False, False, str(exc))

        # 4. text_history
        try:
            status, data, used_model, skipped_503, err_msg = await post_generate_with_fallback(
                session,
                base,
                headers,
                {
                    "contents": [
                        {"role": "user", "parts": [{"text": "请记住暗号是蓝孔雀，只需回复“记住了”。"}]},
                        {"role": "model", "parts": [{"text": "记住了。"}]},
                        {"role": "user", "parts": [{"text": "我刚才让你记住的暗号是什么？"}]},
                    ],
                    "generationConfig": {"maxOutputTokens": 4096, "thinkingConfig": {"thinkingLevel": "low"}},
                },
            )
            txt = extract_gen_text(data)
            ok = status == 200 and "蓝孔雀" in txt
            detail = f"reply={txt[:60]}, {format_model_detail(used_model, skipped_503)}"
            if not ok:
                detail = f"status={status}, " + detail + (f", err={err_msg[:100]}" if err_msg else "")
            record("text_history", True, ok, detail)
        except Exception as exc:
            record("text_history", True, False, str(exc))

        # 5. image_digits
        try:
            jpg = make_digit_jpeg_bytes("4729", append_mock_tag=is_mock)
            b64_jpg = base64.b64encode(jpg).decode("ascii")
            status, data, used_model, skipped_503, err_msg = await post_generate_with_fallback(
                session,
                base,
                headers,
                {
                    "contents": [
                        {
                            "role": "user",
                            "parts": [
                                {"inlineData": {"mimeType": "image/jpeg", "data": b64_jpg}},
                                {"text": "这张图里的四位数字是多少？只回答数字。"},
                            ],
                        }
                    ],
                    "generationConfig": {"maxOutputTokens": 4096, "thinkingConfig": {"thinkingLevel": "low"}},
                },
            )
            txt = extract_gen_text(data)
            ok = status == 200 and "4729" in normalize_digits(txt)
            detail = f"reply={txt[:60]}, {format_model_detail(used_model, skipped_503)}"
            if not ok:
                detail = f"status={status}, " + detail + (f", err={err_msg[:100]}" if err_msg else "")
            record("image_digits", True, ok, detail)
        except Exception as exc:
            record("image_digits", True, False, str(exc))

        # 6. transcribe (primary, bare-name, hydrogen/flash fallback)
        try:
            wav_bytes = make_speech_wav_16k(5)
            wav_b64 = base64.b64encode(wav_bytes).decode("ascii")
            winner = ""
            tx_text = ""
            for label, m_name in [("primary(models/)", "models/gemini-3.5-transcribe"), ("bare", "gemini-3.5-transcribe")]:
                async with session.post(
                    f"{base}/v1beta/interactions",
                    headers=headers,
                    json={
                        "model": m_name,
                        "input": [{"type": "audio", "data": wav_b64, "mime_type": "audio/wav"}],
                        "store": False,
                    },
                ) as r:
                    if r.status == 200:
                        txt = extract_inter_text(await r.json())
                        if txt:
                            winner = label
                            tx_text = txt
                            break
            if not winner:
                status, data, used_model, skipped_503, _err_msg = await post_generate_with_fallback(
                    session,
                    base,
                    headers,
                    {
                        "contents": [
                            {
                                "role": "user",
                                "parts": [
                                    {"inlineData": {"mimeType": "audio/wav", "data": wav_b64}},
                                    {"text": "请逐字转写这段语音，只输出转写文本，不要添加任何解释。"},
                                ],
                            }
                        ],
                        "generationConfig": {"maxOutputTokens": 4096, "thinkingConfig": {"thinkingLevel": "low"}},
                    },
                )
                if status == 200:
                    txt = extract_gen_text(data)
                    if txt:
                        winner = f"fallback({used_model})"
                        tx_text = txt
            record("transcribe", True, bool(winner and tx_text), f"via={winner or 'none'}, text={tx_text[:50]}")
        except Exception as exc:
            record("transcribe", True, False, str(exc))

        # 7. tts (informational)
        try:
            async with session.post(
                f"{base}/v1beta/interactions",
                headers=headers,
                json={
                    "model": "gemini-3.8-flash-tts",
                    "input": [{"type": "user_input", "content": [{"type": "text", "text": "欢迎来到卢浮宫。"}]}],
                    "response_format": {"type": "audio"},
                    "generation_config": {"speech_config": [{"voice": "Leda"}]},
                },
            ) as r:
                ok_tts = False
                if r.status == 200:
                    d = await r.json()
                    ok_tts = any(
                        c.get("type") == "audio" and c.get("data")
                        for s in (d.get("steps") or [])
                        for c in (s.get("content") or [])
                        if isinstance(c, dict)
                    )
                record("tts", False, ok_tts, f"status={r.status}, hasAudio={ok_tts}")
        except Exception as exc:
            record("tts", False, False, str(exc))

        # 8..15 Live WS checks (each isolated on its own WebSocket connection)
        async def run_live_check(name: str, required: bool, fn):
            ws = None
            try:
                ws = await live_connect_and_setup(session, base, key)
                ok, detail = await fn(ws)
                record(name, required, ok, detail)
            except Exception as exc:
                record(name, required, False, f"{type(exc).__name__}: {exc or repr(exc)}")
            finally:
                if ws is not None and not ws.closed:
                    await ws.close()

        async def check_live_setup(_ws):
            return True, "setupComplete received"

        async def check_live_text(ws):
            await ws.send_json({"realtimeInput": {"text": "你好，请用一句话介绍蒙娜丽莎。"}})
            t_res = await collect_live_turn(ws)
            ev_summary = ",".join(dict.fromkeys(t_res["events"]))
            return (
                bool(t_res["output"] or t_res["audio_chunks"] > 0),
                f"events=[{ev_summary}], out={t_res['output'][:40]}" + (", timedOut=True" if t_res["timed_out"] else ""),
            )

        async def check_live_seed_recall(ws):
            await ws.send_json(
                {
                    "clientContent": {
                        "turns": [
                            {"role": "user", "parts": [{"text": "请记住暗号是蓝孔雀"}]},
                            {"role": "model", "parts": [{"text": "记住了。"}]},
                        ],
                        "turnComplete": False,
                    }
                }
            )
            await ws.send_json({"realtimeInput": {"text": "我刚才让你记住的暗号是什么？"}})
            s_res = await collect_live_turn(ws)
            return (
                "蓝孔雀" in s_res["output"],
                f"out={s_res['output'][:50]}" + (", timedOut=True" if s_res["timed_out"] else ""),
            )

        async def check_live_photo_video_text(ws):
            jpg_8315 = make_digit_jpeg_bytes("8315", append_mock_tag=is_mock)
            b64_8315 = base64.b64encode(jpg_8315).decode("ascii")
            await ws.send_json({"realtimeInput": {"video": {"mimeType": "image/jpeg", "data": b64_8315}}})
            await asyncio.sleep(0.35)
            await ws.send_json({"realtimeInput": {"text": "这张图里的四位数字是多少？只回答数字。"}})
            pv_res = await collect_live_turn(ws)
            return (
                "8315" in normalize_digits(pv_res["output"]),
                f"out={pv_res['output'][:50]}" + (", timedOut=True" if pv_res["timed_out"] else ""),
            )

        async def check_live_photo_client_content(ws):
            jpg_4729 = make_digit_jpeg_bytes("4729", append_mock_tag=is_mock)
            b64_4729 = base64.b64encode(jpg_4729).decode("ascii")
            await ws.send_json(
                {
                    "clientContent": {
                        "turns": [
                            {
                                "role": "user",
                                "parts": [
                                    {"inlineData": {"mimeType": "image/jpeg", "data": b64_4729}},
                                    {"text": "这张图里的四位数字是多少？只回答数字。"},
                                ],
                            }
                        ],
                        "turnComplete": True,
                    }
                }
            )
            pc_res = await collect_live_turn(ws)
            return (
                "4729" in normalize_digits(pc_res["output"]),
                f"out={pc_res['output'][:50]}" + (", timedOut=True" if pc_res["timed_out"] else ""),
            )

        async def check_live_audio_in(ws):
            pcm_speech = make_speech_pcm16_16k(4)
            pcm_full = pcm_speech + (b"\x00" * (16000 * 2))  # + 1s silence
            for off in range(0, len(pcm_full), 3200):
                chunk = pcm_full[off : off + 3200]
                if not chunk:
                    continue
                await ws.send_json(
                    {
                        "realtimeInput": {
                            "audio": {
                                "mimeType": "audio/pcm;rate=16000",
                                "data": base64.b64encode(chunk).decode("ascii"),
                            }
                        }
                    }
                )
                await asyncio.sleep(0.1)
            await ws.send_json({"realtimeInput": {"audioStreamEnd": True}})
            a_res = await collect_live_turn(ws)
            return (
                bool(a_res["input"] and (a_res["output"] or a_res["audio_chunks"] > 0)),
                f"in={a_res['input'][:25]}, out={a_res['output'][:35]}" + (", timedOut=True" if a_res["timed_out"] else ""),
            )

        async def check_live_barge_in(ws):
            await ws.send_json({"realtimeInput": {"text": "请用大约二十秒到一分钟，详细介绍一下蒙娜丽莎。"}})
            saw_audio = False
            deadline = asyncio.get_event_loop().time() + 15.0
            while True:
                rem = deadline - asyncio.get_event_loop().time()
                if rem <= 0:
                    break
                try:
                    m = await asyncio.wait_for(ws.receive(), timeout=rem)
                except asyncio.TimeoutError:
                    break
                if m.type in (WSMsgType.CLOSE, WSMsgType.CLOSED, WSMsgType.ERROR):
                    break
                obj = decode_ws_json(m)
                if obj is None:
                    continue
                sc = obj.get("serverContent") or {}
                parts = (sc.get("modelTurn") or {}).get("parts") or []
                if any(isinstance(p, dict) and p.get("inlineData") for p in parts):
                    saw_audio = True
                    break
            got_interrupted = False
            timed_out = False
            if saw_audio:
                barge_speech = peak_normalize_pcm16(make_speech_pcm16_16k(3), target_peak=0.8)
                for off in range(0, len(barge_speech), 3200):
                    chunk = barge_speech[off : off + 3200]
                    if not chunk:
                        continue
                    await ws.send_json(
                        {
                            "realtimeInput": {
                                "audio": {
                                    "mimeType": "audio/pcm;rate=16000",
                                    "data": base64.b64encode(chunk).decode("ascii"),
                                }
                            }
                        }
                    )
                    await asyncio.sleep(0.1)
                b_res = await collect_live_turn(ws, timeout_s=8.0)
                got_interrupted = b_res["interrupted"]
                timed_out = b_res["timed_out"]
            return (
                got_interrupted,
                f"sawAudio={saw_audio}, interrupted={got_interrupted}, timedOut={timed_out}",
            )

        async def check_live_context_update(ws):
            await ws.send_json(
                {
                    "contextUpdate": {
                        "systemInstruction": {"parts": [{"text": "当前展厅：奥赛博物馆 32 室（《林荫大道》）。"}]}
                    }
                }
            )
            await ws.send_json({"realtimeInput": {"text": "我现在在哪个展厅？"}})
            cu_res = await collect_live_turn(ws)
            return (
                bool(cu_res["output"]),
                f"out={cu_res['output'][:50]}" + (", timedOut=True" if cu_res["timed_out"] else ""),
            )

        await run_live_check("live_setup", True, check_live_setup)
        await run_live_check("live_text", True, check_live_text)
        await run_live_check("live_seed_recall", True, check_live_seed_recall)
        await run_live_check("live_photo_video_text", True, check_live_photo_video_text)
        await run_live_check("live_photo_client_content", False, check_live_photo_client_content)
        await run_live_check("live_audio_in", True, check_live_audio_in)
        await run_live_check("live_barge_in", True, check_live_barge_in)
        await run_live_check("live_context_update", False, check_live_context_update)

    req_fail = sum(1 for r in results if r["required"] and not r["ok"])
    return {
        "baseUrl": base,
        "requiredPass": sum(1 for r in results if r["required"] and r["ok"]),
        "requiredFail": req_fail,
        "results": results,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--key-file", default="")
    ap.add_argument("--base-url", default=DEFAULT_BASE)
    ap.add_argument("--out", default="")
    args = ap.parse_args()

    key = ""
    if args.key_file:
        key = Path(args.key_file).read_text(encoding="utf-8").strip()
    if not key:
        key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not key:
        print("FAIL preflight Missing GEMINI_API_KEY or --key-file")
        sys.exit(2)

    report = asyncio.run(run_probe(args.base_url, key))
    print(f"SUMMARY required_pass={report['requiredPass']} required_fail={report['requiredFail']}")
    if args.out:
        Path(args.out).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    if report["requiredFail"] > 0:
        sys.exit(1)


if __name__ == "__main__":
    main()
