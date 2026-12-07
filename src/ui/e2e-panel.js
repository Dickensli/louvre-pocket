/**
 * End-to-End Automated Test Harness & Control Panel (?e2e=1).
 *
 * Supports:
 * - Mock mode (?e2e=1&mock=1): redirects direct API calls to loopback mock server with "mock-key".
 * - Real-key mode (?e2e=1): reads API key from a local file input (#e2e-key-file) into RAM only.
 * - Groups: ?groups=text,asr,live (or all).
 */

import { rmsInt16 } from "../engine/echo-gate.js";
import { transcribePcm16 } from "../engine/gemini-transcribe.js";
import { synthesizeGeminiTts } from "../engine/gemini-tts.js";
import { hasApiKeyInMemory, setApiKeyInMemory } from "../engine/storage.js";
import { getDirectApiBase, setDirectApiBaseForTests } from "../engine/transport.js";
import { APP_VERSION } from "../version.js";
import { clear, el, showToast } from "./dom.js";

const CN_DIGIT_MAP = {
  "零": "0",
  "〇": "0",
  "一": "1",
  "二": "2",
  "两": "2",
  "三": "3",
  "四": "4",
  "五": "5",
  "六": "6",
  "七": "7",
  "八": "8",
  "九": "9",
};

const EN_DIGIT_MAP = {
  zero: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

function normalizeDigits(text) {
  let out = String(text || "");
  out = out.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  out = out.replace(
    /\b(zero|one|two|three|four|five|six|seven|eight|nine)\b/gi,
    (w) => EN_DIGIT_MAP[w.toLowerCase()] || w
  );
  out = out.replace(/[零〇一二两三四五六七八九]/g, (ch) => CN_DIGIT_MAP[ch] || ch);
  return out.replace(/[\s,，\-_.。千百十万、]/g, "");
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function appendMockImageTag(b64, tag) {
  if (!b64 || !tag) return b64;
  const jpgBytes = base64ToBytes(b64);
  const tagBytes = new TextEncoder().encode(`E2E:${tag}`);
  const merged = new Uint8Array(jpgBytes.length + tagBytes.length);
  merged.set(jpgBytes, 0);
  merged.set(tagBytes, jpgBytes.length);
  return bytesToBase64(merged);
}

function makeDigitPhotoBase64(digits, appendMockTag = false) {
  const canvas = document.createElement("canvas");
  canvas.width = 400;
  canvas.height = 300;
  const cctx = canvas.getContext("2d");
  cctx.fillStyle = "#10141C";
  cctx.fillRect(0, 0, 400, 300);
  cctx.strokeStyle = "#C8A45D";
  cctx.lineWidth = 6;
  cctx.strokeRect(18, 18, 364, 264);
  cctx.fillStyle = "#FFFFFF";
  cctx.font = "bold 120px monospace";
  cctx.textAlign = "center";
  cctx.textBaseline = "middle";
  cctx.fillText(String(digits), 200, 155);
  const b64 = canvas.toDataURL("image/jpeg", 0.86).split(",")[1] || "";
  if (!appendMockTag || !b64) return b64;
  return appendMockImageTag(b64, digits);
}

function float32ToInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, f32[i]));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

function resample24kTo16kScaled(int16_24k, gain = 0.3) {
  const outLen = Math.max(1, Math.floor((int16_24k.length * 16000) / 24000));
  const out = new Int16Array(outLen);
  const ratio = int16_24k.length / outLen;
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(int16_24k.length - 1, i0 + 1);
    const frac = pos - i0;
    const s = (int16_24k[i0] * (1 - frac) + int16_24k[i1] * frac) * gain;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(s)));
  }
  return out;
}

function scaleInt16(int16, factor) {
  const out = new Int16Array(int16.length);
  for (let i = 0; i < int16.length; i += 1) {
    out[i] = Math.max(-32768, Math.min(32767, Math.round(int16[i] * factor)));
  }
  return out;
}

