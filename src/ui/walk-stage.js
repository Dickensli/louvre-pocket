/**
 * Consolidated v3 Single-Stage Walk View + Slide-Up Unified Chat Overlay + Persistent Composer Dock
 *
 * Clean, zero-duplication museum UX:
 * 1) Room Card: room info + interactive Room-Level Next Route Highlight hint (tap to expand walking cue)
 *    + nearby open rooms + in-room filter (NO duplicate "选厅" or "拍画" buttons!)
 * 2) Swipe Artwork Deck + Featured Bilingual Artwork Card:
 *    - Precision hotspots + 3 consolidated actions: [🎧 听讲解] [打卡] [下一幅必看 →]
 *    - 3-tier stories (30s Hook / 90s Story / 30s Visual Hunt) + instant offline Q&A chips
 * 3) Slide-Up Unified Conversation Overlay (#chat-sheet):
 *    - Swipe UP to open, swipe DOWN to hide (or tap drag handle)
 *    - Shares ONE unified scrolling transcript between Text/ASR, Photo Q&A, Local Visual Match, and Live Voice
 *    - Keyed strictly by artwork.id primary key in localStorage (auto-swaps cleanly across artworks!)
 *    - Hosts compact inline rear camera viewfinder ONLY when user taps bottom-left 📷
 * 4) Persistent Bottom Composer Dock (#composer-dock — layout NEVER shifts!):
 *    [📷 Camera] [🖼️ Photo] [ Input text ... 🎤 ASR  ➤ Send ] [🎙️ Live (hands-free continuous toggle)]
 */

import { transcribePcm16 } from "../engine/gemini-transcribe.js";
import { clear, el, showToast } from "./dom.js";

export class WalkStageView {
  constructor(stageEl, sheetEl, dockEl, ctx) {
    this.stageEl = stageEl;
    this.sheetEl = sheetEl;
    this.dockEl = dockEl;
    this.ctx = ctx;

    this.selectedArtworkId = null;
    this.highlightedCatalogArk = "";
    this.focusedCatalogItem = null;
    this.inRoomFilter = "";
    this.activeTier = "hook"; // "hook" | "story" | "details"
    this.activeHotspotIdx = 0;
    this.openQaIdx = new Set();
    this.routeCueExpanded = false;
    this.roomCatalogCache = new Map();

    // Slide-Up Conversation Overlay & Unified Composer State
    this.chatOpen = false;
    this.cameraOpen = false;
    this.cameraSynthetic = false;
    this.liveActive = false; // Hands-free continuous Gemini 4 Live toggle
    this.micActive = false;
    this.asrListening = false;
    this.asrRec = null;
    this.voiceNoteSession = null;
    this.voiceNoteRun = 0;
    this.voiceNoteBusy = false;
    this.voiceNoteTranscribing = false;
    this.voiceNoteStatus = "";
    this.voiceNoteLevel = 0;
    this.voiceNoteStartedAt = 0;
    this.voiceNoteTimer = null;
    this.pendingPhotoB64 = "";
    this.composerDraft = "";
    this.asking = false;
    this.askEpoch = 0;
    this.liveEpoch = 0;
    this.cameraEpoch = 0;

    // Live status line rendered at the top of the unified overlay feed
    this.liveStatusText = "";
    this.thinkingActive = false;
    this.feedEl = null;
    this.lastRenderedChatKey = "";

    // Persistent dock element refs (built once, patched in place)
    this.dockBuilt = false;
    this.voiceStatusEl = null;
    this.voiceLabelEl = null;
    this.voiceLevelFillEl = null;
    this.attachRowEl = null;
    this.attachThumbEl = null;
    this.attachHintEl = null;
    this.attachIdentifyBtn = null;
    this.cameraBtnEl = null;
    this.albumBtnEl = null;
    this.fileInputEl = null;
    this.inputEl = null;
    this.asrBtnEl = null;
    this.sendBtnEl = null;
    this.liveBtnEl = null;

    // Persistent video element so DOM refreshes don't interrupt camera stream
    this.videoEl = el("video", {
      class: "inline-camera-video",
      autoplay: true,
      muted: true,
      playsinline: true,
    });
    this.ctx.camera.attachVideo(this.videoEl);

    if (this.ctx.conversation) {
      this.ctx.conversation.addEventListener("change", (ev) => {
        const { chatKey, kind, msg } = ev.detail || {};
        if (kind === "reset") {
          this.renderChatSheet();
          return;
        }
        const activeKey = this.getActiveChatKey();
        if (chatKey && chatKey !== activeKey) return;
        if (kind === "update" && this.chatOpen && msg && this.feedEl) {
          const existing = this.feedEl.querySelector(`[data-msg-id="${CSS.escape(msg.id)}"]`);
          if (existing) {
            const wasNearBottom =
              this.feedEl.scrollHeight - this.feedEl.scrollTop - this.feedEl.clientHeight < 80;
            existing.replaceWith(this.#buildBubble(msg, activeKey));
            if (wasNearBottom) {
              this.feedEl.scrollTop = this.feedEl.scrollHeight;
            }
            return;
          }
        }
        if (kind === "append" && !this.chatOpen) {
          this.chatOpen = true;
        }
        this.renderChatSheet({ stickToBottom: kind === "append" && msg?.role === "user" });
      });
    }

    this.#bindDockSwipeGesture();
  }

  getActiveArtwork() {
    const room = this.ctx.positioning.getRoom();
    if (!room) return null;
    if (this.focusedCatalogItem && String(this.focusedCatalogItem.room) === String(room.room)) {
      return this.focusedCatalogItem;
    }
    const arts = this.ctx.catalog.getMasterpiecesInRoom(room.room);
    if (arts.length) {
      return arts.find((a) => a.id === this.selectedArtworkId) || arts[0];
    }
    if (this.ctx.currentArtwork && String(this.ctx.currentArtwork.room) === String(room.room)) {
      return this.ctx.currentArtwork;
    }
    return null;
  }

  getActiveChatKey() {
    const art = this.getActiveArtwork();
    if (art?.id) return art.id;
    const room = this.ctx.positioning.getRoom();
    return `room-${room?.room || this.ctx.museum?.defaultRoom || "0"}`;
  }

  selectArtwork(artId) {
    this.selectedArtworkId = artId;
    this.inRoomFilter = "";
    this.highlightedCatalogArk = "";
    this.focusedCatalogItem = null;
    this.activeTier = "hook";
    this.activeHotspotIdx = 0;
    this.openQaIdx.clear();
    this.pendingPhotoB64 = "";
    this.render();
  }

  focusCatalogEntry(itemOrArk) {
    this.inRoomFilter = "";
    if (itemOrArk && typeof itemOrArk === "object") {
      const room = this.ctx.positioning.getRoom();
      const normalized = {
        id: itemOrArk.id || itemOrArk.ark,
        ark: itemOrArk.ark || itemOrArk.id,
        room: String(itemOrArk.room || room?.room || ""),
        titleZh: itemOrArk.title || itemOrArk.id,
        titleEn: itemOrArk.title || itemOrArk.id,
        titleOfficial: itemOrArk.title || itemOrArk.id,
        artist: itemOrArk.artist || "",
        date: itemOrArk.date || "",
        wing: itemOrArk.wing || room?.wing || "",
        level: itemOrArk.level ?? room?.level ?? "",
        isCatalogEntry: true,
      };
      this.highlightedCatalogArk = String(normalized.ark || "");
      this.focusedCatalogItem = normalized;
      this.selectedArtworkId = null;
      this.ctx.onArtworkFocus(normalized);
    } else {
      this.highlightedCatalogArk = String(itemOrArk || "");
      this.focusedCatalogItem = null;
      this.selectedArtworkId = null;
    }
    this.render();
  }

  onRoomChanged() {
    this.selectedArtworkId = null;
    this.highlightedCatalogArk = "";
    this.focusedCatalogItem = null;
    this.inRoomFilter = "";
    this.activeTier = "hook";
    this.activeHotspotIdx = 0;
    this.openQaIdx.clear();
    this.routeCueExpanded = false;
    this.pendingPhotoB64 = "";
    this.render();
  }

  #stopAsrIfActive() {
    const rec = this.asrRec;
    this.asrRec = null;
    this.asrListening = false;
    this.voiceNoteRun += 1;
    this.voiceNoteBusy = false;
    if (this.voiceNoteTimer) {
      window.clearInterval(this.voiceNoteTimer);
      this.voiceNoteTimer = null;
    }
    if (this.voiceNoteSession) {
      const s = this.voiceNoteSession;
      this.voiceNoteSession = null;
      try {
        s.abort();
      } catch (_e) {
        // Ignore
      }
    }
    this.voiceNoteTranscribing = false;
    this.voiceNoteStatus = "";
    this.voiceNoteLevel = 0;
    if (rec) {
      try {
        rec.abort ? rec.abort() : rec.stop();
      } catch (_e) {
        // Ignore
      }
    }
  }

