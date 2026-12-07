/**
 * Pluggable Transport Adapter Abstraction (Gemini 4 Live + Gemini 4 Hydrogen + Gemini 3.8 Flash TTS).
 *
 * Keeps the GitHub-ready PWA 100% clean and transport-agnostic:
 * - "3p-direct": Browser -> public 3P Gemini v1beta WS & HTTPS endpoints (in-memory API key).
 * - "3p-bff":    Browser -> any compatible BFF proxy (default: bff/server.py on 127.0.0.1:8787)
 *                so API credentials stay strictly server-side.
 */

import { getApiKeyInMemory, getProxyTokenInMemory } from "./storage.js";

const PUBLIC_GEMINI_WS =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const PUBLIC_GEMINI_HTTP =
  "https://generativelanguage.googleapis.com/v1beta/models";
const PUBLIC_GEMINI_INTERACTIONS =
  "https://generativelanguage.googleapis.com/v1beta/interactions";
const PUBLIC_GEMINI_VOICES =
  "https://generativelanguage.googleapis.com/v1beta/voices";

/**
 * Builds a rich, artwork-grounded System Instruction (SI) tailored to the active room,
 * focused artwork dossier, other artworks in the same room (for camera recognition),
 * and user language preference (zh / en / bi).
 */
export function buildMuseumSystemInstruction(
  room,
  artwork,
  { langMode = "zh", roomArtworks = [] } = {}
) {
  const langRule =
    langMode === "en"
      ? "Respond in natural, vivid spoken English like a smart curator friend walking beside a solo visitor wearing earbuds."
      : langMode === "bi"
      ? "默认以自然亲切的中文口语回答，关键艺术史术语、作品原名和视觉看点顺带给出地道英文表达（如 Sfumato、Chiaroscuro），像双语策展人朋友聊天。"
      : "你是一位陪同单人戴耳机逛卢浮宫的中文私人艺术史向导，语气自然亲切、像聪明的好朋友在耳边聊天，不要官腔，不要念百科词条。";

  const roomLine = room
    ? `当前展厅：${room.wing} 馆 ${room.level} 层 Salle ${room.room}（${room.name}，状态：${room.status}）。${
        room.advisory ? `2026 特别实况：${room.advisory}` : ""
      }`
    : "当前在卢浮宫馆内。";

  let artDossier = "尚未锁定单件展品，请结合画面或本厅名录回答。";
  if (artwork) {
    const hsText = (artwork.hotspots || [])
      .map((h, i) => `(${i + 1}) ${h.label || h.labelEn}: ${h.note || h.noteEn}`)
      .join("；");
    artDossier = [
      `当前聚焦作品：《${artwork.titleZh || artwork.titleEn}》 / ${artwork.titleEn || ""}（官方名：${artwork.titleOfficial || ""}，编号：${artwork.id || ""}）`,
      `作者与年代：${artwork.artistZh || artwork.artist || "佚名"} | ${artwork.artistEn || ""} | ${artwork.date || ""} | ${artwork.period || artwork.periodEn || ""}`,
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
    .map((a) => `${a.titleZh || a.titleEn} (${a.titleEn || a.titleOfficial}, id=${a.id})`)
    .join("；");

  return [
    langRule,
    "每次回答简洁有力（约 25–45 秒口语或 2–4 句精炼文字，用户追问再展开），优先指引肉眼在原作上立刻能看到的构图、光影、手势或材质细节。",
    "严格遵守 2026 年实况：705 室阿波罗长廊在 2025 年 10 月失窃案后已永久撤除所有王室珠宝与展柜，目前仅展示 17 世纪路易十四镀金穹顶与德拉克洛瓦天顶画，切勿编造珠宝展柜。",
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
    const protocols = token ? ["louvre-bff.v1", `bearer.${token}`] : ["louvre-bff.v1"];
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
  // TODO(security): Prefer mode="3p-bff" so credentials stay server-side and never appear in WS URLs.
  return {
    mode: "3p-direct",
    url: `${PUBLIC_GEMINI_WS}?key=${encodeURIComponent(key)}`,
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
    url: `${PUBLIC_GEMINI_HTTP}/${encodeURIComponent(model)}:generateContent`,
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
    url: PUBLIC_GEMINI_INTERACTIONS,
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
      error: "请先在上方填入个人 Gemini API Key（Paid Tier 1+）或切换 BFF 代理。",
    };
  }

  return {
    mode: "3p-direct",
    url: PUBLIC_GEMINI_VOICES,
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": key,
    },
    ready: true,
  };
}
