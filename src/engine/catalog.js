/**
 * Unified Offline Museum Catalog Engine (Museum Pocket)
 *
 * Loads any Museum Content Pack (`museums/<id>/data/`) at runtime:
 * - rooms.json (supports either dict keyed by roomId or array of room objects)
 * - masterpieces.json (bilingual stories, hotspots, Q&A, optional availability2026 loan metadata)
 * - tour_route.json (timed highlight route + optional seasonal exhibition highlights)
 * - manifest.json (pack metadata)
 * - catalog_index.json (lazy-loaded full searchable museum index)
 */

import { resolveMuseumPath } from "../museum-registry.js";

const WING_MAP = { D: "Denon", S: "Sully", R: "Richelieu" };

export class MuseumCatalog {
  constructor() {
    this.museumConfig = null;
    this.rooms = {};
    this.roomsByNum = new Map();
    this.masterpieces = [];
    this.masterpiecesById = new Map();
    this.masterpiecesByRoom = new Map();
    this.tourRoute = null;
    this.manifest = null;
    this.fullIndex = null;
    this.fullIndexPromise = null;
    this.loadEpoch = 0;
  }

  async loadMuseum(museumConfig) {
    const myEpoch = ++this.loadEpoch;
    const [roomsRaw, masterpieces, tourRoute, manifest] = await Promise.all([
      this.#fetchJson(resolveMuseumPath(museumConfig, "data/rooms.json")),
      this.#fetchJson(resolveMuseumPath(museumConfig, "data/masterpieces.json")),
      this.#fetchJson(resolveMuseumPath(museumConfig, "data/tour_route.json")),
      this.#fetchJson(resolveMuseumPath(museumConfig, "data/manifest.json")).catch(() => null),
    ]);
    if (myEpoch !== this.loadEpoch) return this;

    this.museumConfig = museumConfig;
    this.rooms = {};
    this.roomsByNum.clear();
    this.masterpieces = [];
    this.masterpiecesById.clear();
    this.masterpiecesByRoom.clear();
    this.tourRoute = null;
    this.manifest = null;
    this.fullIndex = null;
    this.fullIndexPromise = null;

    this.masterpieces = Array.isArray(masterpieces) ? masterpieces : [];
    for (const art of this.masterpieces) {
      if (art.id) this.masterpiecesById.set(String(art.id), art);
      if (art.ark) this.masterpiecesById.set(String(art.ark), art);
      const r = String(art.room || "");
      if (!this.masterpiecesByRoom.has(r)) {
        this.masterpiecesByRoom.set(r, []);
      }
      this.masterpiecesByRoom.get(r).push(art);
    }

    // Confirmed on-view works appear first in each room's deck; verify_loan middle; on_loan last
    for (const list of this.masterpiecesByRoom.values()) {
      list.sort((a, b) => {
        const rank = (x) =>
          x?.availability2026?.status === "on_loan"
            ? 2
            : x?.availability2026?.status === "verify_loan"
            ? 1
            : 0;
        return rank(a) - rank(b);
      });
    }

    const roomEntries = Array.isArray(roomsRaw)
      ? roomsRaw.map((r) => [String(r.id), r])
      : Object.entries(roomsRaw || {});

    for (const [key, room] of roomEntries) {
      if (!room || !key) continue;
      const normalized = { ...room, id: key };
      this.rooms[key] = normalized;
      if (normalized.room !== undefined && normalized.room !== null) {
        const num = String(normalized.room);
        const existing = this.roomsByNum.get(num);
        if (!existing || this.#roomPriority(normalized) > this.#roomPriority(existing)) {
          this.roomsByNum.set(num, normalized);
        }
      }
    }

    this.tourRoute = tourRoute || null;
    this.manifest = manifest || null;
    return this;
  }

