/**
 * Secure runtime credential & multi-museum local preference storage (Museum Pocket).
 *
 * Security invariant:
 * - API keys and bearer tokens live STRICTLY in JS closure memory (RAM).
 * - Never written to localStorage, sessionStorage, cookies, IndexedDB, URLs, or logs.
 * - Cleared automatically on pagehide / Clear Session.
 * - TODO(security): For shared or production deployments, prefer mode="3p-bff" (bff/server.py)
 *   so API keys stay strictly server-side instead of browser memory.
 */

const PREF_KEY = "museum_pocket_prefs_v1";
const LEGACY_PREF_KEYS = ["louvre_pocket_prefs_v2", "louvre_pocket_prefs_v1", "orsay_pocket_prefs_v1"];
const JOURNALS_KEY = "museum_pocket_journals_v1";
const LEGACY_LOUVRE_JOURNAL_KEYS = ["louvre_pocket_journal_v2", "louvre_pocket_journal_v1"];
const LEGACY_ORSAY_JOURNAL_KEYS = ["orsay_pocket_journal_v1"];

// Strictly private closure memory — inaccessible from window/DOM/storage
let memApiKey = "";
let memProxyToken = "";

const DEFAULT_PREFS = {
  prefsVersion: 2,
  activeMuseumId: "louvre",
  transportMode: "3p-direct", // "3p-direct" | "3p-bff"
  bffUrl: "http://127.0.0.1:8787",
  modelName: "models/gemini-4-live",
  thinkingLevel: "MINIMAL", // "MINIMAL" | "LOW" | "MEDIUM" | "HIGH"
  snapModelName: "gemini-4-hydrogen",
  ttsModelName: "gemini-3.8-flash-tts",
  asrModelName: "gemini-3.5-transcribe",
  voiceName: "Leda", // Warm CJK + English bilingual prebuilt voice
  customVoiceId: "", // Optional Gemini 3.8 TTS replicated/designed voice ID (voice_... or voicekey_...)
  useCustomVoiceInLive: false, // Live API custom voice requires Paid Tier 3; prebuilt voices work on Tier 1+
  langMode: "zh", // "zh" | "en" | "bi"
  execMode: "api", // "local" | "api" — top-level toggle governing image recognition, search, and AI chat
  preferGeminiTtsOnline: true,
  speechRate: 1.0,
  earbudContinuous: true, // Hands-free continuous conversation once Live mode is toggled on
  echoGate: true,
  micWarmSeconds: 180,
  noPhotoLock: false,
  offlineLock: false,
  gpsAutoSuggest: false,
  lastRoomByMuseum: {}, // { [museumId]: { room: "703", roomKey: "343010" } }
};

function makeDefaultJournal(defaultRoom = "703") {
  return {
    visitedRooms: defaultRoom ? [String(defaultRoom)] : [],
    visitedArtworks: [],
    completedStops: [],
    qaLog: [],
    artworkChats: {}, // { [artId]: [{ role: "user"|"model", text, hasImage, source, time }] }
  };
}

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

