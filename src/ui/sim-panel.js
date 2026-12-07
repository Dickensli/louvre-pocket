/**
 * Interactive v2 Self-Test & Fault-Injection Simulator Drawer (activated ONLY via ?sim=1).
 *
 * Tests all 8 real-world v2 flows end-to-end inside the real Single-Stage UI with zero API key:
 *   1) Connect Gemini 4 Live (thinkingLevel=LOW) + sessionResumption handle
 *   2) Inline synthetic camera inside Walk Stage + 1fps JPEG streaming
 *   3) Mid-session artwork/room switch -> BidiGenerateContentContextUpdate SI hot-swap (no reconnect!)
 *   4) Live realtimeInput.text -> interactionStatus thinking + streaming subtitles + 24kHz audio + per-artwork chat
 *   5) goAway -> seamless sessionResumption reconnect
 *   6) WS 1006 drop -> exponential backoff auto-reconnect
 *   7) Typing+Photo Q&A (Gemini 4 Hydrogen /api/snap) + Live Gemini 3.8 TTS (/api/tts + Cache Storage)
 *   8) Louvre_Wifi_Gratuit captive portal hijack -> anti-hijack offline guard
 */

import { synthesizeGeminiTts } from "../engine/gemini-tts.js";
import { saveJournal } from "../engine/storage.js";
import { clear, el, showToast } from "./dom.js";

export class SelfTestSimulator {
  constructor(ctx) {
    this.ctx = ctx;
    this.open = true;
    this.running = false;
    this.results = [];
    this.telemetry = null;
    this.pollTimer = null;
    this.root = null;
    this.snapshot = null;
  }