  #roomPriority(room) {
    let score = 0;
    if (room.status !== "closed") score += 10000;
    if (room.status === "new2026" || room.status === "special") score += 2000;
    if (
      !/^(Escalier|Palier)\b/i.test(room.name || "") &&
      !/^(Esc\.|Pal\.)$/i.test(room.room || "")
    ) {
      score += 1000;
    }
    if (this.getMasterpiecesInRoom(room.room).length > 0) score += 500;
    score += Math.min(400, Number(room.count) || 0);
    return score;
  }

  async ensureFullIndex() {
    if (this.fullIndex) return this.fullIndex;
    if (!this.fullIndexPromise && this.museumConfig) {
      const targetMuseumId = this.museumConfig.id;
      const pending = this.#fetchJson(
        resolveMuseumPath(this.museumConfig, "data/catalog_index.json")
      )
        .then((rows) => {
          if (this.museumConfig?.id !== targetMuseumId) return [];
          this.fullIndex = Array.isArray(rows) ? rows : [];
          return this.fullIndex;
        })
        .catch(() => {
          // Do not permanently poison fullIndex with [] on a transient offline/network error
          if (this.fullIndexPromise === pending) {
            this.fullIndexPromise = null;
          }
          return [];
        });
      this.fullIndexPromise = pending;
    }
    return this.fullIndexPromise || [];
  }

  async #fetchJson(path) {
    const resp = await fetch(path);
    if (!resp.ok) throw new Error(`Failed to load ${path} (${resp.status})`);
    return resp.json();
  }

  getRoomByNumber(num) {
    if (num === undefined || num === null) return null;
    return this.roomsByNum.get(String(num).trim()) || null;
  }

  getRoomByKey(key) {
    if (key === undefined || key === null) return null;
    return this.rooms[String(key)] || null;
  }

  getRoomsByLevel(level) {
    const lvl = String(level);
    return Object.values(this.rooms).filter((r) => String(r.level) === lvl);
  }

  getMasterpiecesInRoom(roomNum) {
    return this.masterpiecesByRoom.get(String(roomNum)) || [];
  }

  getMasterpieceById(id) {
    if (!id) return null;
    return this.masterpiecesById.get(String(id)) || null;
  }

  getSpecialHighlights() {
    const highlights = Array.isArray(this.tourRoute?.dec2026Highlights)
      ? this.tourRoute.dec2026Highlights
      : Array.isArray(this.tourRoute?.highlights)
      ? this.tourRoute.highlights
      : [];
    return {
      highlights,
      artworks: this.masterpieces.filter((m) => Boolean(m.isDec2026Special || m.isSeasonalSpecial)),
      rooms: Object.values(this.rooms).filter(
        (r) => r.status === "special" || r.status === "new2026"
      ),
    };
  }

  getNearbyRooms(roomOrNum, limit = 6) {
    return this.getAdjacentRooms(roomOrNum, limit);
  }

  /**
   * Returns nearby open/special rooms for quick one-tap walking transitions:
   * prioritizes explicit architectural neighbors (`room.neighbors`) if present, then same level/wing proximity.
   */
  getAdjacentRooms(roomOrNum, limit = 6) {
    const current =
      roomOrNum && typeof roomOrNum === "object"
        ? roomOrNum
        : this.getRoomByNumber(roomOrNum);
    if (!current) return [];

    const out = [];
    const seen = new Set([current.id]);

    for (const nNum of current.neighbors || []) {
      const nr = this.getRoomByKey(nNum) || this.getRoomByNumber(nNum);
      if (nr && !seen.has(nr.id) && nr.status !== "closed") {
        seen.add(nr.id);
        out.push(nr);
      }
      if (out.length >= limit) return out;
    }

    const curInt = parseInt(current.room, 10);
    const sameLevel = Object.values(this.rooms)
      .filter(
        (r) =>
          !seen.has(r.id) &&
          r.room !== current.room &&
          r.status !== "closed" &&
          String(r.level) === String(current.level)
      )
      .sort((a, b) => {
        const wa = a.wing === current.wing ? 0 : 25;
        const wb = b.wing === current.wing ? 0 : 25;
        const da = Math.abs((parseInt(a.room, 10) || 0) - (curInt || 0));
        const db = Math.abs((parseInt(b.room, 10) || 0) - (curInt || 0));
        const ma = this.getMasterpiecesInRoom(a.room).length > 0 ? 0 : 50;
        const mb = this.getMasterpiecesInRoom(b.room).length > 0 ? 0 : 50;
        return wa + da + ma - (wb + db + mb);
      });

    for (const r of sameLevel) {
      if (out.length >= limit) break;
      out.push(r);
    }
    return out;
  }

  getTotalCatalogCount() {
    return this.fullIndex?.length || this.manifest?.catalogCount || this.masterpieces.length;
  }

  #normalizeCatalogRow(row) {
    if (!row) return null;
    const wingMap = this.museumConfig?.wingMap || (this.museumConfig?.id === "louvre" ? WING_MAP : {});
    if (Array.isArray(row)) {
      const ark = String(row[0] || "");
      return {
        ark,
        id: ark.startsWith("cl") ? ark : `cl${ark}`,
        title: String(row[1] || ""),
        artist: String(row[2] || ""),
        date: String(row[3] || ""),
        room: String(row[4] || ""),
        roomKey: String(row[5] || ""),
        wing: wingMap[row[6]] || String(row[6] || ""),
        level: String(row[7] ?? ""),
      };
    }
    const ark = String(row.ark || row.id || "");
    return {
      ark,
      id: String(row.id || ark),
      title: String(row.title || ""),
      artist: String(row.artist || ""),
      date: String(row.date || ""),
      room: String(row.room || ""),
      roomKey: String(row.roomKey || ""),
      wing: wingMap[row.wing] || String(row.wing || ""),
      level: String(row.level ?? ""),
    };
  }

  async getCatalogEntriesForRoom(roomNum, limit = 24) {
    const idx = await this.ensureFullIndex();
    const target = String(roomNum);
    const out = [];
    for (let i = 0; i < idx.length; i += 1) {
      const item = this.#normalizeCatalogRow(idx[i]);
      if (item && item.room === target) {
        out.push(item);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  async search(query, limit = 25) {
    const q = (query || "").trim().toLowerCase();
    if (!q) {
      return {
        masterpieces: this.masterpieces.slice(0, 12),
        catalog: [],
      };
    }

    const mpHits = [];
    for (const art of this.masterpieces) {
      const hay = [
        art.titleZh,
        art.titleEn,
        art.titleOfficial,
        art.artistZh,
        art.artistEn,
        art.artist,
        art.room,
        art.id,
        art.ark,
        art.wing,
        art.period,
        art.specialBadge,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (hay.includes(q)) {
        mpHits.push(art);
        if (mpHits.length >= limit) break;
      }
    }

    const idx = await this.ensureFullIndex();
    const mpIds = new Set(mpHits.flatMap((m) => [m.id, m.ark].filter(Boolean)));
    const catHits = [];
    for (let i = 0; i < idx.length; i += 1) {
      const item = this.#normalizeCatalogRow(idx[i]);
      if (!item || mpIds.has(item.id) || mpIds.has(item.ark)) continue;
      const hay = `${item.id} ${item.ark} ${item.title} ${item.artist} ${item.room} ${item.wing}`.toLowerCase();
      if (hay.includes(q)) {
        catHits.push(item);
        if (catHits.length >= limit) break;
      }
    }

    return { masterpieces: mpHits, catalog: catHits };
  }
}