async function decodeAudioTo16kInt16(url, maxSec = 6) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Audio fixture HTTP ${resp.status}`);
  const arrBuf = await resp.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const decCtx = new AudioCtx();
  let decoded;
  try {
    decoded = await decCtx.decodeAudioData(arrBuf);
  } finally {
    decCtx.close().catch(() => {});
  }
  const dur = Math.min(decoded.duration || maxSec, maxSec);
  const targetLen = Math.max(16000, Math.round(dur * 16000));
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const off = new OfflineCtx(1, targetLen, 16000);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start(0);
  const rendered = await off.startRendering();
  const int16 = float32ToInt16(rendered.getChannelData(0));
  // Skip leading quiet frames so VAD triggers promptly in tests
  let startOff = 0;
  while (startOff + 1600 < int16.length && rmsInt16(int16.subarray(startOff, startOff + 1600)) < 0.025) {
    startOff += 1600;
  }
  const trimmed = startOff < int16.length - 16000 ? int16.subarray(startOff) : int16;
  const r = rmsInt16(trimmed);
  if (r > 0 && r < 0.08) {
    return scaleInt16(trimmed, Math.min(4, 0.12 / r));
  }
  return trimmed;
}

function createVirtualMicStream() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();
  const dest = ctx.createMediaStreamDestination();
  // Continuous 0-gain constant source keeps MediaStreamDestination pumping frames during silence
  const silenceSrc = ctx.createConstantSource();
  silenceSrc.offset.value = 0;
  const silenceGain = ctx.createGain();
  silenceGain.gain.value = 0;
  silenceSrc.connect(silenceGain);
  silenceGain.connect(dest);
  silenceSrc.start();

  return {
    stream: dest.stream,
    async playInt16(int16) {
      if (ctx.state === "suspended") await ctx.resume();
      const buf = ctx.createBuffer(1, int16.length, 16000);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < int16.length; i += 1) ch[i] = int16[i] / 32768;
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(dest);
      src.start();
      return (int16.length / 16000) * 1000;
    },
    close() {
      try {
        silenceSrc.stop();
      } catch (_e) {
        // Ignore
      }
      ctx.close().catch(() => {});
    },
  };
}

const sleep = (ms) => new Promise((r) => window.setTimeout(r, ms));

async function waitUntil(fn, timeoutMs = 60000, intervalMs = 40) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(intervalMs);
  }
  return await fn();
}

export class E2EPanel {
  constructor(ctx) {
    this.ctx = ctx;
    const params = new URLSearchParams(window.location.search);
    const isLoopback =
      window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost";
    this.isMock = params.get("mock") === "1" && isLoopback;
    this.mode = this.isMock ? "mock" : "real";
    const rawGroups = (params.get("groups") || "all")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    this.groups =
      rawGroups.includes("all") || !rawGroups.length
        ? new Set(["text", "asr", "live"])
        : new Set(rawGroups);

    this.open = true;
    this.running = false;
    this.done = false;
    this.keyStatusText = this.isMock
      ? "Mock 模式（无需真实 Key）"
      : hasApiKeyInMemory()
      ? "Key 已在内存"
      : "未加载 Key";
    this.results = [];
    this.logs = [];
    this.snapshot = null;
    this.root = null;
  }

  mount() {
    window.__museumE2E = this;
    if (this.isMock) {
      setDirectApiBaseForTests(window.location.origin);
      setApiKeyInMemory("mock-key");
    }
    this.root = el("aside", {
      id: "e2e-panel",
      class: "e2e-panel",
      "aria-label": "端到端自动测试面板",
    });
    document.body.appendChild(this.root);
    this.render();
  }

  report() {
    const pass = this.results.filter((r) => r.status === "pass").length;
    const fail = this.results.filter((r) => r.status === "fail").length;
    const skip = this.results.filter((r) => r.status === "skip").length;
    return {
      version: APP_VERSION,
      mode: this.mode,
      done: this.done,
      summary: { pass, fail, skip },
      results: this.results,
      log: this.logs,
    };
  }

  #captureSnapshotOnce() {
    if (this.snapshot) return;
    const prefs = this.ctx.getPrefs();
    const room = this.ctx.positioning.getRoom();
    this.snapshot = {
      museumId: this.ctx.museum?.id || "louvre",
      roomKey: room?.id || "",
      prefs: JSON.parse(JSON.stringify(prefs)),
      journal: JSON.parse(JSON.stringify(this.ctx.journal)),
    };
  }

  async restoreSnapshot() {
    if (!this.snapshot) return;
    if (this.ctx.walkStage?.liveActive || this.ctx.live?.state !== "idle") {
      this.ctx.walkStage?.exitLiveMode();
    }
    this.ctx.mic?.hardStop();
    this.ctx.mic?.setStreamFactory(null);
    this.ctx.walkStage?.closeCameraInline();
    this.ctx.closeModal();
    if (this.snapshot.museumId && this.ctx.museum?.id !== this.snapshot.museumId) {
      await this.ctx.switchMuseum(this.snapshot.museumId);
    }
    this.ctx.updatePrefs(this.snapshot.prefs);
    this.ctx.replaceActiveJournal(JSON.parse(JSON.stringify(this.snapshot.journal)));
    if (this.snapshot.roomKey && this.ctx.catalog.getRoomByKey(this.snapshot.roomKey)) {
      this.ctx.goToRoomKey(this.snapshot.roomKey, "restore");
    }
    this.snapshot = null;
    this.render();
  }

  #record(id, name, status, ms, detail) {
    this.results.push({ id, name, status, ms, detail: String(detail || "") });
    this.logs.push(`[${status.toUpperCase()}] ${id} ${name} (${ms}ms): ${detail || ""}`);
    this.render();
  }

  async #runCase(id, name, timeoutMs, fn) {
    const t0 = Date.now();
    try {
      const detail = await Promise.race([
        fn(),
        new Promise((_, reject) =>
          window.setTimeout(() => reject(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs)
        ),
      ]);
      this.#record(id, name, "pass", Date.now() - t0, detail || "ok");
      return true;
    } catch (err) {
      this.#record(id, name, "fail", Date.now() - t0, err?.message || String(err));
      return false;
    }
  }

  #sendViaUi(text) {
    const inputEl = document.getElementById("unified-composer-input");
    const sendBtn = document.getElementById("composer-send-btn");
    if (!inputEl || !sendBtn) throw new Error("Composer DOM missing");
    inputEl.value = text;
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    sendBtn.click();
  }

  async run() {
    if (this.running) return;
    this.#captureSnapshotOnce();
    this.running = true;
    this.done = false;
    this.results = [];
    this.logs = [];
    this.render();

    try {
      if (this.isMock) {
        setDirectApiBaseForTests(window.location.origin);
        setApiKeyInMemory("mock-key");
      } else if (!hasApiKeyInMemory()) {
        this.#record("PRE", "API Key 检查", "fail", 0, "请先选择 Key 文件或粘贴 API Key");
        return;
      }

      this.ctx.updatePrefs({
        transportMode: "3p-direct",
        execMode: "api",
        offlineLock: false,
        echoGate: true,
        micWarmSeconds: 180,
      });

      const fx = this.ctx.museum?.simFixtures || {};
      const sampleArt =
        (fx.sampleArtworkId && this.ctx.catalog.getMasterpieceById(fx.sampleArtworkId)) ||
        this.ctx.catalog.masterpieces[0];
      if (sampleArt) {
        this.ctx.openArtwork(sampleArt);
      } else if (fx.switchRoom) {
        this.ctx.goToRoom(fx.switchRoom, "e2e");
      }
      await sleep(80);
      const firstArt = this.ctx.walkStage.getActiveArtwork() || sampleArt;
      const firstChatKey = this.ctx.walkStage.getActiveChatKey();
      this.ctx.conversation.clear(firstChatKey);

      let speech16k = null;
      let audioSkipReason = "";
      if (this.groups.has("asr") || this.groups.has("live")) {
        const audioUrl =
          firstArt?.audioUrl ||
          this.ctx.catalog.masterpieces.find((m) => m.audioUrl)?.audioUrl ||
          "./museums/louvre/audio/010062370.mp3";
        try {
          speech16k = await Promise.race([
            decodeAudioTo16kInt16(audioUrl, 8),
            new Promise((_, reject) =>
              window.setTimeout(() => reject(new Error("decode timeout 20s")), 20000)
            ),
          ]);
        } catch (err) {
          audioSkipReason = `本浏览器无法解码测试音频（${err?.message || String(err)}）`;
        }
      }

      if (this.groups.has("text")) {
        await this.#runTextGroup(firstArt, firstChatKey);
      }
      if (this.groups.has("asr")) {
        if (!speech16k) {
          this.#record("A*", "语音转写测试", "skip", 0, audioSkipReason || "本浏览器无法解码测试音频");
        } else {
          await this.#runAsrGroup(firstChatKey, speech16k);
        }
      }
      if (this.groups.has("live")) {
        if (!speech16k) {
          this.#record("V*", "Live 对话测试", "skip", 0, audioSkipReason || "本浏览器无法解码测试音频");
        } else {
          if (!this.groups.has("text")) {
            this.ctx.conversation.append(firstChatKey, {
              role: "user",
              text: "请记住暗号是蓝孔雀，只需回复“记住了”。",
              source: "text",
              status: "done",
            });
            this.ctx.conversation.append(firstChatKey, {
              role: "model",
              text: "记住了。",
              source: "text",
              status: "done",
            });
          }
          await this.#runLiveGroup(firstChatKey, speech16k);
        }
      }
    } catch (err) {
      this.#record("SUITE", "测试框架异常", "fail", 0, err?.message || String(err));
    } finally {
      try {
        await this.restoreSnapshot();
      } catch (_err) {
        // Ignore restore failures
      }
      if (this.isMock) {
        setDirectApiBaseForTests(window.location.origin);
      }
      this.running = false;
      this.done = true;
      this.render();
    }
  }

  async #runTextGroup(firstArt, firstChatKey) {
    const inputBefore = document.getElementById("unified-composer-input");
    let draftSurvivedDuringPending = false;

    await this.#runCase("T1", "打字提问即时上屏与回复", 60000, async () => {
      const baseLen = this.ctx.conversation.list(firstChatKey).length;
      this.#sendViaUi("请用一两句话介绍一下眼前这件作品。");

      const bothPending = await waitUntil(() => {
        const list = this.ctx.conversation.list(firstChatKey);
        if (list.length < baseLen + 2) return null;
        const u = list[list.length - 2];
        const m = list[list.length - 1];
        if (u.role !== "user" || u.status !== "done") return null;
        if (m.role !== "model" || m.status !== "pending") return null;
        const uDom = document.querySelector(`[data-msg-id="${CSS.escape(u.id)}"][data-role="user"][data-status="done"]`);
        const mDom = document.querySelector(`[data-msg-id="${CSS.escape(m.id)}"][data-role="model"][data-status="pending"]`);
        if (!uDom || !mDom) return null;
        return { u, m };
      }, 300, 15);
      if (!bothPending) {
        throw new Error("未在 300ms 内出现 user(done) + model(pending) 气泡");
      }

      const inp = document.getElementById("unified-composer-input");
      inp.value = "__DRAFT_KEEP__";
      inp.dispatchEvent(new Event("input", { bubbles: true }));

      const doneMsg = await waitUntil(() => {
        const m = this.ctx.conversation.get(firstChatKey, bothPending.m.id);
        return m && m.status === "done" ? m : null;
      }, 60000, 50);
      if (!doneMsg) throw new Error("等待模型回复超时");
      if ((doneMsg.text || "").trim().length < 10) {
        throw new Error(`回复过短: ${doneMsg.text}`);
      }
      draftSurvivedDuringPending = document.getElementById("unified-composer-input")?.value === "__DRAFT_KEEP__";
      inp.value = "";
      inp.dispatchEvent(new Event("input", { bubbles: true }));
      return `len=${doneMsg.text.trim().length}, draftKept=${draftSurvivedDuringPending}, api=${getDirectApiBase()}`;
    });

    await this.#runCase("T2", "多轮上下文暗号记忆", 60000, async () => {
      const lenBefore1 = this.ctx.conversation.list(firstChatKey).length;
      this.#sendViaUi("请记住暗号是蓝孔雀，只需回复“记住了”。");
      const m1 = await waitUntil(() => {
        const list = this.ctx.conversation.list(firstChatKey);
        const tail = list[list.length - 1];
        return list.length >= lenBefore1 + 2 && tail?.role === "model" && tail?.status === "done"
          ? tail
          : null;
      }, 60000, 50);
      if (!m1) throw new Error("设置暗号未完成");

      const lenBefore2 = this.ctx.conversation.list(firstChatKey).length;
      this.#sendViaUi("我刚才让你记住的暗号是什么？");
      const m2 = await waitUntil(() => {
        const list = this.ctx.conversation.list(firstChatKey);
        const tail = list[list.length - 1];
        return list.length >= lenBefore2 + 2 && tail?.role === "model" && tail?.status === "done"
          ? tail
          : null;
      }, 60000, 50);
      if (!m2) throw new Error("暗号追问未完成");
      if (!m2.text.includes("蓝孔雀")) {
        throw new Error(`未回忆出蓝孔雀: ${m2.text}`);
      }
      return m2.text.slice(0, 60);
    });

    await this.#runCase("T3", "附图识数字与缩略图展示", 60000, async () => {
      const photoB64 = makeDigitPhotoBase64("4729", this.isMock);
      this.ctx.walkStage.attachPhoto(photoB64);
      const lenBefore = this.ctx.conversation.list(firstChatKey).length;
      this.#sendViaUi("这张图里的四位数字是多少？只回答数字。");

      const pair = await waitUntil(() => {
        const list = this.ctx.conversation.list(firstChatKey);
        if (list.length < lenBefore + 2) return null;
        const u = list[list.length - 2];
        const m = list[list.length - 1];
        if (u.role === "user" && m.role === "model" && m.status === "done") return { u, m };
        return null;
      }, 60000, 50);
      if (!pair) throw new Error("附图提问未完成");

      const norm = normalizeDigits(pair.m.text);
      if (!norm.includes("4729")) {
        throw new Error(`未识别出 4729: ${pair.m.text}`);
      }
      const thumbEl = document.querySelector(
        `[data-msg-id="${CSS.escape(pair.u.id)}"] img.chat-thumb`
      );
      if (!thumbEl || !(thumbEl.getAttribute("src") || "").startsWith("data:image/jpeg")) {
        throw new Error("用户气泡未显示缩略图");
      }
      return `reply=${pair.m.text.slice(0, 40)}`;
    });

    await this.#runCase("T4", "错误气泡与点击重试恢复", 60000, async () => {
      const origModel = this.ctx.getPrefs().snapModelName;
      this.ctx.updatePrefs({ snapModelName: "nonexistent-model-404" });
      let errMsg = null;
      try {
        const lenBefore = this.ctx.conversation.list(firstChatKey).length;
        this.#sendViaUi("触发 404 错误后重试");
        errMsg = await waitUntil(() => {
          const list = this.ctx.conversation.list(firstChatKey);
          const tail = list[list.length - 1];
          return list.length >= lenBefore + 2 && tail?.role === "model" && tail?.status === "error"
            ? tail
            : null;
        }, 60000, 50);
      } finally {
        this.ctx.updatePrefs({ snapModelName: origModel });
      }
      if (!errMsg) throw new Error("未收到 error 状态气泡");

      const errBubble = document.querySelector(
        `[data-msg-id="${CSS.escape(errMsg.id)}"][data-status="error"]`
      );
      const retryBtn = Array.from(errBubble?.querySelectorAll("button") || []).find(
        (b) => b.textContent.trim() === "重试"
      );
      if (!retryBtn) throw new Error("错误气泡缺少「重试」按钮");

      retryBtn.click();
      const recovered = await waitUntil(() => {
        const m = this.ctx.conversation.get(firstChatKey, errMsg.id);
        return m && m.status === "done" ? m : null;
      }, 60000, 50);
      if (!recovered || !recovered.text.trim()) {
        throw new Error("点击重试后未恢复为 done");
      }
      return `recovered=${recovered.text.slice(0, 40)}`;
    });

    await this.#runCase("T5", "跨作品隔离与本地持久化", 60000, async () => {
      const otherArt = (this.ctx.catalog.masterpieces || []).find((a) => a.id !== firstChatKey);
      if (!otherArt) throw new Error("缺少第二件作品用于隔离测试");
      this.ctx.openArtwork(otherArt);
      await sleep(50);

      const otherList = this.ctx.conversation.list(otherArt.id);
      const otherCtx = this.ctx.conversation.buildModelContext(otherArt.id);
      const leaked =
        otherList.some((m) => (m.text || "").includes("蓝孔雀")) ||
        otherCtx.some((t) => (t.text || "").includes("蓝孔雀"));
      if (leaked) throw new Error("其他作品上下文中泄露了暗号");

      this.ctx.conversation.flush();
      const raw = window.localStorage.getItem("museum_pocket_journals_v1") || "{}";
      const parsed = JSON.parse(raw);
      const savedChats = parsed?.[this.ctx.museum?.id]?.artworkChats?.[firstChatKey] || [];
      if (!savedChats.some((m) => (m.text || "").includes("蓝孔雀"))) {
        throw new Error("localStorage 未持久化第一幅画的对话");
      }
      if (firstArt) this.ctx.openArtwork(firstArt);
      return `other=${otherArt.id}, savedMsgs=${savedChats.length}`;
    });

    await this.#runCase("T6", "输入框节点稳定与草稿保留", 60000, async () => {
      const inputAfter = document.getElementById("unified-composer-input");
      if (!inputBefore || inputBefore !== inputAfter) {
        throw new Error("输入框 DOM 节点在测试期间被重建");
      }
      if (!draftSurvivedDuringPending) {
        throw new Error("请求 pending 期间输入的草稿被清空");
      }
      return "sameNode=true, draftSurvived=true";
    });

    await this.#runCase("T7", "长对话发送后停在最新一条", 120000, async () => {
      if (firstArt && this.ctx.walkStage.getActiveChatKey() !== firstChatKey) {
        this.ctx.openArtwork(firstArt);
        await sleep(50);
      }
      this.ctx.walkStage.openChatSheet();
      const nextFrame = () =>
        new Promise((r) => {
          let d = false;
          const f = () => {
            if (!d) {
              d = true;
              r();
            }
          };
          window.requestAnimationFrame(f);
          window.setTimeout(f, 120);
        });

      await nextFrame();
      for (let i = 0; i < 4; i += 1) {
        const curFeed = document.querySelector(".chat-sheet-feed");
        if (curFeed && curFeed.scrollHeight >= curFeed.clientHeight + 200) break;
        const lenBeforeFiller = this.ctx.conversation.list(firstChatKey).length;
        this.#sendViaUi(`请用两三句话补充介绍这件作品的细节 ${i + 1}`);
        const fillerDone = await waitUntil(() => {
          const list = this.ctx.conversation.list(firstChatKey);
          const tail = list[list.length - 1];
          return list.length >= lenBeforeFiller + 2 && tail?.role === "model" && tail?.status === "done"
            ? tail
            : null;
        }, 60000, 50);
        if (!fillerDone) throw new Error(`填充长对话第 ${i + 1} 轮超时`);
        await nextFrame();
      }

      const lenBefore = this.ctx.conversation.list(firstChatKey).length;
      this.#sendViaUi("请再说一个细节。");
      const pendingMsg = await waitUntil(() => {
        const list = this.ctx.conversation.list(firstChatKey);
        if (list.length < lenBefore + 2) return null;
        const tail = list[list.length - 1];
        if (tail?.role !== "model" || tail?.status !== "pending") return null;
        const dom = document.querySelector(`[data-msg-id="${CSS.escape(tail.id)}"][data-status="pending"]`);
        return dom ? tail : null;
      }, 1000, 15);
      if (!pendingMsg) throw new Error("长对话发送后未出现 pending 气泡");

      await nextFrame();
      const feedPending = document.querySelector(".chat-sheet-feed");
      const gapPending = feedPending
        ? feedPending.scrollHeight - feedPending.scrollTop - feedPending.clientHeight
        : Infinity;

      const doneMsg = await waitUntil(() => {
        const m = this.ctx.conversation.get(firstChatKey, pendingMsg.id);
        return m && m.status === "done" ? m : null;
      }, 60000, 50);
      if (!doneMsg) throw new Error("长对话最终回复超时");

      await nextFrame();
      const feedDone = document.querySelector(".chat-sheet-feed");
      const gapDone = feedDone
        ? feedDone.scrollHeight - feedDone.scrollTop - feedDone.clientHeight
        : Infinity;

      if (gapPending > 8 || gapDone > 8) {
        throw new Error(
          `发送后未停在最新一条 (gapPending=${Math.round(gapPending)}, gapDone=${Math.round(gapDone)})`
        );
      }
      return `gapPending=${Math.round(gapPending)}, gapDone=${Math.round(gapDone)}, scrollH=${Math.round(feedDone.scrollHeight)}`;
    });
  }

  async #runAsrGroup(firstChatKey, speech16k) {
    await this.#runCase("A1", "语音片段直接转写 (transcribePcm16)", 60000, async () => {
      const clip = speech16k.subarray(0, Math.min(speech16k.length, 5 * 16000));
      const res = await transcribePcm16({ prefs: this.ctx.getPrefs(), int16: clip });
      if (!res.ok || !String(res.text || "").trim()) {
        throw new Error(res.error || "转写结果为空");
      }
      return `text=${res.text.slice(0, 48)}`;
    });

    await this.#runCase("A2", "🎤 语音转文字 → 打字发送 → 再次语音回归", 60000, async () => {
      if (this.ctx.walkStage.liveActive || this.ctx.live.isConnected()) {
        this.ctx.walkStage.exitLiveMode();
      }
      const inputEl = document.getElementById("unified-composer-input");
      const asrBtn = document.getElementById("composer-asr-btn");
      if (!inputEl || !asrBtn) throw new Error("ASR composer DOM missing");
      inputEl.value = "";
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));

      const vmic = createVirtualMicStream();
      this.ctx.mic.hardStop();
      this.ctx.mic.setStreamFactory(async () => vmic.stream);
      try {
        const clip4s = speech16k.subarray(0, Math.min(speech16k.length, 4 * 16000));

        // First voice note
        asrBtn.click();
        await waitUntil(() => this.ctx.walkStage.asrListening, 5000, 30);
        await vmic.playInt16(clip4s);
        const firstDone = await waitUntil(
          () => !this.ctx.walkStage.asrListening && !this.ctx.walkStage.voiceNoteTranscribing && inputEl.value.trim().length > 0,
          30000,
          60
        );
        if (!firstDone) {
          throw new Error(`第一次语音输入未生成文字 (val=${inputEl.value!=""})`);
        }
        const firstText = inputEl.value.trim();

        // Send typed message, wait for model reply
        const lenBefore = this.ctx.conversation.list(firstChatKey).length;
        this.#sendViaUi(`${firstText}`);
        const replied = await waitUntil(() => {
          const list = this.ctx.conversation.list(firstChatKey);
          const tail = list[list.length - 1];
          return list.length >= lenBefore + 2 && tail?.role === "model" && tail?.status === "done"
            ? tail
            : null;
        }, 60000, 60);
        if (!replied) throw new Error("打字发送未收到回复");

        // Second voice note (regression for "打字后语音失效")
        asrBtn.click();
        await waitUntil(() => this.ctx.walkStage.asrListening, 5000, 30);
        await vmic.playInt16(clip4s);
        const secondDone = await waitUntil(
          () => !this.ctx.walkStage.asrListening && !this.ctx.walkStage.voiceNoteTranscribing && inputEl.value.trim().length > 0,
          30000,
          60
        );
        if (!secondDone) {
          throw new Error("发送文字后第二次语音输入失效");
        }
        const secondText = inputEl.value.trim();
        inputEl.value = "";
        inputEl.dispatchEvent(new Event("input", { bubbles: true }));
        return `asr1=${firstText.slice(0, 20)}, asr2=${secondText.slice(0, 20)}`;
      } finally {
        this.ctx.mic.hardStop();
        this.ctx.mic.setStreamFactory(null);
        vmic.close();
      }
    });

    await this.#runCase("A3", "🎤 连点两下只开一次麦克风", 60000, async () => {
      if (this.ctx.walkStage.liveActive || this.ctx.live.isConnected()) {
        this.ctx.walkStage.exitLiveMode();
      }
      const inputEl = document.getElementById("unified-composer-input");
      const asrBtn = document.getElementById("composer-asr-btn");
      if (!inputEl || !asrBtn) throw new Error("ASR composer DOM missing");
      inputEl.value = "";
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));

      this.ctx.mic.hardStop();
      const vmic = createVirtualMicStream();
      let factoryCalls = 0;
      this.ctx.mic.setStreamFactory(async () => {
        factoryCalls += 1;
        await sleep(300);
        return vmic.stream;
      });
      try {
        asrBtn.click();
        await sleep(40);
        asrBtn.click();

        const started = await waitUntil(
          () => this.ctx.walkStage.asrListening && this.ctx.walkStage.voiceNoteSession,
          5000,
          30
        );
        if (!started) throw new Error("连点两次后未启动录音");
        if (factoryCalls !== 1) {
          throw new Error(`期望仅调用 1 次麦克风工厂，实际 ${factoryCalls} 次`);
        }

        const clip3s = speech16k.subarray(0, Math.min(speech16k.length, 3 * 16000));
        await vmic.playInt16(clip3s);
        const done = await waitUntil(
          () =>
            !this.ctx.walkStage.asrListening &&
            !this.ctx.walkStage.voiceNoteTranscribing &&
            inputEl.value.trim().length > 0,
          30000,
          60
        );
        if (!done) throw new Error("录音转写后输入框为空");
        if (this.ctx.walkStage.asrListening || this.ctx.walkStage.voiceNoteSession !== null) {
          throw new Error("结束后语音会话未清理");
        }
        const outText = inputEl.value.trim();
        return `factoryCalls=${factoryCalls}, text=${outText.slice(0, 24)}`;
      } finally {
        inputEl.value = "";
        inputEl.dispatchEvent(new Event("input", { bubbles: true }));
        this.ctx.mic.hardStop();
        this.ctx.mic.setStreamFactory(null);
        vmic.close();
      }
    });
  }

  async #runLiveGroup(firstChatKey, speech16k) {
    await this.#runCase("V1", "进入 Live 并承接此前打字暗号记忆", 60000, async () => {
      const ok = await this.ctx.walkStage.enterLiveMode({ skipMic: true });
      if (!ok || !this.ctx.live.isConnected()) {
        throw new Error("未能进入 Live 会话");
      }
      if (document.getElementById("live-mic-toggle")) {
        throw new Error("skipMic 时不应渲染 #live-mic-toggle");
      }
      const liveStatusEl = document.querySelector(".chat-live-status");
      if (!liveStatusEl) {
        throw new Error("缺少 .chat-live-status 状态栏");
      }
      if (liveStatusEl.closest(".chat-sheet-feed")) {
        throw new Error(".chat-live-status 不应在 .chat-sheet-feed 内部");
      }
      await sleep(120);
      const lenBefore = this.ctx.conversation.list(firstChatKey).length;
      this.#sendViaUi("我刚才让你记住的暗号是什么？");

      const pair = await waitUntil(() => {
        const list = this.ctx.conversation.list(firstChatKey);
        if (list.length < lenBefore + 2) return null;
        const u = list[list.length - 2];
        const m = list[list.length - 1];
        if (u.source === "live" && m.source === "live" && m.status === "done") return { u, m };
        return null;
      }, 60000, 60);
      if (!pair) throw new Error("Live 未产生 user+model 记录");
      if (!pair.m.text.includes("蓝孔雀")) {
        throw new Error(`Live 未承接文本暗号: ${pair.m.text}`);
      }
      return `reply=${pair.m.text.slice(0, 50)}`;
    });

    await this.#runCase("V2", "Live 语音注入 (PCM16 + 静音触发回答)", 60000, async () => {
      let pcm = speech16k.subarray(0, Math.min(speech16k.length, 4 * 16000));
      if (!this.isMock) {
        try {
          const tts = await synthesizeGeminiTts({
            prefs: this.ctx.getPrefs(),
            text: "这幅画是谁画的？",
            lang: "zh",
          });
          if (tts.ok && tts.blobUrl) {
            try {
              pcm = await decodeAudioTo16kInt16(tts.blobUrl, 5);
            } finally {
              URL.revokeObjectURL(tts.blobUrl);
            }
          }
        } catch (_e) {
          // Fall back to prebuilt speech fixture
        }
      }

      const lenBefore = this.ctx.conversation.list(firstChatKey).length;
      const silence = new Int16Array(Math.round(1.5 * 16000));
      const full = new Int16Array(pcm.length + silence.length);
      full.set(pcm, 0);
      full.set(silence, pcm.length);

      for (let off = 0; off < full.length; off += 1600) {
        const chunk = full.subarray(off, Math.min(full.length, off + 1600));
        if (chunk.length === 1600) {
          this.ctx.live.injectMicPcm16(chunk);
        }
        await sleep(100);
      }

      const pair = await waitUntil(() => {
        const list = this.ctx.conversation.list(firstChatKey);
        const recent = list.slice(lenBefore);
        const u = recent.find((m) => m.role === "user" && m.source === "live" && m.text.trim().length > 0);
        const m = recent.find((x) => x.role === "model" && x.source === "live" && (x.status === "done" || x.status === "interrupted") && x.text.trim().length > 0);
        return u && m ? { u, m } : null;
      }, 60000, 80);
      if (!pair) throw new Error("Live 语音注入后未得到用户转写与模型回复");
      return `in=${pair.u.text.slice(0, 20)} -> out=${pair.m.text.slice(0, 32)}`;
    });

    await this.#runCase("V3", "Live 中附图提问与缩略图上屏", 60000, async () => {
      const photoB64 = makeDigitPhotoBase64("4729", this.isMock);
      this.ctx.walkStage.attachPhoto(photoB64);
      const lenBefore = this.ctx.conversation.list(firstChatKey).length;
      this.#sendViaUi("这张图里的四位数字是多少？只回答数字。");

      const pair = await waitUntil(() => {
        const list = this.ctx.conversation.list(firstChatKey);
        if (list.length < lenBefore + 2) return null;
        const u = list[list.length - 2];
        const m = list[list.length - 1];
        if (u.role === "user" && m.role === "model" && m.status === "done") return { u, m };
        return null;
      }, 60000, 60);
      if (!pair) {
        const tail = this.ctx.conversation.list(firstChatKey).slice(-3).map((x) => `${x.role}:${x.source}:${x.status}:${x.text.slice(0, 25)}`);
        throw new Error(`Live 附图提问未完成 (len=${lenBefore}->${this.ctx.conversation.list(firstChatKey).length}, live=${this.ctx.live.state}, tail=${JSON.stringify(tail)})`);
      }
      if (!normalizeDigits(pair.m.text).includes("4729")) {
        throw new Error(`Live 未识别 4729: ${pair.m.text}`);
      }
      const thumbEl = document.querySelector(
        `[data-msg-id="${CSS.escape(pair.u.id)}"] img.chat-thumb`
      );
      if (!thumbEl || !(thumbEl.getAttribute("src") || "").startsWith("data:image/jpeg")) {
        throw new Error("Live 附图用户气泡缺少缩略图");
      }
      return `reply=${pair.m.text.slice(0, 40)}`;
    });

    await this.#runCase("V4", "Live 实时 1fps 视频流识别画面数字", 60000, async () => {
      const origSendVideo = this.ctx.live.sendVideoFrame.bind(this.ctx.live);
      let framesSent = 0;
      this.ctx.live.sendVideoFrame = (b64, opts) => {
        const payload = this.isMock ? appendMockImageTag(b64, "8315") : b64;
        const ok = origSendVideo(payload, opts);
        if (ok) framesSent += 1;
        return ok;
      };
      try {
        const camOk = await this.ctx.walkStage.openCameraInline({ synthetic: true, label: "8315" });
        if (!camOk) throw new Error("无法启动内联虚拟摄像头");
        const gotFrames = await waitUntil(() => framesSent >= 3, 10000, 100);
        if (!gotFrames) throw new Error(`1fps 帧数不足 (${framesSent})`);

        const lenBefore = this.ctx.conversation.list(firstChatKey).length;
        this.#sendViaUi("现在镜头画面里的四位数字是多少？只回答数字。");
        const modelMsg = await waitUntil(() => {
          const list = this.ctx.conversation.list(firstChatKey);
          const tail = list[list.length - 1];
          return list.length >= lenBefore + 2 && tail?.role === "model" && tail?.status === "done"
            ? tail
            : null;
        }, 60000, 60);
        if (!modelMsg) {
          const tail = this.ctx.conversation.list(firstChatKey).slice(-3).map((x) => `${x.role}:${x.source}:${x.status}:${x.text.slice(0, 25)}`);
          throw new Error(`镜头提问未完成 (frames=${framesSent}, len=${lenBefore}->${this.ctx.conversation.list(firstChatKey).length}, live=${this.ctx.live.state}, tail=${JSON.stringify(tail)})`);
        }
        if (!normalizeDigits(modelMsg.text).includes("8315")) {
          throw new Error(`未识别视频帧 8315: ${modelMsg.text}`);
        }
        return `frames=${framesSent}, reply=${modelMsg.text.slice(0, 40)}`;
      } finally {
        this.ctx.live.sendVideoFrame = origSendVideo;
        this.ctx.walkStage.closeCameraInline();
      }
    });

    await this.#runCase("V5", "外放回声保护防自打断 + 真人打断", 90000, async () => {
      let interruptedCount = 0;
      const echoQueue = [];
      const onInterrupted = () => {
        interruptedCount += 1;
      };
      this.ctx.live.addEventListener("interrupted", onInterrupted);
      this.ctx.live.setPlaybackTap((int16_24k) => {
        const resampled = resample24kTo16kScaled(int16_24k, 0.3);
        for (let off = 0; off < resampled.length; off += 1600) {
          const slice = resampled.subarray(off, Math.min(resampled.length, off + 1600));
          if (slice.length >= 800) {
            const padded = new Int16Array(1600);
            padded.set(slice, 0);
            echoQueue.push(padded);
          }
        }
      });

      const makeFallbackEchoChunk = () => {
        const c = new Int16Array(1600);
        for (let i = 0; i < 1600; i += 1) {
          c[i] = Math.round(0.045 * 32767 * Math.sin((2 * Math.PI * 528 * i) / 16000));
        }
        return c;
      };

      try {
        this.ctx.updatePrefs({ echoGate: true });
        const lenBefore = this.ctx.conversation.list(firstChatKey).length;
        const longPrompt = this.isMock
          ? "请用大约二十秒介绍一下这件作品。"
          : "请用一分钟左右的时间，详细介绍一下这件作品的历史和看点。";
        this.#sendViaUi(longPrompt);

        const audioStarted = await waitUntil(
          () => echoQueue.length > 0 && this.ctx.live.isModelAudioPlaying(),
          20000,
          40
        );
        if (!audioStarted) throw new Error("未等到模型音频开始播放");

        const intBefore = interruptedCount;
        // Feed 3s of model's own audio back into mic -> EchoGate must suppress self-barge-in
        for (let i = 0; i < 30; i += 1) {
          const chunk = echoQueue.shift() || makeFallbackEchoChunk();
          this.ctx.live.injectMicPcm16(chunk);
          await sleep(100);
          if (interruptedCount > intBefore) {
            throw new Error(`回声保护开启时在第 ${i + 1} 块发生误打断`);
          }
        }

        const queuedMs = this.ctx.live.modelAudioEndsAt - performance.now();
        const tBarge = performance.now();
        let localStoppedAt = 0;

        // Now inject loud human speech to trigger genuine barge-in
        const baseRms = Math.max(0.02, rmsInt16(speech16k.subarray(0, 16000)));
        const loudFactor = Math.min(6, 0.35 / baseRms);
        const loudPcm = scaleInt16(speech16k.subarray(0, 2 * 16000), loudFactor);
        for (let off = 0; off + 1600 <= loudPcm.length; off += 1600) {
          if (interruptedCount > intBefore) break;
          this.ctx.live.injectMicPcm16(loudPcm.subarray(off, off + 1600));
          if (!this.isMock && queuedMs > 2500 && !localStoppedAt && !this.ctx.live.isModelAudioPlaying()) {
            localStoppedAt = performance.now();
          }
          await sleep(100);
        }

        const waitMs = this.isMock ? 5000 : 8000;
        let bargeMode = "";
        let bargedMsg = null;
        const barged = await waitUntil(() => {
          if (interruptedCount > intBefore) {
            const list = this.ctx.conversation.list(firstChatKey);
            const msg = list
              .slice(lenBefore)
              .find((m) => m.role === "model" && m.status === "interrupted" && m.text.trim().length > 0);
            if (msg) {
              bargeMode = "server";
              bargedMsg = msg;
              return true;
            }
          }
          if (!this.isMock && queuedMs > 2500 && !this.ctx.live.isModelAudioPlaying()) {
            const stoppedAt = localStoppedAt || performance.now();
            if (stoppedAt - tBarge <= 2500) {
              bargeMode = "local";
              return true;
            }
          }
          return false;
        }, waitMs, 50);

        if (!barged) {
          if (!this.isMock && queuedMs <= 2500) {
            return `protected=true, barge=untestable, queuedMs=${Math.round(queuedMs)}`;
          }
          throw new Error(
            this.isMock
              ? "大声说话打断后 5s 内未收到 interrupted 状态或文本为空"
              : `大声说话打断后 8s 内未收到 interrupted 或本地停播 (queuedMs=${Math.round(queuedMs)})`
          );
        }

        // Mock control test: with echoGate=false, the same feedback DOES interrupt
        let controlInterrupted = false;
        if (this.isMock) {
          await sleep(250);
          this.ctx.updatePrefs({ echoGate: false });
          echoQueue.length = 0;
          const ctrlIntBefore = interruptedCount;
          this.#sendViaUi("请用大约二十秒介绍一下这件作品。");
          await waitUntil(() => echoQueue.length > 0 && this.ctx.live.isModelAudioPlaying(), 10000, 40);
          for (let i = 0; i < 20; i += 1) {
            if (interruptedCount > ctrlIntBefore) break;
            const chunk = echoQueue.shift() || makeFallbackEchoChunk();
            this.ctx.live.injectMicPcm16(chunk);
            await sleep(100);
          }
          controlInterrupted = await waitUntil(() => interruptedCount > ctrlIntBefore, 3000, 50);
          if (!controlInterrupted) {
            throw new Error("对照实验 echoGate=false 未触发自打断");
          }
          return `protected=true, barge=${bargeMode}, bargedLen=${bargedMsg.text.length}, mockControl=${controlInterrupted}`;
        }
        return `protected=true, barge=${bargeMode}, bargedLen=${bargedMsg ? bargedMsg.text.length : 0}, queuedMs=${Math.round(queuedMs)}`;
      } finally {
        this.ctx.live.removeEventListener("interrupted", onInterrupted);
        this.ctx.live.setPlaybackTap(null);
        this.ctx.updatePrefs({ echoGate: true });
      }
    });

    await this.#runCase("V6", "退出 Live 保留历史并可继续打字追问", 60000, async () => {
      this.ctx.walkStage.exitLiveMode();
      await sleep(80);
      const listAfterExit = this.ctx.conversation.list(firstChatKey);
      const stuckStreaming = listAfterExit.find((m) => m.status === "streaming");
      if (stuckStreaming) {
        throw new Error(`退出 Live 后仍有消息停留在 streaming: ${stuckStreaming.id}`);
      }

      const lenBefore = listAfterExit.length;
      this.#sendViaUi("我在语音对话里发给你的图片上的四位数字是多少？只回答数字。");
      const modelMsg = await waitUntil(() => {
        const list = this.ctx.conversation.list(firstChatKey);
        const tail = list[list.length - 1];
        return list.length >= lenBefore + 2 && tail?.role === "model" && tail?.status === "done"
          ? tail
          : null;
      }, 60000, 60);
      if (!modelMsg) throw new Error("退出 Live 后打字追问未完成");
      if (!normalizeDigits(modelMsg.text).includes("4729")) {
        throw new Error(`Live → Text 未记住图片数字 4729: ${modelMsg.text}`);
      }
      return `reply=${modelMsg.text.slice(0, 40)}`;
    });

    await this.#runCase("V7", "热麦克风复用（退出再进 Live 仅授权一次）", 60000, async () => {
      this.ctx.updatePrefs({ micWarmSeconds: 180 });
      this.ctx.walkStage.exitLiveMode();
      this.ctx.mic.hardStop();

      const vmic = createVirtualMicStream();
      let factoryCalls = 0;
      this.ctx.mic.setStreamFactory(async () => {
        factoryCalls += 1;
        return vmic.stream;
      });

      try {
        const ok1 = await this.ctx.walkStage.enterLiveMode();
        if (!ok1 || !this.ctx.live.micOpen || factoryCalls !== 1) {
          throw new Error(`第一次进 Live 失败 (ok=${ok1}, micOpen=${this.ctx.live.micOpen}, calls=${factoryCalls})`);
        }
        if (!document.getElementById("live-mic-toggle")) {
          throw new Error("开启麦克风进入 Live 后缺少 #live-mic-toggle");
        }
        this.ctx.walkStage.exitLiveMode();
        if (!this.ctx.mic.isWarm) {
          throw new Error("退出 Live 后麦克风未保持热备状态");
        }
        const ok2 = await this.ctx.walkStage.enterLiveMode();
        if (!ok2 || !this.ctx.live.micOpen || factoryCalls !== 1) {
          throw new Error(`第二次进 Live 重复申请了麦克风 (ok=${ok2}, calls=${factoryCalls})`);
        }
        return `factoryCalls=${factoryCalls}, isWarm=${this.ctx.mic.isWarm}`;
      } finally {
        this.ctx.walkStage.exitLiveMode();
        this.ctx.mic.hardStop();
        this.ctx.mic.setStreamFactory(null);
        vmic.close();
      }
    });

    await this.#runCase("V8", "回复中途退出 Live 保留已说字幕并标为已打断", 60000, async () => {
      const ok = await this.ctx.walkStage.enterLiveMode({ skipMic: true });
      if (!ok) throw new Error("未能进入 Live");
      try {
        const lenBefore = this.ctx.conversation.list(firstChatKey).length;
        this.#sendViaUi("请用大约二十秒介绍一下这件作品。");

        const streamingMsg = await waitUntil(() => {
          const list = this.ctx.conversation.list(firstChatKey);
          const tail = list[list.length - 1];
          return (
            list.length >= lenBefore + 2 &&
            tail?.role === "model" &&
            tail?.status === "streaming" &&
            tail.text.trim().length > 0 &&
            this.ctx.live.isModelAudioPlaying()
          )
            ? tail
            : null;
        }, 20000, 40);
        if (!streamingMsg) throw new Error("未在回答中途捕获到 streaming 字幕");

        this.ctx.walkStage.exitLiveMode();
        await sleep(60);
        const settled = this.ctx.conversation.get(firstChatKey, streamingMsg.id);
        if (!settled || settled.status !== "interrupted" || !settled.text.trim()) {
          throw new Error(`退出后状态不正确: status=${settled?.status}, text=${settled?.text}`);
        }
        return `status=${settled.status}, len=${settled.text.length}`;
      } finally {
        if (this.ctx.walkStage.liveActive || this.ctx.live.isConnected()) {
          this.ctx.walkStage.exitLiveMode();
        }
      }
    });
  }

  render() {
    if (!this.root) return;
    clear(this.root);
    this.root.classList.toggle("is-collapsed", !this.open);

    const head = el("div", { class: "e2e-head" }, [
      el("span", {
        class: "sim-title",
        text: this.open ? `🧪 E2E (${this.mode} · ${APP_VERSION})` : "🧪 E2E",
      }),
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
    this.root.appendChild(head);
    if (!this.open) return;

    const keyInput = el("input", {
      id: "e2e-key-file",
      type: "file",
      class: this.isMock ? "hidden" : "",
      style: { maxWidth: "165px", fontSize: "11px" },
      onChange: async () => {
        const f = keyInput.files?.[0];
        if (!f || this.isMock) return;
        const txt = (await f.text()).trim();
        if (!txt) {
          this.keyStatusText = "Key 文件为空";
          this.render();
          return;
        }
        setApiKeyInMemory(txt);
        this.keyStatusText = `E2E_KEY_LOADED len=${txt.length}`;
        this.ctx.connectivity.probeNow({ manual: true });
        this.render();
      },
    });

    const controls = el("div", { class: "e2e-controls" }, [
      el(
        "button",
        {
          id: "e2e-run",
          class: "pill-btn pill-btn-gold pill-btn-sm",
          type: "button",
          disabled: this.running,
          onClick: () => this.run(),
        },
        [this.running ? "⏳ 运行中..." : "▶ 运行端到端测试"]
      ),
      keyInput,
      this.snapshot
        ? el(
            "button",
            {
              class: "pill-btn pill-btn-sm pill-btn-ghost",
              type: "button",
              disabled: this.running,
              onClick: () => {
                this.restoreSnapshot().then(() => showToast("已还原测试前状态"));
              },
            },
            ["还原"]
          )
        : null,
    ]);
    this.root.appendChild(controls);

    this.root.appendChild(el("div", { class: "e2e-status", text: this.keyStatusText }));

    if (this.done) {
      const rep = this.report();
      this.root.appendChild(
        el("div", {
          class: "e2e-status",
          text: `E2E_DONE · E2E_SUMMARY pass=${rep.summary.pass} fail=${rep.summary.fail} skip=${rep.summary.skip}`,
        })
      );
    }

    if (this.results.length) {
      this.root.appendChild(
        el(
          "div",
          { class: "e2e-results" },
          this.results.map((r) =>
            el("div", { class: `e2e-row ${r.status}` }, [
              el("div", {
                text: `${r.status === "pass" ? "✅" : r.status === "skip" ? "⏭️" : "❌"} ${r.id} ${r.name} [${r.ms}ms]`,
              }),
              r.detail ? el("div", { class: "sim-detail", text: r.detail }) : null,
            ])
          )
        )
      );
    }
  }
}
