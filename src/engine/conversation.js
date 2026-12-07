/**
 * Unified per-artwork conversation store + Gemini Live turn tracker.
 *
 * One message list per chat key (`artwork.id` or `room-<n>`) inside the active museum journal
 * (`journal.artworkChats`). Typed text, photos, voice notes and Live turns all write here, so the
 * transcript feed, the text-model context and the Live session seed always share one history.
 *
 * Message shape:
 *   { id, role: "user"|"model", text, source: "text"|"live"|"local"|"system",
 *     status: "pending"|"streaming"|"done"|"interrupted"|"error", hasImage, thumb?, error?,
 *     errorCode?, matchedArtworkId?, visualMatches?, noCaption?, time: "HH:MM", ts }
 */

const MAX_MSGS_PER_CHAT = 60;
const MAX_THUMBS_PER_CHAT = 4;
const MAX_RAM_PHOTOS = 6;
const SAVE_DEBOUNCE_MS = 600;
const LATE_CHUNK_MS = 1500;
const LATE_INPUT_GAP_MS = 3000;
const STALE_OUTPUT_MS = 1500;
const LATE_GRACE_MS = 600;

export const NO_CAPTION_TEXT = "（语音回复，未收到字幕）";

const PATCHABLE_KEYS = [
  "text",
  "status",
  "source",
  "hasImage",
  "thumb",
  "error",
  "errorCode",
  "matchedArtworkId",
  "visualMatches",
  "noCaption",
];

let idSeq = 0;

