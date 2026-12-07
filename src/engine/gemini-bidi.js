/**
 * Gemini 4 Live (BidiGenerateContent v1beta) WebSocket Engine
 *
 * Implements verified Gemini 4 Live protocol capabilities & invariants:
 * - Model: models/gemini-4-live (unified fast MINIMAL & background reasoning LOW/MEDIUM/HIGH)
 * - ThinkingConfig: thinkingLevel ("MINIMAL" default, configurable MINIMAL / LOW / MEDIUM / HIGH)
 * - interactionStatus tracking ("IN_PROGRESS" vs "IDLE") for background reasoning turns
 * - Mid-session dynamic System Instruction hot-swap via BidiGenerateContentContextUpdate
 *   (contextUpdate.systemInstruction) whenever the user switches room, artwork, or language!
 * - contextWindowCompression.slidingWindow + sessionResumption + seamless goAway rotation
 * - Shared MicManager 16 kHz PCM capture + EchoGate speaker-mode protection + 24 kHz PCM playback
 * - Adaptive 1fps JPEG video streaming for continuous inline camera lens
 */

import { EchoGate, rmsInt16 } from "./echo-gate.js";
import {
  buildMuseumSystemInstruction,
  resolveLiveWebSocketConfig,
} from "./transport.js";

const LIVE_PHOTO_VIA_CLIENT_CONTENT = false;

