/**
 * Live Gemini 3.8 Flash TTS Engine + Voice Replication Client
 *
 * Uses the official Interactions API (POST /v1beta/interactions) with structured
 * `speech_metadata` annotations so `text` is treated strictly as a verbatim transcript
 * (preventing Gemini 3.8 TTS from reading style instructions aloud).
 *
 * Supports:
 * - Prebuilt & Extended Voice Library names (Leda, Aoede, Kore, etc.)
 * - Replicated custom user voice IDs (`voice_...` or stateless `voicekey_...`)
 * - Persistent Cache Storage ("museum-tts-v1") for zero-network offline replay
 * - In-browser 24kHz mono WAV recording & `POST /v1beta/voices` voice replication
 */

import { resolveTtsHttpConfig, resolveVoicesHttpConfig } from "./transport.js";

const TTS_CACHE_NAME = "museum-tts-v1";

function base64ToUint8(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function uint8ToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function pcmInt16ToWavBytes(int16Samples, sampleRate = 24000) {
  const pcmBytes = new Uint8Array(int16Samples.buffer, int16Samples.byteOffset, int16Samples.byteLength);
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
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, pcmBytes.length, true);
  new Uint8Array(buf, 44).set(pcmBytes);
  return new Uint8Array(buf);
}

function pcm24kToWavBlob(pcmBytes, sampleRate = 24000) {
  const wavBytes = pcmInt16ToWavBytes(
    new Int16Array(pcmBytes.buffer, pcmBytes.byteOffset, Math.floor(pcmBytes.byteLength / 2)),
    sampleRate
  );
  return new Blob([wavBytes], { type: "audio/wav" });
}

function makeCacheUrl(cacheKey) {
  return `${window.location.origin}/__tts_cache__/${encodeURIComponent(cacheKey)}`;
}

/**
 * Extracts base64 audio payload from either Interactions API (`steps[].content[]`)
 * or legacy generateContent (`candidates[].content.parts[]`).
 */
function extractAudioPart(data) {
  if (Array.isArray(data?.steps)) {
    for (let i = data.steps.length - 1; i >= 0; i -= 1) {
      const step = data.steps[i];
      if (step?.type !== "model_output" || !Array.isArray(step.content)) continue;
      const audio = step.content.find((c) => c?.type === "audio" && c.data);
      if (audio) {
        return { data: audio.data, mimeType: audio.mime_type || audio.mimeType || "audio/wav" };
      }
    }
  }
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const inline = parts.find((p) => p.inlineData?.data)?.inlineData || data?.inlineData;
  if (inline?.data) {
    return { data: inline.data, mimeType: inline.mimeType || "audio/wav" };
  }
  return null;
}

