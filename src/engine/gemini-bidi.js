/**
 * Gemini 4 Live (BidiGenerateContent v1beta) WebSocket Engine
 *
 * Implements verified Gemini 4 Live protocol capabilities & invariants:
 * - Model: models/gemini-4-live (unified fast MINIMAL & background reasoning LOW/MEDIUM/HIGH)
 * - ThinkingConfig: thinkingLevel ("LOW" default, configurable MINIMAL / LOW / MEDIUM / HIGH)
 * - interactionStatus tracking ("IN_PROGRESS" vs "IDLE") for background reasoning turns
 * - Mid-session dynamic System Instruction hot-swap via BidiGenerateContentContextUpdate
 *   (contextUpdate.systemInstruction) whenever the user switches room, artwork, or language!
 * - contextWindowCompression.slidingWindow + sessionResumption + seamless goAway rotation
 * - 16kHz AudioWorklet mic capture + 24kHz PCM streaming output + instant barge-in flush
 * - Adaptive 1fps JPEG video streaming for continuous inline camera lens
 */

import {
  buildMuseumSystemInstruction,
  resolveLiveWebSocketConfig,
} from "./transport.js";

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
  constructor(getPrefs, connectivity) {
    super();
    this.getPrefs = getPrefs;
    this.connectivity = connectivity;

    this.ws = null;
    this.state = "idle"; // idle | connecting | connected | reconnecting
    this.manualDisconnect = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;

    // Session resumption & Gemini 4 Live background-reasoning tracking
    this.resumptionHandle = null;
    this.isResumable = true;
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
    this.lastTranscript = "";
    this.lastInputTranscript = "";

    // Audio I/O
    this.captureCtx = null;
    this.micStream = null;
    this.micSource = null;
    this.micSink = null;
    this.workletNode = null;
    this.micOpen = false;
    this.micMuted = true;
    this.micStartPromise = null;
    this.micGen = 0;
    this.connectWaiters = [];

    this.playCtx = null;
    this.nextPlayTime = 0;
    this.activeSources = new Set();
  }

  isConnected() {
    return this.ws && this.ws.readyState === WebSocket.OPEN && this.state === "connected";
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
    this.lastTranscript = "";
    this.lastInputTranscript = "";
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
    this.lastTranscript = "";
    this.lastInputTranscript = "";
    this.#setState("idle", "已断开实时语音");
    this.connectivity.notifyLiveSocketState("disconnected");
  }

  #sendSetupFrame(prefs) {
    const canResume = Boolean(this.resumptionHandle && this.isResumable);
    if (!canResume) {
      this.resumptionHandle = null;
    }
    const model = prefs.modelName || "models/gemini-4-live";
    const thinkingLevel = prefs.thinkingLevel || "LOW";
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

  sendTextQuestion(question, jpegBase64 = "") {
    if (!this.isConnected() || (!question.trim() && !jpegBase64)) return false;
    this.lastInputTranscript = "";
    this.flushPlayback();
    if (jpegBase64) {
      this.sendVideoFrame(jpegBase64);
    }
    const text = question.trim() || "请看看我刚拍的画面并给我讲解。";
    // Gemini 4 Live recommended real-time text input via realtimeInput.text
    this.#sendJson({
      realtimeInput: {
        text,
      },
    });
    this.#emit("user_text", { text, hasImage: Boolean(jpegBase64) });
    return true;
  }

  /**
   * Seeds recent per-artwork text/ASR turns into an active Gemini 4 Live session
   * via clientContent (turnComplete=false) so voice conversation seamlessly continues
   * the user's existing typed chat history!
   */
  seedConversationHistory(history = []) {
    if (!this.isConnected() || !Array.isArray(history) || !history.length) return;
    const turns = history
      .slice(-6)
      .filter((m) => m && (m.role === "user" || m.role === "model") && m.text)
      .map((m) => ({
        role: m.role,
        parts: [{ text: String(m.text).slice(0, 600) }],
      }));
    if (!turns.length) return;
    this.#sendJson({
      clientContent: {
        turns,
        turnComplete: false,
      },
    });
  }

  sendVideoFrame(jpegBase64) {
    if (!this.isConnected() || !jpegBase64) return false;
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
    if (this.micOpen) {
      this.setMicMuted(muted);
      return true;
    }
    if (this.micStartPromise) {
      const ok = await this.micStartPromise;
      if (ok && this.micOpen) this.setMicMuted(muted);
      return ok && this.micOpen;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.#emit("error", { message: "当前环境不支持麦克风采集，请改用打字拍照提问。" });
      return false;
    }
    const myGen = ++this.micGen;
    let startPromise = null;
    startPromise = (async () => {
      let localStream = null;
      let localCtx = null;
      try {
        localStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          },
          video: false,
        });
        if (myGen !== this.micGen || this.manualDisconnect) {
          localStream.getTracks().forEach((t) => t.stop());
          return false;
        }
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        localCtx = new AudioCtx();
        if (localCtx.state === "suspended") {
          await localCtx.resume();
        }
        await localCtx.audioWorklet.addModule("./src/engine/audio-worklet.js");
        if (myGen !== this.micGen || this.manualDisconnect) {
          localStream.getTracks().forEach((t) => t.stop());
          localCtx.close().catch(() => {});
          return false;
        }
        const src = localCtx.createMediaStreamSource(localStream);
        const worklet = new AudioWorkletNode(localCtx, "pcm16-capture-processor");
        const sink = localCtx.createGain();
        sink.gain.value = 0;
        worklet.port.onmessage = (ev) => {
          if (this.micMuted || !this.isConnected()) return;
          const bytes = new Uint8Array(ev.data);
          this.#sendJson({
            realtimeInput: {
              audio: {
                mimeType: "audio/pcm;rate=16000",
                data: bytesToBase64(bytes),
              },
            },
          });
        };
        src.connect(worklet);
        worklet.connect(sink);
        sink.connect(localCtx.destination);
        this.micStream = localStream;
        this.captureCtx = localCtx;
        this.micSource = src;
        this.micSink = sink;
        this.workletNode = worklet;
        this.micOpen = true;
        this.micMuted = Boolean(muted);
        this.lastInputTranscript = "";
        this.#emit("mic", { active: !this.micMuted });
        return true;
      } catch (_err) {
        if (localStream) localStream.getTracks().forEach((t) => t.stop());
        if (localCtx) localCtx.close().catch(() => {});
        if (myGen === this.micGen && !this.manualDisconnect) {
          this.#emit("error", { message: "麦克风权限被拒绝或无法启动，请检查浏览器权限。" });
        }
        return false;
      } finally {
        if (this.micStartPromise === startPromise) {
          this.micStartPromise = null;
        }
      }
    })();
    this.micStartPromise = startPromise;
    return startPromise;
  }

  setMicMuted(muted) {
    const wasUnmuted = this.micOpen && !this.micMuted;
    this.micMuted = Boolean(muted);
    if (!this.micMuted) {
      if (this.captureCtx && this.captureCtx.state === "suspended") {
        this.captureCtx.resume().catch(() => {});
      }
      if (this.workletNode) {
        this.workletNode.port.postMessage({ type: "reset" });
      }
      this.lastInputTranscript = "";
      this.flushPlayback();
    } else if (wasUnmuted && this.isConnected()) {
      // Hybrid VAD hint: notify server immediately when user releases PTT
      this.#sendJson({ realtimeInput: { audioStreamEnd: true } });
    }
    this.#emit("mic", { active: this.micOpen && !this.micMuted });
  }

  stopMic() {
    this.micGen += 1;
    this.micStartPromise = null;
    this.micMuted = true;
    this.micOpen = false;
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch (_e) {
        // Ignore
      }
      this.micSource = null;
    }
    if (this.workletNode) {
      try {
        this.workletNode.disconnect();
      } catch (_e) {
        // Ignore
      }
      this.workletNode = null;
    }
    if (this.micSink) {
      try {
        this.micSink.disconnect();
      } catch (_e) {
        // Ignore
      }
      this.micSink = null;
    }
    if (this.captureCtx) {
      this.captureCtx.close().catch(() => {});
      this.captureCtx = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach((t) => t.stop());
      this.micStream = null;
    }
    this.#emit("mic", { active: false });
  }

  #handleServerMessage(msg) {
    if (msg.setupComplete !== undefined) {
      this.setupCompleted = true;
      const level = this.getPrefs().thinkingLevel || "LOW";
      this.#setState("connected", `Gemini 4 Live 已连线 (Thinking: ${level})`);
      this.connectivity.notifyLiveSocketState("connected", "Gemini 4 Live 已连线");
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

    if (sc.interrupted) {
      this.modelGenerating = false;
      this.interactionStatus = "IDLE";
      this.lastTranscript = "";
      this.lastInputTranscript = "";
      this.flushPlayback();
      this.#emit("interrupted", {});
      if (this.pendingGoAway) {
        this.#seamlessResume();
      }
      return;
    }

    if (sc.inputTranscription && sc.inputTranscription.text) {
      this.lastInputTranscript += sc.inputTranscription.text;
      this.#emit("user_transcript", {
        delta: sc.inputTranscription.text,
        text: this.lastInputTranscript,
      });
    }

    if (sc.outputTranscription && sc.outputTranscription.text) {
      this.modelGenerating = true;
      this.lastTranscript += sc.outputTranscription.text;
      this.#emit("model_transcript", {
        delta: sc.outputTranscription.text,
        full: this.lastTranscript,
      });
    }

    if (sc.modelTurn && Array.isArray(sc.modelTurn.parts)) {
      this.modelGenerating = true;
      for (const part of sc.modelTurn.parts) {
        if (part.text && !part.thought) {
          this.lastTranscript += part.text;
          this.#emit("model_transcript", {
            delta: part.text,
            full: this.lastTranscript,
          });
        }
        if (
          part.inlineData &&
          part.inlineData.data &&
          String(part.inlineData.mimeType || "").startsWith("audio/pcm")
        ) {
          this.#emit("model_audio", {});
          this.#enqueuePcm24k(part.inlineData.data);
        }
      }
    }

    const fullyIdle =
      sc.interactionStatus === "IDLE" ||
      (sc.turnComplete && this.interactionStatus !== "IN_PROGRESS");

    if (sc.turnComplete || sc.interactionStatus === "IDLE") {
      if (fullyIdle) {
        this.modelGenerating = false;
        this.interactionStatus = "IDLE";
      }
      if (this.lastTranscript.trim() && (sc.turnComplete || fullyIdle)) {
        this.#emit("turn_done", {
          text: this.lastTranscript.trim(),
          inProgress: !fullyIdle,
        });
        this.lastTranscript = "";
        if (fullyIdle) this.lastInputTranscript = "";
      } else if (fullyIdle) {
        this.lastInputTranscript = "";
        this.#emit("turn_idle", {});
      }
      if (fullyIdle && this.pendingGoAway) {
        this.#seamlessResume();
      }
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