export function sanitizeBffUrl(raw, fallback = "http://127.0.0.1:8787") {
  const str = String(raw || "").trim();
  if (!str || /\s/.test(str)) return fallback;
  try {
    const parsed = new URL(str);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return fallback;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return fallback;
    }
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch (_err) {
    return fallback;
  }
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function loadPrefs() {
  try {
    let raw = window.localStorage.getItem(PREF_KEY);
    if (!raw) {
      for (const k of LEGACY_PREF_KEYS) {
        raw = window.localStorage.getItem(k);
        if (raw) break;
      }
    }
    if (!raw) return { ...DEFAULT_PREFS, lastRoomByMuseum: {} };
    const parsedRaw = JSON.parse(raw);
    const parsed = isPlainObject(parsedRaw) ? parsedRaw : {};
    const merged = {
      ...DEFAULT_PREFS,
      ...parsed,
      lastRoomByMuseum:
        isPlainObject(parsed.lastRoomByMuseum)
          ? { ...parsed.lastRoomByMuseum }
          : {},
      apiKey: undefined,
      token: undefined,
    };
    if (String(merged.modelName || "").includes("gemini-2.5-flash-native-audio")) {
      merged.modelName = DEFAULT_PREFS.modelName;
    }
    if (merged.snapModelName === "gemini-2.5-flash") {
      merged.snapModelName = DEFAULT_PREFS.snapModelName;
    }
    if (!(Number(parsed.prefsVersion) >= 2)) {
      merged.thinkingLevel = "MINIMAL";
      merged.prefsVersion = 2;
    }
    if (!["MINIMAL", "LOW", "MEDIUM", "HIGH"].includes(merged.thinkingLevel)) {
      merged.thinkingLevel = "MINIMAL";
    }
    if (!["zh", "en", "bi"].includes(merged.langMode)) {
      merged.langMode = "zh";
    }
    if (!["local", "api"].includes(merged.execMode)) {
      merged.execMode = "api";
    }
    // Keep legacy offlineLock and unified execMode strictly synchronized (fail-closed to local)
    merged.offlineLock = Boolean(merged.offlineLock);
    if (parsed.execMode === undefined) {
      merged.execMode = merged.offlineLock ? "local" : "api";
    } else if (merged.offlineLock) {
      merged.execMode = "local";
    } else if (merged.execMode === "local") {
      merged.offlineLock = true;
    }
    merged.bffUrl = sanitizeBffUrl(merged.bffUrl, DEFAULT_PREFS.bffUrl);
    return merged;
  } catch (_err) {
    return { ...DEFAULT_PREFS, lastRoomByMuseum: {} };
  }
}

export function savePrefs(partial) {
  const prev = loadPrefs();
  const next = {
    ...prev,
    ...partial,
    lastRoomByMuseum: {
      ...(prev.lastRoomByMuseum || {}),
      ...(partial.lastRoomByMuseum || {}),
    },
  };
  if (partial.execMode === "local" && partial.offlineLock === undefined) {
    next.offlineLock = true;
  } else if (partial.execMode === "api" && partial.offlineLock === undefined) {
    next.offlineLock = false;
  } else if (partial.offlineLock === true && partial.execMode === undefined) {
    next.execMode = "local";
  } else if (partial.offlineLock === false && partial.execMode === undefined) {
    next.execMode = "api";
  }
  next.bffUrl = sanitizeBffUrl(next.bffUrl, DEFAULT_PREFS.bffUrl);
  delete next.apiKey;
  delete next.token;
  try {
    window.localStorage.setItem(PREF_KEY, JSON.stringify(next));
  } catch (_err) {
    // Ignore quota / private browsing errors
  }
  return next;
}

function loadAllJournalsMap() {
  try {
    const raw = window.localStorage.getItem(JOURNALS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) return parsed;
    }
  } catch (_err) {
    // Ignore malformed JSON
  }
  return {};
}

export function loadMuseumJournal(museumId, defaultRoom = "703") {
  const id = String(museumId || "louvre");
  const all = loadAllJournalsMap();
  let parsed = all[id];

  // One-time read fallback from legacy single-museum keys
  if (!isPlainObject(parsed)) {
    parsed = null;
    const legacyKeys =
      id === "louvre"
        ? LEGACY_LOUVRE_JOURNAL_KEYS
        : id === "orsay"
        ? LEGACY_ORSAY_JOURNAL_KEYS
        : [];
    for (const lk of legacyKeys) {
      try {
        const raw = window.localStorage.getItem(lk);
        if (raw) {
          const cand = JSON.parse(raw);
          if (isPlainObject(cand)) {
            parsed = cand;
            break;
          }
        }
      } catch (_err) {
        // Ignore
      }
    }
  }

  if (!isPlainObject(parsed)) {
    return makeDefaultJournal(defaultRoom);
  }
  return {
    visitedRooms: Array.isArray(parsed.visitedRooms)
      ? parsed.visitedRooms
      : defaultRoom
      ? [String(defaultRoom)]
      : [],
    visitedArtworks: Array.isArray(parsed.visitedArtworks) ? parsed.visitedArtworks : [],
    completedStops: Array.isArray(parsed.completedStops) ? parsed.completedStops : [],
    qaLog: Array.isArray(parsed.qaLog) ? parsed.qaLog : [],
    artworkChats: isPlainObject(parsed.artworkChats) ? parsed.artworkChats : {},
  };
}

export function saveMuseumJournal(museumId, journal) {
  const id = String(museumId || "louvre");
  try {
    const all = loadAllJournalsMap();
    // Strip heavy base64 retry photo payloads before persisting to localStorage (5MB quota safe);
    // in-session retries remain intact on the live `journal` object in RAM.
    const sanitizedChats = {};
    const rawChats = isPlainObject(journal?.artworkChats) ? journal.artworkChats : {};
    for (const [artKey, msgs] of Object.entries(rawChats)) {
      if (!Array.isArray(msgs)) continue;
      sanitizedChats[artKey] = msgs.map((m) =>
        m && m.retryPhotoB64 ? { ...m, retryPhotoB64: "" } : m
      );
    }
    all[id] = {
      ...journal,
      artworkChats: sanitizedChats,
    };
    window.localStorage.setItem(JOURNALS_KEY, JSON.stringify(all));
    return true;
  } catch (_err) {
    return false;
  }
}

export function clearAllSessionData() {
  clearRuntimeSecrets();
  try {
    window.localStorage.removeItem(PREF_KEY);
    window.localStorage.removeItem(JOURNALS_KEY);
    for (const k of [...LEGACY_PREF_KEYS, ...LEGACY_LOUVRE_JOURNAL_KEYS, ...LEGACY_ORSAY_JOURNAL_KEYS]) {
      window.localStorage.removeItem(k);
    }
  } catch (_err) {
    // Ignore
  }
}
