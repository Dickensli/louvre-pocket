/**
 * Asymmetric Hysteresis Connectivity Manager (Live <-> Snap <-> Offline)
 *
 * - Never relies on navigator.connection (absent on iOS Safari).
 * - Detects public museum Wi-Fi captive-portal HTML hijacks by validating
 *   exact JSON {"ok": true} on BFF health endpoints or real API reachability.
 * - Drops cleanly on 2 failures; promotes back to Live only after 2 consecutive
 *   healthy RTT probes to prevent rapid flapping between galleries.
 */

import { getDirectApiBase } from "./transport.js";

export class ConnectivityEngine extends EventTarget {
  constructor(getPrefs, hasCredentials, getApiKey = () => "") {
    super();
    this.getPrefs = getPrefs;
    this.hasCredentials = hasCredentials;
    this.getApiKey = getApiKey;
    this.mode = "offline"; // "live" | "snap" | "offline" | "reconnecting"
    this.lastRttMs = null;
    this.failStreak = 0;
    this.okStreak = 0;
    this.captivePortalDetected = false;
    this.wsBlocked = false;
    this.timer = null;
    this.probeEpoch = 0;

    window.addEventListener("online", () => this.probeNow({ manual: true }));
    window.addEventListener("offline", () => this.#setMode("offline", "系统已离线，自动切换全本地离线导览"));
  }

  start() {
    this.probeNow({ manual: true });
    if (this.timer) window.clearInterval(this.timer);
    this.timer = window.setInterval(() => this.probeNow({ manual: false }), 12000);
  }

  stop() {
    if (this.timer) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
  }

  notifyLiveSocketState(state, detail = "") {
    if (this.getPrefs().offlineLock) {
      this.#setMode("offline", "已开启纯离线省电锁");
      return;
    }
    if (state === "connected") {
      this.wsBlocked = false;
      this.failStreak = 0;
      this.okStreak = 2;
      this.#setMode("live", detail || "AI 实时语音已连线");
    } else if (state === "reconnecting") {
      this.#setMode("reconnecting", detail || "网络波动，正在无感重连...");
    } else if (state === "fallback_snap") {
      this.wsBlocked = true;
      this.okStreak = 0;
      this.#setMode("snap", detail || "弱网切换：拍照瞬问模式");
    } else if (state === "disconnected") {
      this.probeNow({ manual: false });
    }
  }

  async probeNow({ manual = false } = {}) {
    const myEpoch = ++this.probeEpoch;
    const prefs = this.getPrefs();
    if (manual) {
      this.wsBlocked = false;
    }
    if (prefs.offlineLock) {
      this.#setMode("offline", "手动离线锁已开启");
      return this.mode;
    }
    if (!navigator.onLine) {
      this.#setMode("offline", "当前无网络，使用本地离线精讲故事与平面图");
      return this.mode;
    }

    // If using 3P-BFF mode, probe strict JSON /api/health to detect captive portal redirects
    if (prefs.transportMode === "3p-bff") {
      const base = (prefs.bffUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
      const t0 = performance.now();
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 4500);
      try {
        const resp = await fetch(`${base}/api/health`, {
          cache: "no-store",
          signal: ctrl.signal,
        });
        window.clearTimeout(timer);
        if (myEpoch !== this.probeEpoch || this.getPrefs().offlineLock) return this.mode;
        const ct = resp.headers.get("content-type") || "";
        if (!resp.ok || !ct.includes("application/json")) {
          this.captivePortalDetected = ct.includes("text/html");
          return this.#recordFailure(
            this.captivePortalDetected
              ? "检测到 Wi-Fi 认证页劫持，已保护性降级离线"
              : "代理服务未响应，已切换离线模式"
          );
        }
        const data = await resp.json();
        if (myEpoch !== this.probeEpoch || this.getPrefs().offlineLock) return this.mode;
        if (data && data.ok === true) {
          this.captivePortalDetected = false;
          const rtt = Math.round(performance.now() - t0);
          return this.#recordSuccess(rtt, Boolean(data.liveReady !== false));
        }
        return this.#recordFailure("代理健康检查未通过");
      } catch (_err) {
        window.clearTimeout(timer);
        if (myEpoch !== this.probeEpoch || this.getPrefs().offlineLock) return this.mode;
        return this.#recordFailure("代理不可达，本地离线模式全速运行中");
      }
    }

    // 3P Direct mode: if user hasn't entered an in-memory API key yet, stay cleanly in offline-ready mode
    if (!this.hasCredentials()) {
      this.#setMode("offline", "离线全功能就绪（填入 Key 或连 BFF 可启用实时语音）");
      return this.mode;
    }

    // Perform a lightweight reachability + RTT check against public Gemini endpoint (no fake RTT)
    const apiKey = this.getApiKey();
    const t0 = performance.now();
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 4500);
    try {
      const resp = await fetch(
        `${getDirectApiBase()}/v1beta/models?pageSize=1`,
        {
          cache: "no-store",
          headers: apiKey ? { "x-goog-api-key": apiKey } : {},
          signal: ctrl.signal,
        }
      );
      window.clearTimeout(timer);
      if (myEpoch !== this.probeEpoch || this.getPrefs().offlineLock) return this.mode;
      const ct = resp.headers.get("content-type") || "";
      if (ct.includes("text/html")) {
        this.captivePortalDetected = true;
        return this.#recordFailure("检测到 Wi-Fi 认证页劫持，已保护性降级离线");
      }
      this.captivePortalDetected = false;
      const rtt = Math.round(performance.now() - t0);
      if (resp.ok && ct.includes("application/json")) {
        return this.#recordSuccess(rtt, true);
      }
      if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
        return this.#recordFailure("API Key 无效或权限受限，已保持离线模式");
      }
      return this.#recordFailure(`直连探测异常 (${resp.status})，已保持离线模式`);
    } catch (_err) {
      window.clearTimeout(timer);
      if (myEpoch !== this.probeEpoch || this.getPrefs().offlineLock) return this.mode;
      return this.#recordFailure("无法直连 Gemini 服务，本地离线模式全速运行中");
    }
  }

  #recordSuccess(rttMs, canLive) {
    this.lastRttMs = rttMs;
    this.failStreak = 0;

    if (this.wsBlocked) {
      this.okStreak = 0;
      this.#setMode("snap", `Live 通道受限，保持弱网瞬问 (${rttMs}ms)`);
      return this.mode;
    }

    this.okStreak += 1;
    if (!canLive || rttMs > 2400) {
      this.#setMode("snap", `弱网 (${rttMs}ms)，推荐拍照瞬问或离线讲解`);
    } else if (this.mode === "live" || this.okStreak >= 2) {
      this.#setMode("live", `网络顺畅 (${rttMs}ms) · 实时语音就绪`);
    } else {
      this.#setMode("snap", `网络恢复中 (${rttMs}ms)...`);
    }
    return this.mode;
  }

  #recordFailure(reason) {
    this.okStreak = 0;
    this.failStreak += 1;
    if (this.failStreak >= 2 || this.mode === "offline") {
      this.#setMode("offline", reason);
    } else {
      this.#setMode("snap", "信号偏弱，已降级拍照瞬问/离线模式");
    }
    return this.mode;
  }

  #setMode(nextMode, message) {
    const changed = this.mode !== nextMode;
    this.mode = nextMode;
    this.dispatchEvent(
      new CustomEvent("change", {
        detail: {
          mode: nextMode,
          changed,
          message,
          rttMs: this.lastRttMs,
          captivePortalDetected: this.captivePortalDetected,
        },
      })
    );
  }
}
