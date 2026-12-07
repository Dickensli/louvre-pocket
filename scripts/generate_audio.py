#!/usr/bin/env python3
"""Offline High-Naturalness Audio Pack Builder (Gemini 3.8 Flash TTS or free neural edge-tts).

Supports two 100% clean, GitHub-safe providers:
  1. --provider gemini-tts  : Calls public Gemini 3.8 Flash TTS (gemini-3.8-flash-tts) with your
                              personal GEMINI_API_KEY (~$0.81/hr in 2026, studio curator quality).
  2. --provider edge-tts    : Free open-source neural TTS (zh-CN-XiaoxiaoNeural / en-US-AriaNeural),
                              zero API key required, works out-of-the-box offline via native <audio>.

Outputs compact mono 32kbps MP3s (~180-320 KB per artwork) into museums/<id>/audio/<ark>.mp3
(or museums/<id>/audio/<ark>_en.mp3 when --lang en) and updates museums/<id>/data/masterpieces.json audioUrl/audioUrlEn.

Usage:
  # Free neural fallback (default, no API key needed):
  uv run --with edge-tts python3 scripts/generate_audio.py --museum louvre --provider edge-tts --limit 40

  # Upgrade all 40 (or 180) to public Gemini 3.8 Flash TTS with your personal AI Studio key:
  export GEMINI_API_KEY="AIza..."
  python3 scripts/generate_audio.py --museum louvre --provider gemini-tts --limit 40 --voice Leda
"""
import argparse
import asyncio
import base64
import json
import os
import struct
import subprocess
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MUSEUMS_DIR = ROOT / "museums"
GEMINI_INTERACTIONS_ENDPOINT = (
    "https://generativelanguage.googleapis.com/v1beta/interactions"
)


def pcm24k_to_wav_bytes(pcm: bytes, sample_rate: int = 24000) -> bytes:
    """Wraps raw 16-bit mono little-endian PCM from Gemini TTS into a standard WAV container."""
    channels = 1
    bits = 16
    byte_rate = sample_rate * channels * (bits // 8)
    block_align = channels * (bits // 8)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + len(pcm),
        b"WAVE",
        b"fmt ",
        16,
        1,
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits,
        b"data",
        len(pcm),
    )
    return header + pcm


def transcode_to_mono_mp3(src_path: Path, mp3_path: Path, bitrate: str = "32k"):
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-loglevel",
            "error",
            "-i",
            str(src_path),
            "-ac",
            "1",
            "-b:a",
            bitrate,
            str(mp3_path),
        ],
        check=True,
    )


async def synth_edge_tts(text: str, mp3_path: Path, voice: str, bitrate: str):
    import edge_tts

    raw_path = mp3_path.with_suffix(".raw.mp3")
    comm = edge_tts.Communicate(text, voice=voice, rate="+4%")
    await comm.save(str(raw_path))
    transcode_to_mono_mp3(raw_path, mp3_path, bitrate=bitrate)
    raw_path.unlink(missing_ok=True)


