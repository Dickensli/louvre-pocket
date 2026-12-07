# Louvre Pocket (v3) — Offline-First Solo AI/AR Museum Guide PWA

A zero-build, museum-darkroom Progressive Web App built for a solo earbud-wearing visit to the **Musée du Louvre**. Designed around a consolidated **single-stage Walk Mode** with **on-device offline visual artwork recognition**, a **top-level `本地 / API` mode switch**, a **slide-up unified conversation overlay** sharing one per-artwork history across Text/ASR, Photo Q&A, and **hands-free Gemini 4 Live**, and **dual-level (room + artwork) guided route cues**.

## What's New in v3

- **Consolidated Zero-Duplication UI (5-Item Topbar + Dual-Level Route Cues)**
  - Only 5 controls in the topbar: **Room Pill** (unified Locator Drawer: official 4-floor interactive SVG map, 3-digit `Salle` keypad, 26,813-artwork search, gentle GPS), **Top-Level `本地 / API` Toggle**, **Language (`中 / EN / 双语`)**, **Route & Footprint Drawer**, and **Settings**.
  - Inside each room: expandable **Room-Level Next Route Highlight** hint (`路线 X/15 · 下一站... 怎么走 ▾`) with walking directions and 1-tap jump.
  - On each artwork card: 3 clean actions (`🎧 听讲解`, `打卡`, **`下一幅必看 →`**) advancing smoothly along the curated highlight track.
- **On-Device Offline Visual Artwork Recognition + One-Tap `本地 / API` Mode Switch**
  - All **180 curated masterpieces** are pre-indexed into a compact 95 KB fingerprint pack (`data/visual_fingerprints.json`) for `<25ms` zero-network Canvas2D matching on any phone (`src/engine/local-vision.js`), jumping directly into the matched painting's main view with zero internet.
  - Flip the topbar **`本地 ↔ API`** toggle anytime to switch BOTH photo recognition and Q&A/search between on-device offline mode and Gemini 4 cloud API mode.
- **Persistent Bottom Composer + Slide-Up Unified Conversation Overlay**
  - Fixed bottom bar that never shifts layout: `[📷 Camera] [🖼️ Photo] [ Input + 🎤 ASR + ➤ Send ] [🎙️ Live]`.
  - Tap **`🎙️ Live`** once for **hands-free continuous Gemini 4 Live** voice conversation (no press-and-hold required) while keeping `📷` / `🖼️` active to feed live 1fps frames or snapshots to the model.
  - Swipe up (or tap the drag handle) to open the **Slide-Up Conversation Overlay**, sharing one scrolling transcript across typing, ASR, photo Q&A, local vision matches, and Live voice — persisted strictly per **`artwork.id` primary key** in `localStorage` so every painting keeps its own isolated thread.
- **Full Bilingual (中 / EN / 双语) & Natural Studio Audio**
  - All **180 curated masterpieces** feature full Chinese & English `30s Hook`, `90s Story`, `30s Visual Hunt`, interactive hotspot notes, and instant offline Q&A chips.
  - **3-Tier Natural Audio Cascade**: bundled offline neural MP3s (`assets/audio/*.mp3`), live `gemini-3.8-flash-tts` (with `speech_metadata` + optional Voice Replication via `POST /v1beta/voices` cached into browser Cache Storage), and sentence-chunked Web Speech fallback.
  - Upgrade offline MP3s to `gemini-3.8-flash-tts` anytime using your own API key:
    ```bash
    export GEMINI_API_KEY="your-personal-ai-studio-key"
    python3 scripts/generate_audio.py --provider gemini-tts --limit 40 --force
    ```
- **Gentle GPS Wing Suggestion + 2026 Official Mapping**
  - Optional gentle GPS monitoring suggests the nearest Louvre wing (`Denon` / `Sully` / `Richelieu`) in a dismissible top banner when outdoor/courtyard accuracy is `<= 35m`, without ever forcibly hijacking your current room.
  - All 4 official Louvre floorplan SVGs (`niveau-1.svg` through `niveau2.svg`) bound strictly via `data-name` (391 rooms) with `#masque`/`#ailes` pointer pass-through so every room tap opens that room's artworks cleanly.

## Quick Start (Zero Build Step)

### Option A: Deploy to GitHub Pages (Recommended for Mobile Offline Install)
1. Push this repository to GitHub and enable **Settings → Pages → Deploy from branch (`main` / root)**.
2. Open `https://<user>.github.io/<repo>/` in **Chrome (Android / Pixel Fold)** or **Safari (iPhone)** on hotel Wi-Fi and install to Home Screen.
3. Open **Settings → 核验离线包**, **锁定 40 条核心 MP3**, and **缓存 180 张缩略图** before entering the museum.
4. For personal phone use at the Louvre, paste your personal AI Studio Gemini API Key in Settings (held strictly in RAM memory, never persisted).

### Option B: Run Locally with Optional 3P BFF Proxy (Server-Side API Key)
```bash
pip install -r bff/requirements.txt
export GEMINI_API_KEY="your-gemini-api-key"
python3 bff/server.py
# Open http://127.0.0.1:8787 and choose "BFF 代理模式" in Settings
```

### Option C: Zero-Key End-to-End v3 UI Self-Test & Fault-Injection Simulator
Test Gemini 4 Live (`thinkingLevel=LOW`), hands-free slide-up unified chat overlay, per-artwork primary-key history isolation, on-device offline visual recognition, mid-session `contextUpdate` SI hot-swap, `goAway` rotation, `1006` reconnect, Gemini 4 Hydrogen typing+photo, live Gemini 3.8 TTS + Cache Storage, and captive-portal protection with **zero API key** and **zero pip installs**:
```bash
python3 scripts/mock_bff_server.py
# Open http://127.0.0.1:8790/?sim=1 and click "▶ 一键跑完 9 项 v3 自测"
```

## Security & Privacy Notes

- **Zero Persistent Secrets**: In `3p-direct` mode, API keys live strictly in JavaScript closure RAM and are cleared on `pagehide` or **清空内存密钥** — never stored in `localStorage`, `sessionStorage`, or cookies.
- **Strict CSP & XSS Hygiene**: Zero `unsafe-inline` scripts/styles, zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`eval`/`alert`, and sanitized inline SVG mounting via `DOMParser`.

## Data Attribution & Licenses

- **Code**: MIT License (`LICENSE`).
- **Louvre Room & Artwork Metadata & Floorplan SVGs**: Musée du Louvre (`collections.louvre.fr`), **Licence Ouverte / Etalab 2.0**.
- **Artwork Thumbnails**: Public Domain (`PD-Art` / `CC0`) via Wikimedia Commons & Wikidata (`P9394`).
