/**
 * Louvre Pocket PWA (v3) — Unified Single-Stage Application Controller
 *
 * Orchestrates:
 * - Consolidated 5-item Topbar: Room Pill | Top-level Local/API switch | Lang | Route+Footprint | Settings
 * - Persistent unfolded Pixel Fold dual-pane official SVG map (>= 720px)
 * - Slide-Up Unified Conversation Overlay shared seamlessly by Text/ASR, Photo, Local Vision, and Hands-Free Live
 * - Strict per-artwork primary-key history persistence (`journal.artworkChats[artwork.id]`)
 * - Room-level next-stop wayfinding + Artwork-level "Next Highlight" tour progression
 * - On-device offline visual artwork recognition (`local-vision.js`) + Gemini 4 API fallback
 */

import { OfflineAudioPlayer } from "./engine/audio-player.js";
import { CameraLensEngine } from "./engine/camera-lens.js";
import { LouvreCatalog } from "./engine/catalog.js";
import { ConnectivityEngine } from "./engine/connectivity.js";
import { GeminiBidiEngine } from "./engine/gemini-bidi.js";
import { askSnapQuestion } from "./engine/gemini-snap.js";
import { identifyArtworkLocally } from "./engine/local-vision.js";
import { PositioningEngine } from "./engine/positioning.js";
import {
  getApiKeyInMemory,
  hasApiKeyInMemory,
  loadJournal,
  loadPrefs,
  saveJournal,
  savePrefs,
} from "./engine/storage.js";
import { clear, el, showToast } from "./ui/dom.js";
import { FootprintView } from "./ui/footprint-view.js";
import { openLocatorDrawer } from "./ui/locator-drawer.js";
import { LouvreMapWidget } from "./ui/map-view.js";
import { openSettingsModal } from "./ui/settings-modal.js";
import { TourView } from "./ui/tour-view.js";
import { WalkStageView } from "./ui/walk-stage.js";

const LANG_ORDER = ["zh", "en", "bi"];
const LANG_LABEL = { zh: "中", en: "EN", bi: "双语" };

class LouvreApp {
  constructor() {
    this.prefs = loadPrefs();
    this.journal = loadJournal();
    this.currentArtwork = null;
    this.lastUserQuestion = "";
    this.userTurnLogged = false;
    this.gpsSuggestionDismissedWing = "";

    this.catalog = new LouvreCatalog();
    this.audioPlayer = new OfflineAudioPlayer(() => this.prefs);
    this.camera = new CameraLensEngine();
    this.connectivity = new ConnectivityEngine(
      () => this.prefs,
      () => hasApiKeyInMemory(),
      () => getApiKeyInMemory()
    );
    this.live = new GeminiBidiEngine(() => this.prefs, this.connectivity);
  }

  getPrefs() {
    return this.prefs;
  }

  updatePrefs(partial) {
    const prevGps = Boolean(this.prefs.gpsAutoSuggest);
    const prevLang = this.prefs.langMode;
    const prevExec = this.prefs.execMode;
    this.prefs = savePrefs(partial);
    // Keep offlineLock synchronized when toggling top-level Local/API switch
    if (partial.execMode === "local" && !this.prefs.offlineLock) {
      this.prefs = savePrefs({ offlineLock: true });
    } else if (partial.execMode === "api" && this.prefs.offlineLock && partial.offlineLock === undefined) {
      this.prefs = savePrefs({ offlineLock: false });
    } else if (partial.offlineLock === true && this.prefs.execMode !== "local") {
      this.prefs = savePrefs({ execMode: "local" });
    } else if (partial.offlineLock === false && this.prefs.execMode === "local" && partial.execMode === undefined) {
      this.prefs = savePrefs({ execMode: "api" });
    }

    this.camera.setNoPhotoLock(Boolean(this.prefs.noPhotoLock));
    this.#updateTopbarPills();

    if (this.positioning) {
      if (this.prefs.gpsAutoSuggest && !prevGps) {
        this.positioning.startGentleGpsWatch();
      } else if (!this.prefs.gpsAutoSuggest && prevGps) {
        this.positioning.stopGentleGpsWatch();
      }
      if (this.prefs.execMode !== prevExec) {
        if (this.prefs.execMode === "local" && this.live.isConnected()) {
          this.walkStage?.exitLiveMode();
        }
        this.connectivity.probeNow({ manual: true });
        if (this.walkStage) {
          this.walkStage.renderChatSheet();
          this.walkStage.renderDock();
        }
      }
      if (this.prefs.langMode !== prevLang) {
        const room = this.positioning.getRoom();
        const peers = room ? this.catalog.getMasterpiecesInRoom(room.room) : [];
        this.live.setContext(room, this.currentArtwork, peers);
        if (this.walkStage) this.walkStage.render();
      }
    }
    return this.prefs;
  }

