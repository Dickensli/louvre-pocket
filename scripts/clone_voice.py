#!/usr/bin/env python3
"""Clone your own voice on Gemini 3.8 Flash TTS via POST /v1beta/voices.

Zero pip dependencies (Python stdlib + ffmpeg).
Accepts any phone/Mac voice memo format (.m4a, .mp3, .wav, .webm) and automatically
resamples to 24kHz mono 16-bit PCM WAV before calling the Gemini Voices API.

Requirements:
  - Personal Google AI Studio API Key with Voice Replication eligibility (Tier 3)
  - source_audio : 10–30s clean natural recording of your voice
  - consent_audio: recording of you reciting the mandatory consent phrase verbatim:
      ZH: 我是此声音的拥有者并授权谷歌使用此声音创建语音合成模型
      EN: I am the owner of this voice and I consent to Google using this voice to create a synthetic voice model.

Usage:
  export GEMINI_API_KEY="AIza..."
  python3 scripts/clone_voice.py --source my_sample.m4a --consent my_consent.m4a
"""
import argparse
import base64
import json
import os
import subprocess
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

VOICES_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/voices"


def to_24k_mono_wav_b64(src: Path) -> str:
    if not src.is_file():
        raise SystemExit(f"Audio file not found: {src}")
    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
        wav_path = Path(tmp.name)
    try:
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-loglevel",
                "error",
                "-i",
                str(src),
                "-ar",
                "24000",
                "-ac",
                "1",
                "-sample_fmt",
                "s16",
                str(wav_path),
            ],
            check=True,
        )
        return base64.b64encode(wav_path.read_bytes()).decode("ascii")
    finally:
        wav_path.unlink(missing_ok=True)


def main():
    ap = argparse.ArgumentParser(description="Create a Gemini 3.8 TTS replicated voice ID (voice_...)")
    ap.add_argument("--source", required=True, help="10-30s natural voice recording (.m4a/.mp3/.wav)")
    ap.add_argument("--consent", required=True, help="Consent statement recording (.m4a/.mp3/.wav)")
    ap.add_argument("--name", default="My Museum Pocket Voice", help="Display name in your AI Studio project")
    ap.add_argument("--model", default="gemini-3.8-flash-tts", help="Target TTS model")
    ap.add_argument("--stateless", action="store_true", help="Use store=False (returns 7-day voicekey_...)")
    args = ap.parse_args()

    api_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not api_key:
        raise SystemExit("Please set GEMINI_API_KEY (personal AI Studio Paid Tier 1+ key).")

    print("Converting source & consent recordings to 24kHz mono WAV...")
    source_b64 = to_24k_mono_wav_b64(Path(args.source))
    consent_b64 = to_24k_mono_wav_b64(Path(args.consent))

    payload = {
        "store": not args.stateless,
        "voice": {
            "model": args.model,
            "type": "replicated",
            "display_name": args.name,
            "replicated": {
                "source_audio": {"mime_type": "audio/wav", "data": source_b64},
                "consent_audio": {"mime_type": "audio/wav", "data": consent_b64},
            },
        },
    }

    req = urllib.request.Request(
        VOICES_ENDPOINT,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-goog-api-key": api_key,
        },
        method="POST",
    )
    print("Uploading to Gemini Voices API (POST /v1beta/voices)...")
    try:
        with urllib.request.urlopen(req, timeout=90) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        detail = err.read().decode("utf-8", errors="ignore")
        raise SystemExit(f"Voices API error ({err.code}): {detail}")

    vid = data.get("id") or data.get("key") or ""
    print("\nSUCCESS! Your Gemini 3.8 TTS replicated voice is ready:")
    print(f"  Voice ID   : {vid}")
    if data.get("expire_time"):
        print(f"  Expires    : {data['expire_time']}")
    print("\nNext steps:")
    print(f"  1) Paste '{vid}' into Settings -> 自定义复刻音色 ID in the PWA.")
    print("  2) Regenerate all 40 core offline MP3s in YOUR voice (~$1.10 total):")
    print(f"     python3 scripts/generate_audio.py --museum louvre --provider gemini-tts --voice {vid} --limit 40 --force")


if __name__ == "__main__":
    main()