  #captureSnapshotOnce() {
    if (this.snapshot) return;
    this.snapshot = {
      prefs: { ...this.ctx.getPrefs() },
      journal: JSON.parse(JSON.stringify(this.ctx.journal)),
    };
  }

  restoreSnapshot() {
    if (!this.snapshot) {
      showToast("当前无需还原（尚未修改配置）");
      return;
    }
    this.ctx.walkStage.exitLiveMode();
    this.ctx.walkStage.closeCameraInline();
    this.ctx.closeModal();
    this.ctx.updatePrefs(this.snapshot.prefs);
    this.ctx.journal = JSON.parse(JSON.stringify(this.snapshot.journal));
    saveJournal(this.ctx.journal);
    const roomKey = this.snapshot.prefs.lastRoomKey || this.snapshot.prefs.lastRoom || "703";
    if (this.ctx.catalog.getRoomByKey(roomKey)) {
      this.ctx.goToRoomKey(roomKey, "restore");
    } else {
      this.ctx.goToRoom(this.snapshot.prefs.lastRoom || "703", "restore");
    }
    this.ctx.connectivity.probeNow({ manual: true });
    this.snapshot = null;
    this.render();
    showToast("已还原自测前的配置与足迹");
  }

  mount() {
    this.root = el("aside", {
      id: "sim-drawer",
      class: "sim-drawer",
      "aria-label": "端到端自测控制台",
    });
    document.body.appendChild(this.root);
    this.render();
    this.pollTimer = window.setInterval(() => this.#pollStats(), 1800);
    this.#pollStats();
  }

  async #pollStats() {
    const base = this.#simBaseUrl();
    try {
      const resp = await fetch(`${base}/api/health`, { cache: "no-store" });
      const ct = resp.headers.get("content-type") || "";
      if (resp.ok && ct.includes("application/json")) {
        this.telemetry = await resp.json();
      } else {
        this.telemetry = { mode: "captive-or-unreachable", healthMode: "captive" };
      }
    } catch (_err) {
      this.telemetry = null;
    }
    this.#updateTelemetryLine();
  }

  #simBaseUrl() {
    if (window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost") {
      return window.location.origin.replace(/\/+$/, "");
    }
    return (this.ctx.getPrefs().bffUrl || window.location.origin).replace(/\/+$/, "");
  }

  async #injectFault(action) {
    const base = this.#simBaseUrl();
    try {
      const resp = await fetch(`${base}/api/sim/fault`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      return resp.ok;
    } catch (_err) {
      return false;
    }
  }

  #updateTelemetryLine() {
    if (!this.telemetryEl) return;
    const s = this.telemetry?.stats;
    if (!s) {
      this.telemetryEl.textContent = `状态：${this.ctx.connectivity.mode} · Live=${this.ctx.live.state} · (请用 python3 scripts/mock_bff_server.py 启动)`;
      return;
    }
    this.telemetryEl.textContent =
      `通道=${this.ctx.connectivity.mode} | WS=${this.ctx.live.state}(在线${s.activeWs}) | SI热更=${s.contextUpdates} | 续传=${s.resumedSessions} | 帧=${s.videoFrames} | Live问=${s.textQuestions} | Snap=${s.snapCalls} | TTS=${s.ttsCalls}`;
  }

  async connectMockBff() {
    this.#captureSnapshotOnce();
    const origin = window.location.origin;
    this.ctx.updatePrefs({
      transportMode: "3p-bff",
      bffUrl: origin,
      modelName: "models/gemini-4-live",
      thinkingLevel: "LOW",
      offlineLock: false,
    });
    await this.#injectFault("normal");
    await this.ctx.connectivity.probeNow({ manual: true });
    const ok = await this.ctx.walkStage.enterLiveMode({ skipMic: true });
    showToast(ok ? "已连接本地 Mock Gemini 4 Live BFF" : "连接 Mock BFF 失败");
    await this.#pollStats();
    return ok;
  }

  async startSyntheticCamera() {
    const ok = await this.ctx.walkStage.openCameraInline({ synthetic: true });
    if (ok) {
      showToast("已展开内联虚拟镜头（1fps 推流）");
    }
    return ok;
  }

  async runFullSuite() {
    if (this.running) return;
    this.#captureSnapshotOnce();
    this.running = true;
    this.results = [];
    const record = (name, pass, detail) => {
      this.results.push({ name, pass, detail });
      this.render();
    };
    const wait = (ms) => new Promise((r) => window.setTimeout(r, ms));
    const waitUntil = async (fn, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await fn()) return true;
        await wait(120);
      }
      return Boolean(await fn());
    };

    try {
      // 1) Connect Gemini 4 Live (ThinkingConfig LOW) + resumption handle
      await this.#injectFault("reset");
      this.ctx.goToRoom("703", "sim");
      await wait(120);
      await this.connectMockBff();
      const t1 = await waitUntil(
        () => this.ctx.live.isConnected() && Boolean(this.ctx.live.resumptionHandle),
        2800
      );
      await this.#pollStats();
      const s1 = this.telemetry?.stats || {};
      const modelOk = String(s1.lastModel || "").includes("gemini-4-live") && s1.lastThinkingLevel === "LOW";
      record(
        "1. 连接 Gemini 4 Live (Thinking=LOW) + Handle",
        t1 && modelOk,
        `model=${s1.lastModel || "?"}, think=${s1.lastThinkingLevel || "?"}, handle=${this.ctx.live.resumptionHandle || "none"}`
      );

      // 2) Open inline synthetic camera inside Walk Stage & verify 1fps video frames
      await this.startSyntheticCamera();
      await waitUntil(async () => {
        await this.#pollStats();
        return (this.telemetry?.stats?.videoFrames || 0) >= 1;
      }, 2800);
      const vFrames = this.telemetry?.stats?.videoFrames || 0;
      record("2. 主界面内联虚拟镜头 + 1fps 推流", vFrames >= 1, `已推送 ${vFrames} 帧 JPEG 给 Live`);

      // 3) Mid-session switch to Salle 711 (Mona Lisa) -> verify BidiGenerateContentContextUpdate SI hot-swap without reconnect
      const sessBeforeCtx = this.telemetry?.stats?.sessionCount || 0;
      const ctxBefore = this.telemetry?.stats?.contextUpdates || 0;
      this.ctx.goToRoom("711", "sim");
      await waitUntil(async () => {
        await this.#pollStats();
        return (this.telemetry?.stats?.contextUpdates || 0) > ctxBefore;
      }, 2500);
      const ctxAfter = this.telemetry?.stats?.contextUpdates || 0;
      const sessAfterCtx = this.telemetry?.stats?.sessionCount || 0;
      record(
        "3. 切展厅/作品热更新 SI (contextUpdate 不断线)",
        ctxAfter > ctxBefore && sessAfterCtx === sessBeforeCtx,
        `contextUpdates ${ctxBefore}→${ctxAfter}, sessions=${sessAfterCtx}`
      );

      // 4) Send Live question via realtimeInput.text -> verify thinking + subtitles + per-artwork chat in slide-up overlay
      const monaArt = this.ctx.walkStage.getActiveArtwork();
      const chatBefore = this.ctx.getArtworkChat(monaArt?.id).length;
      let sawThinking = false;
      const onThink = (ev) => {
        if (ev.detail?.status === "IN_PROGRESS") sawThinking = true;
      };
      this.ctx.live.addEventListener("thinking_status", onThink);
      this.ctx.live.sendTextQuestion("蒙娜丽莎的微笑为什么这么神秘？");
      await waitUntil(
        () => this.ctx.getArtworkChat(monaArt?.id).length >= chatBefore + 2,
        3400
      );
      this.ctx.live.removeEventListener("thinking_status", onThink);
      const chatList = this.ctx.getArtworkChat(monaArt?.id);
      const chatAfter = chatList.length;
      const subOk = chatList.some((m) => (m.text || "").includes("渐隐法"));
      record(
        "4. Live 提问 → Thinking 状态 + 上滑对话流 + 本画主键隔离",
        subOk && chatAfter >= chatBefore + 2 && sawThinking && this.ctx.walkStage.chatOpen,
        `thinking=${sawThinking}, chatCount=${chatBefore}→${chatAfter}, overlayOpen=${this.ctx.walkStage.chatOpen}`
      );

      // 5) Trigger goAway -> verify seamless sessionResumption reconnect
      const beforeResume = this.telemetry?.stats?.resumedSessions || 0;
      await this.#injectFault("goaway");
      await waitUntil(async () => {
        await this.#pollStats();
        return (this.telemetry?.stats?.resumedSessions || 0) > beforeResume && this.ctx.live.isConnected();
      }, 3200);
      const afterResume = this.telemetry?.stats?.resumedSessions || 0;
      record(
        "5. 模拟 goAway 轮换无感续传",
        afterResume > beforeResume && this.ctx.live.isConnected(),
        `续传次数 ${beforeResume} → ${afterResume}`
      );

      // 6) Trigger abrupt WS 1006 drop -> verify exponential backoff auto-reconnect
      const beforeSess = this.telemetry?.stats?.sessionCount || 0;
      await this.#injectFault("drop");
      await waitUntil(async () => {
        await this.#pollStats();
        return (this.telemetry?.stats?.sessionCount || 0) > beforeSess && this.ctx.live.isConnected();
      }, 3800);
      const afterSess = this.telemetry?.stats?.sessionCount || 0;
      record(
        "6. 模拟石墙断线(1006) → 自动退避重连",
        afterSess > beforeSess && this.ctx.live.isConnected(),
        `重连恢复成功 (session #${afterSess})`
      );

      // 7) Typing + Photo (Gemini 4 Hydrogen /api/snap) + Live Gemini 3.8 TTS (/api/tts + Cache)
      const frameB64 = this.ctx.camera.captureJpegBase64(512, 0.65);
      const snapRes = await this.ctx.askTypedWithPhoto("请识别这幅画并讲两个细节", frameB64, monaArt);
      this.ctx.walkStage.render();
      const ttsKey = `sim-tts-${Date.now()}`;
      const tts1 = await synthesizeGeminiTts({
        prefs: this.ctx.getPrefs(),
        text: "Welcome to Salle 711, home of the Mona Lisa.",
        lang: "en",
        cacheKey: ttsKey,
      });
      const tts2 = await synthesizeGeminiTts({
        prefs: this.ctx.getPrefs(),
        text: "Welcome to Salle 711, home of the Mona Lisa.",
        lang: "en",
        cacheKey: ttsKey,
      });
      if (tts1.blobUrl) URL.revokeObjectURL(tts1.blobUrl);
      if (tts2.blobUrl) URL.revokeObjectURL(tts2.blobUrl);
      const t7Ok =
        snapRes.ok &&
        snapRes.answer.includes("Hydrogen") &&
        tts1.ok &&
        tts2.ok &&
        tts2.cached === true;
      record(
        "7. 打字拍照图解 (Hydrogen) + Gemini TTS 合成与离线缓存",
        t7Ok,
        `snap=${snapRes.ok}, tts1=${tts1.ok}, tts2Cached=${Boolean(tts2.cached)}`
      );

      // 8) Trigger Louvre_Wifi_Gratuit captive portal hijack -> verify offline guard
      await this.#injectFault("captive");
      await this.ctx.connectivity.probeNow();
      await this.ctx.connectivity.probeNow();
      const captiveCaught =
        this.ctx.connectivity.captivePortalDetected && this.ctx.connectivity.mode === "offline";
      record(
        "8. 模拟卢浮宫 Wi-Fi 认证页劫持 → 防护降级离线",
        captiveCaught,
        captiveCaught ? "已拦截 HTML 劫持并切离线" : `mode=${this.ctx.connectivity.mode}`
      );

      // 9) Verify Top-Level Local/API switch + On-Device Local Visual Recognition!
      this.ctx.updatePrefs({ execMode: "local", offlineLock: true });
      const locRes = await this.ctx.identifyArtworkFromPhoto(frameB64);
      const locOk = locRes.ok && Array.isArray(locRes.matches) && locRes.matches.length > 0;
      record(
        "9. 顶部本地模式 + 手机端离线视觉识图",
        locOk,
        locOk ? `Top1: ${locRes.matches[0].title} (${locRes.matches[0].confidencePct}%)` : (locRes.error || "failed")
      );

      // Restore healthy state cleanly
      this.ctx.updatePrefs({ execMode: "api", offlineLock: false });
      await this.#injectFault("normal");
      await this.ctx.connectivity.probeNow({ manual: true });
      await this.ctx.connectivity.probeNow({ manual: true });
      await this.#pollStats();
    } finally {
      this.running = false;
      this.render();
    }
  }

  render() {
    clear(this.root);
    this.root.classList.toggle("is-collapsed", !this.open);
    this.telemetryEl = el("div", { class: "sim-telemetry" });

    const header = el("div", { class: "sim-head" }, [
      el("span", { class: "sim-title", text: this.open ? "🧪 v3 自测控制台 (?sim=1)" : "🧪 自测" }),
      el(
        "button",
        {
          class: "pill-btn pill-btn-sm",
          type: "button",
          onClick: () => {
            this.open = !this.open;
            this.render();
          },
        },
        [this.open ? "收起" : "展开"]
      ),
    ]);

    this.root.appendChild(header);
    if (!this.open) return;

    this.root.appendChild(this.telemetryEl);
    this.#updateTelemetryLine();

    const controls = el("div", { class: "sim-btn-row" }, [
      el(
        "button",
        {
          class: "pill-btn pill-btn-gold pill-btn-sm",
          type: "button",
          disabled: this.running,
          onClick: () => this.runFullSuite(),
        },
        [this.running ? "⏳ 正在跑 9 项自测..." : "▶ 一键跑完 9 项 v3 自测"]
      ),
      el(
        "button",
        {
          class: "pill-btn pill-btn-sm",
          type: "button",
          onClick: () => this.connectMockBff(),
        },
        ["⚡ 连 Mock Live"]
      ),
      el(
        "button",
        {
          class: "pill-btn pill-btn-sm",
          type: "button",
          onClick: () => this.startSyntheticCamera(),
        },
        ["🎥 内联虚拟镜头"]
      ),
      el(
        "button",
        {
          class: "pill-btn pill-btn-sm",
          type: "button",
          onClick: () => {
            // Test gentle GPS wing suggestion (Sully wing coords, 18m accuracy)
            this.ctx.positioning.evaluateCoords(48.86058, 2.33872, 18);
            showToast("已模拟 Sully 馆 GPS 定位（顶部应出现温和切厅建议）");
          },
        },
        ["📍 模拟 GPS 建议"]
      ),
      el(
        "button",
        {
          class: "pill-btn pill-btn-sm",
          type: "button",
          onClick: async () => {
            await this.#injectFault("goaway");
            showToast("已注入 goAway，观察无感续传");
          },
        },
        ["🔄 goAway"]
      ),
      el(
        "button",
        {
          class: "pill-btn pill-btn-sm",
          type: "button",
          onClick: async () => {
            await this.#injectFault("drop");
            showToast("已模拟断线(1006)，观察自动重连");
          },
        },
        ["📉 断线"]
      ),
      el(
        "button",
        {
          class: "pill-btn pill-btn-sm pill-btn-ghost",
          type: "button",
          onClick: async () => {
            await this.#injectFault("normal");
            await this.ctx.connectivity.probeNow({ manual: true });
            await this.ctx.connectivity.probeNow({ manual: true });
            showToast("已恢复正常网络");
          },
        },
        ["✅ 恢复"]
      ),
      this.snapshot
        ? el(
            "button",
            {
              class: "pill-btn pill-btn-sm pill-btn-ghost",
              type: "button",
              onClick: () => this.restoreSnapshot(),
            },
            ["↺ 还原配置"]
          )
        : null,
    ]);

    this.root.appendChild(controls);

    if (this.results.length) {
      const list = el(
        "div",
        { class: "sim-results" },
        this.results.map((r) =>
          el("div", { class: `sim-row ${r.pass ? "pass" : "fail"}` }, [
            el("span", { text: `${r.pass ? "✅" : "❌"} ${r.name}` }),
            el("span", { class: "sim-detail", text: r.detail }),
          ])
        )
      );
      this.root.appendChild(list);
    }
  }
}
