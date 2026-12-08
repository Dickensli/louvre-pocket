# Museum Pocket

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)
[![PWA](https://img.shields.io/badge/PWA-Offline--First-C8A45D.svg)](#quick-start)
[![Zero Build](https://img.shields.io/badge/Build-Zero%20Bundler%20ES%20Modules-34D399.svg)](#architecture)

An open-source, offline-first solo AI & AR museum guide PWA designed for walking through major museums with earbuds.

One shared web engine powers multiple museums through drop-in **Museum Content Packs** (`museums/<id>/`). Bundled out of the box:

- **Musée du Louvre (Paris)** — 4 interactive floorplans (`-1F` to `2F`), 180 curated bilingual masterpieces, 26,912 searchable catalog items, 180 pre-generated offline audio guides, 3-hour anti-lost route, and on-device visual fingerprints.
- **Musée d'Orsay (Paris)** — 3 interactive floorplans (`5F`, `2F`, `0F`), 85 curated bilingual masterpieces, 5,159 searchable catalog items, 85 pre-generated offline audio guides, Winter 2026 40th-anniversary exhibitions (including Bartholdi Room 69 & Caillebotte Room 32), verified global loan advisories, and on-device visual fingerprints.

---

## Why Museum Pocket?

- **Works 100% offline with zero API key**: Switch the top bar to **Local (`本地`)** for on-device visual artwork matching (`<25 ms` via Canvas2D RGB/HSV/dHash fingerprints), offline catalog search, interactive floorplans, curated bilingual stories, and pre-recorded MP3 audio.
- **Seamless AI upgrade when online**: Switch to **API** to use the public [Google Gemini Developer API](https://ai.google.dev/) (`gemini-4-live`, `gemini-4-hydrogen`, `gemini-3.8-flash-tts`, `gemini-3.5-transcribe`) for hands-free live voice + 1 fps camera conversation, photo Q&A (from either photo library or live camera in both text and Live modes), Gemini voice-note transcription, and studio-quality TTS.
- **One unified conversation per artwork**: Text, Gemini voice notes (ASR), album/camera snapshots, local recognition, and Live voice turns (including interrupted turns) share one slide-up transcript overlay isolated by artwork primary key (`artwork.id`) and per museum — switching seamlessly between typed chat and Live mode while preserving context.
- **Mobile voice ergonomics**: Client-side speaker echo guard prevents self-barge-in during playback, and warm microphone reuse avoids repeated mobile browser permission prompts across Live turns and voice notes.
- **Dual-level wayfinding**: Room-level expandable walking directions plus an artwork-level **Next Highlight** button that automatically skips confirmed off-site loans.
- **Responsive layout**: Single-column walk stage on phones; persistent side-by-side synced SVG floorplan + museum switcher on foldables, tablets, and desktop (`>= 720px`).

---

## Architecture

Roughly 95% of the codebase is museum-agnostic. Every museum lives inside its own self-contained folder under `museums/<id>/`:

```text
museum-pocket/
├── index.html                    # Single PWA shell + strict CSP
├── manifest.webmanifest          # Installable PWA manifest
├── sw.js                         # Multi-museum offline Service Worker
├── src/
│   ├── app.js                    # Unified controller + runtime museum hot-swap
│   ├── version.js                # Shared app & Service Worker cache version
│   ├── museum-registry.js        # Loads museums/index.json & museum.json configs
│   ├── engine/                   # Shared engines (catalog, positioning, storage,
│   │                             #   local-vision, audio-player, camera-lens, mic,
│   │                             #   echo-gate, conversation, connectivity, transport,
│   │                             #   gemini-bidi/snap/tts/transcribe)
│   ├── ui/                       # Shared UI (map-view, walk-stage, locator-drawer,
│   │                             #   tour-view, footprint-view, settings-modal,
│   │                             #   sim-panel, e2e-panel)
│   └── styles/                   # Design tokens & responsive theme
├── museums/
│   ├── index.json                # Museum registry
│   ├── louvre/                   # museum.json + data/ + maps/ + audio/
│   └── orsay/                    # museum.json + data/ + maps/ + audio/
├── bff/
│   └── server.py                 # Optional hardened BFF proxy (keeps API keys server-side)
└── scripts/
    ├── mock_bff_server.py        # Zero-key mock Gemini + Transcribe + Live + fault server
    ├── test_museum_pocket.py     # Automated schema, JS logic, hygiene & BFF security suite
    ├── logic_tests.html          # Headless browser runner for pure-JS unit tests
    ├── logic_tests.js            # Unit tests for ConversationStore, LiveTurnTracker & EchoGate
    ├── real_api_probe.py         # Direct REST & Live WS contract probe (mock or real API)
    ├── build_visual_index.py     # Offline visual fingerprint generator (--museum <id|all>)
    ├── generate_audio.py         # Offline MP3 builder (edge-tts or Gemini 3.8 TTS)
    └── clone_voice.py            # Optional Gemini Voices API helper
```

Want to add The Met, British Museum, Prado, or Uffizi? See [CONTRIBUTING.md](./CONTRIBUTING.md) — no changes to `src/` are required.

---

## Quick Start

### 1. Run statically (Zero API Key / Offline Mode)

Serve the repo root with any static HTTP server (or enable **GitHub Pages** directly from `main`):

```bash
python3 -m http.server 8080 --bind 127.0.0.1
# Open http://127.0.0.1:8080/
# Deep-link a specific museum: http://127.0.0.1:8080/?museum=orsay
```

### 2. Enable AI features (Optional — 100% Public Gemini API)

All online AI capabilities use standard public endpoints on `generativelanguage.googleapis.com` — no proprietary or internal-only services are required:

- **Option A — Browser BYOK (quickest for personal solo trips)**:
  1. Get a personal API key from [Google AI Studio](https://aistudio.google.com/).
  2. Open **Settings (`⚙️`)** in the app and paste the key.
  3. The key stays strictly in JavaScript closure RAM (never written to `localStorage`, `sessionStorage`, cookies, or IndexedDB) and is wiped automatically on `pagehide`.
- **Option B — Self-Hosted BFF Proxy (recommended for shared / production hosting)**:
  ```bash
  pip install -r bff/requirements.txt
  export GEMINI_API_KEY="your-ai-studio-key"
  export BFF_AUTH_TOKEN="optional-strong-random-token"
  python3 bff/server.py
  # Serves the app + /api/* + /ws/live on http://127.0.0.1:8787
  ```
  Then open Settings (`⚙️`) and set Transport Mode to **BFF Proxy (`3p-bff`)**.

> **API tier notes**: `gemini-4-live`, `gemini-4-hydrogen`, and `gemini-3.8-flash-tts` with prebuilt voices (`Leda`, `Kore`, `Aoede`, `Puck`, `Charon`) work with standard Gemini API keys. Optional custom voice replication (`/v1beta/voices`) requires a Tier-3 Gemini API project and is completely optional.

---

## Testing & Self-Verification

### Automated Schema, JS Logic, Security & BFF Tests

```bash
uv run --with aiohttp python3 scripts/test_museum_pocket.py
```

Validates all bundled museum packs (`rooms.json` ↔ SVG `data-name`, zero loaned works in primary route stops, visual fingerprint coverage, Service Worker precache integrity), static zero-secret/zero-XSS checks, pure-JS unit tests (`scripts/logic_tests.html` in headless Chrome/Chromium; override binary with `CHROME_BIN=/path/to/chrome` or skip via `MUSEUM_POCKET_SKIP_JS=1`), live `bff/server.py` security guards (`/api/snap`, `/api/tts`, `/api/transcribe`), and mock REST/Live contracts (including `scripts/real_api_probe.py` against the mock server).

### Interactive Browser Simulator (`?sim=1`, Zero API Key)

```bash
python3 scripts/mock_bff_server.py
# Open http://127.0.0.1:8792/?sim=1 and click "一键跑完 10 项全馆自测"
```

Runs 10 live browser end-to-end checks including Gemini 4 Live, synthetic 1 fps camera streaming, mid-session `contextUpdate`, `goAway` session resumption, abrupt `1006` reconnect, Hydrogen Snap + TTS caching, museum Wi-Fi captive-portal guard, on-device visual recognition, and live **Louvre ↔ Orsay** hot-swapping.

### Browser End-to-End Test Panel (`?e2e=1`, Mock or Real API Key)

```bash
MOCK_PORT=8792 python3 scripts/mock_bff_server.py
# Zero-key mock run (supports &groups=text,asr,live or all):
# Open http://127.0.0.1:8792/?e2e=1&mock=1&groups=all and click "▶ 运行端到端测试"
# Real Gemini API run:
# Open http://127.0.0.1:8792/?e2e=1, paste your key in Settings or pick a key file (kept in RAM only), and click "▶ 运行端到端测试"
```

Exercises the full composer UI across typed chat & retry recovery, multi-turn & cross-artwork memory isolation, photo attachments, Gemini voice-note ASR, Live speech/video/photo turns, echo gating, warm microphone reuse, and Live ↔ text continuity.

### Direct API Contract Probe (`scripts/real_api_probe.py`)

```bash
# Against a live Gemini API key (read from file or GEMINI_API_KEY env; kept out of CLI args/logs)
uv run --with aiohttp python3 scripts/real_api_probe.py --key-file /path/to/key --out probe_report.json

# Against the local mock server
GEMINI_API_KEY=mock-key uv run --with aiohttp python3 scripts/real_api_probe.py --base-url http://127.0.0.1:8792
```

---

## Security & Privacy

- **Zero hardcoded credentials**: No API keys or tokens exist anywhere in source code or git history.
- **No unsafe DOM sinks**: Every UI element is constructed with `document.createElement` / `textContent` and sanitized SVG `DOMParser` (`zero innerHTML / eval / document.write`).
- **Hardened BFF**: Binds to `127.0.0.1` by default, enforces strict `ALLOWED_ORIGINS` CORS, rate limits all `/api/*` endpoints, sets `Content-Security-Policy` + `X-Frame-Options: DENY` + `X-Content-Type-Options: nosniff`, and restricts static serving to allowlisted web directories only (never exposes `.git`, `bff/`, or `scripts/`).
- **Local-only user data**: Visit check-ins, footprints, and per-artwork chat history stay in your browser's `localStorage` and can be exported as Markdown or wiped with one click.

---

## License & Data Attribution

- **Source code**: Licensed under the [Apache License 2.0](./LICENSE).
- **Museum datasets & public-domain media**: See [NOTICE](./NOTICE) for full attributions (Musée du Louvre Open Data / Etalab 2.0, Wikidata CC0, Wikimedia Commons PD-Art).
