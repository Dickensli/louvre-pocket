/**
 * Voice-Note Audio Transcription Client (Gemini 3.5 Transcribe + Gemini 4 Hydrogen Fallback).
 *
 * Encodes captured 16 kHz mono Int16 PCM into a standard 44-byte RIFF/WAVE payload and calls:
 * - BFF mode: POST /api/transcribe { audioBase64, mimeType: "audio/wav" }
 * - Direct mode: POST /v1beta/interactions (with bare-name retry + Hydrogen generateContent fallback)
 */

import { getDirectApiBase, resolveTranscribeHttpConfig } from "./transport.js";

const CALL_TIMEOUT_MS = 30000;

function maskSecrets(text) {
  return String(text || "")
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "AIza***")
    .replace(/AQ\.[0-9A-Za-z._-]{10,}/g, "AQ.***")
    .replace(/([?&]key=)[^&\s"']+/gi, "$1***");
}

function uint8ToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function encodeWav16kMono(int16) {
  const samples = int16 instanceof Int16Array ? int16 : new Int16Array(int16 || 0);
  const pcmBytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  const buf = new ArrayBuffer(44 + pcmBytes.length);
  const view = new DataView(buf);
  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + pcmBytes.length, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, pcmBytes.length, true);
  new Uint8Array(buf, 44).set(pcmBytes);
  return new Uint8Array(buf);
}

function extractInteractionsText(data) {
  if (typeof data?.output_text === "string" && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const steps = Array.isArray(data?.steps) ? data.steps : [];
  const parts = [];
  for (const step of steps) {
    if (!step || !Array.isArray(step.content)) continue;
    for (const c of step.content) {
      if (c && c.type === "text" && typeof c.text === "string" && c.text) {
        parts.push(c.text);
      }
    }
  }
  return parts.join("").trim();
}

function extractGenerateContentText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p) => p && !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("")
    .trim();
}

async function postJson(url, headers, bodyObj, timeoutMs = CALL_TIMEOUT_MS) {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(bodyObj),
      signal: ctrl.signal,
    });
  } finally {
    window.clearTimeout(timer);
  }
}

