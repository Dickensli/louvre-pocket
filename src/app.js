/**
 * Museum Pocket PWA — Unified Multi-Museum Single-Stage Application Controller
 *
 * Orchestrates:
 * - Drop-in Museum Content Packs (`museums/index.json` + `museums/<id>/museum.json`) with instant runtime switching
 * - Consolidated 5-item Topbar: Room Pill | Top-level Local/API switch | Lang | Route+Footprint | Settings
 * - Persistent synced dual-pane SVG floorplan on foldables/tablets/desktop (>= 720px)
 * - Slide-Up Unified Conversation Overlay shared by Text/ASR, Photo, Local Vision, and Hands-Free Live
 * - Per-museum isolated journals & per-artwork primary-key chat persistence
 * - Room-level next-stop wayfinding + Artwork-level "Next Highlight" progression (auto-skipping on-loan works)
 * - On-device offline visual artwork recognition (`local-vision.js`) + public Gemini 4 API fallback
 */

import { OfflineAudioPlayer } from "./engine/audio-player.js";
import { CameraLensEngine, makeJpegThumb } from "./engine/camera-lens.js";
import { MuseumCatalog } from "./engine/catalog.js";
import { ConnectivityEngine } from "./engine/connectivity.js";
import { ConversationStore, LiveTurnTracker } from "./engine/conversation.js";
import { GeminiBidiEngine } from "./engine/gemini-bidi.js";
import { askSnapQuestion } from "./engine/gemini-snap.js";
import { identifyArtworkLocally } from "./engine/local-vision.js";
import { MicManager } from "./engine/mic.js";
import { PositioningEngine } from "./engine/positioning.js";
import {
  getApiKeyInMemory,
  hasApiKeyInMemory,
  loadMuseumJournal,
  loadPrefs,
  saveMuseumJournal,
  savePrefs,
} from "./engine/storage.js";
import { MuseumRegistry } from "./museum-registry.js";
import { clear, el, showToast } from "./ui/dom.js";
import { FootprintView } from "./ui/footprint-view.js";
import { openLocatorDrawer } from "./ui/locator-drawer.js";
import { MuseumMapWidget } from "./ui/map-view.js";
import { openSettingsModal } from "./ui/settings-modal.js";
import { TourView } from "./ui/tour-view.js";
import { WalkStageView } from "./ui/walk-stage.js";

const LANG_ORDER = ["zh", "en", "bi"];
const LANG_LABEL = { zh: "中", en: "EN", bi: "双语" };