function bytesToBase64(uint8) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < uint8.length; i += chunk) {
    bin += String.fromCharCode(...uint8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToInt16(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer, 0, Math.floor(bytes.byteLength / 2));
}

export class GeminiBidiEngine extends EventTarget {
  constructor(getPrefs, connectivity, mic = null) {
    super();
    this.getPrefs = getPrefs;
    this.connectivity = connectivity;
    this.mic = mic;

    this.ws = null;
    this.state = "idle"; // idle | connecting | connected | reconnecting
    this.manualDisconnect = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;

    // Session resumption & Gemini 4 Live background-reasoning tracking
    this.resumptionHandle = null;
    this.isResumable = true;
    this.setupSentResumed = false;
    this.modelGenerating = false;
    this.setupCompleted = false;
    this.preSetupNoticeShown = false;
    this.interactionStatus = "IDLE"; // "IN_PROGRESS" | "IDLE"
    this.pendingGoAway = false;
    this.seamlessRotating = false;

    // Grounded artwork/room context
    this.currentRoom = null;
    this.currentArtwork = null;
    this.currentRoomArtworks = [];
    this.lastSiSignature = "";

    // Audio I/O & Echo Gate
    this.echoGate = new EchoGate();
    this.modelAudioEndsAt = 0;
    this.dropModelAudioUntil = 0;
    this.suppressFramesUntil = 0;
    this.playbackTap = null;
    this.micUnsub = null;
    this.micOpen = false;
    this.micMuted = true;
    this.micGen = 0;
    this.connectWaiters = [];

    this.playCtx = null;
    this.nextPlayTime = 0;
    this.activeSources = new Set();
  }

  isConnected() {
    return this.ws && this.ws.readyState === WebSocket.OPEN && this.state === "connected";
  }

  isModelAudioPlaying() {
    return performance.now() < this.modelAudioEndsAt + 250;
  }

  setPlaybackTap(fn) {
    this.playbackTap = typeof fn === "function" ? fn : null;
  }

  /**
   * Updates active room/artwork context and hot-updates Gemini 4 Live systemInstruction
   * mid-session via BidiGenerateContentContextUpdate without disconnecting!
   */
  setContext(room, artwork, roomArtworks = [], museumConfig = null) {
    const prefs = this.getPrefs();
    if (museumConfig) this.museumConfig = museumConfig;
    const mid = this.museumConfig?.id || "";
    const sig = `${mid}|${room?.id || ""}|${artwork?.id || ""}|${prefs.langMode || "zh"}`;
    const changed = sig !== this.lastSiSignature;
    this.currentRoom = room;
    this.currentArtwork = artwork;
    this.currentRoomArtworks = Array.isArray(roomArtworks) ? roomArtworks : [];
    if (changed && this.isConnected() && room) {
      this.lastSiSignature = sig;
      this.#sendContextUpdate(room, artwork, this.currentRoomArtworks);
    }
  }

  #resolveConnectWaiters(ok) {
    if (!this.connectWaiters.length) return;
    const waiters = this.connectWaiters.splice(0, this.connectWaiters.length);
    for (const resolve of waiters) {
      resolve(Boolean(ok));
    }
  }

  async connect(room, artwork, { silent = false, waitReady = false, roomArtworks } = {}) {
    if (room) this.currentRoom = room;
    if (artwork !== undefined) this.currentArtwork = artwork;
    if (Array.isArray(roomArtworks)) this.currentRoomArtworks = roomArtworks;

    if (this.isConnected()) {
      return true;
    }

    const prefs = this.getPrefs();
    if (prefs.offlineLock) {
      this.#emit("error", { message: "当前开启了纯离线锁，请先关闭离线锁再连线 Live。" });
      return false;
    }

    const cfg = resolveLiveWebSocketConfig(prefs);
    if (!cfg.ready) {
      this.#emit("error", { message: cfg.error || "缺少 Live 连接配置" });
      return false;
    }

    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      this.#resolveConnectWaiters(false);
      try {
        oldWs.close(1000, "Superseded connection");
      } catch (_err) {
        // Ignore
      }
    }

    this.manualDisconnect = false;
    this.seamlessRotating = false;
    this.pendingGoAway = false;
    this.modelGenerating = false;
    this.setupCompleted = false;
    this.preSetupNoticeShown = false;
    this.interactionStatus = "IDLE";
    this.dropModelAudioUntil = 0;
    this.suppressFramesUntil = 0;
    this.#clearReconnectTimer();
    if (!silent) {
      this.#setState("connecting", "正在连接 Gemini 4 Live...");
    }

    let ws;
    try {
      this.#ensurePlayAudioContext();
      ws = cfg.protocols.length
        ? new WebSocket(cfg.url, cfg.protocols)
        : new WebSocket(cfg.url);
      this.ws = ws;
    } catch (_err) {
      this.#resolveConnectWaiters(false);
      this.#scheduleReconnect("建立 WebSocket 失败");
      return false;
    }

    ws.addEventListener("open", () => {
      if (ws !== this.ws) return;
      this.reconnectAttempt = 0;
      this.#sendSetupFrame(prefs);
    });

    ws.addEventListener("message", async (ev) => {
      if (ws !== this.ws) return;
      try {
        const text =
          typeof ev.data === "string"
            ? ev.data
            : ev.data instanceof Blob
            ? await ev.data.text()
            : ev.data instanceof ArrayBuffer
            ? new TextDecoder().decode(ev.data)
            : "";
        if (!text || ws !== this.ws) return;
        const msg = JSON.parse(text);
        this.#handleServerMessage(msg);
      } catch (_err) {
        // Ignore malformed non-JSON frames safely
      }
    });

    ws.addEventListener("close", (ev) => {
      if (ws !== this.ws) return;
      const wasSetupCompleted = this.setupCompleted;
      const noticeAlreadyShown = this.preSetupNoticeShown;
      this.ws = null;
      this.modelGenerating = false;
      this.setupCompleted = false;
      this.preSetupNoticeShown = false;
      this.interactionStatus = "IDLE";
      this.pendingGoAway = false;
      this.#resolveConnectWaiters(false);

      if (this.seamlessRotating) {
        this.seamlessRotating = false;
        this.reconnectAttempt = 0;
        this.connect(this.currentRoom, this.currentArtwork, { silent: true });
        return;
      }
      if (this.manualDisconnect) {
        this.#setState("idle", "已断开实时语音");
        this.connectivity.notifyLiveSocketState("disconnected");
        return;
      }
      const code = ev.code || 1006;
      if (code === 1008 || code === 4003) {
        this.stopMic();
        this.flushPlayback();
        this.#setState("idle", "鉴权被拒或实时语音服务未启用，请检查设置");
        if (!noticeAlreadyShown) {
          this.#emit("error", { message: "Live 鉴权失败或后端未启用实时语音（Code " + code + "）" });
        }
        this.connectivity.notifyLiveSocketState("fallback_snap", "实时语音不可用，已退回打字/离线");
        return;
      }
      if (code === 1000) {
        this.stopMic();
        this.flushPlayback();
        this.#setState("idle", "服务端已结束实时语音连接");
        if (!wasSetupCompleted && !noticeAlreadyShown) {
          this.#emit("error", { message: "实时语音服务未就绪，已退回打字/离线模式。" });
        }
        this.connectivity.notifyLiveSocketState("fallback_snap", "已退回打字/离线");
        return;
      }
      this.#scheduleReconnect(`连接中断 (Code ${code})`);
    });

    ws.addEventListener("error", () => {
      // Close handler manages reconnect cleanly
    });

    if (!waitReady) {
      return true;
    }

    return new Promise((resolve) => {
      const onDone = (ok) => {
        window.clearTimeout(timer);
        resolve(ok);
      };
      const timer = window.setTimeout(() => {
        const idx = this.connectWaiters.indexOf(onDone);
        if (idx >= 0) this.connectWaiters.splice(idx, 1);
        resolve(this.isConnected());
      }, 6500);
      this.connectWaiters.push(onDone);
    });
  }

  disconnect() {
    this.manualDisconnect = true;
    this.seamlessRotating = false;
    this.pendingGoAway = false;
    this.modelGenerating = false;
    this.setupCompleted = false;
    this.preSetupNoticeShown = false;
    this.interactionStatus = "IDLE";
    this.dropModelAudioUntil = 0;
    this.suppressFramesUntil = 0;
    this.#clearReconnectTimer();
    this.#resolveConnectWaiters(false);
    this.stopMic();
    this.flushPlayback();
    if (this.playCtx && this.playCtx.state === "running") {
      this.playCtx.suspend().catch(() => {});
    }
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try {
        oldWs.close(1000, "User disconnect");
      } catch (_err) {
        // Ignore
      }
    }
    this.resumptionHandle = null;
    this.isResumable = true;
    this.setupSentResumed = false;
    this.#setState("idle", "已断开实时语音");
    this.connectivity.notifyLiveSocketState("disconnected");
  }

  #sendSetupFrame(prefs) {
    const canResume = Boolean(this.resumptionHandle && this.isResumable);
    if (!canResume) {
      this.resumptionHandle = null;
    }
    this.setupSentResumed = canResume;
    const model = prefs.modelName || "models/gemini-4-live";
    const thinkingLevel = prefs.thinkingLevel || "MINIMAL";
    const isGemini4 = model.includes("gemini-4-live");

    const customVoice = String(prefs.customVoiceId || "").trim();
    const useCustomInLive = Boolean(prefs.useCustomVoiceInLive && customVoice);
    const voiceConfig = useCustomInLive
      ? { voice: customVoice }
      : { prebuiltVoiceConfig: { voiceName: prefs.voiceName || "Leda" } };

    const generationConfig = {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig,
      },
    };

    // Gemini 4 Live ThinkingConfig: MINIMAL (fast default) or LOW / MEDIUM / HIGH (background reasoning)
    if (isGemini4 && ["LOW", "MEDIUM", "HIGH"].includes(thinkingLevel)) {
      generationConfig.thinkingConfig = { thinkingLevel };
    }

    const siText = buildMuseumSystemInstruction(this.currentRoom, this.currentArtwork, {
      langMode: prefs.langMode || "zh",
      roomArtworks: this.currentRoomArtworks,
      museumConfig: this.museumConfig,
    });
    this.lastSiSignature = `${this.museumConfig?.id || ""}|${this.currentRoom?.id || ""}|${this.currentArtwork?.id || ""}|${prefs.langMode || "zh"}`;

    const setup = {
      model,
      generationConfig,
      contextWindowCompression: {
        slidingWindow: {},
      },
      sessionResumption: canResume ? { handle: this.resumptionHandle } : {},
      outputAudioTranscription: {},
      inputAudioTranscription: {},
      systemInstruction: {
        parts: [{ text: siText }],
      },
    };
    this.#sendJson({ setup });
  }

  #sendContextUpdate(room, artwork, roomArtworks) {
    const prefs = this.getPrefs();
    const siText = buildMuseumSystemInstruction(room, artwork, {
      langMode: prefs.langMode || "zh",
      roomArtworks,
      museumConfig: this.museumConfig,
    });
    // Gemini 4 Live supports native mid-session systemInstruction updates via contextUpdate
    this.#sendJson({
      contextUpdate: {
        systemInstruction: {
          parts: [{ text: siText }],
        },
      },
    });
    this.#emit("context_updated", {
      room: room.room,
      artwork: artwork ? artwork.titleZh || artwork.titleEn : "",
    });
  }

  sendText(text) {
    const q = String(text || "").trim();
    if (!this.isConnected() || !q) return false;
    this.flushPlayback();
    this.#sendJson({
      realtimeInput: {
        text: q,
      },
    });
    return true;
  }

  async sendPhoto(jpegB64, text = "") {
    if (!this.isConnected() || (!jpegB64 && !String(text || "").trim())) return false;
    this.flushPlayback();
    const prefs = this.getPrefs();
    const promptText =
      String(text || "").trim() ||
      (prefs.langMode === "en"
        ? "Please look at this photo I just sent and tell me what it is and the most interesting details to notice."
        : "请看我刚发的这张照片，告诉我画面里是什么、最值得看的细节。");

    if (LIVE_PHOTO_VIA_CLIENT_CONTENT && jpegB64) {
      this.#sendJson({
        clientContent: {
          turns: [
            {
              role: "user",
              parts: [
                { inlineData: { mimeType: "image/jpeg", data: jpegB64 } },
                { text: promptText },
              ],
            },
          ],
          turnComplete: true,
        },
      });
      return true;
    }

    if (jpegB64) {
      this.suppressFramesUntil = performance.now() + 4000;
      this.sendVideoFrame(jpegB64, { force: true });
      await new Promise((r) => window.setTimeout(r, 350));
      if (!this.isConnected()) return false;
    }

    this.#sendJson({
      realtimeInput: {
        text: promptText,
      },
    });
    return true;
  }

  seedHistory(turns = []) {
    if (!this.isConnected() || !Array.isArray(turns) || !turns.length) return false;
    const formatted = turns
      .filter((t) => t && (t.role === "user" || t.role === "model") && String(t.text || "").trim())
      .map((t) => ({
        role: t.role,
        parts: [{ text: String(t.text).slice(0, 600) }],
      }));
    if (!formatted.length) return false;
    this.#sendJson({
      clientContent: {
        turns: formatted,
        turnComplete: false,
      },
    });
    return true;
  }

  sendVideoFrame(jpegBase64, { force = false } = {}) {
    if (!this.isConnected() || !jpegBase64) return false;
    if (!force && performance.now() < this.suppressFramesUntil) return false;
    this.#sendJson({
      realtimeInput: {
        video: {
          mimeType: "image/jpeg",
          data: jpegBase64,
        },
      },
    });
    return true;
  }

  async startMic({ muted = false } = {}) {
    if (!this.mic) {
      this.#emit("error", { message: "当前环境不支持麦克风采集，请改用打字拍照提问。" });
      return false;
    }
    if (this.micOpen) {
      this.setMicMuted(muted);
      return true;
    }
    const myGen = ++this.micGen;
    const ok = await this.mic.acquire();
    if (!ok || myGen !== this.micGen || this.manualDisconnect || !this.isConnected()) {
      if (ok && (myGen !== this.micGen || this.manualDisconnect || !this.isConnected())) {
        this.mic.release({ keepWarm: true });
      }
      if (!ok && myGen === this.micGen && !this.manualDisconnect) {
        this.#emit("error", { message: "麦克风权限被拒绝或无法启动，请检查浏览器权限。" });
      }
      return false;
    }
    this.echoGate.reset();
    this.micUnsub = this.mic.subscribe((int16) => this.handleMicChunk(int16));
    this.micOpen = true;
    this.micMuted = Boolean(muted);
    this.#emit("mic", { active: !this.micMuted });
    return true;
  }

  setMicMuted(muted) {
    const wasUnmuted = this.micOpen && !this.micMuted;
    this.micMuted = Boolean(muted);
    if (!this.micMuted) {
      if (this.mic?.ctx && this.mic.ctx.state === "suspended") {
        this.mic.ctx.resume().catch(() => {});
      }
      this.flushPlayback();
    } else if (wasUnmuted && this.isConnected()) {
      // Hybrid VAD hint: notify server immediately when user mutes
      this.#sendJson({ realtimeInput: { audioStreamEnd: true } });
    }
    this.#emit("mic", { active: this.micOpen && !this.micMuted });
  }

  stopMic() {
    this.micGen += 1;
    this.micMuted = true;
    this.micOpen = false;
    if (this.micUnsub) {
      try {
        this.micUnsub();
      } catch (_e) {
        // Ignore
      }
      this.micUnsub = null;
    }
    if (this.mic) {
      this.mic.release({ keepWarm: true });
    }
    this.#emit("mic", { active: false });
  }

  handleMicChunk(int16) {
    if (this.micMuted) return;
    this.#processMicChunk(int16);
  }

  injectMicPcm16(int16) {
    this.#processMicChunk(int16);
  }

  #processMicChunk(int16) {
    if (!this.isConnected() || !int16 || !int16.length) return;
    const sendChunk = (pcm) => {
      const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      this.#sendJson({
        realtimeInput: {
          audio: {
            mimeType: "audio/pcm;rate=16000",
            data: bytesToBase64(bytes),
          },
        },
      });
    };

    if (this.getPrefs().echoGate !== false) {
      const res = this.echoGate.process(int16, this.isModelAudioPlaying());
      if (res.barge) {
        this.flushPlayback();
        this.dropModelAudioUntil = performance.now() + 1500;
      }
      for (const chunk of res.chunks) {
        sendChunk(chunk);
      }
    } else {
      sendChunk(int16);
    }
  }

  #handleServerMessage(msg) {
    if (msg.setupComplete !== undefined) {
      this.setupCompleted = true;
      const level = this.getPrefs().thinkingLevel || "MINIMAL";
      this.#setState("connected", `Gemini 4 Live 已连线 (Thinking: ${level})`);
      this.connectivity.notifyLiveSocketState("connected", "Gemini 4 Live 已连线");
      this.#emit("session_started", { resumed: Boolean(this.setupSentResumed) });
      this.#resolveConnectWaiters(true);
      return;
    }

    if (msg.sessionResumptionUpdate) {
      const upd = msg.sessionResumptionUpdate;
      if (upd.newHandle) this.resumptionHandle = upd.newHandle;
      if (typeof upd.resumable === "boolean") this.isResumable = upd.resumable;
      return;
    }

    if (msg.goAway) {
      this.#emit("status", { message: "长会话即将轮换，准备无感续接..." });
      if (this.modelGenerating || this.interactionStatus === "IN_PROGRESS") {
        this.pendingGoAway = true;
      } else {
        this.#seamlessResume();
      }
      return;
    }

    const sc = msg.serverContent;
    if (!sc) return;

    // Pre-handshake or explicit system notices (e.g., 1P bridge Live unavailable banner)
    // must be surfaced as a single toast/error and never logged as fake Q&A turns.
    if (!this.setupCompleted || sc.systemNotice === true) {
      const noticeParts = [];
      if (sc.outputTranscription && sc.outputTranscription.text) {
        noticeParts.push(String(sc.outputTranscription.text));
      }
      if (sc.modelTurn && Array.isArray(sc.modelTurn.parts)) {
        for (const part of sc.modelTurn.parts) {
          if (part && part.text && !part.thought) {
            noticeParts.push(String(part.text));
          }
        }
      }
      const notice = noticeParts.join("").trim();
      if (notice && !this.preSetupNoticeShown) {
        this.preSetupNoticeShown = true;
        this.#emit("error", { message: notice });
      }
      return;
    }

    if (sc.interactionStatus) {
      this.interactionStatus = sc.interactionStatus;
      this.#emit("thinking_status", { status: sc.interactionStatus });
    }

    if (sc.inputTranscription && sc.inputTranscription.text) {
      this.#emit("input_transcript", {
        delta: sc.inputTranscription.text,
      });
    }

    if (sc.modelTurn && Array.isArray(sc.modelTurn.parts)) {
      for (const part of sc.modelTurn.parts) {
        if (part.text && !part.thought) {
          this.modelGenerating = true;
          this.#emit("output_transcript", {
            delta: part.text,
          });
        }
        if (
          part.inlineData &&
          part.inlineData.data &&
          String(part.inlineData.mimeType || "").startsWith("audio/pcm") &&
          !sc.interrupted &&
          performance.now() >= this.dropModelAudioUntil
        ) {
          this.modelGenerating = true;
          this.#emit("model_audio", {});
          this.#enqueuePcm24k(part.inlineData.data);
        }
      }
    }

    if (sc.outputTranscription && sc.outputTranscription.text) {
      this.modelGenerating = true;
      this.#emit("output_transcript", {
        delta: sc.outputTranscription.text,
      });
    }

    if (sc.interrupted) {
      this.modelGenerating = false;
      this.interactionStatus = "IDLE";
      this.dropModelAudioUntil = 0;
      this.flushPlayback();
      this.#emit("interrupted", {});
      if (this.pendingGoAway) {
        this.#seamlessResume();
      }
      return;
    }

    if (sc.turnComplete) {
      const thinking = this.interactionStatus === "IN_PROGRESS";
      this.dropModelAudioUntil = 0;
      if (!thinking) {
        this.modelGenerating = false;
      }
      this.#emit("turn_complete", { thinking });
    }

    if (sc.interactionStatus === "IDLE") {
      this.modelGenerating = false;
      this.interactionStatus = "IDLE";
      this.#emit("idle", {});
    }

    const fullyIdle =
      sc.interactionStatus === "IDLE" ||
      (sc.turnComplete && this.interactionStatus !== "IN_PROGRESS");

    if (fullyIdle && this.pendingGoAway) {
      this.#seamlessResume();
    }
  }

  #ensurePlayAudioContext() {
    if (!this.playCtx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.playCtx = new AudioCtx({ sampleRate: 24000 });
    }
    if (this.playCtx.state === "suspended") {
      this.playCtx.resume().catch(() => {});
    }
  }

  #enqueuePcm24k(base64Data) {
    const int16 = base64ToInt16(base64Data);
    if (!int16.length) return;
    const durMs = int16.length / 24;
    const startMs = Math.max(performance.now() + 20, this.modelAudioEndsAt);
    this.modelAudioEndsAt = startMs + durMs;
    this.echoGate.notePlayback(startMs, this.modelAudioEndsAt, rmsInt16(int16));
    if (this.playbackTap) {
      try {
        this.playbackTap(int16);
      } catch (_err) {
        // Ignore tap error
      }
    }
    try {
      this.#ensurePlayAudioContext();
      const buffer = this.playCtx.createBuffer(1, int16.length, 24000);
      const ch = buffer.getChannelData(0);
      for (let i = 0; i < int16.length; i += 1) {
        ch[i] = int16[i] / 32768;
      }
      const src = this.playCtx.createBufferSource();
      src.buffer = buffer;
      src.connect(this.playCtx.destination);
      const now = this.playCtx.currentTime;
      const startAt = Math.max(now + 0.02, this.nextPlayTime);
      src.start(startAt);
      this.nextPlayTime = startAt + buffer.duration;
      this.activeSources.add(src);
      src.onended = () => this.activeSources.delete(src);
    } catch (_err) {
      // Ignore Web Audio errors in restricted environments
    }
  }

  flushPlayback() {
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch (_err) {
        // Ignore
      }
    }
    this.activeSources.clear();
    if (this.playCtx) {
      this.nextPlayTime = this.playCtx.currentTime;
    }
    this.modelAudioEndsAt = performance.now();
    this.echoGate.flushPlayback();
  }

  #seamlessResume() {
    if (!this.ws || this.seamlessRotating) return;
    this.pendingGoAway = false;
    this.seamlessRotating = true;
    try {
      this.ws.close(1000, "Seamless goAway resume");
    } catch (_e) {
      this.seamlessRotating = false;
    }
  }

  #scheduleReconnect(reason) {
    if (this.manualDisconnect || this.getPrefs().offlineLock) return;
    this.reconnectAttempt += 1;
    if (this.reconnectAttempt > 5) {
      this.stopMic();
      this.flushPlayback();
      this.#setState("idle", "信号不稳定，已切回打字拍照 / 离线模式");
      this.connectivity.notifyLiveSocketState("fallback_snap", "多次重连超时，已降级拍照打字/离线");
      return;
    }
    const baseDelay = Math.min(12000, 900 * Math.pow(1.8, this.reconnectAttempt - 1));
    const delay = Math.round(baseDelay + Math.random() * 450);
    this.#setState(
      "reconnecting",
      `${reason}，${(delay / 1000).toFixed(1)}s 后自动重连（第 ${this.reconnectAttempt}/5 次）...`
    );
    this.connectivity.notifyLiveSocketState("reconnecting", `正在重连 (${this.reconnectAttempt}/5)...`);

    this.#clearReconnectTimer();
    this.reconnectTimer = window.setTimeout(() => {
      this.connect(this.currentRoom, this.currentArtwork);
    }, delay);
  }

  #clearReconnectTimer() {
    if (this.reconnectTimer) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  #sendJson(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(payload));
  }

  #setState(state, message) {
    this.state = state;
    this.#emit("state", { state, message });
  }

  #emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