function mapHttpError(status, apiMsg, modelName) {
  const cleanMsg = maskSecrets(apiMsg).slice(0, 160);
  if (status === 400) {
    return {
      ok: false,
      code: "HTTP_400",
      error: `语音转写请求被拒绝（400）：${cleanMsg || "参数格式错误"}`,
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
      error: `找不到转写模型「${modelName}」（404）。`,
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
    error: `语音转写服务暂时出错（${status}），请重试。`,
  };
}

async function readErrorMessage(resp, ct) {
  if (!ct.includes("application/json")) return "";
  const j = await resp.json().catch(() => null);
  return j?.error?.message || j?.error || "";
}

export async function transcribePcm16({ prefs, int16 }) {
  if (prefs?.offlineLock) {
    return {
      ok: false,
      code: "OFFLINE_LOCK",
      error: "当前处于纯离线锁模式，请关闭离线锁后使用在线语音转写。",
    };
  }
  if (!int16 || !int16.length) {
    return {
      ok: false,
      code: "EMPTY",
      error: "没有录到声音，请再试一次。",
    };
  }

  const cfg = resolveTranscribeHttpConfig(prefs || {});
  if (!cfg.ready) {
    return {
      ok: false,
      code: "NO_KEY",
      error: "还没有填 Gemini API Key：点右上角 ⚙️ 设置粘贴后再试。",
    };
  }

  const wavBytes = encodeWav16kMono(int16);
  const audioBase64 = uint8ToBase64(wavBytes);
  const rawModel = String(cfg.model || "gemini-3.5-transcribe").trim();
  const bareModel = rawModel.startsWith("models/") ? rawModel.slice("models/".length) : rawModel;
  const prefixedModel = `models/${bareModel}`;

  try {
    if (cfg.mode === "3p-bff") {
      const resp = await postJson(cfg.url, cfg.headers, {
        audioBase64,
        mimeType: "audio/wav",
      });
      const ct = (resp.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/html")) {
        return {
          ok: false,
          code: "CAPTIVE_PORTAL",
          error: "请求被 Wi‑Fi 认证页拦截，请先完成认证或改用流量。",
        };
      }
      if (!resp.ok) {
        if (resp.status === 504) {
          return {
            ok: false,
            code: "TIMEOUT",
            error: "语音转写超时（30 秒），请重试。",
          };
        }
        const msg = await readErrorMessage(resp, ct);
        return mapHttpError(resp.status, msg, bareModel);
      }
      const data = await resp.json().catch(() => ({}));
      const text = String(data?.text || "").trim();
      if (!text) {
        return { ok: false, code: "EMPTY", error: "没有识别出文字，请重试。" };
      }
      return { ok: true, text };
    }

    // Direct mode: Interactions API (models/<name>), then bare name on 400/404, then Hydrogen fallback.
    let lastStatus = 0;
    let lastMsg = "";
    for (const modelId of [prefixedModel, bareModel]) {
      const resp = await postJson(cfg.url, cfg.headers, {
        model: modelId,
        input: [{ type: "audio", data: audioBase64, mime_type: "audio/wav" }],
        store: false,
      });
      const ct = (resp.headers.get("content-type") || "").toLowerCase();
      if (ct.includes("text/html")) {
        return {
          ok: false,
          code: "CAPTIVE_PORTAL",
          error: "请求被 Wi‑Fi 认证页拦截，请先完成认证或改用流量。",
        };
      }
      if (resp.ok) {
        const data = await resp.json().catch(() => ({}));
        const text = extractInteractionsText(data);
        if (text) return { ok: true, text };
        return { ok: false, code: "EMPTY", error: "没有识别出文字，请再说一遍。" };
      }
      lastStatus = resp.status;
      lastMsg = await readErrorMessage(resp, ct);
      if (resp.status !== 400 && resp.status !== 404) {
        return mapHttpError(resp.status, lastMsg, modelId);
      }
    }

    // Fallback to gemini-4-hydrogen:generateContent (with 503 overload failover)
    const fallbackModels = ["gemini-4-hydrogen", "gemini-3.6-flash", "gemini-3.5-flash"];
    let fbResp = null;
    let fbCt = "";
    let fbModelUsed = fallbackModels[0];
    for (let i = 0; i < fallbackModels.length; i += 1) {
      fbModelUsed = fallbackModels[i];
      const fbUrl = `${getDirectApiBase()}/v1beta/models/${encodeURIComponent(fbModelUsed)}:generateContent`;
      fbResp = await postJson(fbUrl, cfg.headers, {
        contents: [
          {
            role: "user",
            parts: [
              { inlineData: { mimeType: "audio/wav", data: audioBase64 } },
              { text: "请逐字转写这段语音，只输出转写文本，不要添加任何解释。" },
            ],
          },
        ],
        generationConfig: {
          maxOutputTokens: 4096,
          thinkingConfig: { thinkingLevel: "low" },
        },
      });
      fbCt = (fbResp.headers.get("content-type") || "").toLowerCase();
      if (fbCt.includes("text/html")) {
        return {
          ok: false,
          code: "CAPTIVE_PORTAL",
          error: "请求被 Wi‑Fi 认证页拦截，请先完成认证或改用流量。",
        };
      }
      if (fbResp.status === 503 && i + 1 < fallbackModels.length) {
        continue;
      }
      break;
    }
    if (!fbResp || !fbResp.ok) {
      const fbMsg = fbResp ? await readErrorMessage(fbResp, fbCt) : "";
      return mapHttpError((fbResp && fbResp.status) || lastStatus, fbMsg || lastMsg, fbModelUsed);
    }
    const fbData = await fbResp.json().catch(() => ({}));
    const fbText = extractGenerateContentText(fbData);
    if (!fbText) {
      return {
        ok: false,
        code: "EMPTY",
        error: "没有识别出文字，请再说一遍。",
      };
    }
    return { ok: true, text: fbText };
  } catch (err) {
    const timedOut = err && err.name === "AbortError";
    return {
      ok: false,
      code: timedOut ? "TIMEOUT" : "NETWORK",
      error: timedOut ? "语音转写超时（30 秒），请重试。" : "网络连接中断，请检查网络后重试。",
    };
  }
}
