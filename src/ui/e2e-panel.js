/**
 * End-to-End Automated Test Harness & Control Panel (?e2e=1).
 *
 * Supports:
 * - Mock mode (?e2e=1&mock=1): redirects direct API calls to loopback mock server with "mock-key".
 * - Real-key mode (?e2e=1): reads API key from a local file input (#e2e-key-file) into RAM only.
 * - Groups: ?groups=text,asr,live (or all).
 */

import { getDirectApiBase, setDirectApiBaseForTests } from "../engine/transport.js";
import { hasApiKeyInMemory, setApiKeyInMemory } from "../engine/storage.js";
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

function normalizeDigits(text) {
  let out = String(text || "");
  out = out.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  out = out.replace(/[零〇一二两三四五六七八九]/g, (ch) => CN_DIGIT_MAP[ch] || ch);
  return out.replace(/[\s,，\-_.。]/g, "");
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
  const jpgBytes = base64ToBytes(b64);
  const tagBytes = new TextEncoder().encode(`E2E:${digits}`);
  const merged = new Uint8Array(jpgBytes.length + tagBytes.length);
  merged.set(jpgBytes, 0);
  merged.set(tagBytes, jpgBytes.length);
  return bytesToBase64(merged);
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

      if (this.groups.has("text")) {
        await this.#runTextGroup(firstArt, firstChatKey);
      }
      if (this.groups.has("asr")) {
        this.#record("ASR", "语音转写组", "skip", 0, "Wave B 待实现");
      }
      if (this.groups.has("live")) {
        this.#record("LIVE", "Live 对话组", "skip", 0, "Wave B 待实现");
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
    const sendViaUi = (text) => {
      const inputEl = document.getElementById("unified-composer-input");
      const sendBtn = document.getElementById("composer-send-btn");
      if (!inputEl || !sendBtn) throw new Error("Composer DOM missing");
      inputEl.value = text;
      inputEl.dispatchEvent(new Event("input", { bubbles: true }));
      sendBtn.click();
    };

    const inputBefore = document.getElementById("unified-composer-input");
    let draftSurvivedDuringPending = false;

    await this.#runCase("T1", "打字提问即时上屏与回复", 60000, async () => {
      const baseLen = this.ctx.conversation.list(firstChatKey).length;
      sendViaUi("请用一两句话介绍一下眼前这件作品。");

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

      // Type a draft while model reply is pending (verified in T6 as well)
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
      return `len=${doneMsg.text.trim().length}, draftKept=${draftSurvivedDuringPending}, api=${getDirectApiBase()}`;
    });

    await this.#runCase("T2", "多轮上下文暗号记忆", 60000, async () => {
      const lenBefore1 = this.ctx.conversation.list(firstChatKey).length;
      sendViaUi("请记住暗号是蓝孔雀，只需回复“记住了”。");
      const m1 = await waitUntil(() => {
        const list = this.ctx.conversation.list(firstChatKey);
        const tail = list[list.length - 1];
        return list.length >= lenBefore1 + 2 && tail?.role === "model" && tail?.status === "done"
          ? tail
          : null;
      }, 60000, 50);
      if (!m1) throw new Error("设置暗号未完成");

      const lenBefore2 = this.ctx.conversation.list(firstChatKey).length;
      sendViaUi("我刚才让你记住的暗号是什么？");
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
      sendViaUi("这张图里的四位数字是多少？只回答数字。");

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
        sendViaUi("触发 404 错误后重试");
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