export async function synthesizeGeminiTts({ prefs, text, lang = "zh", cacheKey = "" }) {
  const cleanText = String(text || "").trim();
  if (!cleanText) return { ok: false, error: "Empty TTS text" };

  // 1) Check persistent browser Cache Storage first (instant & works offline!)
  if (cacheKey && "caches" in window) {
    try {
      const cache = await caches.open(TTS_CACHE_NAME);
      const hit = await cache.match(makeCacheUrl(cacheKey));
      if (hit) {
        const blob = await hit.blob();
        return { ok: true, blobUrl: URL.createObjectURL(blob), cached: true };
      }
    } catch (_err) {
      // Proceed to network synthesis
    }
  }

  if (prefs.offlineLock || !navigator.onLine) {
    return { ok: false, error: "offline" };
  }

  const cfg = resolveTtsHttpConfig(prefs);
  if (!cfg.ready) {
    return { ok: false, error: "no_credentials" };
  }

  const customVoice = String(prefs.customVoiceId || "").trim();
  const voice = customVoice || prefs.voiceName || (lang === "en" ? "Aoede" : "Leda");
  const style =
    lang === "en"
      ? "Warm, engaging, unhurried museum curator chatting naturally with a solo visitor wearing earbuds."
      : "温柔自然、有呼吸感、像懂艺术史的朋友在耳边轻声聊天的博物馆讲解语气，不要播音腔。";

  // Official Gemini 3.8 Flash TTS Interactions API payload:
  // `text` is strictly verbatim transcript; delivery style lives in `speech_metadata` annotation.
  const body =
    cfg.mode === "3p-bff"
      ? JSON.stringify({ text: cleanText, lang, voiceName: voice, style })
      : JSON.stringify({
          model: cfg.model || "gemini-3.8-flash-tts",
          input: [
            {
              type: "user_input",
              content: [
                {
                  type: "text",
                  text: cleanText,
                  annotations: [{ type: "speech_metadata", style }],
                },
              ],
            },
          ],
          response_format: { type: "audio" },
          generation_config: {
            speech_config: [{ voice }],
          },
        });

  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 30000);
  try {
    const resp = await fetch(cfg.url, {
      method: "POST",
      headers: cfg.headers,
      body,
      signal: ctrl.signal,
    });
    window.clearTimeout(timer);
    if (!resp.ok) {
      return { ok: false, error: `HTTP ${resp.status}` };
    }

    const ct = resp.headers.get("content-type") || "";
    let wavBlob = null;
    if (ct.startsWith("audio/")) {
      wavBlob = await resp.blob();
    } else if (ct.includes("application/json")) {
      const data = await resp.json();
      const audioPart = extractAudioPart(data);
      if (!audioPart?.data) {
        return { ok: false, error: "No audio returned" };
      }
      const bytes = base64ToUint8(audioPart.data);
      const mime = String(audioPart.mimeType || "").toLowerCase();
      const isRiffWav =
        bytes.length >= 4 &&
        bytes[0] === 0x52 &&
        bytes[1] === 0x49 &&
        bytes[2] === 0x46 &&
        bytes[3] === 0x46;
      if (isRiffWav) {
        wavBlob = new Blob([bytes], { type: "audio/wav" });
      } else if (mime.includes("pcm") || mime.includes("l16")) {
        wavBlob = pcm24kToWavBlob(bytes, 24000);
      } else {
        wavBlob = new Blob([bytes], { type: mime || "audio/wav" });
      }
    }

    if (!wavBlob || wavBlob.size < 512) {
      return { ok: false, error: "Empty audio blob" };
    }

    if (cacheKey && "caches" in window) {
      try {
        const cache = await caches.open(TTS_CACHE_NAME);
        await cache.put(
          makeCacheUrl(cacheKey),
          new Response(wavBlob, { headers: { "Content-Type": wavBlob.type || "audio/wav" } })
        );
      } catch (_err) {
        // Ignore cache write errors
      }
    }

    return { ok: true, blobUrl: URL.createObjectURL(wavBlob), cached: false };
  } catch (_err) {
    window.clearTimeout(timer);
    return { ok: false, error: "network_error" };
  }
}

/**
 * Records a clean 24kHz mono 16-bit PCM WAV clip directly from the browser microphone
 * for Gemini 3.8 TTS Voice Replication (`source_audio` or `consent_audio`).
 */
export class WavMicRecorder {
  constructor() {
    this.ctx = null;
    this.stream = null;
    this.source = null;
    this.processor = null;
    this.chunks = [];
    this.inputRate = 48000;
    this.recording = false;
    this.recGen = 0;
  }