  async init() {
    this.#registerServiceWorker();

    try {
      await this.catalog.init();
    } catch (_err) {
      showToast("数据初始化失败，请确认通过 HTTP 服务器打开页面", 5000);
      return;
    }

    this.positioning = new PositioningEngine(
      this.catalog,
      this.prefs.lastRoomKey || this.prefs.lastRoom || "703"
    );
    this.camera.setNoPhotoLock(Boolean(this.prefs.noPhotoLock));

    // Unified Single Walk Stage + Slide-Up Chat Overlay + Persistent Bottom Composer Dock
    this.walkStage = new WalkStageView(
      document.getElementById("walk-stage"),
      document.getElementById("chat-sheet"),
      document.getElementById("composer-dock"),
      this
    );

    // Persistent synced SVG floorplan on unfolded Pixel Fold / tablets (>= 720px)
    const foldHost = document.getElementById("fold-map-host");
    this.foldMap = new LouvreMapWidget(foldHost, this, { compact: true });
    const foldLevelTabs = document.getElementById("fold-level-tabs");
    if (foldLevelTabs && this.foldMap.getCompactLevelTabs()) {
      foldLevelTabs.replaceChildren(this.foldMap.getCompactLevelTabs());
    }

    this.#bindEvents();
    this.#bindChromeUi();
    this.#updateTopbarPills();

    // Initial render
    const startRoom = this.positioning.getRoom();
    this.#updateTopbarForRoom(startRoom);
    this.walkStage.render();
    this.foldMap.syncToRoom(startRoom).then(() => {
      if (window.innerWidth >= 720) {
        window.requestAnimationFrame(() => this.foldMap.focusCurrentRoom());
      }
    });

    let resizeTimer = null;
    window.addEventListener("resize", () => {
      if (window.innerWidth < 720) return;
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        this.foldMap.focusCurrentRoom();
      }, 200);
    });

    if (this.prefs.gpsAutoSuggest) {
      this.positioning.startGentleGpsWatch();
    }
    this.connectivity.start();

    // Activate self-test simulator drawer ONLY when explicitly opened with ?sim=1
    const params = new URLSearchParams(window.location.search);
    if (params.get("sim") === "1") {
      const { SelfTestSimulator } = await import("./ui/sim-panel.js");
      this.simulator = new SelfTestSimulator(this);
      this.simulator.mount();
    }
  }

  #registerServiceWorker() {
    if ("serviceWorker" in navigator) {
      let reloading = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (reloading) return;
        reloading = true;
        window.location.reload();
      });
      window.addEventListener("load", () => {
        navigator.serviceWorker
          .register("./sw.js", { updateViaCache: "none" })
          .then((reg) => reg.update().catch(() => {}))
          .catch(() => {});
      });
    }
  }

  #updateTopbarPills() {
    const langBtn = document.getElementById("btn-lang-pill");
    if (langBtn) {
      langBtn.textContent = LANG_LABEL[this.prefs.langMode] || "中";
    }
    const modeBtn = document.getElementById("btn-mode-pill");
    const modeLbl = document.getElementById("topbar-mode-label");
    if (modeBtn && modeLbl) {
      const isLocal = this.prefs.execMode === "local" || this.prefs.offlineLock;
      modeBtn.dataset.exec = isLocal ? "local" : "api";
      modeLbl.textContent = isLocal ? "本地" : "API";
    }
  }

  #bindChromeUi() {
    document.getElementById("btn-room-pill").addEventListener("click", () => {
      this.openLocator(window.innerWidth >= 720 ? "keypad" : "map");
    });

    // Top-level 1-tap toggle: Local (on-device vision + offline search) <-> API (Gemini 4 vision + chat + live)
    document.getElementById("btn-mode-pill").addEventListener("click", () => {
      const next = this.prefs.execMode === "local" ? "api" : "local";
      this.updatePrefs({ execMode: next, offlineLock: next === "local" });
      showToast(
        next === "local"
          ? "⚡ 已切到【本地模式】：识图与搜索均在手机离线运行"
          : "☁️ 已切到【API 模式】：识图、搜索与对话调用 Gemini 4",
        2400
      );
    });

    document.getElementById("btn-lang-pill").addEventListener("click", () => {
      const idx = LANG_ORDER.indexOf(this.prefs.langMode || "zh");
      const next = LANG_ORDER[(idx + 1) % LANG_ORDER.length];
      this.updatePrefs({ langMode: next });
      const msgMap = {
        zh: "已切至中文讲解",
        en: "Switched to English mode",
        bi: "已切至中英双语对照模式",
      };
      showToast(msgMap[next], 2000);
    });

    document.getElementById("btn-route-drawer").addEventListener("click", () => {
      this.openRouteDrawer("tour");
    });

    document.getElementById("btn-settings").addEventListener("click", () => {
      openSettingsModal(document.getElementById("modal-root"), this);
    });

    // Earbud Mini-Audio Dock controls
    document.getElementById("dock-play-btn").addEventListener("click", () => {
      this.audioPlayer.togglePlayPause();
    });
    document.getElementById("dock-speed-btn").addEventListener("click", () => {
      const rate = this.audioPlayer.cycleSpeed();
      this.updatePrefs({ speechRate: rate });
    });
    document.getElementById("dock-stop-btn").addEventListener("click", () => {
      this.audioPlayer.stop();
    });

    window.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") {
        const modalRoot = document.getElementById("modal-root");
        if (modalRoot && !modalRoot.classList.contains("hidden")) {
          this.closeModal();
        } else if (this.walkStage?.chatOpen) {
          this.walkStage.closeChatSheet();
        }
      }
    });
  }

  #bindEvents() {
    this.positioning.addEventListener("roomchange", (ev) => {
      const { room, transitHint } = ev.detail;
      this.updatePrefs({ lastRoom: room.room, lastRoomKey: room.id });
      this.#recordVisitedRoom(room.room);
      this.#updateTopbarForRoom(room);
      this.#hideGpsBannerIfMatched(room.wing);

      const roomArts = this.catalog.getMasterpiecesInRoom(room.room);
      this.currentArtwork = roomArts[0] || null;
      this.walkStage.onRoomChanged();
      this.foldMap.syncToRoom(room).then(() => {
        if (window.innerWidth >= 720) {
          window.requestAnimationFrame(() => this.foldMap.focusCurrentRoom());
        }
      });
      this.live.setContext(room, this.currentArtwork, roomArts);
      if (transitHint) showToast(transitHint, 3800);
    });

    this.positioning.addEventListener("gps_suggestion", (ev) => {
      this.#renderGpsSuggestionBanner(ev.detail);
    });

    this.connectivity.addEventListener("change", (ev) => {
      const { mode, changed, message } = ev.detail;
      const pill = document.getElementById("btn-mode-pill");
      if (pill) pill.dataset.mode = mode;
      if (changed && message && this.prefs.execMode === "api") {
        showToast(message, 2400);
      }
    });

    this.audioPlayer.addEventListener("change", (ev) => {
      const d = ev.detail;
      const dock = document.getElementById("audio-dock");
      const active = d.playing || d.paused || d.loading;
      dock.classList.toggle("hidden", !active);
      document.getElementById("dock-play-btn").textContent = d.loading
        ? "…"
        : d.playing
        ? "❚❚"
        : "▶";
      document.getElementById("dock-title").textContent = d.title || "讲解播放中";
      document.getElementById("dock-sub").textContent = d.subtitle || "";
      document.getElementById("dock-speed-btn").textContent = `${d.rate.toFixed(1)}×`;
    });

    this.audioPlayer.addEventListener("notice", (ev) => {
      showToast(ev.detail.message, 3400);
    });

    this.camera.addEventListener("error", (ev) => {
      showToast(ev.detail.message, 3600);
    });

    this.live.addEventListener("state", (ev) => {
      if (this.walkStage.liveActive) {
        this.walkStage.setLiveSubtitle(ev.detail.message || this.walkStage.liveSubtitle);
      }
    });

    this.live.addEventListener("context_updated", (ev) => {
      const target = ev.detail.artwork || `Salle ${ev.detail.room}`;
      showToast(`Live 上下文已同步至 ${target}`, 1800);
    });

    this.live.addEventListener("mic", (ev) => {
      this.walkStage.setMicActive(ev.detail.active);
    });

    this.live.addEventListener("thinking_status", (ev) => {
      this.walkStage.setThinkingActive(ev.detail.status === "IN_PROGRESS");
    });

    this.live.addEventListener("user_text", (ev) => {
      const txt = ev.detail.text || "";
      this.lastUserQuestion = txt;
      this.userTurnLogged = false;
      this.walkStage.setLiveUserText(txt);
    });

    this.live.addEventListener("user_transcript", (ev) => {
      const txt = ev.detail.text || "";
      this.lastUserQuestion = txt;
      this.userTurnLogged = false;
      this.walkStage.setLiveUserText(txt);
    });

    this.live.addEventListener("model_audio", () => {
      if (this.audioPlayer.playing || this.audioPlayer.paused) {
        this.audioPlayer.stop();
      }
    });

    this.live.addEventListener("model_transcript", (ev) => {
      if (this.audioPlayer.playing || this.audioPlayer.paused) {
        this.audioPlayer.stop();
      }
      this.walkStage.setLiveSubtitle(ev.detail.full);
    });

    this.live.addEventListener("turn_done", (ev) => {
      const text = (ev.detail.text || "").trim();
      if (!text) return;
      const art = this.walkStage.getActiveArtwork() || this.currentArtwork;
      const chatKey = this.walkStage.getActiveChatKey();
      const question =
        (this.lastUserQuestion || this.walkStage.liveUserText || "").trim() || "🎙️ 实时语音提问";

      if (!this.userTurnLogged) {
        this.appendArtworkChat(chatKey, {
          role: "user",
          text: question,
          hasImage: this.camera.active,
          source: "live",
        });
        this.userTurnLogged = true;
      }
      this.appendArtworkChat(chatKey, {
        role: "model",
        text,
        source: "live",
      });
      this.#logQa(question, text, art);

      if (!ev.detail.inProgress) {
        this.lastUserQuestion = "";
        this.userTurnLogged = false;
        this.walkStage.liveUserText = "";
        this.walkStage.liveSubtitle = "";
      }
      this.walkStage.renderChatSheet();
    });

    this.live.addEventListener("error", (ev) => {
      showToast(ev.detail.message, 3600);
    });
  }

  /* ---------- Route-Level & Artwork-Level Guided Tour Helpers ---------- */

  getNextRouteStopForRoom(room) {
    const stops = this.catalog.tourRoute?.stops || [];
    if (!stops.length || !room) return null;
    const completed = new Set(this.journal.completedStops || []);
    const idx = stops.findIndex((s) => String(s.room) === String(room.room));
    if (idx >= 0) {
      const currentStop = stops[idx];
      const nextStop = stops[idx + 1] || null;
      return { currentStop, nextStop, totalStops: stops.length };
    }
    const nextUnvisited = stops.find((s) => !completed.has(s.step)) || stops[0];
    return { currentStop: null, nextStop: nextUnvisited, totalStops: stops.length };
  }

  getNextHighlightArtwork(currentArt) {
    if (!currentArt) return null;
    const stops = this.catalog.tourRoute?.stops || [];
    const orderedHighlights = [];
    for (const stop of stops) {
      for (const id of stop.artworkIds || []) {
        const a = this.catalog.getMasterpieceById(id);
        if (a) orderedHighlights.push({ artwork: a, stop });
      }
    }

    // 1) If current artwork is on the 3h highlight track, advance to the very next highlight
    const curIdx = orderedHighlights.findIndex((x) => x.artwork.id === currentArt.id);
    if (curIdx >= 0 && curIdx + 1 < orderedHighlights.length) {
      const nxt = orderedHighlights[curIdx + 1];
      return {
        artwork: nxt.artwork,
        sameRoom: String(nxt.artwork.room) === String(currentArt.room),
        walkingCue: nxt.stop.walkingCue || "",
      };
    }

    // 2) Otherwise advance to the next masterpiece in the same room, or next unvisited route stop's first artwork
    const roomArts = this.catalog.getMasterpiecesInRoom(currentArt.room);
    const rIdx = roomArts.findIndex((a) => a.id === currentArt.id);
    if (rIdx >= 0 && rIdx + 1 < roomArts.length) {
      return { artwork: roomArts[rIdx + 1], sameRoom: true, walkingCue: "" };
    }
    const routeInfo = this.getNextRouteStopForRoom(this.positioning.getRoom());
    if (routeInfo?.nextStop) {
      const firstId = (routeInfo.nextStop.artworkIds || [])[0];
      const firstArt = firstId
        ? this.catalog.getMasterpieceById(firstId)
        : this.catalog.getMasterpiecesInRoom(routeInfo.nextStop.room)[0];
      if (firstArt && firstArt.id !== currentArt.id) {
        return {
          artwork: firstArt,
          sameRoom: false,
          walkingCue: routeInfo.nextStop.walkingCue || "",
        };
      }
    }
    return null;
  }

  /* ---------- Overlay Drawers & Modals (Consolidated: Locator + Route/Footprint + Settings) ---------- */

  closeModal() {
    const modalRoot = document.getElementById("modal-root");
    if (!modalRoot) return;
    modalRoot.classList.add("hidden");
    clear(modalRoot);
  }

  openLocator(initialMode = "map") {
    openLocatorDrawer(document.getElementById("modal-root"), this, initialMode);
  }

  openRouteDrawer(initialTab = "tour") {
    let tab = initialTab;
    const modalRoot = document.getElementById("modal-root");

    const renderDrawer = () => {
      clear(modalRoot);
      modalRoot.classList.remove("hidden");

      const sheet = el("div", { class: "modal-sheet" });
      sheet.addEventListener("click", (ev) => ev.stopPropagation());

      const header = el("div", { class: "modal-header" }, [
        el("h2", { class: "modal-title", text: tab === "tour" ? "3 小时精选路线" : "我的足迹与问答笔记" }),
        el(
          "button",
          { class: "pill-btn pill-btn-sm", type: "button", onClick: () => this.closeModal() },
          ["关闭"]
        ),
      ]);

      const tabsBar = el("div", { class: "tier-tabs", style: { margin: "10px 16px 0 16px" } }, [
        el(
          "button",
          {
            class: `tier-tab ${tab === "tour" ? "active" : ""}`,
            type: "button",
            onClick: () => {
              tab = "tour";
              renderDrawer();
            },
          },
          ["🧭 3h 精选路线"]
        ),
        el(
          "button",
          {
            class: `tier-tab ${tab === "footprint" ? "active" : ""}`,
            type: "button",
            onClick: () => {
              tab = "footprint";
              renderDrawer();
            },
          },
          ["📝 我的足迹与游记"]
        ),
      ]);

      const body = el("div", { class: "modal-body" });
      sheet.appendChild(header);
      sheet.appendChild(tabsBar);
      sheet.appendChild(body);
      modalRoot.appendChild(sheet);
      modalRoot.onclick = () => this.closeModal();

      if (tab === "tour") {
        const tv = new TourView(body, this);
        tv.onEnter();
      } else {
        const fv = new FootprintView(body, this);
        fv.render();
      }
    };

    renderDrawer();
  }

  async focusRoomOnMap() {
    const room = this.positioning.getRoom();
    if (window.innerWidth >= 720) {
      this.closeModal();
      await this.foldMap.syncToRoom(room);
      window.requestAnimationFrame(() => this.foldMap.focusCurrentRoom());
    } else {
      this.openLocator("map");
    }
  }

  /* ---------- Room, Artwork & Audio Navigation ---------- */

  goToRoom(roomNum, source = "manual") {
    const res = this.positioning.setRoomByNumber(roomNum, source);
    if (!res) {
      showToast(`未找到展厅 Salle ${roomNum}`);
      return;
    }
  }

  goToRoomKey(roomKey, source = "map") {
    const res = this.positioning.setRoomByKey(roomKey, source);
    if (!res) {
      showToast("未找到对应展厅");
      return;
    }
  }

  openCatalogItem(item) {
    if (!item) return;
    this.closeModal();
    const hasKey = item.roomKey && this.catalog.getRoomByKey(item.roomKey);
    const cur = this.positioning.getRoom();
    if (hasKey && cur?.id !== String(item.roomKey)) {
      this.positioning.setRoomByKey(item.roomKey, "search");
    } else if (!hasKey && cur?.room !== String(item.room)) {
      this.positioning.setRoomByNumber(item.room, "search");
    }
    this.walkStage.focusCatalogEntry(item.ark);
  }

  openArtwork(art, { autoplay = false } = {}) {
    if (!art) return;
    this.closeModal();
    const cur = this.positioning.getRoom();
    if (art.roomKey && this.catalog.getRoomByKey(art.roomKey)) {
      if (cur?.id !== String(art.roomKey)) {
        this.positioning.setRoomByKey(art.roomKey, "artwork");
      }
    } else if (cur?.room !== art.room) {
      this.positioning.setRoomByNumber(art.room, "artwork");
    }
    this.currentArtwork = art;
    this.walkStage.selectArtwork(art.id);
    const room = this.positioning.getRoom();
    const peers = room ? this.catalog.getMasterpiecesInRoom(room.room) : [];
    this.live.setContext(room, art, peers);
    if (autoplay) {
      const lang = this.prefs.langMode === "en" ? "en" : "zh";
      this.playArtwork(art, "hook", lang);
    }
  }

  onArtworkFocus(art) {
    this.currentArtwork = art;
    const room = this.positioning.getRoom();
    const peers = room ? this.catalog.getMasterpiecesInRoom(room.room) : [];
    this.live.setContext(room, art, peers);
  }

  playArtwork(art, tier = "full", lang = null) {
    this.live.flushPlayback();
    const useLang = lang || (this.prefs.langMode === "en" ? "en" : "zh");
    this.audioPlayer.playArtwork(art, tier, useLang);
  }

  /* ---------- Per-Artwork Primary-Key History + Local/API Unified Q&A & Visual Match ---------- */

  getArtworkChat(artId) {
    if (!artId) return [];
    const map = this.journal.artworkChats || {};
    return Array.isArray(map[artId]) ? map[artId] : [];
  }

  appendArtworkChat(artId, entry) {
    if (!artId || !entry || !entry.text) return;
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    if (!this.journal.artworkChats || typeof this.journal.artworkChats !== "object") {
      this.journal.artworkChats = {};
    }
    const list = Array.isArray(this.journal.artworkChats[artId])
      ? this.journal.artworkChats[artId]
      : [];
    list.push({
      role: entry.role === "user" ? "user" : "model",
      text: String(entry.text),
      hasImage: Boolean(entry.hasImage),
      source: entry.source || "api",
      matchedArtworkId: entry.matchedArtworkId || "",
      visualMatches: Array.isArray(entry.visualMatches) ? entry.visualMatches : undefined,
      retryPhotoB64: entry.retryPhotoB64 || "",
      time: `${hh}:${mm}`,
    });
    // Strip heavy base64 retry payloads from older messages before saving to localStorage
    const trimmed = list.slice(-30).map((m, idx, arr) =>
      idx < arr.length - 2 && m.retryPhotoB64 ? { ...m, retryPhotoB64: "" } : m
    );
    this.journal.artworkChats[artId] = trimmed;
    saveJournal(this.journal);
  }

  clearArtworkChat(artId) {
    if (!artId || !this.journal.artworkChats) return;
    delete this.journal.artworkChats[artId];
    saveJournal(this.journal);
    showToast("已清空该作品的独立对话记录");
  }

  /**
   * Unified photo identification respecting the top-level Local/API switch!
   * - Local mode: <25ms on-device fingerprint match across all 180 masterpieces (works 100% offline!)
   * - API mode: Gemini 4 multimodal recognition with room catalog grounding
   */
  async identifyArtworkFromPhoto(jpegBase64, { forceApi = false } = {}) {
    const room = this.positioning.getRoom();
    const art = this.walkStage.getActiveArtwork() || this.currentArtwork;
    const chatKey = this.walkStage.getActiveChatKey();
    const useLocal = !forceApi && (this.prefs.execMode === "local" || this.prefs.offlineLock);

    if (useLocal) {
      const loc = await identifyArtworkLocally(jpegBase64, this.catalog, room);
      if (!loc.ok || !loc.matches.length) {
        return { ok: false, error: loc.error || "本地识图未匹配到结果，可切顶部「API」重试" };
      }
      const top = loc.matches[0];
      const matchesMeta = loc.matches.map((m) => ({
        id: m.artwork.id,
        title: m.artwork.titleZh || m.artwork.titleEn,
        room: m.artwork.room,
        confidencePct: m.confidencePct,
      }));
      const summaryLines = matchesMeta.map(
        (m, i) => `${i + 1}. 《${m.title}》（Salle ${m.room} · 相似度 ${m.confidencePct}%）`
      );
      this.appendArtworkChat(chatKey, {
        role: "user",
        text: "📷 本地离线拍画识图",
        hasImage: true,
        source: "local",
      });
      this.appendArtworkChat(chatKey, {
        role: "model",
        text: `手机本地离线识图候选：\n${summaryLines.join("\n")}\n点击下方按钮即可进入作品主界面；如果没认对，可一键切 API 重识。`,
        source: "local",
        visualMatches: matchesMeta,
        retryPhotoB64: jpegBase64,
      });

      let autoNavigatedArtwork = null;
      if (loc.autoLockRecommended && top.artwork.id !== art?.id) {
        autoNavigatedArtwork = top.artwork;
        this.openArtwork(top.artwork);
      }
      return { ok: true, matches: matchesMeta, autoNavigatedArtwork };
    }

    // API Vision Identification
    const question =
      this.prefs.langMode === "en"
        ? "Identify which Louvre artwork in this gallery is shown in this photo, and point out 2 visual details I should look at right now."
        : "请对照本厅展品目录，识别照片里是哪一件作品，并告诉我最值得用肉眼看的两处细节。";
    const res = await this.askTypedWithPhoto(question, jpegBase64, art);
    if (res.ok && res.matchedArtworkId) {
      const target = this.catalog.getMasterpieceById(res.matchedArtworkId);
      return { ...res, autoNavigatedArtwork: target || null };
    }
    return res;
  }

  /**
   * Unified text/ASR + optional photo handler governed by top-level Local/API switch!
   */
  async handleUnifiedTextOrPhoto(question, photoB64 = "", artwork = null) {
    const useLocal = this.prefs.execMode === "local" || this.prefs.offlineLock;
    if (useLocal) {
      return this.#answerLocally(question, photoB64, artwork);
    }
    return this.askTypedWithPhoto(question, photoB64, artwork);
  }

  async #answerLocally(question, photoB64, artwork) {
    const chatKey = this.walkStage.getActiveChatKey();
    const art = artwork || this.walkStage.getActiveArtwork() || this.currentArtwork;
    const q = String(question || "").trim();
    const ql = q.toLowerCase();

    this.appendArtworkChat(chatKey, {
      role: "user",
      text: q,
      hasImage: Boolean(photoB64),
      source: "local",
    });

    // 1) Check current artwork's offline Q&A & story first
    if (art) {
      const qaHit = (art.qa || []).find(
        (item) =>
          (item.q && item.q.toLowerCase().includes(ql)) ||
          (item.a && item.a.toLowerCase().includes(ql)) ||
          (item.qEn && item.qEn.toLowerCase().includes(ql))
      );
      if (qaHit) {
        this.appendArtworkChat(chatKey, {
          role: "model",
          text: `【本画离线精选答复】\n${qaHit.q}\n${qaHit.a}`,
          source: "local",
        });
        return { ok: true, answer: qaHit.a };
      }
    }

    // 2) Search across all 180 masterpieces + 26,813 official catalog locally!
    const found = await this.catalog.search(q, 5);
    const mpMatches = (found.masterpieces || []).slice(0, 3).map((m) => ({
      id: m.id,
      title: m.titleZh || m.titleEn,
      room: m.room,
      confidencePct: 100,
    }));
    const catLines = (found.catalog || [])
      .slice(0, 4)
      .map((c) => `• ${c.title}（${c.artist || "馆藏"} · Salle ${c.room}）`);

    let reply = "";
    if (mpMatches.length || catLines.length) {
      reply = `【本地离线检索结果】关于「${q}」：\n`;
      if (mpMatches.length) {
        reply += mpMatches.map((m) => `★ 《${m.title}》（Salle ${m.room}）`).join("\n");
      }
      if (catLines.length) {
        reply += (mpMatches.length ? "\n" : "") + catLines.join("\n");
      }
    } else if (art) {
      reply = `【本地离线模式】本画《${art.titleZh || art.titleEn}》重点看点：${art.details || art.story || art.hook}\n如需自由追问，点顶部切换至「API」即可调用 Gemini 4。`;
    } else {
      reply = `【本地离线模式】未在本地 26,813 藏品名录中找到「${q}」，可换关键词或点顶部切换至「API」问 Gemini 4。`;
    }

    this.appendArtworkChat(chatKey, {
      role: "model",
      text: reply,
      source: "local",
      visualMatches: mpMatches.length ? mpMatches : undefined,
    });
    return { ok: true, answer: reply };
  }

  async askTypedWithPhoto(question, photoB64 = "", artwork = null) {
    const room = this.positioning.getRoom();
    const art = artwork || this.walkStage.getActiveArtwork() || this.currentArtwork;
    const peers = room ? this.catalog.getMasterpiecesInRoom(room.room) : [];
    const chatKey = art?.id || `room-${room?.room || "703"}`;
    const history = this.getArtworkChat(chatKey);

    const userText =
      (question || "").trim() ||
      (this.prefs.langMode === "en"
        ? "Identify this artwork and show me 2 details to inspect right now."
        : "请识别照片中的作品，告诉我最值得看的两处细节。");

    const res = await askSnapQuestion({
      prefs: this.prefs,
      room,
      artwork: art,
      roomArtworks: peers,
      history,
      question: userText,
      jpegBase64: photoB64,
    });

    if (res.ok) {
      this.appendArtworkChat(chatKey, {
        role: "user",
        text: userText,
        hasImage: Boolean(photoB64),
        source: "api",
      });
      this.appendArtworkChat(chatKey, {
        role: "model",
        text: res.answer,
        source: "api",
        matchedArtworkId: res.matchedArtworkId || "",
      });
      this.#logQa(userText, res.answer, art);
    }
    return res;
  }

  /* ---------- Gentle GPS Suggestion Banner ---------- */

  async checkOutdoorGps() {
    showToast("正在请求 GPS 翼区定位探测...");
    const res = await this.positioning.checkOutdoorGps();
    showToast(res.message, 4200);
  }

  #renderGpsSuggestionBanner(detail) {
    if (!detail || detail.wing === this.gpsSuggestionDismissedWing) return;
    const banner = document.getElementById("gps-banner");
    if (!banner) return;
    clear(banner);
    banner.classList.remove("hidden");

    banner.appendChild(
      el("span", {
        text: `📍 GPS 检测到你可能在 ${detail.label}（±${detail.acc}m），点击快速切厅：`,
      })
    );
    const btnGroup = el(
      "div",
      { style: { display: "flex", gap: "5px", flexWrap: "wrap", alignItems: "center" } },
      [
        ...(detail.quickRooms || []).slice(0, 4).map((rn) =>
          el(
            "button",
            {
              class: "pill-btn pill-btn-sm",
              type: "button",
              onClick: () => {
                this.goToRoom(rn, "gps");
                banner.classList.add("hidden");
              },
            },
            [`Salle ${rn}`]
          )
        ),
        el(
          "button",
          {
            class: "pill-btn pill-btn-sm pill-btn-ghost",
            type: "button",
            "aria-label": "忽略本次 GPS 建议",
            onClick: () => {
              this.gpsSuggestionDismissedWing = detail.wing;
              banner.classList.add("hidden");
            },
          },
          ["忽略"]
        ),
      ]
    );
    banner.appendChild(btnGroup);
  }

  #hideGpsBannerIfMatched(wing) {
    const banner = document.getElementById("gps-banner");
    if (banner && wing && this.positioning.lastSuggestedWing === wing) {
      banner.classList.add("hidden");
    }
  }

  /* ---------- Visit Journal Helpers ---------- */

  isArtworkVisited(id) {
    return (this.journal.visitedArtworks || []).includes(id);
  }

  markArtworkVisited(id) {
    if (!id) return;
    const set = new Set(this.journal.visitedArtworks || []);
    set.add(id);
    this.journal.visitedArtworks = Array.from(set);
    saveJournal(this.journal);
  }

  toggleArtworkVisited(id) {
    const set = new Set(this.journal.visitedArtworks || []);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    this.journal.visitedArtworks = Array.from(set);
    saveJournal(this.journal);
  }

  markStopCompleted(step) {
    const set = new Set(this.journal.completedStops || []);
    set.add(step);
    this.journal.completedStops = Array.from(set);
    saveJournal(this.journal);
  }

  toggleStopCompleted(step) {
    const set = new Set(this.journal.completedStops || []);
    if (set.has(step)) set.delete(step);
    else set.add(step);
    this.journal.completedStops = Array.from(set);
    saveJournal(this.journal);
  }

  #recordVisitedRoom(roomNum) {
    const list = this.journal.visitedRooms || [];
    if (list[list.length - 1] !== roomNum) {
      list.push(roomNum);
      this.journal.visitedRooms = list.slice(-120);
      saveJournal(this.journal);
    }
  }

  #logQa(q, a, art) {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    this.journal.qaLog = (this.journal.qaLog || []).slice(-99);
    this.journal.qaLog.push({
      time: `${hh}:${mm}`,
      room: this.positioning.getRoom()?.room || "",
      artwork: art ? art.titleZh || art.titleEn : "",
      q,
      a,
    });
    saveJournal(this.journal);
  }

  #updateTopbarForRoom(room) {
    if (!room) return;
    document.getElementById("topbar-room-num").textContent = room.room;
    document.getElementById("topbar-room-wing").textContent = `${room.wing} · L${room.level}`;
    document.getElementById("topbar-room-name").textContent = room.name;

    const banner = document.getElementById("advisory-banner");
    if (room.advisory) {
      banner.textContent = room.advisory;
      banner.classList.remove("hidden");
      banner.classList.toggle("is-closed", room.status === "closed");
    } else {
      banner.classList.add("hidden");
    }
  }
}

const app = new LouvreApp();
app.init();