  resetForMuseum() {
    this.askEpoch += 1;
    this.liveEpoch += 1;
    this.cameraEpoch += 1;
    this.asking = false;
    this.composerDraft = "";
    this.#stopAsrIfActive();
    this.roomCatalogCache.clear();
    this.closeCameraInline();
    this.chatOpen = false;
    this.onRoomChanged();
    this.renderChatSheet();
    this.renderDock();
  }

  openChatSheet() {
    this.chatOpen = true;
    this.renderChatSheet();
  }

  closeChatSheet() {
    this.chatOpen = false;
    this.renderChatSheet();
  }

  toggleChatSheet() {
    this.chatOpen = !this.chatOpen;
    this.renderChatSheet();
  }

  setLiveStatus(text) {
    this.liveStatusText = text || "";
    this.renderChatSheet();
  }

  setThinkingActive(active) {
    this.thinkingActive = Boolean(active);
    this.renderChatSheet();
  }

  setMicActive(active) {
    this.micActive = Boolean(active);
    this.renderChatSheet();
    this.renderDock();
  }

  async openCameraInline({ synthetic = false, label = "" } = {}) {
    const myEpoch = ++this.cameraEpoch;
    this.cameraOpen = true;
    this.cameraSynthetic = Boolean(synthetic);
    this.chatOpen = true;
    this.renderChatSheet();
    this.renderDock();
    const art = this.getActiveArtwork();
    const ok = synthetic
      ? await this.ctx.camera.startSyntheticFeed(this.videoEl, art, { label })
      : await this.ctx.camera.start(this.videoEl);
    if (myEpoch !== this.cameraEpoch) {
      return false;
    }
    if (!this.cameraOpen) {
      this.ctx.camera.stop(true);
      return false;
    }
    if (ok) {
      this.ctx.positioning.enableCompass();
      this.ctx.camera.startFrameLoop((b64) => {
        if (this.ctx.live.isConnected()) {
          this.ctx.live.sendVideoFrame(b64);
        }
      }, 1000);
    } else if (!this.ctx.camera.noPhotoLocked) {
      this.cameraOpen = false;
    }
    this.renderChatSheet();
    this.renderDock();
    return ok;
  }

  closeCameraInline() {
    this.cameraEpoch += 1;
    this.cameraOpen = false;
    this.cameraSynthetic = false;
    this.ctx.camera.stop(true);
    this.ctx.positioning.disableCompass();
    this.renderChatSheet();
    this.renderDock();
  }

  /**
   * Hands-free continuous Gemini 4 Live toggle:
   * - Single tap turns ON continuous conversation (no holding required!)
   * - Keeps bottom camera & photo buttons + typing input intact
   * - Seeds this artwork's existing typed chat history into Live for seamless continuation!
   */
  async enterLiveMode({ skipMic = false } = {}) {
    const myEpoch = ++this.liveEpoch;
    this.#stopAsrIfActive();
    if (this.ctx.getPrefs().execMode === "local") {
      this.ctx.updatePrefs({ execMode: "api", offlineLock: false });
      showToast("已切到 API 模式，正在连接 Gemini 4 Live...");
    }
    this.liveActive = true;
    this.chatOpen = true;
    this.ctx.audioPlayer.stop();
    this.renderChatSheet();
    this.renderDock();

    const room = this.ctx.positioning.getRoom();
    const art = this.getActiveArtwork();
    const peers = room ? this.ctx.catalog.getMasterpiecesInRoom(room.room) : [];
    const ok = await this.ctx.live.connect(room, art, {
      waitReady: true,
      roomArtworks: peers,
    });
    if (myEpoch !== this.liveEpoch) {
      return false;
    }
    if (!this.liveActive) {
      this.ctx.live.disconnect();
      return false;
    }
    if (!ok) {
      this.liveActive = false;
      this.ctx.live.disconnect();
      this.renderChatSheet();
      this.renderDock();
      return false;
    }

    // Automatically open hands-free continuous mic (no press-and-hold needed!)
    const micOk = skipMic ? false : await this.ctx.live.startMic({ muted: false });
    if (myEpoch !== this.liveEpoch) {
      return false;
    }
    if (!this.liveActive) {
      this.ctx.live.stopMic();
      this.ctx.live.disconnect();
      return false;
    }
    this.liveStatusText = micOk
      ? this.ctx.getPrefs().langMode === "en"
        ? "Live is on — just speak, type, or open 📷."
        : "Live 已开启：直接说话，也可打字或开 📷。"
      : skipMic
      ? "Gemini 4 Live 已连线（模拟模式 · 支持文字与 1fps 视频流）。"
      : "Live 已连线，但麦克风没打开：可打字或开 📷。";
    this.renderChatSheet();
    this.renderDock();
    return true;
  }

  exitLiveMode() {
    this.liveEpoch += 1;
    this.liveActive = false;
    this.thinkingActive = false;
    this.liveStatusText = "";
    this.ctx.liveTracker.finalizeAll();
    this.ctx.live.disconnect();
    this.renderChatSheet();
    this.renderDock();
  }

  toggleLiveMode() {
    if (this.liveActive || this.ctx.live.isConnected()) {
      this.exitLiveMode();
    } else {
      this.enterLiveMode();
    }
  }

  /* ---------- Main Stage Render ---------- */

  render() {
    const room = this.ctx.positioning.getRoom();
    if (!room) return;
    const prevScroll = this.stageEl.scrollTop;
    clear(this.stageEl);

    const prefs = this.ctx.getPrefs();
    const langMode = prefs.langMode || "zh";
    const isClosed = room.status === "closed";
    const allRoomArts = this.ctx.catalog.getMasterpiecesInRoom(room.room);
    const nearbyRooms = this.ctx.catalog.getNearbyRooms(room.room, 6);

    // 1) Consolidated Room Card (with sleek 1-tap museum switcher chip)
    const activeMuseum = this.ctx.museum;
    const museums = this.ctx.registry?.listMuseums?.() || [];
    const museumChip =
      museums.length > 1
        ? el(
            "button",
            {
              class: "pill-btn pill-btn-sm pill-btn-ghost museum-inline-chip",
              type: "button",
              title: "切换博物馆",
              onClick: () => this.ctx.openLocator("map"),
            },
            [`${activeMuseum?.badge || "🏛️"} ${activeMuseum?.shortTitleZh || activeMuseum?.nameZh || "博物馆"} ⇄`]
          )
        : null;

    const roomChildren = [
      el("div", { class: "room-bar-top" }, [
        el("div", { style: { minWidth: "0", flex: "1 1 auto" } }, [
          el("div", {
            class: "section-eyebrow",
            text: `${room.wing} · L${room.level} · Salle ${room.room}${isClosed ? " · 闭馆" : ""}`,
          }),
          el("h1", { class: "serif-title room-bar-title", text: room.nameZh || room.name }),
          el("div", {
            class: "room-bar-sub",
            text: (() => {
              if (isClosed) return "该展厅当前闭馆，请点下方路线或相邻开放厅继续逛";
              const onView = allRoomArts.filter((a) => a.availability2026?.status !== "on_loan").length;
              const loaned = allRoomArts.length - onView;
              return loaned > 0
                ? `本厅精讲在馆 ${onView} 件（另有 ${loaned} 件同期借展不在馆）`
                : `本厅藏品约 ${room.count || allRoomArts.length} 件 · 精讲在馆 ${onView} 件`;
            })(),
          }),
          room.dec2026Exhibition
            ? el("div", {
                class: `dec2026-banner ${room.status === "special" ? "is-special" : ""}`,
                text: `${room.status === "new2026" ? "🔥" : "⭐"} ${room.dec2026Exhibition}`,
              })
            : null,
        ]),
        museumChip,
      ]),
    ];

    // Room-Level Next Route Highlight Hint (tap to expand walking directions!)
    const routeHint = this.#renderRoomRouteHint(room);
    if (routeHint) roomChildren.push(routeHint);

    // In-room filter only when multiple works exist
    if (!isClosed && (allRoomArts.length > 1 || room.count > 1)) {
      const filterInput = el("input", {
        id: "inroom-artwork-filter",
        name: "inroomFilter",
        class: "inroom-filter-input",
        type: "search",
        value: this.inRoomFilter,
        placeholder:
          langMode === "en"
            ? `Filter Salle ${room.room} by # / title / ID`
            : `在 ${room.room} 室输序号/画名/馆藏号，或左右滑卡片`,
      });
      filterInput.addEventListener("input", () => {
        const prevSelectedId = this.selectedArtworkId;
        const hadFocusedCatalog = Boolean(this.focusedCatalogItem);
        this.inRoomFilter = filterInput.value;
        if (hadFocusedCatalog) {
          this.focusedCatalogItem = null;
          this.highlightedCatalogArk = "";
        }
        this.#renderArtworkSection(artSectionHost, room, allRoomArts, langMode, isClosed);
        if (hadFocusedCatalog && this.selectedArtworkId === prevSelectedId) {
          this.ctx.onArtworkFocus(this.getActiveArtwork());
        }
        if (hadFocusedCatalog || this.selectedArtworkId !== prevSelectedId) {
          this.renderChatSheet();
          this.renderDock();
        }
      });
      roomChildren.push(el("div", { class: "inroom-filter-row" }, [filterInput]));
    }

    if (nearbyRooms.length) {
      roomChildren.push(
        el(
          "div",
          { class: "room-nav-strip" },
          nearbyRooms.map((nr) =>
            el(
              "button",
              {
                class: "pill-btn pill-btn-sm",
                type: "button",
                onClick: () => this.ctx.goToRoomKey(nr.id, "nearby"),
              },
              [
                `→ ${nr.room}${
                  this.ctx.catalog.getMasterpiecesInRoom(nr.room).length ? " ★" : ""
                }`,
              ]
            )
          )
        )
      );
    }

    this.stageEl.appendChild(el("div", { class: "card card-gold room-bar" }, roomChildren));

    // 2) Artwork Deck + Featured Bilingual Card (clean, zero duplicate chat/camera boxes)
    const artSectionHost = el("div");
    this.stageEl.appendChild(artSectionHost);
    this.#renderArtworkSection(artSectionHost, room, allRoomArts, langMode, isClosed);

    this.stageEl.scrollTop = prevScroll;
    this.renderChatSheet();
    this.renderDock();
  }