  async start() {
    if (this.recording) return true;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("当前浏览器不支持麦克风录音");
    }
    const myGen = ++this.recGen;
    let localStream = null;
    let localCtx = null;
    try {
      localStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        video: false,
      });
      if (myGen !== this.recGen) {
        localStream.getTracks().forEach((t) => t.stop());
        return false;
      }
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      localCtx = new AudioCtx();
      if (localCtx.state === "suspended") await localCtx.resume();
      if (myGen !== this.recGen) {
        localStream.getTracks().forEach((t) => t.stop());
        localCtx.close().catch(() => {});
        return false;
      }
      this.stream = localStream;
      this.ctx = localCtx;
      this.inputRate = this.ctx.sampleRate || 48000;
      this.chunks = [];

      const src = this.ctx.createMediaStreamSource(this.stream);
      const proc = this.ctx.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = (ev) => {
        if (!this.recording) return;
        const ch = ev.inputBuffer.getChannelData(0);
        this.chunks.push(new Float32Array(ch));
      };
      src.connect(proc);
      proc.connect(this.ctx.destination);
      this.source = src;
      this.processor = proc;
      this.recording = true;
      return true;
    } catch (err) {
      if (localStream) localStream.getTracks().forEach((t) => t.stop());
      if (localCtx) localCtx.close().catch(() => {});
      throw err;
    }
  }

  stopToWav24kBase64() {
    this.recGen += 1;
    this.recording = false;
    if (this.source) {
      try {
        this.source.disconnect();
      } catch (_e) {
        // Ignore
      }
      this.source = null;
    }
    if (this.processor) {
      try {
        this.processor.disconnect();
      } catch (_e) {
        // Ignore
      }
      this.processor = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    const rate = this.inputRate || 48000;
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }

    const totalLen = this.chunks.reduce((acc, a) => acc + a.length, 0);
    if (!totalLen) return { base64: "", durationSec: 0 };

    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (const c of this.chunks) {
      merged.set(c, offset);
      offset += c.length;
    }
    this.chunks = [];

    // Linear resample to 24kHz mono 16-bit PCM (recommended by Gemini Voices API)
    const targetRate = 24000;
    const outLen = Math.max(1, Math.round((merged.length * targetRate) / rate));
    const int16 = new Int16Array(outLen);
    const ratio = merged.length / outLen;
    for (let i = 0; i < outLen; i += 1) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(merged.length - 1, i0 + 1);
      const frac = pos - i0;
      const sample = merged[i0] * (1 - frac) + merged[i1] * frac;
      const clamped = Math.max(-1, Math.min(1, sample));
      int16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    }
    const wavBytes = pcmInt16ToWavBytes(int16, targetRate);
    return {
      base64: uint8ToBase64(wavBytes),
      durationSec: Number((outLen / targetRate).toFixed(1)),
    };
  }
}

/**
 * Calls POST /v1beta/voices (or BFF /api/voices) to create a persistent replicated voice (`voice_...`).
 */
export async function createReplicatedVoice({
  prefs,
  sourceWavBase64,
  consentWavBase64,
  displayName = "My Museum Pocket Voice",
  store = true,
}) {
  const cfg = resolveVoicesHttpConfig(prefs);
  if (!cfg.ready) {
    return { ok: false, error: cfg.error || "缺少 API Key" };
  }
  if (!sourceWavBase64 || !consentWavBase64) {
    return { ok: false, error: "请先完成「声音样本」和「授权声明」两段录音" };
  }

  const payload = {
    store: Boolean(store),
    voice: {
      model: prefs.ttsModelName || "gemini-3.8-flash-tts",
      type: "replicated",
      display_name: displayName,
      replicated: {
        source_audio: { mime_type: "audio/wav", data: sourceWavBase64 },
        consent_audio: { mime_type: "audio/wav", data: consentWavBase64 },
      },
    },
  };

  try {
    const resp = await fetch(cfg.url, {
      method: "POST",
      headers: cfg.headers,
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = data?.error?.message || data?.error || `HTTP ${resp.status}`;
      return { ok: false, error: `声音复刻失败：${msg}` };
    }
    const voiceId = data.id || data.key || data.voice?.id || data.voice?.key || "";
    if (!voiceId) {
      return { ok: false, error: "服务端未返回 voice_id，请检查 API Key 是否具备 Voice Replication 权限（Tier 3）" };
    }
    return { ok: true, voiceId, expireTime: data.expire_time || "" };
  } catch (_err) {
    return { ok: false, error: "网络请求失败，请检查网络连接" };
  }
}
