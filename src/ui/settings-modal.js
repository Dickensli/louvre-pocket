/**
 * Settings, Gemini 4 Model & Thinking Level, Bilingual/TTS, GPS & Offline Pack Modal (v2)
 *
 * Security invariant:
 * - API key and BFF token write ONLY to JS closure memory (RAM), NEVER localStorage.
 * - Never renders raw secrets back into DOM value attributes after saving.
 */

import { createReplicatedVoice, WavMicRecorder } from "../engine/gemini-tts.js";
import { resolveMuseumPath } from "../museum-registry.js";
import { APP_VERSION } from "../version.js";
import {
  clearAllSessionData,
  clearRuntimeSecrets,
  hasApiKeyInMemory,
  hasProxyTokenInMemory,
  sanitizeBffUrl,
  setApiKeyInMemory,
  setProxyTokenInMemory,
} from "../engine/storage.js";
import { clear, el, showToast } from "./dom.js";

export function openSettingsModal(modalRoot, ctx) {
  let isOpen = true;
  const swListeners = [];
  let activeRecorder = null;

  const stopAnyRecorder = () => {
    if (activeRecorder) {
      try {
        activeRecorder.stopToWav24kBase64();
      } catch (_e) {
        // Ignore
      }
      activeRecorder = null;
    }
  };

  const teardown = () => {
    isOpen = false;
    stopAnyRecorder();
    if ("serviceWorker" in navigator) {
      for (const fn of swListeners) {
        navigator.serviceWorker.removeEventListener("message", fn);
      }
    }
    swListeners.length = 0;
  };
  ctx.setModalCleanup(teardown);

  const close = () => {
    ctx.closeModal();
  };

  const render = () => {
    const prefs = ctx.getPrefs();
    clear(modalRoot);
    modalRoot.classList.remove("hidden");

    const sheet = el("div", { class: "modal-sheet" });
    sheet.addEventListener("click", (ev) => ev.stopPropagation());

    const modeSelect = el("select", { id: "set-transport-mode", name: "transportMode", class: "field-select" }, [
      el("option", {
        value: "3p-direct",
        selected: prefs.transportMode === "3p-direct",
        text: "3P 直连：个人 AI Studio API Key（仅存内存，适合手机/GitHub Pages）",
      }),
      el("option", {
        value: "3p-bff",
        selected: prefs.transportMode === "3p-bff",
        text: "BFF 代理模式（Key 留在服务端：bff/server.py 或本地模拟自测）",
      }),
    ]);

    const apiKeyInput = el("input", {
      id: "set-api-key",
      name: "apiKey",
      class: "field-input",
      type: "password",
      autocomplete: "off",
      placeholder: hasApiKeyInMemory()
        ? "已载入内存（刷新/关页自动清空，留空保持不变）"
        : "粘贴个人 Gemini API Key（仅存当前标签页内存，不写 localStorage）",
    });

    const bffUrlInput = el("input", {
      id: "set-bff-url",
      name: "bffUrl",
      class: "field-input",
      type: "url",
      value: prefs.bffUrl || "http://127.0.0.1:8787",
      placeholder: "http://127.0.0.1:8787",
    });

    const proxyTokenInput = el("input", {
      id: "set-proxy-token",
      name: "proxyToken",
      class: "field-input",
      type: "password",
      autocomplete: "off",
      placeholder: hasProxyTokenInMemory()
        ? "已载入内存（刷新/关页自动清空，留空保持不变）"
        : "可选：代理访问 Token（仅存内存）",
    });

    const modelInput = el("input", {
      id: "set-model-name",
      name: "modelName",
      class: "field-input",
      type: "text",
      value: prefs.modelName || "models/gemini-4-live",
    });

    const thinkingSelect = el("select", { id: "set-thinking-level", name: "thinkingLevel", class: "field-select" }, [
      el("option", { value: "MINIMAL", selected: prefs.thinkingLevel === "MINIMAL", text: "MINIMAL — 极速回应（最低延迟）" }),
      el("option", { value: "LOW", selected: prefs.thinkingLevel === "LOW", text: "LOW — 推荐（轻量思考 + 流畅语音）" }),
      el("option", { value: "MEDIUM", selected: prefs.thinkingLevel === "MEDIUM", text: "MEDIUM — 中等深度（适合追问艺术史细节）" }),
      el("option", { value: "HIGH", selected: prefs.thinkingLevel === "HIGH", text: "HIGH — 深度思考（复杂跨作品对比）" }),
    ]);

    const snapModelInput = el("input", {
      id: "set-snap-model",
      name: "snapModelName",
      class: "field-input",
      type: "text",
      value: prefs.snapModelName || "gemini-4-hydrogen",
    });

    const ttsModelInput = el("input", {
      id: "set-tts-model",
      name: "ttsModelName",
      class: "field-input",
      type: "text",
      value: prefs.ttsModelName || "gemini-3.8-flash-tts",
    });

    const voiceSelect = el("select", { id: "set-voice-name", name: "voiceName", class: "field-select" }, [
      ...["Leda", "Aoede", "Kore", "Puck", "Charon", "Fenrir"].map((v) =>
        el("option", { value: v, selected: prefs.voiceName === v, text: v === "Leda" ? "Leda（推荐·温润中英双语）" : v })
      ),
    ]);

    const customVoiceInput = el("input", {
      id: "set-custom-voice-id",
      name: "customVoiceId",
      class: "field-input",
      type: "text",
      value: prefs.customVoiceId || "",
      placeholder: "可选：粘贴 AI Studio 复刻的 voice_... 或下方直接录音生成",
    });

    const useCustomInLiveChk = el("input", {
      id: "set-custom-voice-live",
      name: "useCustomVoiceInLive",
      type: "checkbox",
      checked: Boolean(prefs.useCustomVoiceInLive),
      style: { marginRight: "8px" },
    });

    // Built-in Gemini 3.8 TTS Voice Replication mini-recorder
    let sourceWavB64 = "";
    let consentWavB64 = "";
    let recTarget = ""; // "" | "source" | "consent"
    const vrStatusEl = el("div", {
      class: "field-hint",
      style: { color: "#E2C07A", marginBottom: "6px" },
      text: "需个人 AI Studio Paid Tier 1+ Key。也可先在 aistudio.google.com/generate-speech 复刻后把 voice_... 粘贴到上方。",
    });
    const recSourceBtn = el("button", { class: "pill-btn pill-btn-sm", type: "button" }, ["🎙️ 1. 录 15 秒自然说话"]);
    const recConsentBtn = el("button", { class: "pill-btn pill-btn-sm", type: "button" }, ["🎙️ 2. 录授权声明"]);
    const createVrBtn = el("button", { class: "pill-btn pill-btn-gold pill-btn-sm", type: "button" }, ["✨ 3. 生成我的专属声音"]);

    const toggleRec = async (which, btn, idleLabel) => {
      if (recTarget === which && activeRecorder) {
        const res = activeRecorder.stopToWav24kBase64();
        activeRecorder = null;
        recTarget = "";
        if (which === "source") sourceWavB64 = res.base64;
        else consentWavB64 = res.base64;
        btn.textContent = `✅ 已录 (${res.durationSec}s · 重录)`;
        vrStatusEl.textContent =
          sourceWavB64 && consentWavB64
            ? "两段录音都已就绪，点击「3. 生成我的专属声音」提交复刻！"
            : `已录制 ${res.durationSec} 秒 24kHz WAV，请继续录另一段。`;
        return;
      }
      stopAnyRecorder();
      if (recTarget === "source") recSourceBtn.textContent = sourceWavB64 ? "✅ 已录 (重录)" : "🎙️ 1. 录 15 秒自然说话";
      if (recTarget === "consent") recConsentBtn.textContent = consentWavB64 ? "✅ 已录 (重录)" : "🎙️ 2. 录授权声明";
      try {
        const rec = new WavMicRecorder();
        activeRecorder = rec;
        const started = await rec.start();
        if (!isOpen || !started || activeRecorder !== rec) {
          rec.stopToWav24kBase64();
          return;
        }
        recTarget = which;
        btn.textContent = "⏹ 正在录音…点此结束";
        vrStatusEl.textContent =
          which === "consent"
            ? "请清晰朗读：「我是此声音的拥有者并授权谷歌使用此声音创建语音合成模型」"
            : "请在安静环境自然说 10–30 秒中文或英文（例如随便聊聊你最想看的画作），说完点结束。";
      } catch (err) {
        activeRecorder = null;
        recTarget = "";
        btn.textContent = idleLabel;
        vrStatusEl.textContent = `无法打开麦克风：${err?.message || "请检查浏览器麦克风权限"}`;
      }
    };

    recSourceBtn.addEventListener("click", () => toggleRec("source", recSourceBtn, "🎙️ 1. 录 15 秒自然说话"));
    recConsentBtn.addEventListener("click", () => toggleRec("consent", recConsentBtn, "🎙️ 2. 录授权声明"));
    createVrBtn.addEventListener("click", async () => {
      if (apiKeyInput.value.trim()) setApiKeyInMemory(apiKeyInput.value.trim());
      if (proxyTokenInput.value.trim()) setProxyTokenInMemory(proxyTokenInput.value.trim());
      createVrBtn.disabled = true;
      vrStatusEl.textContent = "正在提交给 Gemini Voices API 校验声纹并复刻（约 5–10 秒）...";
      const tempPrefs = {
        ...ctx.getPrefs(),
        transportMode: modeSelect.value,
        bffUrl: sanitizeBffUrl(bffUrlInput.value.trim(), "http://127.0.0.1:8787"),
        ttsModelName: ttsModelInput.value.trim() || "gemini-3.8-flash-tts",
      };
      const res = await createReplicatedVoice({
        prefs: tempPrefs,
        sourceWavBase64: sourceWavB64,
        consentWavBase64: consentWavB64,
      });
      createVrBtn.disabled = false;
      if (!isOpen) return;
      if (res.ok && res.voiceId) {
        customVoiceInput.value = res.voiceId;
        ctx.updatePrefs({ customVoiceId: res.voiceId });
        vrStatusEl.style.color = "#34D399";
        vrStatusEl.textContent = `✅ 复刻成功！已自动绑定你的专属声音：${res.voiceId}`;
        showToast(`已生成并绑定你的声音：${res.voiceId}`);
      } else {
        vrStatusEl.style.color = "#F87171";
        vrStatusEl.textContent = res.error || "复刻失败";
      }
    });

    const langSelect = el("select", { id: "set-lang-mode", name: "langMode", class: "field-select" }, [
      el("option", { value: "zh", selected: prefs.langMode === "zh", text: "中文讲解（默认）" }),
      el("option", { value: "en", selected: prefs.langMode === "en", text: "English Only" }),
      el("option", { value: "bi", selected: prefs.langMode === "bi", text: "中英双语对照（Bilingual）" }),
    ]);

    const geminiTtsChk = el("input", {
      id: "set-gemini-tts",
      name: "preferGeminiTtsOnline",
      type: "checkbox",
      checked: Boolean(prefs.preferGeminiTtsOnline),
      style: { marginRight: "8px" },
    });

    const gpsSuggestChk = el("input", {
      id: "set-gps-suggest",
      name: "gpsAutoSuggest",
      type: "checkbox",
      checked: Boolean(prefs.gpsAutoSuggest),
      style: { marginRight: "8px" },
    });

    const offlineLockChk = el("input", {
      id: "set-offline-lock",
      name: "offlineLock",
      type: "checkbox",
      checked: Boolean(prefs.offlineLock || prefs.execMode === "local"),
      style: { marginRight: "8px" },
    });

    const echoGateChk = el("input", {
      id: "set-echo-gate",
      name: "echoGate",
      type: "checkbox",
      checked: prefs.echoGate !== false,
      style: { marginRight: "8px" },
    });

    const micWarmChk = el("input", {
      id: "set-mic-warm",
      name: "micWarmSeconds",
      type: "checkbox",
      checked: Number(prefs.micWarmSeconds ?? 180) > 0,
      style: { marginRight: "8px" },
    });

    const apiKeyGroup = el("div", { class: "field-group" }, [
      el("label", { class: "field-label", for: "set-api-key", text: "个人 Gemini API Key（仅存 RAM 内存）" }),
      apiKeyInput,
      el("div", {
        class: "field-hint",
        text: "个人手机直接使用：在 Google AI Studio 申请免费/个人 Gemini API Key（3 小时游览约 $0–$2）。Key 严格仅存当前标签页 RAM 内存，绝不写入 localStorage/Cookie，关页即焚；公共或多人部署建议切换 BFF 代理模式。",
      }),
    ]);

    const bffGroup = el("div", {}, [
      el("div", { class: "field-group" }, [
        el("label", { class: "field-label", for: "set-bff-url", text: "BFF 代理地址（bff/server.py 或本地自测服务）" }),
        bffUrlInput,
      ]),
      el("div", { class: "field-group" }, [
        el("label", { class: "field-label", for: "set-proxy-token", text: "BFF 访问 Token（可选，仅存 RAM）" }),
        proxyTokenInput,
      ]),
    ]);

    const syncTransportFields = () => {
      const isBff = modeSelect.value === "3p-bff";
      apiKeyGroup.classList.toggle("hidden", isBff);
      bffGroup.classList.toggle("hidden", !isBff);
    };
    modeSelect.addEventListener("change", syncTransportFields);
    syncTransportFields();

    const packStatusEl = el("div", {
      class: "field-hint",
      style: { marginBottom: "8px", color: "#F2EDE4" },
      text: `点击「核验离线包」检查${ctx.museum?.nameZh || "当前馆"}地图、${ctx.catalog.masterpieces.length} 篇双语故事、核心 MP3 与缩略图缓存状态`,
    });
    const prefetchStatusEl = el("div", {
      class: "field-hint hidden",
      style: { marginBottom: "8px", color: "#34D399" },
      text: "",
    });

    const saveAll = () => {
      if (apiKeyInput.value.trim()) {
        setApiKeyInMemory(apiKeyInput.value.trim());
      }
      if (proxyTokenInput.value.trim()) {
        setProxyTokenInMemory(proxyTokenInput.value.trim());
      }
      const prevPrefs = ctx.getPrefs();
      const rawBff = bffUrlInput.value.trim();
      const validatedBff = rawBff ? sanitizeBffUrl(rawBff, "") : "http://127.0.0.1:8787";
      const safeBffUrl = validatedBff || "http://127.0.0.1:8787";
      if (rawBff && !validatedBff) {
        showToast("BFF 地址格式无效（需合法 http(s):// 且不含空格/参数），已回退默认地址", 3200);
      }
      ctx.updatePrefs({
        transportMode: modeSelect.value,
        bffUrl: safeBffUrl,
        modelName: modelInput.value.trim() || "models/gemini-4-live",
        thinkingLevel: thinkingSelect.value,
        snapModelName: snapModelInput.value.trim() || "gemini-4-hydrogen",
        ttsModelName: ttsModelInput.value.trim() || "gemini-3.8-flash-tts",
        voiceName: voiceSelect.value,
        customVoiceId: customVoiceInput.value.trim(),
        useCustomVoiceInLive: useCustomInLiveChk.checked,
        langMode: langSelect.value,
        preferGeminiTtsOnline: geminiTtsChk.checked,
        gpsAutoSuggest: gpsSuggestChk.checked,
        offlineLock: offlineLockChk.checked,
        execMode: offlineLockChk.checked ? "local" : "api",
        echoGate: echoGateChk.checked,
        micWarmSeconds: micWarmChk.checked ? 180 : 0,
      });
      if (!micWarmChk.checked && ctx.mic && !ctx.live?.isConnected()) {
        ctx.mic.hardStop();
      }
      if (
        offlineLockChk.checked ||
        prevPrefs.transportMode !== modeSelect.value ||
        prevPrefs.bffUrl !== safeBffUrl
      ) {
        if (ctx.walkStage?.liveActive || ctx.live.state !== "idle") {
          ctx.walkStage?.exitLiveMode();
        }
      }
      ctx.connectivity.probeNow({ manual: true });
      showToast("设置已生效（密钥仅保留在内存）");
      close();
    };

    const verifyOffline = () => {
      if (!("serviceWorker" in navigator) || !navigator.serviceWorker.controller) {
        packStatusEl.textContent = "当前尚未激活 Service Worker（通过 HTTPS 或 127.0.0.1 访问后刷新一次即可激活）";
        return;
      }
      packStatusEl.textContent = "正在校验离线包完整度...";
      const onMsg = (ev) => {
        if (ev.data?.type === "OFFLINE_PACK_STATUS") {
          navigator.serviceWorker.removeEventListener("message", onMsg);
          if (!isOpen) return;
          const d = ev.data;
          packStatusEl.textContent = d.ready
            ? `✅ 离线包完好：${d.cachedAssets}/${d.expectedAssets} 核心文件 · ${d.cachedAudio || 0} 条离线 MP3 · ${d.cachedThumbs} 张缩略图 · ${d.cachedTts || 0} 条 Gemini TTS 缓存`
            : `⚠️ 已缓存 ${d.cachedAssets}/${d.expectedAssets} 核心文件（保持联网数秒后再核验）`;
        }
      };
      swListeners.push(onMsg);
      navigator.serviceWorker.addEventListener("message", onMsg);
      navigator.serviceWorker.controller.postMessage({ type: "VERIFY_OFFLINE_PACK" });
    };

    let allAssetsPromise = null;
    const collectAllMuseumAssets = () => {
      if (allAssetsPromise) return allAssetsPromise;
      allAssetsPromise = (async () => {
        const audioSet = new Set();
        const thumbSet = new Set();
        const addList = (list) => {
          if (!Array.isArray(list)) return;
          for (const m of list) {
            if (!m) continue;
            if (m.audioUrl) audioSet.add(m.audioUrl);
            if (m.audioUrlEn) audioSet.add(m.audioUrlEn);
            if (m.thumb) thumbSet.add(m.thumb);
          }
        };
        addList(ctx.catalog.masterpieces);
        const museums = ctx.registry?.listMuseums?.() || [];
        await Promise.all(
          museums
            .filter((entry) => entry?.id && entry.id !== ctx.museum?.id)
            .map(async (entry) => {
              try {
                const cfg = await ctx.registry.loadMuseumConfig(entry.id);
                const resp = await fetch(resolveMuseumPath(cfg, "data/masterpieces.json"));
                if (resp.ok) {
                  addList(await resp.json());
                }
              } catch (_err) {
                // Keep active museum assets even if a secondary pack fetch fails offline
              }
            })
        );
        return { audioUrls: [...audioSet], thumbUrls: [...thumbSet] };
      })();
      return allAssetsPromise;
    };

    const prefetchAudio = async () => {
      if (!("serviceWorker" in navigator) || !navigator.serviceWorker.controller) {
        showToast("Service Worker 未就绪，请先刷新一次页面");
        return;
      }
      prefetchStatusEl.classList.remove("hidden");
      prefetchStatusEl.textContent = "正在整理全部博物馆离线音频清单...";
      const { audioUrls: urls } = await collectAllMuseumAssets();
      if (!isOpen) return;
      prefetchStatusEl.textContent = `正在离线锁定全部 ${urls.length} 条精选语音 MP3...`;
      const onMsg = (ev) => {
        if (ev.data?.type === "AUDIO_PREFETCH_DONE") {
          navigator.serviceWorker.removeEventListener("message", onMsg);
          if (!isOpen) return;
          prefetchStatusEl.classList.remove("hidden");
          prefetchStatusEl.textContent = `✅ 全部语音离线就绪：${ev.data.cached}/${ev.data.total} 条 MP3 已缓存（断网可秒播）`;
        }
      };
      swListeners.push(onMsg);
      navigator.serviceWorker.addEventListener("message", onMsg);
      navigator.serviceWorker.controller.postMessage({ type: "PREFETCH_AUDIO", urls });
    };

    const prefetchThumbs = async () => {
      if (!("serviceWorker" in navigator) || !navigator.serviceWorker.controller) {
        showToast("Service Worker 未就绪，请先刷新一次页面");
        return;
      }
      prefetchStatusEl.classList.remove("hidden");
      prefetchStatusEl.textContent = "正在整理全部博物馆缩略图清单...";
      const { thumbUrls: urls } = await collectAllMuseumAssets();
      if (!isOpen) return;
      prefetchStatusEl.textContent = `正在后台缓存全部 ${urls.length} 张 Wikimedia 缩略图供断网浏览...`;
      const onMsg = (ev) => {
        if (ev.data?.type === "THUMBS_PREFETCH_DONE") {
          navigator.serviceWorker.removeEventListener("message", onMsg);
          if (!isOpen) return;
          prefetchStatusEl.classList.remove("hidden");
          prefetchStatusEl.textContent = `✅ 缩略图预缓存完成：${ev.data.cached}/${ev.data.total} 张已存入本地`;
        }
      };
      swListeners.push(onMsg);
      navigator.serviceWorker.addEventListener("message", onMsg);
      navigator.serviceWorker.controller.postMessage({ type: "PREFETCH_THUMBS", urls });
    };

    const multiMuseum = (ctx.registry?.listMuseums?.() || []).length > 1;
    const prefetchAudioBtn = el(
      "button",
      { class: "pill-btn pill-btn-sm pill-btn-gold", type: "button", onClick: prefetchAudio },
      [`🎧 锁定全部 ${ctx.catalog.masterpieces.filter((m) => m.audioUrl).length}${multiMuseum ? "+" : ""} 条离线 MP3`]
    );
    const prefetchThumbsBtn = el(
      "button",
      { class: "pill-btn pill-btn-sm pill-btn-ghost", type: "button", onClick: prefetchThumbs },
      [`🖼️ 缓存 ${ctx.catalog.masterpieces.length}${multiMuseum ? "+" : ""} 张缩略图`]
    );
    collectAllMuseumAssets().then(({ audioUrls, thumbUrls }) => {
      if (!isOpen) return;
      prefetchAudioBtn.textContent = `🎧 锁定全部 ${audioUrls.length} 条离线 MP3`;
      prefetchThumbsBtn.textContent = `🖼️ 缓存全部 ${thumbUrls.length} 张缩略图`;
    });

    const header = el("div", { class: "modal-header" }, [
      el("h2", { class: "modal-title", text: "Gemini 4 模型 · 双语语音与离线包设置" }),
      el("button", { class: "pill-btn pill-btn-sm", type: "button", onClick: close }, ["关闭"]),
    ]);

    const body = el(
      "form",
      {
        class: "modal-body",
        autocomplete: "off",
        onSubmit: (ev) => {
          ev.preventDefault();
          saveAll();
        },
      },
      [
      el("div", { class: "field-group" }, [
        el("label", { class: "field-label", for: "set-transport-mode", text: "AI 连接通道模式" }),
        modeSelect,
      ]),
      apiKeyGroup,
      bffGroup,
      el("div", { class: "field-group" }, [
        el("label", { class: "field-label", for: "set-model-name", text: "实时语音/视频流模型 (Live)" }),
        modelInput,
      ]),
      el("div", { class: "field-group" }, [
        el("label", { class: "field-label", for: "set-thinking-level", text: "Gemini 4 Live 思考深度 (ThinkingConfig)" }),
        thinkingSelect,
      ]),
      el("div", { class: "field-group" }, [
        el("label", { class: "field-label", for: "set-snap-model", text: "打字 + 拍照图解模型" }),
        snapModelInput,
      ]),
      el("div", { class: "field-group" }, [
        el("label", { class: "field-label", for: "set-tts-model", text: "在线真人 TTS 语音模型" }),
        ttsModelInput,
      ]),
      el("div", { class: "field-group" }, [
        el("label", { class: "field-label", for: "set-voice-name", text: "耳机默认音色 (Live & Gemini 3.8 TTS)" }),
        voiceSelect,
      ]),
      el("div", { class: "field-group" }, [
        el("label", { class: "field-label", for: "set-custom-voice-id", text: "自定义复刻音色 ID（用你自己的声音讲解）" }),
        customVoiceInput,
        el("div", {
          class: "field-hint",
          text: `填了 voice_... 后，联网 Gemini 3.8 TTS（全部 ${ctx.catalog.masterpieces.length} 件中英讲解）会自动用你的声音说话！（Voice Replication 需 Gemini API Tier 3 资格；预置音色 Leda/Kore 等支持所有标准 Key）`,
        }),
      ]),
      el("div", { class: "field-group" }, [
        el("label", { for: "set-custom-voice-live", style: { display: "flex", alignItems: "center", fontSize: "13px", cursor: "pointer" } }, [
          useCustomInLiveChk,
          "Gemini 4 Live 实时对话也用此复刻声音（公网 API 仅限 Paid Tier 3，Tier 1 请保持关闭）",
        ]),
      ]),
      el("div", { class: "card", style: { marginTop: "6px", marginBottom: "10px" } }, [
        el("div", { class: "section-eyebrow", text: "🎙️ 复刻我的声音（Gemini 3.8 TTS Voice Replication）" }),
        el("div", {
          class: "field-hint",
          style: { color: "#F2EDE4", marginBottom: "6px" },
          text: "简体中文授权声明（逐字朗读）：我是此声音的拥有者并授权谷歌使用此声音创建语音合成模型",
        }),
        vrStatusEl,
        el("div", { class: "art-action-row", style: { marginBottom: "0" } }, [
          recSourceBtn,
          recConsentBtn,
          createVrBtn,
        ]),
      ]),
      el("div", { class: "field-group" }, [
        el("label", { class: "field-label", for: "set-lang-mode", text: "展品介绍与 AI 回答语言" }),
        langSelect,
      ]),
      el("div", { class: "field-group" }, [
        el("label", { for: "set-gemini-tts", style: { display: "flex", alignItems: "center", fontSize: "13.5px", cursor: "pointer" } }, [
          geminiTtsChk,
          "联网时用 Gemini 3.8 TTS 合成剩余展品和英文朗读（自动缓存到手机）",
        ]),
      ]),
      el("div", { class: "field-group" }, [
        el("label", { for: "set-gps-suggest", style: { display: "flex", alignItems: "center", fontSize: "13.5px", cursor: "pointer" } }, [
          gpsSuggestChk,
          "开启温和 GPS 翼区提醒（仅精度 ≤35m 时顶部建议切厅，绝不强行跳页）",
        ]),
      ]),
      el("div", { class: "field-group" }, [
        el("label", { for: "set-offline-lock", style: { display: "flex", alignItems: "center", fontSize: "13.5px", cursor: "pointer" } }, [
          offlineLockChk,
          `开启「纯离线省电锁」（不连网，仅用本地 ${ctx.catalog.masterpieces.length} 篇双语故事 + 离线 MP3 + 平面图）`,
        ]),
      ]),
      el("div", { class: "field-group" }, [
        el("label", { for: "set-echo-gate", style: { display: "flex", alignItems: "center", fontSize: "13.5px", cursor: "pointer" } }, [
          echoGateChk,
          "外放回声保护（防止 AI 被自己的声音打断）",
        ]),
      ]),
      el("div", { class: "field-group" }, [
        el("label", { for: "set-mic-warm", style: { display: "flex", alignItems: "center", fontSize: "13.5px", cursor: "pointer" } }, [
          micWarmChk,
          "退出 Live 后保留麦克风 3 分钟（减少 iPhone 反复弹授权）",
        ]),
      ]),
      el("div", { class: "card", style: { marginTop: "8px", marginBottom: "0" } }, [
        el("div", { class: "section-eyebrow", text: "出发前离线自检（酒店 Wi-Fi 下点一遍）" }),
        packStatusEl,
        prefetchStatusEl,
        el("div", { class: "art-action-row", style: { marginBottom: "0" } }, [
          el("button", { class: "pill-btn pill-btn-sm", type: "button", onClick: verifyOffline }, ["🔍 核验离线包"]),
          prefetchAudioBtn,
          prefetchThumbsBtn,
        ]),
      ]),
      el("div", {
        class: "field-hint",
        style: { marginTop: "10px", textAlign: "center" },
        text: `版本 ${APP_VERSION}`,
      }),
    ]);

    const footer = el("div", { class: "modal-footer" }, [
      el(
        "button",
        {
          class: "pill-btn pill-btn-sm",
          type: "button",
          onClick: () => {
            clearRuntimeSecrets();
            apiKeyInput.value = "";
            proxyTokenInput.value = "";
            apiKeyInput.placeholder = "粘贴个人 Gemini API Key（仅存当前标签页内存，不写 localStorage）";
            proxyTokenInput.placeholder = "可选：代理访问 Token（仅存内存）";
            ctx.walkStage?.exitLiveMode();
            showToast("已清空内存中的 API Key 与 Token");
          },
        },
        ["清空内存密钥"]
      ),
      el(
        "button",
        {
          class: "pill-btn pill-btn-sm",
          type: "button",
          onClick: () => {
            clearAllSessionData();
            ctx.live.disconnect();
            showToast("已重置全部会话数据与密钥");
            window.location.reload();
          },
        },
        ["彻底重置"]
      ),
      el("button", { class: "pill-btn pill-btn-gold", type: "button", onClick: saveAll }, ["保存并生效"]),
    ]);

    sheet.appendChild(header);
    sheet.appendChild(body);
    sheet.appendChild(footer);

    modalRoot.appendChild(sheet);
    modalRoot.onclick = close;
  };

  render();
}