  /**
   * Room-Level Next Route Highlight Wayfinder:
   * Tap to expand exact walking directions & earbud tip, plus 1-tap jump to the next stop!
   */
  #renderRoomRouteHint(room) {
    const info = this.ctx.getNextRouteStopForRoom(room);
    if (!info || !info.nextStop) return null;
    const { currentStop, nextStop, totalStops } = info;
    const label = currentStop
      ? `🧭 路线 ${currentStop.step}/${totalStops} · 下一站：Salle ${nextStop.room} ${nextStop.title}`
      : `🧭 推荐下一站：Salle ${nextStop.room} ${nextStop.title} (${nextStop.wing} L${nextStop.level})`;

    const box = el("div", { class: "route-hint-box" }, [
      el(
        "button",
        {
          class: "route-hint-toggle",
          type: "button",
          "aria-expanded": String(this.routeCueExpanded),
          onClick: () => {
            this.routeCueExpanded = !this.routeCueExpanded;
            this.render();
          },
        },
        [
          el("span", { class: "route-hint-text", text: label }),
          el("span", { class: "route-hint-caret", text: this.routeCueExpanded ? "收起 ▴" : "怎么走 ▾" }),
        ]
      ),
    ]);

    if (this.routeCueExpanded) {
      const transit = this.ctx.positioning.computeTransitAdvice(
        room,
        this.ctx.catalog.getRoomByNumber(nextStop.room)
      );
      box.appendChild(
        el("div", { class: "route-hint-body" }, [
          el("div", {
            class: "route-hint-cue",
            text: `怎么走：${nextStop.walkingCue}`,
          }),
          transit ? el("div", { class: "route-hint-transit", text: transit }) : null,
          nextStop.earbudTip
            ? el("div", { class: "route-hint-tip", text: `看点提示：${nextStop.earbudTip}` })
            : null,
          nextStop.advisory
            ? el("div", { class: "route-hint-advisory", text: `2026 提醒：${nextStop.advisory}` })
            : null,
          el("div", { class: "route-hint-actions" }, [
            el(
              "button",
              {
                class: "pill-btn pill-btn-gold pill-btn-sm",
                type: "button",
                onClick: () => {
                  if (currentStop) this.ctx.markStopCompleted(currentStop.step);
                  this.ctx.goToRoom(nextStop.room, "route_next");
                },
              },
              [`前往 Salle ${nextStop.room} →`]
            ),
            el(
              "button",
              {
                class: "pill-btn pill-btn-ghost pill-btn-sm",
                type: "button",
                onClick: () => this.ctx.openRouteDrawer("tour"),
              },
              [`查看全程 ${totalStops} 站`]
            ),
          ]),
        ])
      );
    }

