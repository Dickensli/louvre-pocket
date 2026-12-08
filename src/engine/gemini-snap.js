/**
 * Typing + Photo Visual Q&A Engine (Gemini 4 Hydrogen — generateContent)
 *
 * Supports:
 * - Per-artwork isolated System Instruction (full curator dossier + 2026 room advisories)
 * - Per-artwork multi-turn conversation history (cleanly separated across artworks!)
 * - Single or multiple captured JPEG camera snapshots / gallery uploads
 * - Optional in-room artwork identification from a snapped photo
 * - Explicit thinkingConfig + generous output budget + 400 / MAX_TOKENS retry ladder
 */

import {
  buildMuseumSystemInstruction,
  getDirectApiBase,
  resolveSnapHttpConfig,
} from "./transport.js";

const CALL_TIMEOUT_MS = 45000;
const SNAP_OVERLOAD_FALLBACKS = ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite"];
const OVERLOAD_COOLDOWN_MS = 60000;
const overloadedModelUntil = new Map();

function maskSecrets(text) {
  return String(text || "")
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "AIza***")
    .replace(/AQ\.[0-9A-Za-z._-]{10,}/g, "AQ.***")
    .replace(/([?&]key=)[^&\s"']+/gi, "$1***");
}

export function stripMarkdownLite(text) {
  let s = String(text || "").replace(/\r\n/g, "\n");
  s = s.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  s = s.replace(/\*\*(.+?)\*\*/g, "$1");
  s = s.replace(/__(.+?)__/g, "$1");
  s = s.replace(/`([^`]+)`/g, "$1");
  s = s.replace(/^\s*[-*•]\s+/gm, "");
  return s.trim();
}

export function buildSnapRequest({
  prefs,
  room,
  artwork,
  roomArtworks = [],
  museumConfig = null,
  history = [],
  historyPhotos = {},
  question,
  imagesBase64 = [],
  jpegBase64 = "",
}) {
  const cfg = resolveSnapHttpConfig(prefs);
  const photos = Array.isArray(imagesBase64) ? imagesBase64.filter(Boolean) : [];
  if (jpegBase64 && !photos.includes(jpegBase64)) {
    photos.unshift(jpegBase64);
  }

  const prompt =
    (question || "").trim() ||
    (prefs.langMode === "en"
      ? `Identify what is in this photo inside this ${museumConfig?.nameEn || "museum"} gallery and highlight 2 visual details I should look closely at right now.`
      : "请结合画面告诉我眼前这件作品最值得用肉眼观察的 2 个细节和背后最有意思的故事。");

  const systemText = buildMuseumSystemInstruction(room, artwork, {
    langMode: prefs.langMode || "zh",
    roomArtworks,
    museumConfig,
  });

  const rawTurns = (Array.isArray(history) ? history : [])
    .slice(-16)
    .filter((h) => h && (h.role === "user" || h.role === "model"))
    .map((h) => {
      const txt =
        typeof h.text === "string"
          ? h.text
          : typeof h.parts?.[0]?.text === "string"
          ? h.parts[0].text
          : "";
      return {
        role: h.role,
        text: txt.trim().slice(0, 1200),
        imageId: h.imageId || "",
      };
    })
    .filter((h) => h.text);

  if (cfg.mode === "3p-bff") {
    const bffHistory = rawTurns.map((h) => ({
      role: h.role,
      parts: [{ text: h.text }],
    }));
    return {
      url: cfg.url,
      headers: cfg.headers,
      body: {
        prompt,
        systemInstruction: systemText,
        imageBase64: photos[0] || "",
        imagesBase64: photos.slice(0, 3),
        history: bffHistory,
        room: room?.room || "",
        artworkId: artwork?.id || "",
        langMode: prefs.langMode || "zh",
      },
    };
  }

  // Re-attach at most one photo from the most recent history turn that still has its RAM photo.
  let attachTurnIdx = -1;
  for (let i = rawTurns.length - 1; i >= 0; i -= 1) {
    const id = rawTurns[i].imageId;
    if (id && historyPhotos && historyPhotos[id]) {
      attachTurnIdx = i;
      break;
    }
  }

  const contents = rawTurns.map((h, idx) => {
    const parts = [];
    if (idx === attachTurnIdx) {
      parts.push({ inlineData: { mimeType: "image/jpeg", data: historyPhotos[h.imageId] } });
    }
    parts.push({ text: h.text });
    return { role: h.role, parts };
  });

  const userParts = [];
  if (contents.length && contents[contents.length - 1].role === "user") {
    userParts.push(...contents.pop().parts);
  }
  for (const img of photos.slice(0, 3)) {
    userParts.push({ inlineData: { mimeType: "image/jpeg", data: img } });
  }
  userParts.push({ text: prompt });
  contents.push({ role: "user", parts: userParts });

  return {
    url: cfg.url,
    headers: cfg.headers,
    body: {
      systemInstruction: { parts: [{ text: systemText }] },
      contents,
      generationConfig: {
        maxOutputTokens: 4096,
        thinkingConfig: { thinkingLevel: "low" },
      },
    },
  };
}

async function postJsonWithTimeout(url, headers, bodyObj) {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), CALL_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyObj),
      signal: ctrl.signal,
    });
    window.clearTimeout(timer);
    return resp;
  } catch (err) {
    window.clearTimeout(timer);
    throw err;
  }
}

function mapHttpError(status, apiMsg, modelName) {
  const cleanMsg = maskSecrets(apiMsg).slice(0, 160);
  if (status === 400) {
    return {
      ok: false,
      code: "HTTP_400",
      error: `请求被拒绝（400）：${cleanMsg || "参数格式错误"}`,
    };
  }
  if (status === 401 || status === 403) {
    return {
      ok: false,
      code: "AUTH",
      error: `API Key 无效或没有权限（${status}），请到 ⚙️ 设置检查 Key。`,
    };
  }
  if (status === 404) {
    return {
      ok: false,
      code: "NOT_FOUND",
      error: `找不到模型「${modelName}」（404），请到 ⚙️ 设置检查文字模型名称。`,
    };
  }
  if (status === 429) {
    return {
      ok: false,
      code: "RATE_LIMIT",
      error: "请求太频繁或额度用完（429），稍后再试。",
    };
  }
  return {
    ok: false,
    code: "SERVER",
    error: `Gemini 服务暂时出错（${status}），请重试。`,
  };
}

function extractAnswerAndMeta(data) {
  if (typeof data?.answer === "string" && data.answer.trim()) {
    return {
      answer: stripMarkdownLite(data.answer),
      finishReason: "STOP",
      blockReason: "",
    };
  }
  const cand = data?.candidates?.[0] || {};
  const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
  const rawText = parts
    .filter((p) => p && !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("")
    .trim();
  return {
    answer: rawText ? stripMarkdownLite(rawText) : "",
    finishReason: cand?.finishReason || "",
    blockReason: data?.promptFeedback?.blockReason || "",
  };
}

export async function askSnapQuestion({
  prefs,
  room,
  artwork,
  roomArtworks = [],
  museumConfig = null,
  history = [],
  historyPhotos = {},
  question,
  imagesBase64 = [],
  jpegBase64 = "",
}) {
  if (prefs.offlineLock) {
    return {
      ok: false,
      code: "OFFLINE_LOCK",
      error: "当前处于纯离线锁模式。可直接点本作品下方的离线追问芯片，或关闭离线锁后再发 AI 提问。",
    };
  }
  const cfg = resolveSnapHttpConfig(prefs);
  if (!cfg.ready) {
    return {
      ok: false,
      code: "NO_KEY",
      error: "还没有填 Gemini API Key：点右上角 ⚙️ 设置粘贴后再试。",
    };
  }

  const photos = Array.isArray(imagesBase64) ? imagesBase64.filter(Boolean) : [];
  if (jpegBase64 && !photos.includes(jpegBase64)) {
    photos.unshift(jpegBase64);
  }

  const req = buildSnapRequest({
    prefs,
    room,
    artwork,
    roomArtworks,
    museumConfig,
    history,
    historyPhotos,
    question,
    imagesBase64: photos,
  });

  const modelName = prefs.snapModelName || "gemini-4-hydrogen";
  const now = Date.now();
  const baseCandidates =
    cfg.mode === "3p-direct"
      ? [modelName, ...SNAP_OVERLOAD_FALLBACKS.filter((m) => m !== modelName)]
      : [modelName];
  const healthy = [];
  const cooling = [];
  for (const m of baseCandidates) {
    if ((overloadedModelUntil.get(m) || 0) <= now) {
      healthy.push(m);
    } else {
      cooling.push(m);
    }
  }
  const modelCandidates = [...healthy, ...cooling];
  let modelIdx = 0;
  const maxCalls = modelCandidates.length + 2;
  let currentBody = req.body;
  let calls = 0;
  let retried400 = false;
  let retriedMaxTokens = false;

  try {
    while (calls < maxCalls) {
      calls += 1;
      const activeModel = cfg.mode === "3p-direct" ? modelCandidates[modelIdx] : modelName;
      const activeUrl =
        cfg.mode === "3p-direct"
          ? `${getDirectApiBase()}/v1beta/models/${encodeURIComponent(activeModel)}:generateContent`
          : req.url;
      const resp = await postJsonWithTimeout(activeUrl, req.headers, currentBody);
      const ct = (resp.headers.get("content-type") || "").toLowerCase();

      if (ct.includes("text/html")) {
        return {
          ok: false,
          code: "CAPTIVE_PORTAL",
          error: "请求被 Wi‑Fi 认证页拦截，请先完成认证或改用流量。",
        };
      }

      if (!resp.ok) {
        let errJson = null;
        if (ct.includes("application/json")) {
          errJson = await resp.json().catch(() => null);
        }
        const apiMsg = errJson?.error?.message || errJson?.error || "";

        if (cfg.mode === "3p-direct" && resp.status === 503) {
          overloadedModelUntil.set(activeModel, Date.now() + OVERLOAD_COOLDOWN_MS);
          if (modelIdx + 1 < modelCandidates.length && calls < maxCalls) {
            modelIdx += 1;
            continue;
          }
        }

        if (cfg.mode === "3p-direct" && resp.status === 400 && !retried400 && calls < maxCalls) {
          retried400 = true;
          currentBody = {
            ...currentBody,
            generationConfig: { maxOutputTokens: 8192 },
          };
          continue;
        }

        if (cfg.mode === "3p-bff") {
          if (resp.status === 504) {
            return {
              ok: false,
              code: "TIMEOUT",
              error: "等了 45 秒还没有回复（信号弱或服务繁忙），请重试。",
            };
          }
          if (errJson?.code === "EMPTY" || errJson?.code === "BLOCKED") {
            return {
              ok: false,
              code: errJson.code,
              error: maskSecrets(errJson.error || "模型没有给出文字回复，请重试。"),
            };
          }
        }
        return mapHttpError(resp.status, apiMsg, activeModel);
      }

      if (!ct.includes("application/json")) {
        return {
          ok: false,
          code: "SERVER",
          error: `Gemini 服务返回了非 JSON 响应（${resp.status}），请重试。`,
        };
      }

      const data = await resp.json();
      if (data && data.ok === false) {
        return {
          ok: false,
          code: data.code || "SERVER",
          error: maskSecrets(data.error || "请求失败，请重试。"),
        };
      }

      const { answer, finishReason, blockReason } = extractAnswerAndMeta(data);
      if (!answer) {
        if (
          cfg.mode === "3p-direct" &&
          finishReason === "MAX_TOKENS" &&
          !retriedMaxTokens &&
          calls < maxCalls
        ) {
          retriedMaxTokens = true;
          const nextGenCfg = { ...(currentBody.generationConfig || {}), maxOutputTokens: 16384 };
          currentBody = { ...currentBody, generationConfig: nextGenCfg };
          continue;
        }
        if (blockReason) {
          return {
            ok: false,
            code: "BLOCKED",
            error: `内容被安全策略拦截（${blockReason}），请换个问法。`,
          };
        }
        return {
          ok: false,
          code: "EMPTY",
          error: `模型没有给出文字回复（${finishReason || "EMPTY"}），请重试或换个问法。`,
        };
      }

      let matchedArtworkId = data.matchedArtworkId || "";
      if (!matchedArtworkId && roomArtworks.length > 0 && photos.length > 0) {
        const lower = answer.toLowerCase();
        const hit = roomArtworks.find(
          (a) =>
            (a.titleZh && answer.includes(a.titleZh)) ||
            (a.titleEn && a.titleEn.length > 4 && lower.includes(a.titleEn.toLowerCase()))
        );
        if (hit) matchedArtworkId = hit.id;
      }

      return { ok: true, answer, matchedArtworkId, usedModel: activeModel };
    }

    return {
      ok: false,
      code: "EMPTY",
      error: "模型没有给出文字回复（EMPTY），请重试或换个问法。",
    };
  } catch (err) {
    const timedOut = err && err.name === "AbortError";
    return {
      ok: false,
      code: timedOut ? "TIMEOUT" : "NETWORK",
      error: timedOut
        ? "等了 45 秒还没有回复（信号弱或服务繁忙），请重试。"
        : "网络连接中断，请检查网络后重试。",
    };
  }
}
