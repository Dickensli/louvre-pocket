/**
 * High-Naturalness Earbud Audio Narrator (v2 — Bilingual + Prebuilt MP3 + Live Gemini 3.8 TTS + Web Speech fallback)
 *
 * Priority cascade:
 * 1. Pre-generated offline neural MP3 (assets/audio/<ark>.mp3) via native <audio> (lock-screen safe!).
 * 2. Cached or live Gemini 3.8 Flash TTS (when online with API Key / BFF, auto-cached for offline replay).
 * 3. Sentence-chunked Web Speech API (zh-CN / en-US) as zero-network universal fallback.
 */

import { synthesizeGeminiTts } from "./gemini-tts.js";

const SPEEDS = [0.9, 1.0, 1.2, 1.4];

export class OfflineAudioPlayer extends EventTarget {
  constructor(getPrefs, getMuseumId = null) {
    super();
    this.getPrefs = typeof getPrefs === "function" ? getPrefs : () => ({ speechRate: 1.0 });
    this.getMuseumId = typeof getMuseumId === "function" ? getMuseumId : () => this.getPrefs().activeMuseumId || "museum";
    const initialRate = this.getPrefs().speechRate || 1.0;
    this.rate = SPEEDS.includes(initialRate) ? initialRate : 1.0;
    this.audioEl = new Audio();
    this.audioEl.preload = "none";
    this.audioEl.defaultPlaybackRate = this.rate;
    this.audioEl.playbackRate = this.rate;
    this.playing = false;
    this.paused = false;
    this.loading = false;
    this.currentArtwork = null;
    this.currentSpeakText = "";
    this.currentTier = "full";
    this.currentLang = "zh";
    this.currentSubtitle = "";
    this.usingSpeech = false;
    this.queue = [];
    this.queueIdx = 0;
    this.speechGen = 0;
    this.activeBlobUrl = "";
    this.onPlaybackStart = null;

    this.audioEl.addEventListener("ended", () => this.#finish());
    this.audioEl.addEventListener("error", () => {
      if ((!this.playing && !this.loading) || this.usingSpeech) return;
      if (this.currentSpeakText) {
        this.#speakSegments([this.currentSpeakText], this.currentLang);
      } else if (this.currentArtwork) {
        this.#speakSegments(
          this.#buildSegments(this.currentArtwork, this.currentTier, this.currentLang),
          this.currentLang
        );
      }
    });

    this.#bindMediaSession();
  }