class MuseumApp {
  constructor() {
    this.prefs = loadPrefs();
    this.registry = new MuseumRegistry();
    this.museum = null;
    this.museumSwitchEpoch = 0;
    this.journal = null;
    this.currentArtwork = null;
    this.gpsSuggestionDismissedWing = "";
    this.modalCleanup = null;

    this.catalog = new MuseumCatalog();
    this.audioPlayer = new OfflineAudioPlayer(
      () => this.prefs,
      () => this.museum?.id
    );
    this.camera = new CameraLensEngine();
    this.connectivity = new ConnectivityEngine(
      () => this.prefs,
      () => hasApiKeyInMemory(),
      () => getApiKeyInMemory()
    );
    this.mic = new MicManager(() => this.prefs);
    this.live = new GeminiBidiEngine(() => this.prefs, this.connectivity, this.mic);
    this.audioPlayer.onPlaybackStart = () => {
      if (!this.live.isConnected()) this.mic.hardStop();
    };
    this.conversation = new ConversationStore({
      getJournal: () => this.journal,
      persist: () => this.#saveActiveJournal(),
    });
    this.liveTracker = new LiveTurnTracker({
      store: this.conversation,
      getContext: () => this.#captureLiveTurnContext(),
      isModelAudioPlaying: () => this.live.isModelAudioPlaying(),
      onModelMessageDone: (info) => {
        if (info.ctx.museumId && info.ctx.museumId !== (this.museum?.id || "")) return;
        this.#logQa(
          info.userText || "🎙️ 实时语音提问",
          info.modelText,
          info.ctx.artwork,
          info.ctx.roomNum
        );
      },
    });
  }

  #saveActiveJournal() {
    if (!this.journal) return false;
    return saveMuseumJournal(this.museum?.id || this.prefs.activeMuseumId || "louvre", this.journal);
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
        if (this.prefs.execMode === "local" && (this.walkStage?.liveActive || this.live.state !== "idle")) {
          this.walkStage?.exitLiveMode();
        }
        this.connectivity.probeNow({ manual: true });
        if (this.walkStage) {
          this.walkStage.renderChatSheet();
          this.walkStage.renderDock();
        }
      }
      if (this.prefs.langMode !== prevLang) {
        this.#syncDocumentTitle();
        const room = this.positioning.getRoom();
        const peers = room ? this.catalog.getMasterpiecesInRoom(room.room) : [];
        this.live.setContext(room, this.currentArtwork, peers, this.museum);
        this.#seedLiveHistory();
        if (this.walkStage) this.walkStage.render();
      }
    }
    return this.prefs;
  }

  async init() {
    this.#registerServiceWorker();

    try {
      await this.registry.init();
      const params = new URLSearchParams(window.location.search);
      const urlMuseum = params.get("museum");
      const startMuseumId =
        (urlMuseum && this.registry.hasMuseum(urlMuseum) ? urlMuseum : null) ||
        (this.prefs.activeMuseumId && this.registry.hasMuseum(this.prefs.activeMuseumId)
          ? this.prefs.activeMuseumId
          : null) ||
        this.registry.getDefaultMuseumId();

      this.museum = await this.registry.loadMuseumConfig(startMuseumId);
      await this.catalog.loadMuseum(this.museum);
      if (this.prefs.activeMuseumId !== this.museum.id) {
        this.prefs = savePrefs({ activeMuseumId: this.museum.id });
      }
      this.journal = loadMuseumJournal(this.museum.id, this.museum.defaultRoom);
    } catch (_err) {
      showToast("数据初始化失败，请确认通过 HTTP 服务器打开页面", 5000);
      return;
    }

    this.positioning = new PositioningEngine(this.catalog);
    const savedLoc = this.prefs.lastRoomByMuseum?.[this.museum.id] || {};
    this.positioning.configureForMuseum(
      this.museum,
      savedLoc.roomKey || savedLoc.room || this.museum.defaultRoomKey || this.museum.defaultRoom
    );
    this.camera.setNoPhotoLock(Boolean(this.prefs.noPhotoLock));

    // Unified Single Walk Stage + Slide-Up Chat Overlay + Persistent Bottom Composer Dock
    this.walkStage = new WalkStageView(
      document.getElementById("walk-stage"),
      document.getElementById("chat-sheet"),
      document.getElementById("composer-dock"),
      this
    );

    // Persistent synced SVG floorplan on foldables / tablets / desktop (>= 720px)
    const foldHost = document.getElementById("fold-map-host");
    this.foldMap = new MuseumMapWidget(foldHost, this, { compact: true });
    this.#mountFoldChrome();

    this.#bindEvents();
    this.#bindChromeUi();
    this.#updateTopbarPills();
    this.#syncDocumentTitle();

    // Initial render
    const startRoom = this.positioning.getRoom();
    const startArts = startRoom ? this.catalog.getMasterpiecesInRoom(startRoom.room) : [];
    this.currentArtwork = startArts[0] || null;
    this.live.setContext(startRoom, this.currentArtwork, startArts, this.museum);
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

    const isStandalone =
      window.navigator?.standalone === true ||
      window.matchMedia?.("(display-mode: standalone)").matches;
    if (isStandalone) {
      let resetTimer = null;
      const scheduleStandaloneScrollReset = () => {
        window.clearTimeout(resetTimer);
        resetTimer = window.setTimeout(() => {
          const active = document.activeElement;
          const editing =
            active &&
            (active.tagName === "INPUT" ||
              active.tagName === "TEXTAREA" ||
              active.isContentEditable);
          if (!editing && (window.scrollX !== 0 || window.scrollY !== 0)) {
            window.scrollTo(0, 0);
          }
        }, 120);
      };
      window.addEventListener("focusout", scheduleStandaloneScrollReset);
      window.visualViewport?.addEventListener("resize", scheduleStandaloneScrollReset);
    }

    if (this.prefs.gpsAutoSuggest) {
      this.positioning.startGentleGpsWatch();
    }
    this.connectivity.start();

    // Activate self-test simulator drawer ONLY when explicitly opened with ?sim=1 or ?e2e=1
    const params = new URLSearchParams(window.location.search);
    if (params.get("sim") === "1") {
      const { SelfTestSimulator } = await import("./ui/sim-panel.js");
      this.simulator = new SelfTestSimulator(this);
      this.simulator.mount();
    }
    if (params.get("e2e") === "1") {
      const { E2EPanel } = await import("./ui/e2e-panel.js");
      this.e2e = new E2EPanel(this);
      this.e2e.mount();
    }
  }

  async switchMuseum(museumId) {
    if (!museumId || !this.registry.hasMuseum(museumId)) return false;
    if (this.museum?.id === museumId) return true;

    const myEpoch = ++this.museumSwitchEpoch;
    this.audioPlayer.stop();
    if (this.walkStage?.liveActive || this.live.state !== "idle") {
      this.walkStage?.exitLiveMode();
    }
    this.walkStage?.closeCameraInline();
    this.liveTracker.finalizeAll();
    this.conversation.failPending("已切换博物馆，本次请求已取消。");
    this.conversation.flush();

    let nextCfg;
    try {
      nextCfg = await this.registry.loadMuseumConfig(museumId);
      if (myEpoch !== this.museumSwitchEpoch) return false;
      await this.catalog.loadMuseum(nextCfg);
      if (myEpoch !== this.museumSwitchEpoch) return false;
    } catch (_err) {
      if (myEpoch !== this.museumSwitchEpoch) return false;
      showToast("切换博物馆失败，请检查网络连接后重试", 3400);
      return false;
    }

    this.museum = nextCfg;
    this.gpsSuggestionDismissedWing = "";
    const gpsBanner = document.getElementById("gps-banner");
    if (gpsBanner) gpsBanner.classList.add("hidden");
    this.journal = loadMuseumJournal(nextCfg.id, nextCfg.defaultRoom);
    this.conversation.notifyReset();
    this.prefs = savePrefs({ activeMuseumId: nextCfg.id });

    const savedLoc = this.prefs.lastRoomByMuseum?.[nextCfg.id] || {};
    const nextRoom = this.positioning.configureForMuseum(
      nextCfg,
      savedLoc.roomKey || savedLoc.room || nextCfg.defaultRoomKey || nextCfg.defaultRoom
    );
    const roomArts = nextRoom ? this.catalog.getMasterpiecesInRoom(nextRoom.room) : [];
    this.currentArtwork = roomArts[0] || null;
    this.live.setContext(nextRoom, this.currentArtwork, roomArts, nextCfg);

    // Sync URL ?museum=<id> without reloading
    try {
      const url = new URL(window.location.href);
      url.searchParams.set("museum", nextCfg.id);
      window.history.replaceState({}, "", url.toString());
    } catch (_err) {
      // Ignore history API errors in restricted frames
    }

    this.#syncDocumentTitle();
    this.#updateTopbarForRoom(nextRoom);
    this.#updateTopbarPills();

    this.foldMap.rebuildForMuseum();
    this.#mountFoldChrome();
    this.walkStage.resetForMuseum();
    await this.foldMap.syncToRoom(nextRoom, { center: window.innerWidth >= 720 });
    showToast(`${nextCfg.badge || "🏛️"} 已切换到 ${nextCfg.nameZh}`, 2200);
    return true;
  }

  #mountFoldChrome() {
    const foldLevelTabs = document.getElementById("fold-level-tabs");
    if (foldLevelTabs && this.foldMap.getCompactLevelTabs()) {
      foldLevelTabs.replaceChildren(this.foldMap.getCompactLevelTabs());
    }
    const titleEl = document.getElementById("fold-side-title");
    if (titleEl && this.museum) {
      titleEl.textContent = `${this.museum.shortTitleZh || this.museum.nameZh}平面图`;
    }
    const switcherEl = document.getElementById("fold-museum-switcher");
    if (switcherEl) {
      clear(switcherEl);
      const list = this.registry.listMuseums();
      if (list.length > 1) {
        for (const m of list) {
          switcherEl.appendChild(
            el(
              "button",
              {
                class: `fold-museum-tab ${m.id === this.museum?.id ? "active" : ""}`,
                type: "button",
                "data-museum-id": m.id,
                onClick: () => this.switchMuseum(m.id),
              },
              [`${m.badge || "🏛️"} ${m.nameZh}`]
            )
          );
        }
      }
    }
  }

  #syncDocumentTitle() {
    if (!this.museum) return;
    document.title = `${this.museum.nameZh} · Museum Pocket`;
    const routeBtn = document.getElementById("btn-route-drawer");
    if (routeBtn) {
      routeBtn.textContent =
        this.prefs.langMode === "en"
          ? this.museum.routePillLabelEn || "Tour"
          : this.museum.routePillLabelZh || "路线";
    }
  }

  #registerServiceWorker() {
    const isLoopback =
      window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost";
    const params = new URLSearchParams(window.location.search);
    if (isLoopback && (params.get("sim") === "1" || params.get("e2e") === "1")) {
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker
          .getRegistrations()
          .then((regs) => regs.forEach((r) => r.unregister().catch(() => {})))
          .catch(() => {});
      }
      return;
    }
    if ("serviceWorker" in navigator) {
      const hadController = Boolean(navigator.serviceWorker.controller);
      let reloading = false;
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (!hadController || reloading) return;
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
      const isLocal = this.prefs.execMode === "local" || Boolean(this.prefs.offlineLock);
      const next = isLocal ? "api" : "local";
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
      this.openSettings();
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
      const mid = this.museum?.id || "louvre";
      this.updatePrefs({
        lastRoomByMuseum: { [mid]: { room: room.room, roomKey: room.id } },
      });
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
      this.live.setContext(room, this.currentArtwork, roomArts, this.museum);
      this.#seedLiveHistory();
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
      if (ev.detail.state === "idle") {
        this.liveTracker.finalizeAll();
        if (this.walkStage) {
          const hadLiveUi =
            this.walkStage.liveActive ||
            this.walkStage.micActive ||
            this.walkStage.thinkingActive ||
            Boolean(this.walkStage.liveStatusText);
          this.walkStage.liveActive = false;
          this.walkStage.micActive = false;
          this.walkStage.thinkingActive = false;
          this.walkStage.liveStatusText = "";
          if (hadLiveUi) {
            this.walkStage.renderDock();
            this.walkStage.renderChatSheet();
          }
        }
        return;
      }
      if (this.walkStage?.liveActive && ev.detail.message) {
        this.walkStage.setLiveStatus(ev.detail.message);
      }
    });

    this.live.addEventListener("session_started", (ev) => {
      if (!ev.detail?.resumed) this.liveTracker.resetSeen();
      this.#seedLiveHistory();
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

    this.live.addEventListener("input_transcript", (ev) => {
      this.liveTracker.onInputDelta(ev.detail?.delta);
    });

    this.live.addEventListener("model_audio", () => {
      if (this.audioPlayer.playing || this.audioPlayer.paused || this.audioPlayer.loading) {
        this.audioPlayer.stop();
      }
      this.liveTracker.onModelAudio();
    });

    this.live.addEventListener("output_transcript", (ev) => {
      if (this.audioPlayer.playing || this.audioPlayer.paused || this.audioPlayer.loading) {
        this.audioPlayer.stop();
      }
      this.liveTracker.onOutputDelta(ev.detail?.delta);
    });

    this.live.addEventListener("turn_complete", (ev) => {
      this.liveTracker.onTurnComplete({ thinking: Boolean(ev.detail?.thinking) });
    });

    this.live.addEventListener("idle", () => {
      this.liveTracker.onIdle();
    });

    this.live.addEventListener("interrupted", () => {
      this.liveTracker.onInterrupted();
      this.walkStage?.setThinkingActive(false);
    });

    this.live.addEventListener("error", (ev) => {
      showToast(ev.detail.message, 3600);
    });
  }

  /* ---------- Route-Level & Artwork-Level Guided Tour Helpers ---------- */

  getNextRouteStopForRoom(room) {
    const stops = this.catalog.tourRoute?.stops || [];
    if (!stops.length || !room) return null;
    const roomStr = String(room.room);
    const completed = new Set(this.journal.completedStops || []);
    let idx = stops.findIndex((s) => String(s.room) === roomStr);
    if (idx < 0) {
      // Also match secondary rooms included in multi-room stops (e.g., Orsay Rooms 36-38 or 60/64/69/71)
      idx = stops.findIndex((s) =>
        (s.artworkIds || []).some((aid) => {
          const art = this.catalog.getMasterpieceById(aid);
          return art && String(art.room) === roomStr;
        })
      );
    }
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
        if (a && a.availability2026?.status !== "on_loan") {
          orderedHighlights.push({ artwork: a, stop });
        }
      }
    }

    // 1) If current artwork is on the highlight track, advance to the very next in-museum highlight
    const curIdx = orderedHighlights.findIndex((x) => x.artwork.id === currentArt.id);
    if (curIdx >= 0 && curIdx + 1 < orderedHighlights.length) {
      const nxt = orderedHighlights[curIdx + 1];
      return {
        artwork: nxt.artwork,
        sameRoom: String(nxt.artwork.room) === String(currentArt.room),
        walkingCue: nxt.stop.walkingCue || "",
      };
    }

    // 2) Otherwise advance to the next on-view masterpiece in the same room, or next route stop's first artwork
    const roomArts = this.catalog
      .getMasterpiecesInRoom(currentArt.room)
      .filter((a) => a.availability2026?.status !== "on_loan");
    const rIdx = roomArts.findIndex((a) => a.id === currentArt.id);
    if (rIdx >= 0 && rIdx + 1 < roomArts.length) {
      return { artwork: roomArts[rIdx + 1], sameRoom: true, walkingCue: "" };
    }
    const routeInfo = this.getNextRouteStopForRoom(this.positioning.getRoom());
    if (routeInfo?.nextStop) {
      const stopOnView = (routeInfo.nextStop.artworkIds || [])
        .map((id) => this.catalog.getMasterpieceById(id))
        .find((a) => a && a.availability2026?.status !== "on_loan");
      const firstArt =
        stopOnView ||
        this.catalog
          .getMasterpiecesInRoom(routeInfo.nextStop.room)
          .find((a) => a.availability2026?.status !== "on_loan");
      if (firstArt && firstArt.id !== currentArt.id) {
        return {
          artwork: firstArt,
          sameRoom: String(firstArt.room) === String(currentArt.room),
          walkingCue: routeInfo.nextStop.walkingCue || "",
        };
      }
    }
    return null;
  }

  /* ---------- Overlay Drawers & Modals (Consolidated: Locator + Route/Footprint + Settings) ---------- */

  setModalCleanup(fn) {
    this.modalCleanup = typeof fn === "function" ? fn : null;
  }

  closeModal() {
    const cleanup = this.modalCleanup;
    this.modalCleanup = null;
    if (cleanup) {
      try {
        cleanup();
      } catch (_err) {
        // Ignore teardown errors
      }
    }
    const modalRoot = document.getElementById("modal-root");
    if (!modalRoot) return;
    modalRoot.onclick = null;
    modalRoot.classList.add("hidden");
    clear(modalRoot);
  }

  openLocator(initialMode = "map") {
    this.closeModal();
    openLocatorDrawer(document.getElementById("modal-root"), this, initialMode);
  }

  openSettings() {
    this.closeModal();
    openSettingsModal(document.getElementById("modal-root"), this);
  }

  openRouteDrawer(initialTab = "tour") {
    this.closeModal();
    let tab = initialTab;
    const modalRoot = document.getElementById("modal-root");

    const renderDrawer = () => {
      clear(modalRoot);
      modalRoot.classList.remove("hidden");

      const sheet = el("div", { class: "modal-sheet" });
      sheet.addEventListener("click", (ev) => ev.stopPropagation());

      const header = el("div", { class: "modal-header" }, [
        el("h2", {
          class: "modal-title",
          text:
            tab === "tour"
              ? this.museum?.routeModalTitleZh || "精选路线"
              : `${this.museum?.nameZh || ""} · 我的足迹与问答笔记`,
        }),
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
          [this.museum?.routeTabLabelZh || "🧭 精选路线"]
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
    this.walkStage.focusCatalogEntry(item);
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
    this.live.setContext(room, art, peers, this.museum);
    this.#seedLiveHistory();
    if (autoplay) {
      const lang = this.prefs.langMode === "en" ? "en" : "zh";
      this.playArtwork(art, "hook", lang);
    }
  }

  onArtworkFocus(art) {
    this.currentArtwork = art;
    const room = this.positioning.getRoom();
    const peers = room ? this.catalog.getMasterpiecesInRoom(room.room) : [];
    this.live.setContext(room, art, peers, this.museum);
    this.#seedLiveHistory();
  }

  #seedLiveHistory() {
    if (!this.live.isConnected() || !this.walkStage) return;
    const chatKey = this.walkStage.getActiveChatKey();
    const { turns, ids } = this.conversation.unseenForLive(chatKey, this.liveTracker.seenIds);
    if (turns.length) {
      this.live.seedHistory(turns);
    }
    ids.forEach((id) => this.liveTracker.seenIds.add(id));
  }

  async sendLiveMessage({ text = "", photoB64 = "" } = {}) {
    const q = String(text || "").trim();
    if (!q && !photoB64) return false;
    if (!this.live.isConnected()) return false;
    const opMuseumId = this.museum?.id || "";
    const thumb = photoB64 ? await makeJpegThumb(photoB64, 64) : "";
    // The thumbnail is encoded asynchronously: Live or the museum may have changed meanwhile.
    if ((this.museum?.id || "") !== opMuseumId || !this.live.isConnected()) return false;
    this.liveTracker.noteUserTyped(q || "📷 请看这张照片", {
      hasImage: Boolean(photoB64),
      thumb,
      photoBase64: photoB64,
    });
    return photoB64 ? await this.live.sendPhoto(photoB64, q) : this.live.sendText(q);
  }

  playArtwork(art, tier = "full", lang = null) {
    this.live.flushPlayback();
    const useLang = lang || (this.prefs.langMode === "en" ? "en" : "zh");
    this.audioPlayer.playArtwork(art, tier, useLang);
  }

  /* ---------- Per-Artwork Primary-Key History + Local/API Unified Q&A & Visual Match ---------- */

  getArtworkChat(artId) {
    return this.conversation.list(artId);
  }

  appendArtworkChat(artId, entry) {
    if (!artId || !entry || !entry.text) return null;
    const source = entry.source === "api" ? "text" : entry.source || "text";
    const msg = this.conversation.append(artId, { ...entry, source });
    if (msg && entry.retryPhotoB64) {
      this.conversation.setPhoto(msg.id, entry.retryPhotoB64);
    }
    return msg;
  }

  clearArtworkChat(artId) {
    if (!artId) return;
    this.conversation.clear(artId);
    showToast("已清空该作品的独立对话记录");
  }

  replaceActiveJournal(journal) {
    this.journal = journal;
    this.#saveActiveJournal();
    this.conversation.notifyReset();
  }

  /**
   * Unified photo identification respecting the top-level Local/API switch!
   * - Local mode: <25ms on-device fingerprint match across all 180 masterpieces (works 100% offline!)
   * - API mode: Gemini 4 multimodal recognition with room catalog grounding
   */
  async identifyArtworkFromPhoto(jpegBase64, { forceApi = false } = {}) {
    const opMuseumId = this.museum?.id || "";
    const room = this.positioning.getRoom();
    const art = this.walkStage.getActiveArtwork() || this.currentArtwork;
    const chatKey = this.walkStage.getActiveChatKey();
    const useLocal = !forceApi && (this.prefs.execMode === "local" || this.prefs.offlineLock);

    if (useLocal) {
      const loc = await identifyArtworkLocally(jpegBase64, this.catalog, room);
      if ((this.museum?.id || "") !== opMuseumId) {
        return { ok: false, error: "已切换博物馆，取消本次识图" };
      }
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

      let autoNavigatedArtwork = null;
      if (loc.autoLockRecommended && top.artwork.id !== art?.id) {
        autoNavigatedArtwork = top.artwork;
      }
      const thumb = jpegBase64 ? await makeJpegThumb(jpegBase64, 64) : "";
      if ((this.museum?.id || "") !== opMuseumId) {
        return { ok: false, error: "已切换博物馆，取消本次识图" };
      }
      // Write candidates under the artwork the user will actually view so retry/match chips stay visible
      const targetChatKey = autoNavigatedArtwork?.id || chatKey;
      this.conversation.append(targetChatKey, {
        role: "user",
        text: "📷 本地离线拍画识图",
        hasImage: true,
        thumb,
        source: "local",
        status: "done",
      });
      const modelMsg = this.conversation.append(targetChatKey, {
        role: "model",
        text: `手机本地离线识图候选：\n${summaryLines.join("\n")}\n点击下方按钮即可进入作品主界面；如果没认对，可一键切 API 重识。`,
        source: "local",
        status: "done",
        visualMatches: matchesMeta,
      });
      if (modelMsg && jpegBase64) {
        this.conversation.setPhoto(modelMsg.id, jpegBase64);
      }

      if (autoNavigatedArtwork) {
        this.openArtwork(autoNavigatedArtwork);
      }
      return { ok: true, matches: matchesMeta, autoNavigatedArtwork };
    }

    // API Vision Identification
    const question =
      this.prefs.langMode === "en"
        ? `Identify which ${this.museum?.nameEn || "museum"} artwork in this gallery is shown in this photo, and point out 2 visual details I should look at right now.`
        : "请对照本厅展品目录，识别照片里是哪一件作品，并告诉我最值得用肉眼看的两处细节。";
    const res = await this.askTypedWithPhoto(question, jpegBase64, art, { preferMatchedChatKey: true });
    if ((this.museum?.id || "") !== opMuseumId) {
      return { ok: false, error: "已切换博物馆，取消本次识图" };
    }
    if (res.ok && res.matchedArtworkId) {
      const target = res.matchedArtwork || this.catalog.getMasterpieceById(res.matchedArtworkId);
      if (target) {
        if (target.id !== art?.id) {
          this.openArtwork(target);
        }
        return { ...res, autoNavigatedArtwork: target };
      }
    }
    return res;
  }

  /**
   * Single text-mode entry governed by top-level Local/API switch!
   */
  async sendChatMessage({ text = "", photoB64 = "", artwork = null } = {}) {
    const useLocal = this.prefs.execMode === "local" || this.prefs.offlineLock;
    if (useLocal) {
      return this.#answerLocally(text, photoB64, artwork);
    }
    return this.askTypedWithPhoto(text, photoB64, artwork);
  }

  async #answerLocally(question, photoB64, artwork) {
    const opMuseumId = this.museum?.id || "";
    const art = artwork || this.walkStage.getActiveArtwork() || this.currentArtwork;
    const chatKey = art?.id || this.walkStage.getActiveChatKey();
    const isEn = this.prefs.langMode === "en";
    const q = String(question || "").trim();
    const ql = q.toLowerCase();
    const thumb = photoB64 ? await makeJpegThumb(photoB64, 64) : "";
    if ((this.museum?.id || "") !== opMuseumId) {
      return { ok: false, error: "已切换博物馆，取消本次检索" };
    }

    this.conversation.append(chatKey, {
      role: "user",
      text: q,
      hasImage: Boolean(photoB64),
      thumb,
      source: "local",
      status: "done",
    });

    // 1) Check current artwork's offline Q&A & story first
    if (art) {
      const qaHit = (art.qa || []).find(
        (item) =>
          (item.q && item.q.toLowerCase().includes(ql)) ||
          (item.a && item.a.toLowerCase().includes(ql)) ||
          (item.qEn && item.qEn.toLowerCase().includes(ql)) ||
          (item.aEn && item.aEn.toLowerCase().includes(ql))
      );
      if (qaHit) {
        const hitQ = isEn ? qaHit.qEn || qaHit.q : qaHit.q;
        const hitA = isEn ? qaHit.aEn || qaHit.a : qaHit.a;
        this.conversation.append(chatKey, {
          role: "model",
          text: isEn ? `[Offline Curated Q&A]\n${hitQ}\n${hitA}` : `【本画离线精选答复】\n${hitQ}\n${hitA}`,
          source: "local",
          status: "done",
        });
        return { ok: true, answer: hitA };
      }
    }

    // 2) Search across active museum's masterpieces + full official catalog locally!
    const found = await this.catalog.search(q, 5);
    if ((this.museum?.id || "") !== opMuseumId) {
      return { ok: false, error: "已切换博物馆，取消本次检索" };
    }
    const mpMatches = (found.masterpieces || []).slice(0, 3).map((m) => ({
      id: m.id,
      title: isEn ? m.titleEn || m.titleZh : m.titleZh || m.titleEn,
      room: m.room,
      confidencePct: 100,
    }));
    const catLines = (found.catalog || [])
      .slice(0, 4)
      .map((c) => `• ${c.title}（${c.artist || "馆藏"} · Salle ${c.room}）`);

    let reply = "";
    if (mpMatches.length || catLines.length) {
      reply = isEn
        ? `[Offline Catalog Search] Matches for "${q}":\n`
        : `【本地离线检索结果】关于「${q}」：\n`;
      if (mpMatches.length) {
        reply += mpMatches.map((m) => `★ 《${m.title}》（Salle ${m.room}）`).join("\n");
      }
      if (catLines.length) {
        reply += (mpMatches.length ? "\n" : "") + catLines.join("\n");
      }
    } else if (art) {
      const loanNote =
        art.availability2026?.status === "on_loan"
          ? `⚠️ 注意：本画目前借展于${art.availability2026.destination}（${art.availability2026.dates}）。${art.availability2026.tip || ""}\n`
          : "";
      const body = isEn
        ? art.detailsEn || art.storyEn || art.hookEn || art.details || art.story || art.hook || ""
        : art.details || art.story || art.hook || "";
      reply = isEn
        ? `${loanNote}[Offline Mode] Highlights for "${art.titleEn || art.titleZh}": ${body}\nSwitch top pill to "API" to ask Gemini 4 freely.`
        : `${loanNote}【本地离线模式】本画《${art.titleZh || art.titleEn}》重点看点：${body}\n如需自由追问，点顶部切换至「API」即可调用 Gemini 4。`;
    } else {
      reply = isEn
        ? `[Offline Mode] No matches for "${q}" in the local ${this.museum?.totalCatalogLabel || ""} catalog. Try another keyword or switch to "API".`
        : `【本地离线模式】未在本地 ${this.museum?.totalCatalogLabel || ""} 藏品名录中找到「${q}」，可换关键词或点顶部切换至「API」问 Gemini 4。`;
    }

    const modelMsg = this.conversation.append(chatKey, {
      role: "model",
      text: reply,
      source: "local",
      status: "done",
      visualMatches: mpMatches.length ? mpMatches : undefined,
    });
    if (modelMsg && photoB64) {
      this.conversation.setPhoto(modelMsg.id, photoB64);
    }
    return { ok: true, answer: reply };
  }

  #collectHistoryPhotos(ctxTurns) {
    const historyPhotos = {};
    for (const turn of ctxTurns) {
      if (turn.imageId) {
        const b64 = this.conversation.getPhoto(turn.imageId);
        if (b64) historyPhotos[turn.imageId] = b64;
      }
    }
    return historyPhotos;
  }

  async askTypedWithPhoto(question, photoB64 = "", artwork = null, { preferMatchedChatKey = false } = {}) {
    const opMuseumId = this.museum?.id || "";
    const room = this.positioning.getRoom();
    const art = artwork || this.walkStage.getActiveArtwork() || this.currentArtwork;
    const peers = room ? this.catalog.getMasterpiecesInRoom(room.room) : [];
    const chatKey = art?.id || `room-${room?.room || this.museum?.defaultRoom || "0"}`;

    const userText =
      (question || "").trim() ||
      (this.prefs.langMode === "en"
        ? "Identify this artwork and show me 2 details to inspect right now."
        : "请识别照片中的作品，告诉我最值得看的两处细节。");

    const ctxTurns = this.conversation.buildModelContext(chatKey);
    const historyPhotos = this.#collectHistoryPhotos(ctxTurns);
    const thumb = photoB64 ? await makeJpegThumb(photoB64, 64) : "";
    if ((this.museum?.id || "") !== opMuseumId) {
      return { ok: false, error: "已切换博物馆，忽略旧回复" };
    }

    const userMsg = this.conversation.append(chatKey, {
      role: "user",
      text: userText,
      source: "text",
      status: "done",
      hasImage: Boolean(photoB64),
      thumb,
    });
    if (userMsg && photoB64) {
      this.conversation.setPhoto(userMsg.id, photoB64);
    }
    const modelMsg = this.conversation.append(chatKey, {
      role: "model",
      text: "",
      source: "text",
      status: "pending",
    });

    let res;
    try {
      res = await askSnapQuestion({
        prefs: this.prefs,
        room,
        artwork: art,
        roomArtworks: peers,
        museumConfig: this.museum,
        history: ctxTurns,
        historyPhotos,
        question: userText,
        jpegBase64: photoB64,
      });
    } catch (_err) {
      res = { ok: false, code: "ERROR", error: "请求出错，请重试。" };
    }

    if ((this.museum?.id || "") !== opMuseumId) {
      return {
        ok: false,
        error: "已切换博物馆，忽略旧回复",
        userMsgId: userMsg?.id,
        modelMsgId: modelMsg?.id,
      };
    }

    if (res.ok) {
      const matchedArt = res.matchedArtworkId
        ? this.catalog.getMasterpieceById(res.matchedArtworkId)
        : null;
      const destArt = preferMatchedChatKey && matchedArt ? matchedArt : art;
      if (modelMsg) {
        this.conversation.update(chatKey, modelMsg.id, {
          text: res.answer,
          status: "done",
          matchedArtworkId: res.matchedArtworkId || "",
        });
      }
      this.#logQa(userText, res.answer, destArt);
      if (preferMatchedChatKey && matchedArt?.id && matchedArt.id !== chatKey && userMsg && modelMsg) {
        this.conversation.move(chatKey, [userMsg.id, modelMsg.id], matchedArt.id);
      }
      return {
        ...res,
        matchedArtwork: matchedArt,
        userMsgId: userMsg?.id,
        modelMsgId: modelMsg?.id,
      };
    }

    if (modelMsg) {
      this.conversation.update(chatKey, modelMsg.id, {
        status: "error",
        error: res.error || "请求失败，请重试。",
        errorCode: res.code || "ERROR",
      });
    }
    return {
      ...res,
      userMsgId: userMsg?.id,
      modelMsgId: modelMsg?.id,
    };
  }

  async retryChatMessage(chatKey, modelMsgId) {
    const list = this.conversation.list(chatKey);
    const idx = list.findIndex((m) => m.id === modelMsgId);
    if (idx < 0) return { ok: false, error: "找不到原消息" };
    let userMsg = null;
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (list[i].role === "user") {
        userMsg = list[i];
        break;
      }
    }
    if (!userMsg) return { ok: false, error: "找不到对应的提问" };

    const photoB64 = userMsg.hasImage ? this.conversation.getPhoto(userMsg.id) : "";
    if (userMsg.hasImage && !photoB64) {
      this.conversation.update(chatKey, modelMsgId, {
        status: "error",
        error: "照片已不在内存，请重新选图后再发。",
        errorCode: "NO_PHOTO",
      });
      return { ok: false, error: "照片已不在内存，请重新选图后再发。" };
    }

    const opMuseumId = this.museum?.id || "";
    const laterIds = list.slice(idx).map((m) => m.id);
    const ctxTurns = this.conversation.buildModelContext(chatKey, {
      excludeIds: [userMsg.id, ...laterIds],
    });
    const historyPhotos = this.#collectHistoryPhotos(ctxTurns);
    this.conversation.update(chatKey, modelMsgId, {
      status: "pending",
      text: "",
      error: "",
      errorCode: "",
    });

    const room = this.positioning.getRoom();
    const art =
      this.catalog.getMasterpieceById(chatKey) ||
      this.walkStage.getActiveArtwork() ||
      this.currentArtwork;
    const peers = room ? this.catalog.getMasterpiecesInRoom(room.room) : [];

    let res;
    try {
      res = await askSnapQuestion({
        prefs: this.prefs,
        room,
        artwork: art,
        roomArtworks: peers,
        museumConfig: this.museum,
        history: ctxTurns,
        historyPhotos,
        question: userMsg.text,
        jpegBase64: photoB64,
      });
    } catch (_err) {
      res = { ok: false, code: "ERROR", error: "请求出错，请重试。" };
    }

    if ((this.museum?.id || "") !== opMuseumId) {
      return { ok: false, error: "已切换博物馆，忽略旧回复" };
    }

    if (res.ok) {
      this.conversation.update(chatKey, modelMsgId, {
        text: res.answer,
        status: "done",
        matchedArtworkId: res.matchedArtworkId || "",
      });
      this.#logQa(userMsg.text, res.answer, art);
      return { ...res, userMsgId: userMsg.id, modelMsgId };
    }

    this.conversation.update(chatKey, modelMsgId, {
      status: "error",
      error: res.error || "请求失败，请重试。",
      errorCode: res.code || "ERROR",
    });
    return { ...res, userMsgId: userMsg.id, modelMsgId };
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
    this.#saveActiveJournal();
  }

  toggleArtworkVisited(id) {
    const set = new Set(this.journal.visitedArtworks || []);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    this.journal.visitedArtworks = Array.from(set);
    this.#saveActiveJournal();
  }

  markStopCompleted(step) {
    const set = new Set(this.journal.completedStops || []);
    set.add(step);
    this.journal.completedStops = Array.from(set);
    this.#saveActiveJournal();
  }

  toggleStopCompleted(step) {
    const set = new Set(this.journal.completedStops || []);
    if (set.has(step)) set.delete(step);
    else set.add(step);
    this.journal.completedStops = Array.from(set);
    this.#saveActiveJournal();
  }

  toggleCompletedStop(step) {
    this.toggleStopCompleted(step);
  }

  #recordVisitedRoom(roomNum) {
    const list = this.journal.visitedRooms || [];
    if (list[list.length - 1] !== roomNum) {
      list.push(roomNum);
      this.journal.visitedRooms = list.slice(-120);
      this.#saveActiveJournal();
    }
  }

  #captureLiveTurnContext() {
    return {
      museumId: this.museum?.id || "",
      roomNum: this.positioning.getRoom()?.room || "",
      artwork: this.walkStage?.getActiveArtwork() || this.currentArtwork,
      chatKey: this.walkStage?.getActiveChatKey() || "",
      hasImage: Boolean(this.camera?.active),
    };
  }

  #logQa(q, a, art, roomNumOverride = "") {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    this.journal.qaLog = (this.journal.qaLog || []).slice(-99);
    this.journal.qaLog.push({
      time: `${hh}:${mm}`,
      room: roomNumOverride || this.positioning.getRoom()?.room || "",
      artwork: art ? art.titleZh || art.titleEn : "",
      q,
      a,
    });
    this.#saveActiveJournal();
  }

  #updateTopbarForRoom(room) {
    if (!room) return;
    document.getElementById("topbar-room-num").textContent = room.room;
    document.getElementById("topbar-room-wing").textContent = `${room.wing} · L${room.level}`;
    document.getElementById("topbar-room-name").textContent = room.nameZh || room.name;

    const banner = document.getElementById("advisory-banner");
    if (room.advisory) {
      banner.textContent = room.advisory;
      banner.classList.remove("hidden");
      banner.classList.toggle("is-closed", room.status === "closed");
      banner.classList.toggle("is-new2026", room.status === "new2026");
    } else {
      banner.classList.add("hidden");
    }
  }
}

const app = new MuseumApp();
app.init();
