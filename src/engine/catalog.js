/**
 * Offline museum catalog engine:
 * - Official 391 rooms (rooms.json)
 * - 180 curated masterpieces with 3-tier Chinese stories & Q&A (masterpieces.json)
 * - Precision 3-hour guided tour (tour_route.json)
 * - Lazy-loaded full 26,813 displayed artwork index (catalog_index.json)
 */

const WING_MAP = { D: "Denon", S: "Sully", R: "Richelieu" };

export class LouvreCatalog {
  constructor() {
    this.rooms = {};
    this.roomsByNum = new Map();
    this.masterpieces = [];
    this.masterpiecesById = new Map();
    this.masterpiecesByRoom = new Map();
    this.tourRoute = null;
    this.manifest = null;
    this.fullIndex = null;
    this.fullIndexPromise = null;
  }

  async init() {
    const [rooms, masterpieces, tourRoute, manifest] = await Promise.all([
      this.#fetchJson("./data/rooms.json"),
      this.#fetchJson("./data/masterpieces.json"),
      this.#fetchJson("./data/tour_route.json"),
      this.#fetchJson("./data/manifest.json"),
    ]);

    this.masterpieces = Array.isArray(masterpieces) ? masterpieces : [];
    this.masterpiecesById.clear();
    this.masterpiecesByRoom.clear();
    for (const art of this.masterpieces) {
      this.masterpiecesById.set(art.id, art);
      const r = String(art.room || "");
      if (!this.masterpiecesByRoom.has(r)) {
        this.masterpiecesByRoom.set(r, []);
      }
      this.masterpiecesByRoom.get(r).push(art);
    }

    this.rooms = rooms || {};
    this.roomsByNum.clear();
    for (const [key, room] of Object.entries(this.rooms)) {
      const normalized = { ...room, id: key };
      this.rooms[key] = normalized;
      if (normalized.room) {
        const num = String(normalized.room);
        const existing = this.roomsByNum.get(num);
        if (!existing || this.#roomPriority(normalized) > this.#roomPriority(existing)) {
          this.roomsByNum.set(num, normalized);
        }
      }
    }

    this.tourRoute = tourRoute;
    this.manifest = manifest;
    return this;
  }

  #roomPriority(room) {
    let score = 0;
    if (room.status !== "closed") score += 10000;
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
    if (!this.fullIndexPromise) {
      this.fullIndexPromise = this.#fetchJson("./data/catalog_index.json")
        .then((rows) => {
          this.fullIndex = Array.isArray(rows) ? rows : [];
          return this.fullIndex;
        })
        .catch(() => {
          this.fullIndex = [];
          return this.fullIndex;
        });
    }
    return this.fullIndexPromise;
  }

  async #fetchJson(path) {
    const resp = await fetch(path);
    if (!resp.ok) throw new Error(`Failed to load ${path} (${resp.status})`);
    return resp.json();
  }

  getRoomByNumber(num) {
    return this.roomsByNum.get(String(num).trim()) || null;
  }

  getRoomByKey(key) {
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
    return this.masterpiecesById.get(id) || null;
  }

  /**
   * Returns nearby open rooms on the same wing & level for quick one-tap walking transitions.
   */
  getNearbyRooms(roomOrNum, limit = 6) {
    const current =
      roomOrNum && typeof roomOrNum === "object"
        ? roomOrNum
        : this.getRoomByNumber(roomOrNum);
    if (!current) return [];
    const curInt = parseInt(current.room, 10);
    return Object.values(this.rooms)
      .filter(
        (r) =>
          r.id !== current.id &&
          r.room !== current.room &&
          r.status !== "closed" &&
          r.wing === current.wing &&
          String(r.level) === String(current.level)
      )
      .sort((a, b) => {
        const da = Math.abs((parseInt(a.room, 10) || 0) - (curInt || 0));
        const db = Math.abs((parseInt(b.room, 10) || 0) - (curInt || 0));
        const ma = this.getMasterpiecesInRoom(a.room).length > 0 ? 0 : 50;
        const mb = this.getMasterpiecesInRoom(b.room).length > 0 ? 0 : 50;
        return da + ma - (db + mb);
      })
      .slice(0, limit);
  }

  /**
   * Instant offline search across Top 180 masterpieces + all 26,813 official displayed artworks.
   */
  async search(query, limit = 30) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return { masterpieces: this.masterpieces.slice(0, 12), catalog: [] };

    const mpHits = [];
    for (const m of this.masterpieces) {
      const hay = `${m.room} ${m.titleZh || ""} ${m.titleEn || ""} ${m.titleOfficial || ""} ${m.artistZh || ""} ${m.artist || ""} ${m.wing}`.toLowerCase();
      if (hay.includes(q)) {
        mpHits.push(m);
        if (mpHits.length >= 16) break;
      }
    }

    const idx = await this.ensureFullIndex();
    const catHits = [];
    const seen = new Set(mpHits.map((m) => m.ark));
    for (let i = 0; i < idx.length; i += 1) {
      const row = idx[i];
      // [ark_num, title, artist, date, room, roomKey, wing_code, level]
      const ark = row[0];
      if (seen.has(ark)) continue;
      if (
        row[4] === q ||
        row[1].toLowerCase().includes(q) ||
        row[2].toLowerCase().includes(q) ||
        ark === q
      ) {
        catHits.push({
          ark,
          id: ark.startsWith("cl") ? ark : `cl${ark}`,
          title: row[1],
          artist: row[2],
          date: row[3],
          room: row[4],
          roomKey: row[5],
          wing: WING_MAP[row[6]] || row[6],
          level: row[7],
        });
        if (catHits.length >= limit) break;
      }
    }

    return { masterpieces: mpHits, catalog: catHits };
  }

  /**
   * Lists official catalog entries inside a specific room (useful for rooms without Top 180 hits).
   */
  async getCatalogEntriesForRoom(roomNum, limit = 24) {
    const idx = await this.ensureFullIndex();
    const target = String(roomNum);
    const out = [];
    for (let i = 0; i < idx.length; i += 1) {
      const row = idx[i];
      if (row[4] === target) {
        out.push({
          ark: row[0],
          id: row[0].startsWith("cl") ? row[0] : `cl${row[0]}`,
          title: row[1],
          artist: row[2],
          date: row[3],
          room: row[4],
          roomKey: row[5],
          wing: WING_MAP[row[6]] || row[6],
          level: row[7],
        });
        if (out.length >= limit) break;
      }
    }
    return out;
  }
}
