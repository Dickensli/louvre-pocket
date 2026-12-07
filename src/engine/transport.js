/**
 * Pluggable Transport Adapter Abstraction (Gemini 4 Live + Gemini 4 Hydrogen + Gemini 3.8 Flash TTS).
 *
 * 100% public Gemini Developer API (`generativelanguage.googleapis.com`):
 * - "3p-direct": Browser -> public Gemini v1beta WS & HTTPS endpoints (RAM-only user API key).
 * - "3p-bff":    Browser -> self-hosted BFF proxy (`bff/server.py` on 127.0.0.1:8787)
 *                so API keys stay strictly server-side.
 */

import { getApiKeyInMemory, getProxyTokenInMemory } from "./storage.js";

let directApiBaseOverride = "";
const isLoopbackHost = (h) => h === "127.0.0.1" || h === "localhost";

export function setDirectApiBaseForTests(base) {
  if (!base) {
    directApiBaseOverride = "";
    return true;
  }
  if (typeof window === "undefined" || !isLoopbackHost(window.location.hostname)) {
    return false;
  }
  try {
    const u = new URL(String(base));
    if ((u.protocol === "http:" || u.protocol === "https:") && isLoopbackHost(u.hostname)) {
      directApiBaseOverride = u.origin;
      return true;
    }
  } catch (_err) {
    // Ignore invalid URL
  }
  return false;
}

export function getDirectApiBase() {
  return directApiBaseOverride || "https://generativelanguage.googleapis.com";
}

/**
 * Builds a museum- and artwork-grounded System Instruction (SI) from the active
 * Museum Content Pack's `promptConfig`, active room, focused artwork dossier (including
 * loan/availability metadata when present), and room peer catalog.
 */
