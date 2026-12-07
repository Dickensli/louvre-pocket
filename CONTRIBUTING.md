# Adding a New Museum Pack to Museum Pocket

Museum Pocket is designed so adding a new museum (for example, The Met, British Museum, Uffizi, Prado, or Musée de l'Orangerie) requires **zero changes to `src/`**.

## 1. Create a Museum Pack Folder

Create `museums/<your-museum-id>/` with this layout:

```text
museums/<id>/
├── museum.json                  # Floor list, GPS anchors, transit rules, prompt persona
├── maps/
│   └── niveau0.svg              # Interactive SVG floorplans with `data-name="<roomKey>"`
├── data/
│   ├── rooms.json               # Room definitions keyed by `<roomKey>` (dict or array)
│   ├── masterpieces.json        # Bilingual highlights, hotspots, Q&A, optional loan status
│   ├── tour_route.json          # Timed walking route + optional seasonal highlights
│   ├── catalog_index.json       # Full searchable catalog (array of 8-tuples or objects)
│   ├── visual_fingerprints.json # Generated automatically by build_visual_index.py
│   └── manifest.json            # Pack metadata
└── audio/                       # Optional pre-generated offline MP3s
```

Use `museums/louvre/museum.json` or `museums/orsay/museum.json` as a template.

## 2. Register the Pack

Add an entry to `museums/index.json`:

```json
{
  "id": "met",
  "badge": "🏺",
  "nameZh": "大都会艺术博物馆",
  "nameEn": "The Metropolitan Museum of Art",
  "city": "New York",
  "subtitleZh": "2层平面图 · 100精讲",
  "subtitleEn": "2 Floors · 100 Highlights",
  "configPath": "./museums/met/museum.json"
}
```

And add the new pack's static JSON/SVG paths to `PRECACHE_ASSETS` in `sw.js` if you want them pre-cached on install.

## 3. Generate Offline Visual Fingerprints & Optional Audio

```bash
# Build compact on-device visual recognition fingerprints (~50 KB)
uv run --with pillow python3 scripts/build_visual_index.py --museum <id>

# Optional: generate free offline neural audio guides (no API key needed)
uv run --with edge-tts python3 scripts/generate_audio.py --museum <id> --provider edge-tts --limit 30
```

## 4. Validate Before Opening a PR

```bash
# Schema, SW precache, static security audit, JS logic unit tests (set CHROME_BIN or MUSEUM_POCKET_SKIP_JS=1 if needed), BFF & mock checks
uv run --with aiohttp python3 scripts/test_museum_pocket.py

# Zero-key mock browser E2E (?sim=1 and ?e2e=1&mock=1)
MOCK_PORT=8792 python3 scripts/mock_bff_server.py
# Open http://127.0.0.1:8792/?e2e=1&mock=1&groups=all (or ?sim=1)

# Optional direct REST + Live WebSocket probe (mock or real API key via --key-file / GEMINI_API_KEY)
GEMINI_API_KEY=mock-key uv run --with aiohttp python3 scripts/real_api_probe.py --base-url http://127.0.0.1:8792
```

### Licensing Requirements for Contributions

- All code contributions are licensed under **Apache-2.0**.
- Only use **Public Domain (PD-Art / CC0)** or **openly licensed** artwork metadata and floorplans, and add proper attribution to `NOTICE`.
- Never commit API keys, personal itineraries, or copyrighted museum photography.
