/**
 * Typing + Photo Visual Q&A Engine (Gemini 4 Hydrogen — generateContent)
 *
 * Supports:
 * - Per-artwork isolated System Instruction (full curator dossier + 2026 room advisories)
 * - Per-artwork multi-turn conversation history (cleanly separated across artworks!)
 * - Single or multiple captured JPEG camera snapshots / gallery uploads
 * - Optional in-room artwork identification from a snapped photo
 */

import {
  buildMuseumSystemInstruction,
  resolveSnapHttpConfig,
} from "./transport.js";

export async function askSnapQuestion({
  prefs,
  room,
  artwork,
  roomArtworks = [],
  museumConfig = null,
  history = [],
  question,
  imagesBase64 = [],
  jpegBase64 = "",
}) {
  if (prefs.offlineLock) {
    return {
      ok: false,
      error: "当前处于纯离线锁模式。可直接点本作品下方的离线追问芯片，或关闭离线锁后再发 AI 提问。",
    };
  }
  const cfg = resolveSnapHttpConfig(prefs);
  if (!cfg.ready) {
    return { ok: false, error: cfg.error };
  }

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

  // Keep last 6 turns of THIS artwork's isolated chat history
  const recentHistory = (Array.isArray(history) ? history : [])
    .slice(-6)
    .filter((h) => h && (h.role === "user" || h.role === "model") && h.text)
    .map((h) => ({
      role: h.role,
      parts: [{ text: String(h.text).slice(0, 800) }],
    }));

  let body;
  if (cfg.mode === "3p-bff") {
    body = JSON.stringify({
      prompt,
      systemInstruction: systemText,
      imageBase64: photos[0] || "",
      imagesBase64: photos.slice(0, 3),
      history: recentHistory,
      room: room?.room || "",
      artworkId: artwork?.id || "",
      langMode: prefs.langMode || "zh",
    });
  } else {
    const userParts = [];
    for (const img of photos.slice(0, 3)) {
      userParts.push({ inlineData: { mimeType: "image/jpeg", data: img } });
    }
    userParts.push({ text: prompt });

    body = JSON.stringify({
      systemInstruction: { parts: [{ text: systemText }] },
      contents: [...recentHistory, { role: "user", parts: userParts }],
      generationConfig: {
        temperature: 0.65,
        maxOutputTokens: 560,
      },
    });
  }

  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 20000);
  try {
    const resp = await fetch(cfg.url, {
      method: "POST",
      headers: cfg.headers,
      body,
      signal: ctrl.signal,
    });
    window.clearTimeout(timer);

    const ct = resp.headers.get("content-type") || "";
    if (!resp.ok || !ct.includes("application/json")) {
      return {
        ok: false,
        error: ct.includes("text/html")
          ? "请求被博物馆 Wi-Fi 认证页拦截，已回退离线模式。"
          : `提问请求失败 (${resp.status})，可直接使用离线讲解与追问芯片。`,
      };
    }
    const data = await resp.json();
    const answer =
      data.answer ||
      data.candidates?.[0]?.content?.parts
        ?.filter((p) => !p.thought && p.text)
        ?.map((p) => p.text)
        .join("")
        .trim() ||
      "";
    if (!answer) {
      return { ok: false, error: "未收到有效回复，请稍后重试。" };
    }

    // Attempt lightweight match against current room artworks if user snapped a photo to identify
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

    return { ok: true, answer, matchedArtworkId };
  } catch (err) {
    window.clearTimeout(timer);
    const timedOut = err && err.name === "AbortError";
    return {
      ok: false,
      error: timedOut
        ? "展厅信号太弱导致请求超时，已自动保持离线讲解可用。"
        : "网络连接中断，已自动保持离线讲解可用。",
    };
  }
}