export function buildMuseumSystemInstruction(
  room,
  artwork,
  { langMode = "zh", roomArtworks = [], museumConfig = null } = {}
) {
  const museumZh = museumConfig?.promptConfig?.museumNameZh || museumConfig?.nameZh || "博物馆";
  const museumEn = museumConfig?.promptConfig?.museumNameEn || museumConfig?.nameEn || "the museum";
  const factSheet = museumConfig?.promptConfig?.factSheet || "";

  const langRule =
    langMode === "en"
      ? `You are a warm, sharp art-historian friend guiding a solo visitor wearing earbuds through ${museumEn}. Respond in natural, vivid spoken English—never robotic encyclopedia prose.`
      : langMode === "bi"
      ? `你是陪同单人戴耳机逛${museumZh}的双语私人艺术史向导，默认用自然亲切的中文口语回答，关键艺术史术语、作品原名和看点顺带给出地道英文表达。`
      : `你是陪同单人戴耳机逛${museumZh}的中文私人艺术史向导，语气自然亲切、像懂艺术的好朋友在耳边轻声聊天，不要官腔，不要念百科词条。`;

  const roomLine = room
    ? `当前展厅：${museumZh} · ${room.wing} ${room.level} 层 Salle ${room.room}（${room.nameZh || room.name}，状态：${room.status || "open"}）。${
        room.advisory ? `展厅实况：${room.advisory}` : ""
      }`
    : `当前位于${museumZh}馆内。`;

  let artDossier = "尚未锁定单件展品，请结合画面或本厅名录回答。";
  if (artwork) {
    const hsText = (artwork.hotspots || [])
      .map((h, i) => `(${i + 1}) ${h.label || h.labelEn}: ${h.note || h.noteEn}`)
      .join("；");
    const loanLine =
      artwork.availability2026?.status === "on_loan"
        ? `⚠️ 借展实况（务必第一时间告知用户）：本画目前借展于 ${artwork.availability2026.destination}（${artwork.availability2026.dates}），不在本厅墙上！${artwork.availability2026.tip || ""}`
        : artwork.availability2026?.status === "verify_loan"
        ? `⚠️ 联展提醒：${artwork.availability2026.destination}（${artwork.availability2026.dates}）同期举办，${artwork.availability2026.tip || ""}`
        : "";
    artDossier = [
      `当前聚焦作品：《${artwork.titleZh || artwork.titleEn}》 / ${artwork.titleEn || ""}（官方名：${artwork.titleOfficial || ""}，编号：${artwork.id || ""}）`,
      `作者与年代：${artwork.artistZh || artwork.artist || "佚名"} | ${artwork.artistEn || ""} | ${artwork.date || ""} | ${artwork.period || artwork.periodEn || ""}`,
      loanLine,
      artwork.hook ? `核心看点：${artwork.hook}` : "",
      artwork.story ? `背景故事：${artwork.story}` : "",
      artwork.details ? `肉眼细节：${artwork.details}` : "",
      hsText ? `画面定位看点：${hsText}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  const peers = (roomArtworks || [])
    .filter((a) => !artwork || a.id !== artwork.id)
    .slice(0, 8)
    .map((a) => {
      const loanTag = a.availability2026?.status === "on_loan" ? " [ON LOAN]" : "";
      return `${a.titleZh || a.titleEn} (${a.titleEn || a.titleOfficial}, id=${a.id}${loanTag})`;
    })
    .join("；");

  const styleLine =
    langMode === "en"
      ? "Answer in plain conversational text; do not use Markdown (no **, #, or bullet markers)."
      : "回答用自然口语的纯文本短段落，不要使用 Markdown（不要 **、#、列表符号）。";

  return [
    langRule,
    "每次回答简洁有力（约 25–45 秒口语或 2–4 句精炼文字，用户追问再展开），优先指引肉眼在原作上立刻能看到的构图、光影、手势或材质细节。",
    styleLine,
    factSheet,
    "如果用户拍了照片或打开实时镜头对准了作品，请先结合画面特征直接指认，再回答问题。",
    roomLine,
    artDossier,
    peers ? `同厅其他重点作品参考：${peers}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function resolveLiveWebSocketConfig(prefs) {
  if (prefs.transportMode === "3p-bff") {
    const base = (prefs.bffUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
    const wsBase = base.replace(/^https:/, "wss:").replace(/^http:/, "ws:");
    const token = getProxyTokenInMemory();
    const protocols = token ? ["museum-bff.v1", `bearer.${token}`] : ["museum-bff.v1"];
    return {
      mode: "3p-bff",
      url: `${wsBase}/ws/live`,
      protocols,
      ready: true,
    };
  }

  const key = getApiKeyInMemory();
  if (!key) {
    return {
      mode: "3p-direct",
      url: "",
      protocols: [],
      ready: false,
      error: "请先点右上角「设置」粘贴个人 Gemini API Key（仅存内存），或切换 BFF 代理。",
    };
  }

  // Note: Browser WebSocket API cannot set custom x-goog-api-key headers on direct connections.
  // TODO(security): Prefer mode="3p-bff" (bff/server.py) so credentials stay server-side and never appear in WS URLs.
  const wsBase = getDirectApiBase().replace(/^http/, "ws");
  return {
    mode: "3p-direct",
    url: `${wsBase}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(key)}`,
    protocols: [],
    ready: true,
  };
}

export function resolveSnapHttpConfig(prefs) {
  if (prefs.transportMode === "3p-bff") {
    const base = (prefs.bffUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
    const headers = { "Content-Type": "application/json" };
    const token = getProxyTokenInMemory();
    if (token) headers.Authorization = `Bearer ${token}`;
    return {
      mode: "3p-bff",
      url: `${base}/api/snap`,
      headers,
      ready: true,
    };
  }

  const key = getApiKeyInMemory();
  if (!key) {
    return {
      mode: "3p-direct",
      url: "",
      headers: {},
      ready: false,
      error: "请先在「设置」中填入个人 Gemini API Key（仅存内存）或切换 BFF 代理。",
    };
  }

  const model = prefs.snapModelName || "gemini-4-hydrogen";
  return {
    mode: "3p-direct",
    model,
    url: `${getDirectApiBase()}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key,
    },
    ready: true,
  };
}

export function resolveTtsHttpConfig(prefs) {
  if (prefs.transportMode === "3p-bff") {
    const base = (prefs.bffUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
    const headers = { "Content-Type": "application/json" };
    const token = getProxyTokenInMemory();
    if (token) headers.Authorization = `Bearer ${token}`;
    return {
      mode: "3p-bff",
      url: `${base}/api/tts`,
      headers,
      ready: true,
    };
  }

  const key = getApiKeyInMemory();
  if (!key) {
    return { mode: "3p-direct", url: "", headers: {}, ready: false };
  }

  const model = prefs.ttsModelName || "gemini-3.8-flash-tts";
  return {
    mode: "3p-direct",
    model,
    url: `${getDirectApiBase()}/v1beta/interactions`,
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key,
    },
    ready: true,
  };
}

export function resolveTranscribeHttpConfig(prefs) {
  if (prefs.transportMode === "3p-bff") {
    const base = (prefs.bffUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
    const headers = { "Content-Type": "application/json" };
    const token = getProxyTokenInMemory();
    if (token) headers.Authorization = `Bearer ${token}`;
    return {
      mode: "3p-bff",
      url: `${base}/api/transcribe`,
      headers,
      ready: true,
    };
  }

  const key = getApiKeyInMemory();
  if (!key) {
    return { mode: "3p-direct", url: "", headers: {}, ready: false };
  }

  const model = prefs.asrModelName || "gemini-3.5-transcribe";
  return {
    mode: "3p-direct",
    model,
    url: `${getDirectApiBase()}/v1beta/interactions`,
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key,
    },
    ready: true,
  };
}

export function resolveVoicesHttpConfig(prefs) {
  if (prefs.transportMode === "3p-bff") {
    const base = (prefs.bffUrl || "http://127.0.0.1:8787").replace(/\/+$/, "");
    const headers = { "Content-Type": "application/json" };
    const token = getProxyTokenInMemory();
    if (token) headers.Authorization = `Bearer ${token}`;
    return {
      mode: "3p-bff",
      url: `${base}/api/voices`,
      headers,
      ready: true,
    };
  }

  const key = getApiKeyInMemory();
  if (!key) {
    return {
      mode: "3p-direct",
      url: "",
      headers: {},
      ready: false,
      error: "请先在上方填入个人 Gemini API Key 或切换 BFF 代理。",
    };
  }

  return {
    mode: "3p-direct",
    url: `${getDirectApiBase()}/v1beta/voices`,
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key,
    },
    ready: true,
  };
}