function newId() {
  idSeq += 1;
  return `m${Date.now().toString(36)}${idSeq.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function clockLabel(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function isContextual(m) {
  return (
    Boolean(m.text && m.text.trim()) &&
    (m.status === "done" || m.status === "interrupted") &&
    m.source !== "local" &&
    m.source !== "system" &&
    !m.noCaption
  );
}

export class ConversationStore extends EventTarget {
  /**
   * @param {{ getJournal: () => object|null, persist: () => (boolean|void) }} deps
   *   getJournal returns the ACTIVE museum journal (the object may be swapped on museum switch);
   *   persist saves it and returns false when storage rejected the write (quota).
   */
  constructor({ getJournal, persist }) {
    super();
    this.getJournal = getJournal;
    this.persist = persist;
    this.normalizedLists = new WeakSet();
    this.photoByMsgId = new Map();
    this.saveTimer = null;
    if (typeof document !== "undefined" && typeof window !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") this.flush();
      });
      window.addEventListener("pagehide", () => this.flush());
    }
  }

  #chats(create = false) {
    const journal = this.getJournal();
    if (!journal) return null;
    const chats = journal.artworkChats;
    if (!chats || typeof chats !== "object" || Array.isArray(chats)) {
      if (!create) return null;
      journal.artworkChats = {};
    }
    return journal.artworkChats;
  }

  #normalize(list) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      if (!m || typeof m !== "object" || (m.role !== "user" && m.role !== "model")) {
        list.splice(i, 1);
        continue;
      }
      if (!m.id) m.id = newId();
      m.text = typeof m.text === "string" ? m.text : String(m.text || "");
      if (!m.source || m.source === "api") m.source = "text";
      if (!m.ts) m.ts = 0;
      if ("retryPhotoB64" in m) delete m.retryPhotoB64;
      if (m.status === "pending") {
        // The page was closed mid-request: keep the bubble so the user can retry.
        m.status = "error";
        m.error = "上次请求未完成，请点「重试」。";
        m.errorCode = "ABORTED";
      } else if (m.status === "streaming") {
        if (!m.text.trim()) {
          list.splice(i, 1);
          continue;
        }
        m.status = m.role === "model" ? "interrupted" : "done";
      } else if (!["done", "interrupted", "error"].includes(m.status)) {
        m.status = "done";
      }
    }
  }

  /** Live (mutable) message array of a chat; [] when the chat does not exist yet. */
  list(chatKey) {
    const chats = this.#chats(false);
    if (!chats || !chatKey || !Array.isArray(chats[chatKey])) return [];
    const list = chats[chatKey];
    if (!this.normalizedLists.has(list)) {
      this.#normalize(list);
      this.normalizedLists.add(list);
    }
    return list;
  }

  get(chatKey, id) {
    if (!id) return null;
    return this.list(chatKey).find((m) => m.id === id) || null;
  }

  /** Appends a message (or inserts it before message id `before`) and returns the stored object. */
  append(chatKey, partial, { before = "" } = {}) {
    if (!chatKey || !partial) return null;
    const chats = this.#chats(true);
    if (!chats) return null;
    if (!Array.isArray(chats[chatKey])) chats[chatKey] = [];
    const list = this.list(chatKey);
    const ts = Date.now();
    const msg = {
      id: newId(),
      role: partial.role === "user" ? "user" : "model",
      text: String(partial.text || ""),
      source: partial.source || "text",
      status: partial.status || "done",
      hasImage: Boolean(partial.hasImage),
      time: clockLabel(ts),
      ts,
    };
    if (partial.thumb) msg.thumb = String(partial.thumb);
    if (partial.error) msg.error = String(partial.error);
    if (partial.errorCode) msg.errorCode = String(partial.errorCode);
    if (partial.matchedArtworkId) msg.matchedArtworkId = String(partial.matchedArtworkId);
    if (Array.isArray(partial.visualMatches) && partial.visualMatches.length) {
      msg.visualMatches = partial.visualMatches;
    }
    const at = before ? list.findIndex((m) => m.id === before) : -1;
    if (at >= 0) list.splice(at, 0, msg);
    else list.push(msg);
    this.#trim(list);
    this.#emit(chatKey, "append", msg);
    this.#scheduleSave(msg.status === "streaming" ? SAVE_DEBOUNCE_MS : 0);
    return msg;
  }

  update(chatKey, id, patch, { persist = true } = {}) {
    const msg = this.get(chatKey, id);
    if (!msg || !patch) return null;
    for (const key of PATCHABLE_KEYS) {
      if (!(key in patch)) continue;
      const val = patch[key];
      if (val === undefined || val === "" || val === null || val === false) {
        if (key === "text") msg.text = "";
        else if (key === "hasImage") msg.hasImage = false;
        else delete msg[key];
      } else {
        msg[key] = val;
      }
    }
    this.#emit(chatKey, "update", msg);
    this.#scheduleSave(persist ? 0 : SAVE_DEBOUNCE_MS);
    return msg;
  }

  /** Streaming convenience: appends a transcript delta (debounced save). */
  appendText(chatKey, id, delta) {
    const msg = this.get(chatKey, id);
    if (!msg || !delta) return null;
    msg.text += String(delta);
    this.#emit(chatKey, "update", msg);
    this.#scheduleSave(SAVE_DEBOUNCE_MS);
    return msg;
  }

  remove(chatKey, id) {
    const list = this.list(chatKey);
    const at = list.findIndex((m) => m.id === id);
    if (at < 0) return false;
    const [msg] = list.splice(at, 1);
    this.photoByMsgId.delete(id);
    this.#emit(chatKey, "remove", msg);
    this.#scheduleSave(0);
    return true;
  }

  /** Moves messages (kept in order) to another chat, e.g. after a photo was matched to another artwork. */
  move(fromKey, ids, toKey) {
    if (!fromKey || !toKey || fromKey === toKey || !Array.isArray(ids) || !ids.length) return 0;
    const from = this.list(fromKey);
    const picked = from.filter((m) => ids.includes(m.id));
    if (!picked.length) return 0;
    for (const m of picked) from.splice(from.indexOf(m), 1);
    const chats = this.#chats(true);
    if (!Array.isArray(chats[toKey])) chats[toKey] = [];
    const to = this.list(toKey);
    to.push(...picked);
    this.#trim(to);
    this.#emit(fromKey, "move", null);
    this.#emit(toKey, "move", null);
    this.#scheduleSave(0);
    return picked.length;
  }

  clear(chatKey) {
    const chats = this.#chats(false);
    if (!chats || !chatKey || !(chatKey in chats)) return;
    for (const m of this.list(chatKey)) this.photoByMsgId.delete(m.id);
    delete chats[chatKey];
    this.#emit(chatKey, "clear", null);
    this.#scheduleSave(0);
  }

  /** Marks every in-flight message of the active journal as finished (museum switch, shutdown). */
  failPending(reason) {
    const chats = this.#chats(false);
    if (!chats) return;
    for (const chatKey of Object.keys(chats)) {
      for (const m of [...this.list(chatKey)]) {
        if (m.status === "pending") {
          this.update(chatKey, m.id, { status: "error", error: reason, errorCode: "ABORTED" });
        } else if (m.status === "streaming") {
          if (!m.text.trim()) this.remove(chatKey, m.id);
          else this.update(chatKey, m.id, { status: m.role === "model" ? "interrupted" : "done" });
        }
      }
    }
  }

  /** Full-size photos stay in RAM only (never persisted); used for retry and follow-up context. */
  setPhoto(id, base64) {
    if (!id || !base64) return;
    this.photoByMsgId.delete(id);
    this.photoByMsgId.set(id, base64);
    while (this.photoByMsgId.size > MAX_RAM_PHOTOS) {
      this.photoByMsgId.delete(this.photoByMsgId.keys().next().value);
    }
  }

  getPhoto(id) {
    return this.photoByMsgId.get(id) || "";
  }

  /** Call after the journal object was replaced (museum switch / snapshot restore). */
  notifyReset() {
    this.#emit("", "reset", null);
  }

  flush() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.#saveNow();
  }

  /**
   * History for the text model: [{ role, text, hasImage, imageId, ids }] — finished user/model text
   * only, consecutive same-role turns merged, always starting with a user turn.
   */
  buildModelContext(chatKey, { maxMsgs = 16, maxChars = 8000, perMsgChars = 1200, excludeIds = [] } = {}) {
    const skip = new Set(excludeIds);
    const picked = this.list(chatKey)
      .filter((m) => isContextual(m) && !skip.has(m.id))
      .slice(-maxMsgs)
      .map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text.trim().slice(0, perMsgChars),
        hasImage: Boolean(m.hasImage),
      }));
    let total = picked.reduce((n, m) => n + m.text.length, 0);
    while (picked.length > 1 && total > maxChars) {
      total -= picked[0].text.length;
      picked.shift();
    }
    const merged = [];
    for (const m of picked) {
      const last = merged[merged.length - 1];
      if (last && last.role === m.role) {
        last.text = `${last.text}\n${m.text}`;
        last.ids.push(m.id);
        if (m.hasImage) {
          last.hasImage = true;
          last.imageId = m.id;
        }
      } else {
        merged.push({
          role: m.role,
          text: m.text,
          hasImage: m.hasImage,
          imageId: m.hasImage ? m.id : "",
          ids: [m.id],
        });
      }
    }
    while (merged.length && merged[0].role !== "user") merged.shift();
    return merged;
  }

  /**
   * Turns the Live session has not seen yet: { turns: [{ role, text }], ids } where `ids` lists every
   * message considered (callers add them to the session's seen-set).
   */
  unseenForLive(chatKey, seenIds, { maxMsgs = 10, maxChars = 2400, perMsgChars = 600 } = {}) {
    const fresh = this.list(chatKey).filter((m) => isContextual(m) && !seenIds.has(m.id));
    const ids = fresh.map((m) => m.id);
    const picked = fresh.slice(-maxMsgs).map((m) => ({ role: m.role, text: m.text.trim().slice(0, perMsgChars) }));
    let total = picked.reduce((n, m) => n + m.text.length, 0);
    while (picked.length > 1 && total > maxChars) {
      total -= picked[0].text.length;
      picked.shift();
    }
    const turns = [];
    for (const m of picked) {
      const last = turns[turns.length - 1];
      if (last && last.role === m.role) last.text = `${last.text}\n${m.text}`;
      else turns.push({ role: m.role, text: m.text });
    }
    while (turns.length && turns[0].role !== "user") turns.shift();
    return { turns, ids };
  }

  #trim(list) {
    while (list.length > MAX_MSGS_PER_CHAT) {
      const dropped = list.shift();
      if (dropped) this.photoByMsgId.delete(dropped.id);
    }
    let thumbs = 0;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (!list[i].thumb) continue;
      thumbs += 1;
      if (thumbs > MAX_THUMBS_PER_CHAT) delete list[i].thumb;
    }
  }

  #emit(chatKey, kind, msg) {
    this.dispatchEvent(
      new CustomEvent("change", { detail: { chatKey, kind, id: msg ? msg.id : "", msg } })
    );
  }

  #scheduleSave(delayMs) {
    if (delayMs <= 0) {
      this.flush();
      return;
    }
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.#saveNow();
    }, delayMs);
  }

  #saveNow() {
    if (!this.getJournal()) return;
    if (this.persist() !== false) return;
    // Storage quota hit: drop thumbnails and old turns, then retry once.
    const chats = this.#chats(false);
    if (!chats) return;
    for (const key of Object.keys(chats)) {
      const list = chats[key];
      if (!Array.isArray(list)) continue;
      for (const m of list) delete m.thumb;
      if (list.length > 30) list.splice(0, list.length - 30);
    }
    this.persist();
  }
}

/**
 * Turns raw Gemini Live events into conversation messages.
 *
 * The Live API does not guarantee ordering between input/output transcription, audio and
 * turnComplete, so the tracker is written against these rules:
 * - A reply is never dropped: interrupted or cut-off model speech is kept with status "interrupted".
 * - An "exchange" (one user turn + its model replies) captures its chat key when it starts, so a
 *   reply that finishes after the visitor moved to another artwork still lands in the right chat.
 * - A question transcript that arrives after its answer started is inserted before the answer.
 * - Transcript chunks that trail in after turnComplete are appended to the finished reply.
 */
export class LiveTurnTracker {
  /**
   * @param {{
   *   store: ConversationStore,
   *   getContext: () => { chatKey: string },
   *   isModelAudioPlaying?: () => boolean,
   *   onModelMessageDone?: (info: { ctx: object, userText: string, modelText: string, status: string }) => void,
   *   now?: () => number,
   * }} deps
   */
  constructor({ store, getContext, isModelAudioPlaying = () => false, onModelMessageDone = null, now = () => Date.now() }) {
    this.store = store;
    this.getContext = getContext;
    this.isModelAudioPlaying = isModelAudioPlaying;
    this.onModelMessageDone = onModelMessageDone;
    this.now = now;
    this.seenIds = new Set();
    this.exchange = null;
    this.openModel = null;
    this.lastClosed = null;
    this.staleTarget = null;
    this.inputSinceClose = false;
  }

  /** New (non-resumed) Live session: nothing has been seeded yet. */
  resetSeen() {
    this.seenIds = new Set();
  }

  /** The visitor typed or attached a photo while Live is connected. */
  noteUserTyped(text, { hasImage = false, thumb = "", photoBase64 = "" } = {}) {
    const wasOpen = this.openModel;
    if (wasOpen) {
      this.#closeOpenModel(this.isModelAudioPlaying() ? "interrupted" : "done");
      // Output that is still on the wire belongs to the reply we just cut off.
      this.staleTarget = { chatKey: wasOpen.chatKey, id: wasOpen.id, until: this.now() + STALE_OUTPUT_MS };
    }
    this.inputSinceClose = true;
    if (this.exchange) this.#closeExchange(this.exchange);
    const ex = this.#newExchange();
    ex.userTyped = true;
    const msg = this.store.append(ex.ctx.chatKey, {
      role: "user",
      text,
      source: "live",
      status: "done",
      hasImage,
      thumb,
    });
    if (!msg) return null;
    ex.userId = msg.id;
    this.seenIds.add(msg.id);
    if (photoBase64) this.store.setPhoto(msg.id, photoBase64);
    return msg;
  }

  onInputDelta(delta) {
    if (!delta) return;
    const t = this.now();
    this.inputSinceClose = true;
    const ex = this.exchange;

    // (1) The answer already started but its question transcript is only arriving now.
    if (ex && !ex.userId && ex.modelIds.length && (!ex.closed || t - ex.closedAt < LATE_CHUNK_MS)) {
      const msg = this.store.append(
        ex.ctx.chatKey,
        { role: "user", text: delta, source: "live", status: ex.closed ? "done" : "streaming" },
        { before: ex.modelIds[0] }
      );
      if (msg) {
        ex.userId = msg.id;
        ex.userLate = true;
        ex.lastInputAt = t;
        this.seenIds.add(msg.id);
      }
      return;
    }

    // (2) Same utterance still being transcribed.
    if (ex && ex.userId && !ex.userTyped) {
      const sameUtterance = ex.userLate
        ? t - ex.lastInputAt < (ex.closed ? LATE_CHUNK_MS : LATE_INPUT_GAP_MS)
        : !ex.closed && (!ex.modelIds.length || t - ex.modelStartedAt < LATE_CHUNK_MS);
      if (sameUtterance) {
        this.store.appendText(ex.ctx.chatKey, ex.userId, delta);
        ex.lastInputAt = t;
        return;
      }
    }

    // (3) A new utterance (first turn, next turn, or barge-in over a reply that is still open).
    if (ex) this.#closeExchange(ex);
    const next = this.#newExchange();
    const msg = this.store.append(next.ctx.chatKey, {
      role: "user",
      text: delta,
      source: "live",
      status: "streaming",
    });
    if (msg) {
      next.userId = msg.id;
      next.lastInputAt = t;
      this.seenIds.add(msg.id);
    }
  }

  onOutputDelta(delta) {
    if (!delta) return;
    if (!this.openModel) {
      const late = this.#lateTarget();
      if (late) {
        this.store.appendText(late.chatKey, late.id, delta);
        return;
      }
    }
    const om = this.#ensureOpenModel();
    if (om) this.store.appendText(om.chatKey, om.id, delta);
  }

  onModelAudio() {
    if (!this.openModel) {
      if (this.staleTarget && this.now() < this.staleTarget.until) return;
      if (this.inputSinceClose) this.lastClosed = null;
      else if (this.#lateTarget()) return;
    }
    const om = this.#ensureOpenModel();
    if (om) om.sawAudio = true;
  }

  /** `thinking` = the session reports interactionStatus IN_PROGRESS (more replies will follow). */
  onTurnComplete({ thinking = false } = {}) {
    const hadStale = Boolean(this.staleTarget);
    this.staleTarget = null;
    const om = this.openModel;
    if (om) {
      this.#closeOpenModel("done");
      if (thinking) {
        this.lastClosed = null;
        return;
      }
      this.#closeExchange(om.exchange);
      return;
    }
    // No open reply: this is either the tail of a reply we already cut off locally (typed over it),
    // or a turn that produced no output. A typed question that still waits for its answer stays open.
    if (hadStale || thinking) return;
    const ex = this.exchange;
    if (ex && !(ex.userTyped && !ex.modelIds.length)) this.#closeExchange(ex);
  }

  onIdle() {
    this.onTurnComplete({ thinking: false });
  }

  onInterrupted() {
    this.staleTarget = null;
    const om = this.openModel;
    if (!om) return;
    this.#closeOpenModel("interrupted");
    this.#closeExchange(om.exchange);
  }

  /** Live ended (exit, socket closed, museum switch): settle everything that is still open. */
  finalizeAll() {
    this.#closeOpenModel(this.isModelAudioPlaying() ? "interrupted" : "done");
    if (this.exchange) this.#closeExchange(this.exchange);
    this.exchange = null;
    this.lastClosed = null;
    this.staleTarget = null;
    this.store.flush();
  }

  #newExchange() {
    const ctx = this.getContext() || {};
    this.exchange = {
      ctx: { ...ctx, chatKey: ctx.chatKey || "" },
      userId: "",
      userTyped: false,
      userLate: false,
      lastInputAt: 0,
      modelIds: [],
      modelStartedAt: 0,
      closed: false,
      closedAt: 0,
    };
    return this.exchange;
  }

  #closeExchange(ex) {
    if (ex.closed) return;
    ex.closed = true;
    ex.closedAt = this.now();
    if (!ex.userId) return;
    const key = ex.ctx.chatKey;
    const user = this.store.get(key, ex.userId);
    if (!user) return;
    if (!user.text.trim()) {
      this.store.remove(key, ex.userId);
      ex.userId = "";
    } else if (user.status !== "done") {
      this.store.update(key, ex.userId, { status: "done" });
    }
  }

  #lateTarget() {
    const t = this.now();
    if (this.staleTarget) {
      if (t < this.staleTarget.until) return this.staleTarget;
      this.staleTarget = null;
    }
    const last = this.lastClosed;
    if (last) {
      const age = t - last.at;
      if (age < LATE_GRACE_MS || (!this.inputSinceClose && age < LATE_CHUNK_MS)) return last;
    }
    return null;
  }

  #ensureOpenModel() {
    if (this.openModel) return this.openModel;
    let ex = this.exchange;
    if (!ex || ex.closed) ex = this.#newExchange();
    const key = ex.ctx.chatKey;
    const msg = this.store.append(key, { role: "model", text: "", source: "live", status: "streaming" });
    if (!msg) return null;
    ex.modelIds.push(msg.id);
    if (!ex.modelStartedAt) ex.modelStartedAt = this.now();
    this.seenIds.add(msg.id);
    if (ex.userId) {
      const user = this.store.get(key, ex.userId);
      if (user && user.status === "streaming") this.store.update(key, ex.userId, { status: "done" });
    }
    this.lastClosed = null;
    this.openModel = { chatKey: key, id: msg.id, exchange: ex, sawAudio: false };
    return this.openModel;
  }

  #closeOpenModel(status) {
    const om = this.openModel;
    if (!om) return;
    this.openModel = null;
    const msg = this.store.get(om.chatKey, om.id);
    if (!msg) return;
    if (!msg.text.trim()) {
      if (!om.sawAudio) {
        this.store.remove(om.chatKey, om.id);
        om.exchange.modelIds = om.exchange.modelIds.filter((id) => id !== om.id);
        return;
      }
      this.store.update(om.chatKey, om.id, { text: NO_CAPTION_TEXT, noCaption: true, status });
    } else {
      this.store.update(om.chatKey, om.id, { status });
    }
    this.lastClosed = status === "done" ? { chatKey: om.chatKey, id: om.id, at: this.now() } : null;
    this.inputSinceClose = false;
    if (this.onModelMessageDone && !msg.noCaption) {
      const user = om.exchange.userId ? this.store.get(om.chatKey, om.exchange.userId) : null;
      this.onModelMessageDone({
        ctx: om.exchange.ctx,
        userText: user ? user.text : "",
        modelText: msg.text,
        status,
      });
    }
  }
}
