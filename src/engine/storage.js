/**
 * Secure runtime credential & local preference storage (v2 — Gemini 4 Live / Hydrogen / TTS).
 *
 * Security invariant:
 * - API keys and bearer tokens live STRICTLY in JS closure memory (RAM).
 * - Never written to localStorage, sessionStorage, cookies, IndexedDB, URLs, or logs.
 * - Cleared automatically on pagehide / Clear Session.
 * - TODO(security): For shared or production deployments, prefer mode="3p-bff" (bff/server.py)
 *   so API keys stay strictly server-side instead of browser memory.
 */

const PREF_KEY = "louvre_pocket_prefs_v2";
const LEGACY_PREF_KEY = "louvre_pocket_prefs_v1";
const JOURNAL_KEY = "louvre_pocket_journal_v2";
const LEGACY_JOURNAL_KEY = "louvre_pocket_journal_v1";

// Strictly private closure memory — inaccessible from window/DOM/storage
let memApiKey = "";
let memProxyToken = "";

const DEFAULT_PREFS = {
  transportMode: "3p-direct", // "3p-direct" | "3p-bff"
  bffUrl: "http://127.0.0.1:8787",
  modelName: "models/gemini-4-live",
  thinkingLevel: "LOW", // "MINIMAL" | "LOW" | "MEDIUM" | "HIGH"
  snapModelName: "gemini-4-hydrogen",
  ttsModelName: "gemini-3.8-flash-tts",
  voiceName: "Leda", // Warm CJK + English bilingual voice
  customVoiceId: "", // Optional Gemini 3.8 TTS replicated/designed voice ID (voice_... or voicekey_...)
  useCustomVoiceInLive: false, // Live API custom voice requires Paid Tier 3; TTS works on Tier 1+
  langMode: "zh", // "zh" | "en" | "bi"
  execMode: "api", // "local" | "api" — top-level toggle governing image recognition, search, and AI chat
  preferGeminiTtsOnline: true,
  speechRate: 1.0,
  earbudContinuous: true, // Hands-free continuous conversation once Live mode is toggled on
  noPhotoLock: false,
  offlineLock: false,
  gpsAutoSuggest: false,
  lastRoom: "703",
  lastRoomKey: "343010",
};

const DEFAULT_JOURNAL = {
  visitedRooms: ["703"],
  visitedArtworks: [],
  completedStops: [],
  qaLog: [],
  artworkChats: {}, // { [artId]: [{ role: "user"|"model", text, hasImage, time }] }
};

export function setApiKeyInMemory(key) {
  memApiKey = typeof key === "string" ? key.trim() : "";
}

export function getApiKeyInMemory() {
  return memApiKey;
}

export function hasApiKeyInMemory() {
  return memApiKey.length > 0;
}

export function setProxyTokenInMemory(token) {
  memProxyToken = typeof token === "string" ? token.trim() : "";
}

export function getProxyTokenInMemory() {
  return memProxyToken;
}

export function hasProxyTokenInMemory() {
  return memProxyToken.length > 0;
}

export function clearRuntimeSecrets() {
  memApiKey = "";
  memProxyToken = "";
}

window.addEventListener("pagehide", clearRuntimeSecrets);

export function loadPrefs() {
  try {
    const raw =
      window.localStorage.getItem(PREF_KEY) ||
      window.localStorage.getItem(LEGACY_PREF_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    const merged = {
      ...DEFAULT_PREFS,
      ...parsed,
      apiKey: undefined,
      token: undefined,
    };
    // Auto-migrate legacy Gemini 2.5 defaults to Gemini 4
    if (String(merged.modelName || "").includes("gemini-2.5-flash-native-audio")) {
      merged.modelName = DEFAULT_PREFS.modelName;
    }
    if (merged.snapModelName === "gemini-2.5-flash") {
      merged.snapModelName = DEFAULT_PREFS.snapModelName;
    }
    if (!["MINIMAL", "LOW", "MEDIUM", "HIGH"].includes(merged.thinkingLevel)) {
      merged.thinkingLevel = "LOW";
    }
    if (!["zh", "en", "bi"].includes(merged.langMode)) {
      merged.langMode = "zh";
    }
    return merged;
  } catch (_err) {
    return { ...DEFAULT_PREFS };
  }
}

export function savePrefs(partial) {
  const next = { ...loadPrefs(), ...partial };
  delete next.apiKey;
  delete next.token;
  try {
    window.localStorage.setItem(PREF_KEY, JSON.stringify(next));
  } catch (_err) {
    // Ignore quota / private browsing errors
  }
  return next;
}

export function loadJournal() {
  try {
    const raw =
      window.localStorage.getItem(JOURNAL_KEY) ||
      window.localStorage.getItem(LEGACY_JOURNAL_KEY);
    if (!raw) return { ...DEFAULT_JOURNAL, artworkChats: {} };
    const parsed = JSON.parse(raw);
    return {
      visitedRooms: Array.isArray(parsed.visitedRooms) ? parsed.visitedRooms : ["703"],
      visitedArtworks: Array.isArray(parsed.visitedArtworks) ? parsed.visitedArtworks : [],
      completedStops: Array.isArray(parsed.completedStops) ? parsed.completedStops : [],
      qaLog: Array.isArray(parsed.qaLog) ? parsed.qaLog : [],
      artworkChats:
        parsed.artworkChats && typeof parsed.artworkChats === "object"
          ? parsed.artworkChats
          : {},
    };
  } catch (_err) {
    return { ...DEFAULT_JOURNAL, artworkChats: {} };
  }
}

export function saveJournal(journal) {
  try {
    window.localStorage.setItem(JOURNAL_KEY, JSON.stringify(journal));
  } catch (_err) {
    // Ignore quota errors
  }
  return journal;
}

export function clearAllSessionData() {
  clearRuntimeSecrets();
  try {
    window.localStorage.removeItem(PREF_KEY);
    window.localStorage.removeItem(LEGACY_PREF_KEY);
    window.localStorage.removeItem(JOURNAL_KEY);
    window.localStorage.removeItem(LEGACY_JOURNAL_KEY);
  } catch (_err) {
    // Ignore
  }
}