    return box;
  }

  #renderArtworkSection(host, room, allRoomArts, langMode, isClosed) {
    clear(host);
    if (isClosed) {
      host.appendChild(
        el("div", { class: "card" }, [
          el("div", { class: "section-eyebrow", text: "2026 闭馆提醒" }),
          el("div", {
            style: { fontSize: "14px", marginBottom: "10px" },
            text: room.advisory || "该展厅当前处于闭馆状态，请点上方推荐下一站或相邻开放展厅继续游览。",
          }),
          el(
            "button",
            {
              class: "pill-btn pill-btn-gold pill-btn-sm",
              type: "button",
              onClick: () => this.ctx.openRouteDrawer("tour"),
            },
            ["打开精选路线"]
          ),
        ])
      );
      return;
    }

    const q = this.inRoomFilter.trim().toLowerCase();
    const filteredArts = !q
      ? allRoomArts
      : allRoomArts.filter((a, idx) => {
          const hay = `${idx + 1} #${idx + 1} ${a.id} ${a.ark} ${a.titleZh || ""} ${a.titleEn || ""} ${a.titleOfficial || ""} ${a.artistZh || ""} ${a.artistEn || ""} ${a.artist || ""}`.toLowerCase();
          return hay.includes(q);
        });

    if (this.focusedCatalogItem && String(this.focusedCatalogItem.room) === String(room.room)) {
      const ci = this.focusedCatalogItem;
      host.appendChild(
        el("article", { class: "card card-gold" }, [
          el("div", { class: "section-eyebrow", text: `官方馆藏名录 · Salle ${room.room}` }),
          el("h2", { class: "serif-title art-header-title", text: ci.titleOfficial || ci.titleZh }),
          el("div", {
            class: "art-header-meta",
            text: `${ci.artist || "佚名"}${ci.date ? ` · ${ci.date}` : ""} · ${ci.id}`,
          }),
          el("div", {
            class: "field-hint",
            style: { marginBottom: "10px" },
            text: "已将本件馆藏绑定到当前对话上下文，可直接打字、拍照或开 Live 追问详情。",
          }),
          el("div", { class: "art-action-row", style: { marginBottom: "0" } }, [
            el(
              "button",
              {
                class: "pill-btn pill-btn-gold pill-btn-sm",
                type: "button",
                onClick: () => this.openChatSheet(),
              },
              ["💬 打开本展品专属对话"]
            ),
            allRoomArts.length
              ? el(
                  "button",
                  {
                    class: "pill-btn pill-btn-ghost pill-btn-sm",
                    type: "button",
                    onClick: () => {
                      this.focusedCatalogItem = null;
                      this.highlightedCatalogArk = "";
                      this.ctx.onArtworkFocus(allRoomArts[0]);
                      this.render();
                    },
                  },
                  ["← 返回本厅精选"]
                )
              : null,
          ]),
        ])
      );
      if (allRoomArts.length === 0) {
        host.appendChild(this.#renderCatalogFallbackCard(room, q));
      }
      return;
    }

    if (filteredArts.length > 0) {
      let current =
        filteredArts.find((a) => a.id === this.selectedArtworkId) || filteredArts[0];
      if (this.selectedArtworkId !== current.id) {
        this.selectedArtworkId = current.id;
        this.activeHotspotIdx = 0;
        this.openQaIdx.clear();
        this.ctx.onArtworkFocus(current);
      }

      if (filteredArts.length > 1 || q) {
        host.appendChild(
          el(
            "div",
            { class: "artwork-deck", role: "listbox", "aria-label": "本厅作品横向列表" },
            filteredArts.map((art, idx) =>
              el(
                "button",
                {
                  class: `art-thumb-card ${art.id === current.id ? "active" : ""} ${art.availability2026?.status === "on_loan" ? "is-loaned" : ""}`,
                  type: "button",
                  onClick: () => {
                    this.selectedArtworkId = art.id;
                    this.activeTier = "hook";
                    this.activeHotspotIdx = 0;
                    this.openQaIdx.clear();
                    this.pendingPhotoB64 = "";
                    this.ctx.onArtworkFocus(art);
                    this.#renderArtworkSection(host, room, allRoomArts, langMode, isClosed);
                    this.renderChatSheet();
                    this.renderDock();
                  },
                },
                [
                  el("div", { class: "art-thumb-img-wrap" }, [
                    el("img", {
                      class: "art-thumb-img",
                      src: art.thumb || "./assets/icons/icon.svg",
                      alt: langMode === "en" ? art.titleEn || art.titleZh : art.titleZh || art.titleEn,
                      loading: "lazy",
                    }),
                    el("span", { class: "art-thumb-idx", text: `#${idx + 1}` }),
                    el("div", { class: "art-thumb-badges" }, [
                      art.isDec2026Special ? el("span", { class: "art-thumb-special-tag", text: "2026" }) : null,
                      art.audioUrl ? el("span", { class: "art-thumb-audio-tag", style: { position: "static" }, text: "HD" }) : null,
                    ]),
                    art.availability2026?.status === "on_loan"
                      ? el("span", { class: "art-thumb-loan-tag", text: "✈️ 借展" })
                      : null,
                  ]),
                  el("div", { class: "art-thumb-caption" }, [
                    el("div", {
                      class: "art-thumb-title",
                      text: langMode === "en" ? art.titleEn || art.titleZh : art.titleZh || art.titleEn,
                    }),
                  ]),
                ]
              )
            )
          )
        );
      }

      host.appendChild(this.#renderMasterpieceCard(current, room, langMode));
    } else {
      host.appendChild(this.#renderCatalogFallbackCard(room, q));
    }
  }

  #renderMasterpieceCard(art, room, langMode) {
    const hotspots = Array.isArray(art.hotspots) ? art.hotspots : [];
    const activeSpot = hotspots[this.activeHotspotIdx] || null;
    const qaList = Array.isArray(art.qa) ? art.qa : [];
    const isVisited = this.ctx.isArtworkVisited(art.id);
    const audioLang = langMode === "en" ? "en" : "zh";
    const hasOfflineMp3 = audioLang === "zh" ? Boolean(art.audioUrl) : Boolean(art.audioUrlEn);
    const nextHighlight = this.ctx.getNextHighlightArtwork(art);

    const media = el("div", { class: "hero-art-media" }, [
      el("div", { class: "hero-art-frame" }, [
        el("img", {
          src: art.thumb || "./assets/icons/icon.svg",
          alt: langMode === "en" ? art.titleEn || art.titleZh : art.titleZh || art.titleEn,
        }),
        ...hotspots.map((hs, idx) =>
          el(
            "button",
            {
              class: `hotspot-pin ${idx === this.activeHotspotIdx ? "active" : ""}`,
              type: "button",
              style: {
                left: `${Math.max(7, Math.min(93, (hs.x || 0.5) * 100))}%`,
                top: `${Math.max(8, Math.min(92, (hs.y || 0.5) * 100))}%`,
              },
              "aria-label": `Detail ${idx + 1}`,
              onClick: () => {
                this.activeHotspotIdx = idx;
                this.render();
              },
            },
            [String(idx + 1)]
          )
        ),
      ]),
    ]);

    const spotTitle = activeSpot
      ? langMode === "en"
        ? activeSpot.labelEn || activeSpot.label
        : langMode === "bi"
        ? `${activeSpot.label} · ${activeSpot.labelEn || ""}`
        : activeSpot.label
      : "";
    const spotNote = activeSpot
      ? langMode === "en"
        ? activeSpot.noteEn || activeSpot.note
        : langMode === "bi"
        ? `${activeSpot.note}\n${activeSpot.noteEn || ""}`
        : activeSpot.note
      : "";

    const primaryTitle = langMode === "en" ? art.titleEn || art.titleZh : art.titleZh || art.titleEn;
    const secondaryTitle =
      langMode === "bi"
        ? art.titleEn || art.titleOfficial
        : langMode === "en"
        ? art.titleZh
        : art.titleEn;

    const storyZh = art[this.activeTier] || art.story || art.hook || "";
    const tierEnMap = { hook: art.hookEn, story: art.storyEn, details: art.detailsEn };
    const storyEn = tierEnMap[this.activeTier] || art.storyEn || art.hookEn || "";

    const nextTitle = nextHighlight
      ? langMode === "en"
        ? nextHighlight.artwork.titleEn || nextHighlight.artwork.titleZh
        : nextHighlight.artwork.titleZh || nextHighlight.artwork.titleEn
      : "";
    const nextBtnText = nextHighlight
      ? langMode === "en"
        ? nextHighlight.sameRoom
          ? `Next: ${nextTitle.slice(0, 14)} →`
          : `Next: ${nextTitle.slice(0, 12)} (Rm ${nextHighlight.artwork.room}) →`
        : nextHighlight.sameRoom
        ? `下一幅：${nextTitle.slice(0, 10)} →`
        : `下一热点：${nextTitle.slice(0, 8)} (${nextHighlight.artwork.room}室) →`
      : null;

    const avail = art.availability2026;
    const loanAlert =
      avail && (avail.status === "on_loan" || avail.status === "verify_loan")
        ? el("div", { class: `loan-alert-card ${avail.status === "verify_loan" ? "is-verify" : ""}` }, [
            el("div", {
              class: "loan-alert-title",
              text: `${avail.badge || "⚠️ 借展提醒"} · ${avail.destination || ""}（${avail.dates || ""}）`,
            }),
            avail.tip ? el("div", { class: "loan-alert-tip", text: avail.tip }) : null,
          ])
        : avail?.tip
        ? el("div", { class: "dec2026-banner is-special", style: { marginBottom: "10px", marginTop: "0" }, text: `${avail.badge} · ${avail.tip}` })
        : art.specialBadge
        ? el("div", { class: "dec2026-banner", style: { marginBottom: "10px", marginTop: "0" }, text: art.specialBadge })
        : null;

    return el("article", { class: "card" }, [
      loanAlert,
      media,
      activeSpot
        ? el("div", { class: "hotspot-callout" }, [
            el("strong", { text: `${langMode === "en" ? "Detail" : "看点"} ${this.activeHotspotIdx + 1} · ${spotTitle}：` }),
            el("span", { style: { whiteSpace: "pre-line" }, text: spotNote }),
          ])
        : null,
      el("h2", { class: "serif-title art-header-title", text: primaryTitle }),
      secondaryTitle ? el("div", { class: "art-header-subtitle", text: secondaryTitle }) : null,
      el("div", {
        class: "art-header-meta",
        text:
          langMode === "en"
            ? `${art.artistEn || art.artist || "Unknown"} · ${art.date || ""} · ${art.periodEn || art.period || ""}`
            : `${art.artistZh || art.artist || "佚名"} · ${art.date || ""} · ${art.period || ""}`,
      }),
      art.pronunciationHint
        ? el("div", { class: "art-pronunciation", text: `${art.pronunciationHint} · ${art.id}` })
        : null,
      // Consolidated 3-button action bar (Listen + Visited + Next Highlight Artwork!)
      el("div", { class: "art-action-row" }, [
        el(
          "button",
          {
            class: "pill-btn pill-btn-gold",
            type: "button",
            onClick: () => this.ctx.playArtwork(art, "full", audioLang),
          },
          [
            audioLang === "en"
              ? "🎧 Listen (EN)"
              : hasOfflineMp3
              ? "🎧 听语音讲解"
              : "🎧 听语音 (TTS)",
          ]
        ),
        el(
          "button",
          {
            class: "pill-btn pill-btn-ghost",
            type: "button",
            onClick: () => {
              this.ctx.toggleArtworkVisited(art.id);
              this.render();
            },
          },
          [langMode === "en" ? (isVisited ? "✓ Seen" : "+ Check in") : isVisited ? "✓ 已看" : "+ 打卡"]
        ),
        nextHighlight
          ? el(
              "button",
              {
                class: "pill-btn pill-btn-next",
                type: "button",
                onClick: () => {
                  this.ctx.markArtworkVisited(art.id);
                  this.ctx.openArtwork(nextHighlight.artwork);
                  if (!nextHighlight.sameRoom && nextHighlight.walkingCue) {
                    showToast(`前往 ${nextHighlight.artwork.room} 室：${nextHighlight.walkingCue}`, 5000);
                  }
                },
              },
              [nextBtnText]
            )
          : null,
      ]),
      el("div", { class: "tier-tabs", role: "tablist" }, [
        this.#tierTab("hook", langMode === "en" ? "30s Hook" : "30s 引入"),
        this.#tierTab("story", langMode === "en" ? "90s Story" : "90s 深度故事"),
        this.#tierTab("details", langMode === "en" ? "30s Details" : "30s 视觉寻宝"),
      ]),
      langMode !== "en" ? el("p", { class: "story-body", text: storyZh }) : null,
      langMode !== "zh" && storyEn
        ? el("p", {
            class: langMode === "bi" ? "story-body-en" : "story-body",
            text: storyEn,
          })
        : null,
      qaList.length
        ? el("div", {}, [
            el("div", {
              class: "qa-section-title",
              text: langMode === "en" ? "Instant Offline Q&A" : "离线秒答追问",
            }),
            el(
              "div",
              { class: "qa-chips" },
              qaList.map((qa, idx) => {
                const isOpen = this.openQaIdx.has(idx);
                const qText = langMode === "en" ? qa.qEn || qa.q : langMode === "bi" ? `${qa.q} / ${qa.qEn || ""}` : qa.q;
                const aText = langMode === "en" ? qa.aEn || qa.a : qa.a;
                return el("div", { class: "qa-chip-card" }, [
                  el(
                    "button",
                    {
                      class: "qa-chip-btn",
                      type: "button",
                      onClick: () => {
                        if (isOpen) this.openQaIdx.delete(idx);
                        else this.openQaIdx.add(idx);
                        this.render();
                      },
                    },
                    [el("span", { text: qText }), el("span", { text: isOpen ? "−" : "+" })]
                  ),
                  isOpen
                    ? el("div", { class: "qa-chip-answer" }, [
                        el("div", { text: aText }),
                        langMode === "bi" && qa.aEn
                          ? el("div", { class: "story-body-en", style: { marginBottom: "6px" }, text: qa.aEn })
                          : null,
                        el(
                          "button",
                          {
                            class: "pill-btn pill-btn-sm",
                            type: "button",
                            style: { marginTop: "6px" },
                            onClick: () => this.ctx.audioPlayer.speakText(qText, aText, audioLang),
                          },
                          [langMode === "en" ? "🔊 Read aloud" : "🔊 朗读"]
                        ),
                      ])
                    : null,
                ]);
              })
            ),
          ])
        : null,
    ]);
  }

  #tierTab(id, label) {
    return el(
      "button",
      {
        class: `tier-tab ${this.activeTier === id ? "active" : ""}`,
        type: "button",
        role: "tab",
        "aria-selected": String(this.activeTier === id),
        onClick: () => {
          this.activeTier = id;
          this.render();
        },
      },
      [label]
    );
  }

  #renderCatalogFallbackCard(room, filterQ) {
    const listHost = el("div", { class: "search-result-list" }, [
      el("div", { class: "field-hint", text: `正在读取本厅馆藏名录（全馆 ${this.ctx.museum?.totalCatalogLabel || ""} 件）...` }),
    ]);

    const fillRows = (rows) => {
      clear(listHost);
      let items = rows;
      if (filterQ) {
        items = rows.filter((it) =>
          `${it.title} ${it.artist} ${it.id} ${it.ark}`.toLowerCase().includes(filterQ)
        );
      }
      if (this.highlightedCatalogArk) {
        items = items.slice().sort((a, b) =>
          a.ark === this.highlightedCatalogArk ? -1 : b.ark === this.highlightedCatalogArk ? 1 : 0
        );
      }
      if (!items.length) {
        listHost.appendChild(
          el("div", { class: "field-hint", text: "本厅无匹配藏品，点左上角展厅胶囊可搜全馆或切厅。" })
        );
        return;
      }
      for (const item of items.slice(0, 35)) {
        const isHl = this.highlightedCatalogArk && item.ark === this.highlightedCatalogArk;
        listHost.appendChild(
          el(
            "button",
            {
              class: `search-result-row ${isHl ? "highlighted" : ""}`,
              type: "button",
              onClick: () => {
                this.focusCatalogEntry(item);
                this.openChatSheet();
                showToast(`已锁定《${item.title.slice(0, 20)}》，可在底部提问或拍照`);
              },
            },
            [
              el("div", {}, [
                el("div", { style: { fontWeight: "600", fontSize: "13px" }, text: item.title || item.id }),
                el("div", {
                  class: "field-hint",
                  text: `${item.artist || "佚名"}${item.date ? ` · ${item.date}` : ""} · ${item.id}`,
                }),
              ]),
              el("span", { class: "room-pill-wing", text: "对话 →" }),
            ]
          )
        );
      }
    };

    const opMuseumId = this.ctx.museum?.id || "";
    const cached = this.roomCatalogCache.get(room.room);
    if (cached) {
      fillRows(cached);
    } else {
      this.ctx.catalog.getCatalogEntriesForRoom(room.room, 80).then((rows) => {
        if ((this.ctx.museum?.id || "") !== opMuseumId) return;
        this.roomCatalogCache.set(room.room, rows);
        fillRows(rows);
      });
    }

    return el("div", { class: "card" }, [
      el("div", { class: "section-eyebrow", text: "官方在展名录" }),
      el("h2", {
        class: "serif-title",
        style: { margin: "0 0 6px 0", fontSize: "17px" },
        text: `Salle ${room.room} 藏品清单`,
      }),
      el("div", {
        class: "field-hint",
        style: { marginBottom: "8px" },
        text: "点任意展品锁定上下文，直接用底部输入框打字、开 📷 拍画或切 🎙️ Live 聊天。",
      }),
      listHost,
    ]);
  }

  /* ---------- Slide-Up Unified Conversation & Camera Overlay ---------- */

  renderChatSheet({ stickToBottom = false } = {}) {
    if (!this.sheetEl) return;

    const art = this.getActiveArtwork();
    const room = this.ctx.positioning.getRoom();
    const chatKey = this.getActiveChatKey();
    const history = this.ctx.getArtworkChat(chatKey);
    const prefs = this.ctx.getPrefs();
    const artLabel = art ? art.titleZh || art.titleEn : `Salle ${room?.room || ""}`;

    const hadFeed = Boolean(this.feedEl && this.feedEl.isConnected);
    const prevScrollTop = hadFeed ? this.feedEl.scrollTop : 0;
    const wasNearBottom = hadFeed
      ? this.feedEl.scrollHeight - this.feedEl.scrollTop - this.feedEl.clientHeight < 80
      : true;
    const keyChanged = chatKey !== this.lastRenderedChatKey;
    this.lastRenderedChatKey = chatKey;

    clear(this.sheetEl);
    this.sheetEl.classList.toggle("is-open", this.chatOpen);

    // Collapsed Peek Handle Bar (Swipe UP or tap to expand!)
    if (!this.chatOpen) {
      this.feedEl = null;
      const peek = el(
        "button",
        {
          class: `chat-peek-bar ${this.liveActive ? "is-live" : ""}`,
          type: "button",
          "aria-label": "上滑或点击展开本作品对话记录",
          onClick: () => this.openChatSheet(),
        },
        [
          el("span", { class: "chat-drag-pill", "aria-hidden": "true" }),
          el("span", {
            class: "chat-peek-text",
            text: this.liveActive
              ? `🟢 Live 自由对话中 · 《${artLabel}》 · 上滑看字幕`
              : history.length
              ? `💬 《${artLabel}》专属对话（${history.length} 条）· 上滑展开`
              : `▲ 上滑打开《${artLabel}》对话与字幕`,
          }),
        ]
      );
      this.#attachVerticalSwipe(peek, { onSwipeUp: () => this.openChatSheet() });
      this.sheetEl.appendChild(peek);
      return;
    }

    // Expanded Slide-Up Overlay Header (Swipe DOWN to hide!)
    const modeTag = this.liveActive
      ? this.thinkingActive
        ? "🧠 思考中"
        : "🟢 Live"
      : prefs.execMode === "local"
      ? "⚡ 本地离线"
      : "☁️ Gemini 4";

    const header = el("div", { class: "chat-sheet-header" }, [
      el("div", { class: "chat-sheet-grab-area" }, [
        el("span", { class: "chat-drag-pill", "aria-hidden": "true" }),
        el("div", { class: "chat-sheet-title-row" }, [
          el("span", { class: "chat-sheet-title", text: `《${artLabel}》` }),
          el("span", { class: `chat-mode-tag ${this.liveActive ? "is-live" : ""}`, text: modeTag }),
        ]),
      ]),
      el("div", { class: "chat-sheet-controls" }, [
        this.liveActive && this.ctx.live.micOpen
          ? el(
              "button",
              {
                id: "live-mic-toggle",
                class: "pill-btn pill-btn-sm",
                type: "button",
                onClick: () => {
                  const nextMuted = !this.ctx.live.micMuted;
                  this.ctx.live.setMicMuted(nextMuted);
                  showToast(nextMuted ? "已静音麦克风" : "已恢复收音");
                },
              },
              [this.ctx.live.micMuted ? "🔇 已静音" : "🎙️ 收音中"]
            )
          : null,
        history.length
          ? el(
              "button",
              {
                class: "pill-btn pill-btn-sm",
                type: "button",
                onClick: () => {
                  this.ctx.clearArtworkChat(chatKey);
                  this.renderChatSheet();
                },
              },
              ["清空"]
            )
          : null,
        el(
          "button",
          {
            class: "pill-btn pill-btn-sm pill-btn-ghost",
            type: "button",
            onClick: () => this.closeChatSheet(),
          },
          ["▾ 收起"]
        ),
      ]),
    ]);
    this.#attachVerticalSwipe(header, { onSwipeDown: () => this.closeChatSheet() });
    this.sheetEl.appendChild(header);

    // Optional Compact Camera Viewfinder (ONLY when user tapped bottom-left 📷!)
    if (this.cameraOpen) {
      this.sheetEl.appendChild(this.#renderCompactCameraInSheet(room));
    }

    const liveStatus = this.liveActive ? (this.thinkingActive ? "🧠 思考中…" : this.liveStatusText) : "";
    if (liveStatus) {
      this.sheetEl.appendChild(el("div", { class: "chat-live-status", text: liveStatus }));
    }

    // Unified Scrolling Transcript Feed (Text/ASR + Photo + Local Match + Live Voice!)
    const feed = el("div", { class: "chat-sheet-feed" });
    this.feedEl = feed;

    if (!history.length && !this.liveActive) {
      feed.appendChild(
        el("div", {
          class: "chat-empty-hint",
          text:
            prefs.execMode === "local"
              ? `当前为【本地离线模式】：点左下角 📷 可离线识图跳进画作主界面，或在下方直接输入关键词搜索本作品与全馆 ${this.ctx.museum?.totalCatalogLabel || ""} 件藏品。`
              : `已独立绑定《${artLabel}》档案（主键 ${chatKey}）。直接打字、点 🎤 语音转文字、发图，或点右下角 🎙️ Live 连续自由对话，全部记录会无缝接续在这里。`,
        })
      );
    }

    for (const msg of history) {
      feed.appendChild(this.#buildBubble(msg, chatKey));
    }

    this.sheetEl.appendChild(feed);
    const pinBottom = stickToBottom || wasNearBottom || !hadFeed || keyChanged;
    const applyScroll = () => {
      if (this.feedEl !== feed) return;
      feed.scrollTop = pinBottom ? feed.scrollHeight : prevScrollTop;
    };
    // Apply right away so a second render in the same tick reads the real position,
    // then once more after layout settles.
    applyScroll();
    window.requestAnimationFrame(applyScroll);
  }

  #buildBubble(msg, chatKey) {
    const art = this.getActiveArtwork();
    const room = this.ctx.positioning.getRoom();
    const prefs = this.ctx.getPrefs();
    const audioLang = prefs.langMode === "en" ? "en" : "zh";
    const artLabel = art ? art.titleZh || art.titleEn : `Salle ${room?.room || ""}`;

    const sourceLabel =
      msg.role === "user"
        ? "你"
        : msg.source === "local"
        ? "本地识图/搜索"
        : msg.source === "live"
        ? "Gemini 4 Live"
        : "Gemini 4";
    const statusSuffix =
      msg.status === "streaming"
        ? msg.role === "user"
          ? " · 语音识别中"
          : " · 实时字幕"
        : msg.status === "interrupted"
        ? " · 已打断"
        : "";
    const metaText = `${sourceLabel} · ${msg.time || ""}${msg.hasImage ? " · 📷 附图" : ""}${statusSuffix}`;

    const bubbleChildren = [el("div", { class: "chat-bubble-meta", text: metaText })];

    if (msg.thumb) {
      bubbleChildren.push(
        el("img", { class: "chat-thumb", src: msg.thumb, alt: "附图缩略图" })
      );
    }

    if (msg.status === "pending") {
      bubbleChildren.push(el("div", { style: { whiteSpace: "pre-line" }, text: "思考中…" }));
    } else if (msg.status === "error") {
      bubbleChildren.push(
        el("div", { style: { whiteSpace: "pre-line" }, text: msg.error || "请求失败，请重试。" })
      );
      const errBtns = [
        el(
          "button",
          {
            class: "pill-btn pill-btn-gold pill-btn-sm",
            type: "button",
            onClick: () => this.ctx.retryChatMessage(chatKey, msg.id),
          },
          ["重试"]
        ),
      ];
      if (msg.errorCode === "NO_KEY" || msg.errorCode === "AUTH") {
        errBtns.push(
          el(
            "button",
            {
              class: "pill-btn pill-btn-sm pill-btn-ghost",
              type: "button",
              onClick: () => this.ctx.openSettings(),
            },
            ["去设置"]
          )
        );
      }
      bubbleChildren.push(el("div", { class: "chat-error-actions" }, errBtns));
    } else {
      const bodyText = msg.status === "streaming" ? msg.text || "…" : msg.text;
      bubbleChildren.push(el("div", { style: { whiteSpace: "pre-line" }, text: bodyText }));
    }

    if (Array.isArray(msg.visualMatches) && msg.visualMatches.length) {
      const matchRow = el(
        "div",
        { class: "match-chip-list" },
        msg.visualMatches.map((m) =>
          el(
            "button",
            {
              class: "pill-btn pill-btn-gold pill-btn-sm",
              type: "button",
              onClick: () => {
                const target = this.ctx.catalog.getMasterpieceById(m.id);
                if (target) {
                  this.ctx.openArtwork(target);
                  this.closeChatSheet();
                }
              },
            },
            [`🎯 进入《${m.title}》(${m.room}室 · ${m.confidencePct}%)`]
          )
        )
      );
      bubbleChildren.push(matchRow);

      const retryPhoto = this.ctx.conversation?.getPhoto(msg.id);
      if (retryPhoto && msg.source === "local") {
        bubbleChildren.push(
          el(
            "button",
            {
              class: "pill-btn pill-btn-sm pill-btn-ghost",
              type: "button",
              style: { marginTop: "6px" },
              onClick: async () => {
                this.ctx.updatePrefs({ execMode: "api", offlineLock: false });
                await this.#identifyPhoto(retryPhoto, { forceApi: true });
              },
            },
            ["☁️ 没认对？切 API 重新识图"]
          )
        );
      }
    } else if (msg.matchedArtworkId && msg.matchedArtworkId !== art?.id) {
      const target = this.ctx.catalog.getMasterpieceById(msg.matchedArtworkId);
      if (target) {
        bubbleChildren.push(
          el(
            "button",
            {
              class: "pill-btn pill-btn-gold pill-btn-sm",
              type: "button",
              style: { marginTop: "6px" },
              onClick: () => {
                this.ctx.openArtwork(target);
                this.closeChatSheet();
              },
            },
            [`🎯 进入《${target.titleZh || target.titleEn}》主界面`]
          )
        );
      }
    }

    if (
      msg.role === "model" &&
      msg.source !== "live" &&
      (msg.status === "done" || msg.status === "interrupted") &&
      !msg.noCaption &&
      msg.text
    ) {
      bubbleChildren.push(
        el(
          "button",
          {
            class: "pill-btn pill-btn-sm",
            type: "button",
            style: { marginTop: "6px" },
            onClick: () => this.ctx.audioPlayer.speakText(artLabel, msg.text, audioLang),
          },
          ["🔊 朗读"]
        )
      );
    }

    const classes = [
      "chat-bubble",
      msg.role === "user" ? "chat-bubble-user" : "chat-bubble-model",
      msg.status === "pending" ? "chat-bubble-pending" : "",
      msg.status === "streaming" ? "chat-bubble-streaming" : "",
      msg.status === "error" ? "chat-bubble-error" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return el(
      "div",
      {
        class: classes,
        "data-msg-id": msg.id,
        "data-role": msg.role,
        "data-status": msg.status || "done",
      },
      bubbleChildren
    );
  }

  #renderCompactCameraInSheet(room) {
    const locked = this.ctx.camera.noPhotoLocked;
    const camOn = this.ctx.camera.active;
    const isLocal = this.ctx.getPrefs().execMode === "local";

    return el("div", { class: "sheet-camera-box" }, [
      el("div", { class: "sheet-camera-viewport" }, [
        this.videoEl,
        camOn ? el("div", { class: "inline-camera-reticle", "aria-hidden": "true" }) : null,
        el("div", { class: "inline-camera-hud" }, [
          el("span", {
            class: "lens-status-chip",
            text: locked
              ? "🔒 禁拍隐私锁已开启（点右侧解锁恢复镜头）"
              : this.ctx.live.isConnected() && camOn
              ? `🟢 1fps 实时传给 Live · Salle ${room?.room || ""}`
              : camOn
              ? `📷 ${isLocal ? "本地离线识图" : "API 图解"} · Salle ${room?.room || ""}`
              : "📷 镜头准备中",
          }),
          el("div", { style: { display: "flex", gap: "4px" } }, [
            el(
              "button",
              {
                class: "pill-btn pill-btn-sm",
                type: "button",
                onClick: async () => {
                  const next = !this.ctx.camera.noPhotoLocked;
                  this.ctx.updatePrefs({ noPhotoLock: next });
                  if (!next && this.cameraOpen) {
                    await this.openCameraInline({ synthetic: this.cameraSynthetic });
                  } else {
                    this.renderChatSheet();
                    this.renderDock();
                  }
                },
              },
              [locked ? "🔒 禁拍" : "🔓"]
            ),
            el(
              "button",
              {
                class: "pill-btn pill-btn-sm",
                type: "button",
                onClick: () => this.closeCameraInline(),
              },
              ["✕"]
            ),
          ]),
        ]),
      ]),
      el("div", { class: "inline-camera-actions" }, [
        el(
          "button",
          {
            class: "pill-btn pill-btn-gold pill-btn-sm",
            type: "button",
            disabled: !camOn || this.asking,
            onClick: async () => {
              const b64 = this.ctx.camera.captureJpegBase64(768, 0.72);
              if (b64) await this.#identifyPhoto(b64);
            },
          },
          [isLocal ? "🔍 本地拍画识图" : "🔍 API 拍画识图"]
        ),
        el(
          "button",
          {
            class: "pill-btn pill-btn-sm",
            type: "button",
            disabled: !camOn,
            onClick: async () => {
              const b64 = this.ctx.camera.captureJpegBase64(768, 0.72);
              if (!b64) return;
              if (this.ctx.live.isConnected()) {
                const ok = await this.ctx.sendLiveMessage({ text: "", photoB64: b64 });
                if (!ok) showToast("Live 连接不稳定，这张没发出去，请再试一次。");
              } else {
                this.attachPhoto(b64);
              }
            },
          },
          [this.ctx.live.isConnected() ? "📸 给 Live 看这张" : "📎 拍照附到输入框"]
        ),
      ]),
    ]);
  }

  /* ---------- Persistent Unified Bottom Composer Bar ---------- */

  attachPhoto(b64) {
    if (!b64) return;
    this.pendingPhotoB64 = b64;
    this.openChatSheet();
    showToast("照片已就绪：可点「识图」识别作品，或直接提问");
    this.renderDock();
  }

  #buildDockOnce() {
    if (this.dockBuilt && this.dockEl.firstChild) return;
    clear(this.dockEl);

    this.voiceLabelEl = el("span", { text: "" });
    this.voiceLevelFillEl = el("div", { class: "composer-voice-level-fill", style: { width: "0%" } });
    this.voiceStatusEl = el("div", { class: "composer-voice-status hidden" }, [
      this.voiceLabelEl,
      el("div", { class: "composer-voice-level" }, [this.voiceLevelFillEl]),
    ]);

    this.attachThumbEl = el("img", {
      class: "attach-thumb",
      src: "",
      alt: "待发送现场照片",
    });
    this.attachHintEl = el("span", {
      class: "field-hint",
      style: { margin: "0", flex: "1", color: "#E2C07A" },
    });
    this.attachIdentifyBtn = el(
      "button",
      {
        class: "pill-btn pill-btn-gold pill-btn-sm",
        type: "button",
        onClick: async () => {
          const b64 = this.pendingPhotoB64;
          this.pendingPhotoB64 = "";
          this.renderDock();
          await this.#identifyPhoto(b64);
        },
      },
      ["🔍 识图"]
    );
    const attachClearBtn = el(
      "button",
      {
        class: "pill-btn pill-btn-sm",
        type: "button",
        onClick: () => {
          this.pendingPhotoB64 = "";
          this.renderDock();
        },
      },
      ["✕"]
    );
    this.attachRowEl = el(
      "div",
      { id: "composer-attach-row", class: "composer-attach-row hidden" },
      [this.attachThumbEl, this.attachHintEl, this.attachIdentifyBtn, attachClearBtn]
    );

    this.fileInputEl = el("input", {
      id: "composer-photo-file",
      name: "photoFile",
      type: "file",
      accept: "image/*",
      class: "hidden",
    });
    this.fileInputEl.addEventListener("change", () => {
      const file = this.fileInputEl.files?.[0];
      this.fileInputEl.value = "";
      if (!file) return;
      this.#compressImageFile(file).then((b64) => {
        if (!b64) {
          showToast("无法读取该图片，请换一张清晰照片重试");
          return;
        }
        this.attachPhoto(b64);
      });
    });

    this.cameraBtnEl = el(
      "button",
      {
        id: "composer-camera-btn",
        class: "composer-icon-btn",
        type: "button",
        "aria-label": "开关摄像头取景与识图",
        onClick: () => {
          if (this.cameraOpen) this.closeCameraInline();
          else this.openCameraInline();
        },
      },
      ["📷"]
    );

    this.albumBtnEl = el(
      "button",
      {
        id: "composer-album-btn",
        class: "composer-icon-btn",
        type: "button",
        "aria-label": "从相册选图或拍照",
        onClick: () => this.fileInputEl.click(),
      },
      ["🖼️"]
    );

    this.inputEl = el("input", {
      id: "unified-composer-input",
      name: "artworkQuestion",
      class: "composer-inner-input",
      type: "text",
      value: this.composerDraft,
    });
    this.inputEl.addEventListener("input", () => {
      this.composerDraft = this.inputEl.value;
    });
    this.inputEl.addEventListener("focus", () => {
      if (this.ctx.getArtworkChat(this.getActiveChatKey()).length > 0 && !this.chatOpen) {
        this.openChatSheet();
      }
    });
    this.inputEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.isComposing && ev.keyCode !== 229) {
        ev.preventDefault();
        this.#submitUnifiedMessage(this.inputEl.value);
      }
    });

    this.asrBtnEl = el(
      "button",
      {
        id: "composer-asr-btn",
        class: "composer-inline-btn",
        type: "button",
        "aria-label": "语音输入转文字 (ASR)",
        onClick: () => this.#handleVoiceNoteClick(),
      },
      ["🎤"]
    );

    this.sendBtnEl = el(
      "button",
      {
        id: "composer-send-btn",
        class: "composer-send-btn",
        type: "button",
        "aria-label": "发送消息",
        onClick: () => this.#submitUnifiedMessage(this.inputEl.value),
      },
      ["➤"]
    );

    this.liveBtnEl = el(
      "button",
      {
        id: "composer-live-btn",
        class: "pill-btn pill-btn-sm pill-btn-live",
        type: "button",
        onClick: () => this.toggleLiveMode(),
      },
      ["🎙️ Live"]
    );

    this.dockEl.appendChild(this.voiceStatusEl);
    this.dockEl.appendChild(this.attachRowEl);
    this.dockEl.appendChild(
      el("div", { class: "composer-row" }, [
        this.fileInputEl,
        this.cameraBtnEl,
        this.albumBtnEl,
        el("div", { class: "composer-input-pill" }, [this.inputEl, this.asrBtnEl, this.sendBtnEl]),
        this.liveBtnEl,
      ])
    );
    this.dockBuilt = true;
  }

  renderDock() {
    if (!this.dockEl) return;
    this.#buildDockOnce();

    const isLocal = this.ctx.getPrefs().execMode === "local";
    const hasPhoto = Boolean(this.pendingPhotoB64);
    this.attachRowEl.classList.toggle("hidden", !hasPhoto);
    if (hasPhoto) {
      const wantSrc = `data:image/jpeg;base64,${this.pendingPhotoB64}`;
      if (this.attachThumbEl.getAttribute("src") !== wantSrc) {
        this.attachThumbEl.setAttribute("src", wantSrc);
      }
      this.attachHintEl.textContent = isLocal
        ? "已选照片：可直接点「识图」离线匹配作品"
        : "已附带照片：打字或语音发送给 Gemini 4 图解";
      this.attachIdentifyBtn.disabled = this.asking;
    }

    this.cameraBtnEl.classList.toggle("active", this.cameraOpen);
    this.inputEl.placeholder = this.liveActive
      ? "Live 中，也可打字…"
      : isLocal
      ? "离线搜索展品…"
      : "问问眼前这件作品…";

    this.asrBtnEl.classList.toggle("hidden", this.liveActive);
    this.asrBtnEl.classList.toggle("is-recording", this.asrListening);
    this.asrBtnEl.disabled = this.voiceNoteTranscribing || (this.voiceNoteBusy && !this.voiceNoteSession);
    this.asrBtnEl.textContent = this.asrListening ? "⏹" : "🎤";

    const showVoiceStatus = Boolean(this.voiceNoteStatus) && !this.liveActive;
    this.voiceStatusEl.classList.toggle("hidden", !showVoiceStatus);
    if (showVoiceStatus) {
      this.voiceLabelEl.textContent = this.voiceNoteStatus;
      this.voiceLevelFillEl.style.width = `${Math.max(4, Math.min(100, Math.round(this.voiceNoteLevel * 400)))}%`;
    }

    this.sendBtnEl.disabled = this.asking;
    this.sendBtnEl.textContent = this.asking ? "…" : "➤";

    this.liveBtnEl.className = `pill-btn pill-btn-sm ${
      this.liveActive ? "pill-btn-live-on" : "pill-btn-live"
    }`;
    this.liveBtnEl.textContent = this.liveActive ? "● 结束" : "🎙️ Live";
    this.liveBtnEl.setAttribute(
      "aria-label",
      this.liveActive ? "结束 Live 连续对话" : "开启免提连续 Gemini 4 Live 对话"
    );
  }

  /* ---------- Unified Message, Photo Recognition & ASR Handlers ---------- */

  async #submitUnifiedMessage(rawText) {
    const q = String(rawText ?? this.inputEl?.value ?? "").trim();
    const photo = this.pendingPhotoB64;
    if ((!q && !photo) || this.asking) return;

    this.composerDraft = "";
    if (this.inputEl) this.inputEl.value = "";
    this.pendingPhotoB64 = "";
    this.chatOpen = true;
    this.renderDock();

    // If Live mode is active, send seamlessly into the live Gemini 4 session!
    if (this.ctx.live.isConnected()) {
      const sent = await this.ctx.sendLiveMessage({ text: q, photoB64: photo });
      if (!sent) {
        // Nothing went out (Live dropped in between): give the draft back.
        if (q && this.inputEl && !this.inputEl.value) {
          this.inputEl.value = q;
          this.composerDraft = q;
        }
        if (photo && !this.pendingPhotoB64) this.pendingPhotoB64 = photo;
        this.renderDock();
        showToast("Live 连接不稳定，这条没发出去，请再发一次。");
      }
      return;
    }

    // If user sent only a photo with no text -> trigger artwork recognition directly
    if (photo && !q) {
      await this.#identifyPhoto(photo);
      return;
    }

    const myEpoch = ++this.askEpoch;
    this.asking = true;
    this.renderDock();
    const art = this.getActiveArtwork();
    try {
      await this.ctx.sendChatMessage({ text: q, photoB64: photo, artwork: art });
    } finally {
      if (myEpoch === this.askEpoch) {
        this.asking = false;
        this.renderDock();
      }
    }
  }

  async #identifyPhoto(jpegBase64, { forceApi = false } = {}) {
    if (!jpegBase64 || this.asking) return;
    const myEpoch = ++this.askEpoch;
    this.asking = true;
    this.chatOpen = true;
    this.renderChatSheet();
    this.renderDock();

    let res = null;
    try {
      res = await this.ctx.identifyArtworkFromPhoto(jpegBase64, { forceApi });
    } finally {
      if (myEpoch === this.askEpoch) {
        this.asking = false;
        this.renderDock();
      }
    }
    if (myEpoch !== this.askEpoch) return;
    if (res && !res.ok && (this.ctx.getPrefs().execMode === "local" || this.ctx.getPrefs().offlineLock)) {
      showToast(res.error || "识图失败", 3500);
    } else if (res?.autoNavigatedArtwork) {
      showToast(
        `🎯 已识别并定位到《${res.autoNavigatedArtwork.titleZh || res.autoNavigatedArtwork.titleEn}》`,
        3000
      );
    }
    this.render();
  }

  #handleVoiceNoteClick() {
    const prefs = this.ctx.getPrefs();
    if (prefs.execMode === "local" || prefs.offlineLock) {
      this.#toggleAsrDictation();
      return;
    }
    this.#toggleApiVoiceNote();
  }

  async #toggleApiVoiceNote() {
    if (this.voiceNoteSession) {
      this.voiceNoteSession.stop();
      return;
    }
    if (this.voiceNoteBusy || this.voiceNoteTranscribing || this.liveActive) return;

    // The tap that starts a recording owns the voice-note UI until it finishes or is superseded
    // (#stopAsrIfActive bumps voiceNoteRun). A superseded run must not touch shared state.
    const myRun = ++this.voiceNoteRun;
    const myEpoch = this.askEpoch;
    const stillMine = () =>
      myRun === this.voiceNoteRun && myEpoch === this.askEpoch && !this.liveActive;
    this.voiceNoteBusy = true;
    this.voiceNoteStatus = "正在打开麦克风…";
    this.voiceNoteLevel = 0;
    this.renderDock();

    let acquired = false;
    let timer = null;
    try {
      acquired = await this.ctx.mic.acquire();
      if (!stillMine()) return;
      if (!acquired) {
        showToast("无法启动麦克风，请检查浏览器权限");
        return;
      }

      this.voiceNoteStartedAt = Date.now();
      this.voiceNoteStatus = "🎙️ 录音中 0.0s… 点 ⏹ 结束";
      this.asrListening = true;
      const session = this.ctx.mic.startUtterance({
        maxMs: 30000,
        silenceMs: 1500,
        startTimeoutMs: 8000,
        onLevel: (rms) => {
          if (this.voiceNoteSession !== session) return;
          this.voiceNoteLevel = rms;
          if (this.voiceLevelFillEl) {
            this.voiceLevelFillEl.style.width = `${Math.max(4, Math.min(100, Math.round(rms * 400)))}%`;
          }
        },
      });
      this.voiceNoteSession = session;
      timer = window.setInterval(() => {
        if (this.voiceNoteSession !== session) return;
        const sec = ((Date.now() - this.voiceNoteStartedAt) / 1000).toFixed(1);
        this.voiceNoteStatus = `🎙️ 录音中 ${sec}s… 点 ⏹ 结束`;
        if (this.voiceLabelEl) this.voiceLabelEl.textContent = this.voiceNoteStatus;
      }, 200);
      this.voiceNoteTimer = timer;
      this.renderDock();

      const rec = await session.done;
      window.clearInterval(timer);
      if (!stillMine()) return;
      this.voiceNoteSession = null;
      this.asrListening = false;

      if (!rec.ok) {
        if (rec.reason !== "aborted") showToast("没有听到声音，请再试一次");
        return;
      }

      this.voiceNoteTranscribing = true;
      this.voiceNoteStatus = "转写中…";
      this.voiceNoteLevel = 0.25;
      this.renderDock();

      const res = await transcribePcm16({ prefs: this.ctx.getPrefs(), int16: rec.int16 });
      if (!stillMine()) return;
      if (!res.ok || !res.text) {
        showToast(res.error || "语音转写失败，请重试");
        return;
      }
      const cur = (this.inputEl?.value ?? this.composerDraft ?? "").trim();
      const nextVal = cur ? `${cur} ${res.text.trim()}` : res.text.trim();
      this.composerDraft = nextVal;
      if (this.inputEl) {
        this.inputEl.value = nextVal;
        this.inputEl.focus();
      }
    } finally {
      if (timer) window.clearInterval(timer);
      if (acquired) this.ctx.mic.release({ keepWarm: true });
      if (myRun === this.voiceNoteRun) {
        if (this.voiceNoteTimer === timer) this.voiceNoteTimer = null;
        this.voiceNoteSession = null;
        this.voiceNoteBusy = false;
        this.asrListening = false;
        this.voiceNoteTranscribing = false;
        this.voiceNoteStatus = "";
        this.voiceNoteLevel = 0;
        this.renderDock();
      }
    }
  }

  #toggleAsrDictation() {
    if (this.asrListening && this.asrRec) {
      const oldRec = this.asrRec;
      this.asrRec = null;
      this.asrListening = false;
      try {
        oldRec.stop();
      } catch (_e) {
        // Ignore
      }
      this.renderDock();
      return;
    }
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      showToast("当前浏览器不支持语音转文字，可直接打字或开启右侧 Live", 3200);
      return;
    }
    this.#stopAsrIfActive();
    let rec = null;
    try {
      rec = new SR();
      rec.lang = this.ctx.getPrefs().langMode === "en" ? "en-US" : "zh-CN";
      rec.interimResults = true;
      rec.continuous = false;
      const baseDraft = this.composerDraft ? `${this.composerDraft} ` : "";
      rec.onresult = (ev) => {
        if (this.asrRec !== rec) return;
        let transcript = "";
        for (let i = 0; i < ev.results.length; i += 1) {
          transcript += ev.results[i][0]?.transcript || "";
        }
        this.composerDraft = (baseDraft + transcript).trim();
        const inputEl = document.getElementById("unified-composer-input");
        if (inputEl) inputEl.value = this.composerDraft;
      };
      rec.onerror = () => {
        if (this.asrRec !== rec) return;
        this.asrRec = null;
        this.asrListening = false;
        this.renderDock();
      };
      rec.onend = () => {
        if (this.asrRec !== rec) return;
        this.asrRec = null;
        this.asrListening = false;
        this.renderDock();
      };
      this.asrRec = rec;
      this.asrListening = true;
      this.renderDock();
      rec.start();
    } catch (_err) {
      if (this.asrRec === rec) {
        this.asrRec = null;
      }
      this.asrListening = false;
      showToast("无法启动语音输入，请检查麦克风权限");
      this.renderDock();
    }
  }

  /* ---------- Swipe Up / Swipe Down Gesture Helpers ---------- */

  #bindDockSwipeGesture() {
    this.#attachVerticalSwipe(this.dockEl, {
      onSwipeUp: () => {
        if (!this.chatOpen) this.openChatSheet();
      },
      onSwipeDown: () => {
        if (this.chatOpen) this.closeChatSheet();
      },
    });
  }

  #attachVerticalSwipe(targetEl, { onSwipeUp, onSwipeDown }) {
    let startY = null;
    targetEl.addEventListener(
      "touchstart",
      (ev) => {
        if (ev.touches.length === 1) startY = ev.touches[0].clientY;
      },
      { passive: true }
    );
    targetEl.addEventListener(
      "touchend",
      (ev) => {
        if (startY === null || !ev.changedTouches.length) return;
        const dy = ev.changedTouches[0].clientY - startY;
        startY = null;
        if (dy < -28 && onSwipeUp) onSwipeUp();
        else if (dy > 36 && onSwipeDown) onSwipeDown();
      },
      { passive: true }
    );
    // Also support desktop mouse drag on handle
    let mouseY = null;
    targetEl.addEventListener("pointerdown", (ev) => {
      if (ev.pointerType === "touch") return;
      if (ev.target.closest && ev.target.closest("input, button")) return;
      mouseY = ev.clientY;
    });
    targetEl.addEventListener("pointerup", (ev) => {
      if (mouseY === null || ev.pointerType === "touch") return;
      const dy = ev.clientY - mouseY;
      mouseY = null;
      if (dy < -28 && onSwipeUp) onSwipeUp();
      else if (dy > 36 && onSwipeDown) onSwipeDown();
    });
  }

  #compressImageFile(file) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const maxW = 1024;
          const scale = Math.min(1, maxW / (img.width || maxW));
          const c = document.createElement("canvas");
          c.width = Math.max(160, Math.round(img.width * scale));
          c.height = Math.max(120, Math.round(img.height * scale));
          c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
          const url = c.toDataURL("image/jpeg", 0.8);
          resolve(url.split(",")[1] || "");
        };
        img.onerror = () => resolve("");
        img.src = String(reader.result || "");
      };
      reader.onerror = () => resolve("");
      reader.readAsDataURL(file);
    });
  }
}