def synth_gemini_tts_sync(text: str, mp3_path: Path, model: str, voice: str, api_key: str, lang: str, bitrate: str):
    """Calls official Gemini 3.8 Flash TTS Interactions API with speech_metadata."""
    style = (
        "Warm, engaging, unhurried museum curator chatting naturally with a solo visitor wearing earbuds."
        if lang == "en"
        else "温柔自然、有呼吸感、像懂艺术史的朋友在耳边轻声聊天的博物馆讲解语气，不要播音腔。"
    )
    body = {
        "model": model,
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
            "speech_config": [{"voice": voice}],
        },
    }
    req = urllib.request.Request(
        GEMINI_INTERACTIONS_ENDPOINT,
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-goog-api-key": api_key,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        data = json.loads(resp.read().decode("utf-8"))

    audio_b64 = ""
    mime = "audio/wav"
    for step in reversed(data.get("steps") or []):
        if step.get("type") != "model_output":
            continue
        for c in step.get("content") or []:
            if c.get("type") == "audio" and c.get("data"):
                audio_b64 = c["data"]
                mime = str(c.get("mime_type") or c.get("mimeType") or "audio/wav").lower()
                break
        if audio_b64:
            break
    if not audio_b64:
        raise RuntimeError(f"Gemini 3.8 TTS returned no audio data: {str(data)[:260]}")

    raw_audio = base64.b64decode(audio_b64)
    raw_path = mp3_path.with_suffix(".raw.wav")
    if raw_audio.startswith(b"RIFF"):
        raw_path.write_bytes(raw_audio)
    elif "pcm" in mime or "l16" in mime:
        raw_path.write_bytes(pcm24k_to_wav_bytes(raw_audio, 24000))
    else:
        raw_path.write_bytes(raw_audio)
    transcode_to_mono_mp3(raw_path, mp3_path, bitrate=bitrate)
    raw_path.unlink(missing_ok=True)


async def run_batch(args):
    museum_id = args.museum
    data_path = MUSEUMS_DIR / museum_id / "data" / "masterpieces.json"
    audio_dir = MUSEUMS_DIR / museum_id / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    items = json.loads(data_path.read_text(encoding="utf-8"))
    subset = items[: args.limit]
    sem = asyncio.Semaphore(args.concurrency)
    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if args.provider == "gemini-tts" and not api_key:
        raise SystemExit("GEMINI_API_KEY environment variable is required for --provider gemini-tts")

    default_voice = (
        ("Leda" if args.lang == "zh" else "Aoede")
        if args.provider == "gemini-tts"
        else ("zh-CN-XiaoxiaoNeural" if args.lang == "zh" else "en-US-AriaNeural")
    )
    voice = args.voice or default_voice
    suffix = "" if args.lang == "zh" else "_en"
    url_field = "audioUrl" if args.lang == "zh" else "audioUrlEn"

    done = 0
    failed = []

    async def process_one(art):
        nonlocal done
        ark = art["ark"]
        out = audio_dir / f"{ark}{suffix}.mp3"
        if args.lang == "en":
            script = f"{art.get('titleEn', '')}. {art.get('hookEn', '')} {art.get('storyEn', '')} {art.get('detailsEn', '')}".strip()
        else:
            script = f"{art.get('titleZh', '')}。{art.get('hook', '')} {art.get('story', '')} {art.get('details', '')}".strip()
        if not script:
            return
        async with sem:
            if args.force or not out.exists() or out.stat().st_size < 4096:
                try:
                    if args.provider == "gemini-tts":
                        await asyncio.to_thread(
                            synth_gemini_tts_sync,
                            script,
                            out,
                            args.model,
                            voice,
                            api_key,
                            args.lang,
                            args.bitrate,
                        )
                    else:
                        await synth_edge_tts(script, out, voice, args.bitrate)
                    done += 1
                    print(f"[{done}/{len(subset)}] OK {out.name} ({out.stat().st_size // 1024} KB)")
                except Exception as exc:
                    failed.append((ark, str(exc)))
                    print(f"[ERR] {ark}: {exc}")
                    return
            else:
                done += 1
            art[url_field] = f"./museums/{museum_id}/audio/{out.name}"

    await asyncio.gather(*(process_one(a) for a in subset))

    data_path.write_text(
        json.dumps(items, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    total_kb = sum(p.stat().st_size for p in audio_dir.glob("*.mp3")) // 1024
    print(f"[{museum_id}] Finished: {done}/{len(subset)} ready, {len(failed)} failed, total audio={total_kb} KB")
    if failed:
        raise SystemExit(1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--museum", default="louvre", help="Museum pack ID under museums/ (e.g. louvre, orsay)")
    ap.add_argument("--provider", choices=["edge-tts", "gemini-tts"], default="edge-tts")
    ap.add_argument("--model", default="gemini-3.8-flash-tts")
    ap.add_argument("--lang", choices=["zh", "en"], default="zh")
    ap.add_argument("--voice", default="")
    ap.add_argument("--limit", type=int, default=40)
    ap.add_argument("--bitrate", default="32k")
    ap.add_argument("--concurrency", type=int, default=4)
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()
    asyncio.run(run_batch(args))


if __name__ == "__main__":
    main()