  #bindMediaSession() {
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.setActionHandler("play", () => this.resume());
      navigator.mediaSession.setActionHandler("pause", () => this.pause());
      navigator.mediaSession.setActionHandler("stop", () => this.stop());
    } catch (_err) {
      // Ignore partial restrictions
    }
  }

  #updateMediaMetadata(art, tierLabel, lang) {
    if (!("mediaSession" in navigator) || typeof window.MediaMetadata === "undefined") return;
    try {
      navigator.mediaSession.metadata = new window.MediaMetadata({
        title: lang === "en" ? art.titleEn || art.titleZh : art.titleZh || art.titleEn,
        artist: `${lang === "en" ? art.artistEn || art.artist || "Curator" : art.artistZh || art.artist || "馆藏讲解"} · Salle ${art.room}`,
        album: `Museum Pocket · ${tierLabel}`,
      });
    } catch (_err) {
      // Ignore
    }
  }

  cycleSpeed() {
    const idx = SPEEDS.indexOf(this.rate);
    this.rate = SPEEDS[(idx + 1) % SPEEDS.length];
    this.audioEl.defaultPlaybackRate = this.rate;
    this.audioEl.playbackRate = this.rate;
    if (this.usingSpeech && this.playing && "speechSynthesis" in window) {
      this.#restartCurrentSpeechChunk();
    }
    this.#emit();
    return this.rate;
  }

  async playArtwork(art, tier = "full", lang = "zh") {
    this.stop();
    try {
      this.onPlaybackStart?.();
    } catch (_err) {
      // Ignore hook errors
    }
    const myGen = ++this.speechGen;
    this.currentArtwork = art;
    this.currentSpeakText = "";
    this.currentTier = tier;
    this.currentLang = lang === "en" ? "en" : "zh";

    const tierLabel =
      this.currentLang === "en"
        ? tier === "hook"
          ? "30s Hook"
          : tier === "story"
          ? "90s Story"
          : tier === "details"
          ? "30s Visual Hunt"
          : "Full Audio Guide"
        : tier === "hook"
        ? "30秒引入"
        : tier === "story"
        ? "90秒深度故事"
        : tier === "details"
        ? "30秒视觉寻宝"
        : "完整3段连播";

    this.currentSubtitle = `Salle ${art.room} · ${tierLabel}`;
    this.#updateMediaMetadata(art, tierLabel, this.currentLang);

    // 1) Pre-generated offline MP3 for full guide (works 100% offline & lock-screen safe!)
    const prebuiltUrl = this.currentLang === "en" ? art.audioUrlEn : art.audioUrl;
    if (tier === "full" && prebuiltUrl) {
      this.#playAudioSrc(prebuiltUrl, false, myGen);
      return;
    }

    // 2) Try cached or live Gemini 3.8 Flash TTS when enabled
    const prefs = this.getPrefs();
    const segments = this.#buildSegments(art, tier, this.currentLang);
    const fullText = segments.join(" ");
    if (prefs.preferGeminiTtsOnline && fullText) {
      this.loading = true;
      this.currentSubtitle = `Salle ${art.room} · Gemini 真人语音准备中...`;
      this.#emit();
      const activeVoice = (prefs.customVoiceId || "").trim() || prefs.voiceName || "Leda";
      const mid = this.getMuseumId() || prefs.activeMuseumId || "museum";
      const cacheKey = `${mid}:${art.ark || art.id}:${this.currentLang}:${tier}:${activeVoice}`;
      const res = await synthesizeGeminiTts({
        prefs,
        text: fullText,
        lang: this.currentLang,
        cacheKey,
      });
      if (myGen !== this.speechGen) {
        if (res.blobUrl) URL.revokeObjectURL(res.blobUrl);
        return;
      }
      this.loading = false;
      if (res.ok && res.blobUrl) {
        this.currentSubtitle = `Salle ${art.room} · ${tierLabel} (Gemini TTS${res.cached ? " 缓存" : ""})`;
        this.#playAudioSrc(res.blobUrl, true, myGen);
        return;
      }
    }

    // 3) Universal offline Web Speech fallback
    this.currentSubtitle = `Salle ${art.room} · ${tierLabel} (本地语音)`;
    this.#speakSegments(segments, this.currentLang);
  }

  async speakText(title, text, lang = "zh") {
    this.stop();
    try {
      this.onPlaybackStart?.();
    } catch (_err) {
      // Ignore hook errors
    }
    const myGen = ++this.speechGen;
    const useLang = lang === "en" ? "en" : "zh";
    const cleanText = String(text || "").trim();
    this.currentArtwork = { titleZh: title, titleEn: title, room: "" };
    this.currentSpeakText = cleanText;
    this.currentLang = useLang;

    const prefs = this.getPrefs();
    if (prefs.preferGeminiTtsOnline && cleanText && cleanText.length <= 1200) {
      this.loading = true;
      this.currentSubtitle = "Gemini TTS 合成中...";
      this.#emit();
      const activeVoice = (prefs.customVoiceId || "").trim() || prefs.voiceName || "Leda";
      let hash = 0;
      for (let i = 0; i < cleanText.length; i += 1) {
        hash = ((hash << 5) - hash + cleanText.charCodeAt(i)) | 0;
      }
      const res = await synthesizeGeminiTts({
        prefs,
        text: cleanText,
        lang: useLang,
        cacheKey: `qa:${useLang}:${activeVoice}:${cleanText.length}:${hash >>> 0}`,
      });
      if (myGen !== this.speechGen) {
        if (res.blobUrl) URL.revokeObjectURL(res.blobUrl);
        return;
      }
      this.loading = false;
      if (res.ok && res.blobUrl) {
        this.currentSubtitle = "Gemini 真人语音朗读";
        this.#playAudioSrc(res.blobUrl, true, myGen);
        return;
      }
    }

    this.currentSubtitle = "本地语音朗读";
    this.#speakSegments([cleanText], useLang);
  }

  #playAudioSrc(src, isBlob, expectedGen = this.speechGen) {
    this.#revokeBlob();
    if (isBlob) this.activeBlobUrl = src;
    this.usingSpeech = false;
    this.audioEl.defaultPlaybackRate = this.rate;
    this.audioEl.src = src;
    this.audioEl.playbackRate = this.rate;
    this.playing = true;
    this.paused = false;
    this.loading = false;
    this.#emit();
    this.audioEl.play().catch(() => {
      // Ignore AbortError caused by explicit stop() or museum switch
      if (expectedGen !== this.speechGen || !this.playing) return;
      if (this.currentSpeakText) {
        this.#speakSegments([this.currentSpeakText], this.currentLang);
      } else if (this.currentArtwork && (this.currentArtwork.hook || this.currentArtwork.hookEn)) {
        this.#speakSegments(
          this.#buildSegments(this.currentArtwork, this.currentTier, this.currentLang),
          this.currentLang
        );
      } else {
        this.#finish();
      }
    });
  }

  #revokeBlob() {
    if (this.activeBlobUrl) {
      URL.revokeObjectURL(this.activeBlobUrl);
      this.activeBlobUrl = "";
    }
  }

  #buildSegments(art, tier, lang) {
    if (lang === "en") {
      if (tier === "hook") return [art.hookEn || art.hook || ""];
      if (tier === "story") return [art.storyEn || art.story || ""];
      if (tier === "details") return [art.detailsEn || art.details || ""];
      return [art.hookEn || art.hook || "", art.storyEn || art.story || "", art.detailsEn || art.details || ""].filter(Boolean);
    }
    if (tier === "hook") return [art.hook || ""];
    if (tier === "story") return [art.story || ""];
    if (tier === "details") return [art.details || ""];
    return [art.hook || "", art.story || "", art.details || ""].filter(Boolean);
  }

  #splitIntoSpeechChunks(text, maxLen = 72) {
    const src = String(text || "").replace(/\s+/g, " ").trim();
    if (!src) return [];
    if (src.length <= maxLen) return [src];

    const sentences = src.match(/[^。！？；.!?\n]+[。！？；.!?\n]*/g) || [src];
    const chunks = [];
    let current = "";
    const pushPiece = (piece) => {
      const p = piece.trim();
      if (!p) return;
      if (p.length <= maxLen) {
        chunks.push(p);
        return;
      }
      const clauses = p.match(/[^，、：,:;]+[，、：,:;]*/g) || [p];
      let sub = "";
      for (const cl of clauses) {
        if (sub && sub.length + cl.length > maxLen) {
          chunks.push(sub.trim());
          sub = cl;
        } else {
          sub += cl;
        }
      }
      if (sub.trim()) chunks.push(sub.trim());
    };

    for (const s of sentences) {
      const part = s.trim();
      if (!part) continue;
      if (current && current.length + part.length > maxLen) {
        pushPiece(current);
        current = part;
      } else {
        current = current ? `${current} ${part}` : part;
      }
    }
    if (current) pushPiece(current);
    return chunks;
  }

  #speakSegments(segments, lang = "zh") {
    const chunks = [];
    for (const seg of segments) {
      chunks.push(...this.#splitIntoSpeechChunks(seg, lang === "en" ? 130 : 68));
    }
    if (!chunks.length) {
      this.#finish();
      return;
    }
    if (!("speechSynthesis" in window)) {
      this.playing = false;
      this.dispatchEvent(
        new CustomEvent("notice", {
          detail: { message: "当前浏览器未提供本地语音合成，请直接阅读双语卡片或使用 Gemini Live。" },
        })
      );
      this.#emit();
      return;
    }
    this.usingSpeech = true;
    this.queue = chunks;
    this.queueIdx = 0;
    this.playing = true;
    this.paused = false;
    this.loading = false;
    this.speechGen += 1;
    window.speechSynthesis.cancel();
    this.#speakNext(lang);
    this.#emit();
  }

  #restartCurrentSpeechChunk() {
    if (!this.usingSpeech || !this.playing || !("speechSynthesis" in window)) return;
    this.speechGen += 1;
    window.speechSynthesis.cancel();
    this.#speakNext(this.currentLang);
  }

  #speakNext(lang = "zh") {
    if (!this.playing || this.queueIdx >= this.queue.length) {
      this.#finish();
      return;
    }
    const gen = this.speechGen;
    const text = this.queue[this.queueIdx];
    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = lang === "en" ? "en-US" : "zh-CN";
    utter.rate = this.rate;
    const voices = window.speechSynthesis.getVoices ? window.speechSynthesis.getVoices() : [];
    const pick =
      lang === "en"
        ? voices.find((v) => /en[-_](US|GB)/i.test(v.lang) && /natural|samantha|aria|google/i.test(v.name)) ||
          voices.find((v) => /^en/i.test(v.lang))
        : voices.find((v) => /zh[-_]CN/i.test(v.lang) && /natural|xiaoxiao|tingting|meijia|google/i.test(v.name)) ||
          voices.find((v) => /zh[-_]CN/i.test(v.lang)) ||
          voices.find((v) => /^zh/i.test(v.lang));
    if (pick) utter.voice = pick;

    utter.onend = () => {
      if (gen !== this.speechGen || !this.playing) return;
      this.queueIdx += 1;
      this.#speakNext(lang);
    };
    utter.onerror = () => {
      if (gen !== this.speechGen) return;
      this.#finish();
    };
    window.speechSynthesis.speak(utter);
  }

  togglePlayPause() {
    if (this.loading) return;
    if (!this.playing && !this.paused) {
      if (this.currentArtwork && (this.currentArtwork.hook || this.currentArtwork.hookEn)) {
        this.playArtwork(this.currentArtwork, this.currentTier, this.currentLang);
      }
      return;
    }
    if (this.paused) this.resume();
    else this.pause();
  }

  pause() {
    if (!this.playing) return;
    this.paused = true;
    this.playing = false;
    if (this.usingSpeech && "speechSynthesis" in window) {
      window.speechSynthesis.pause();
    } else {
      this.audioEl.pause();
    }
    this.#emit();
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.playing = true;
    if (this.usingSpeech && "speechSynthesis" in window) {
      window.speechSynthesis.resume();
    } else {
      this.audioEl.play().catch(() => {});
    }
    this.#emit();
  }

  stop() {
    this.playing = false;
    this.paused = false;
    this.loading = false;
    this.currentSpeakText = "";
    this.queue = [];
    this.queueIdx = 0;
    this.speechGen += 1;
    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    this.audioEl.pause();
    try {
      this.audioEl.currentTime = 0;
    } catch (_err) {
      // Ignore InvalidStateError when no media is loaded
    }
    this.audioEl.removeAttribute("src");
    this.audioEl.load();
    this.#revokeBlob();
    this.#emit();
  }

  #finish() {
    this.playing = false;
    this.paused = false;
    this.loading = false;
    this.#revokeBlob();
    this.#emit();
  }

  #emit() {
    this.dispatchEvent(
      new CustomEvent("change", {
        detail: {
          playing: this.playing,
          paused: this.paused,
          loading: this.loading,
          rate: this.rate,
          title: this.currentArtwork
            ? this.currentLang === "en"
              ? this.currentArtwork.titleEn || this.currentArtwork.titleZh
              : this.currentArtwork.titleZh || this.currentArtwork.titleEn
            : "",
          subtitle: this.currentSubtitle,
        },
      })
    );
  }
}
