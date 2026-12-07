/**
 * Positioning & Spatial Navigation Engine (v2 — Gentle GPS Wing Suggestions + Official Room Graph)
 *
 * Inside the Louvre's thick limestone vaults, GPS degrades to 20–50m and has no floor accuracy.
 * We combine:
 * 1. Gentle GPS Wing Suggestion: when GPS accuracy <= 35m inside the Louvre footprint, suggests
 *    the nearest wing (Denon / Sully / Richelieu) + quick-jump rooms WITHOUT forcibly hijacking the screen!
 * 2. Instant 3-digit Salle keypad & interactive official 4-floor SVG tap calibration.
 * 3. Architectural routing rules (Denon <-> Richelieu has NO direct bridge on L0/L1/L2).
 * 4. Optional DeviceOrientation compass heading.
 */

const LOUVRE_PYRAMID = { lat: 48.860611, lon: 2.337644 };
const LOUVRE_CARROUSEL = { lat: 48.86159, lon: 2.33522 };

// Real geographic centroids of the three Louvre wings for gentle GPS suggestion
const WING_ANCHORS = [
  {
    wing: "Denon",
    label: "Denon 德农馆（南翼）",
    lat: 48.86005,
    lon: 2.33595,
    quickRooms: ["703", "705", "710", "711", "702", "700", "403"],
  },
  {
    wing: "Sully",
    label: "Sully 叙利馆（东侧方庭）",
    lat: 48.86058,
    lon: 2.33872,
    quickRooms: ["345", "348", "338", "635", "912"],
  },
  {
    wing: "Richelieu",
    label: "Richelieu 黎塞留馆（北翼）",
    lat: 48.86152,
    lon: 2.33645,
    quickRooms: ["227", "229", "544", "837", "844", "102"],
  },
];

function haversineMeters(a, b) {
  const R = 6371000;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export class PositioningEngine extends EventTarget {
  constructor(catalog, initialRoom = "703") {
    super();
    this.catalog = catalog;
    this.currentRoom =
      catalog.getRoomByKey(initialRoom) ||
      catalog.getRoomByNumber(initialRoom) ||
      catalog.getRoomByNumber("703");
    this.headingDeg = null;
    this.compassActive = false;
    this.lastGpsSummary = "";
    this.gpsWatchId = null;
    this.lastSuggestedWing = "";
    this.boundOrientation = (ev) => this.#onOrientation(ev);
  }

  getRoom() {
    return this.currentRoom;
  }

  setRoomByNumber(roomNum, source = "manual") {
    const room = this.catalog.getRoomByNumber(roomNum);
    if (!room) return null;
    return this.#commitRoom(room, source);
  }

  setRoomByKey(roomKey, source = "map") {
    const room = this.catalog.getRoomByKey(roomKey);
    if (!room) return null;
    return this.#commitRoom(room, source);
  }

  #commitRoom(room, source) {
    const prev = this.currentRoom;
    this.currentRoom = room;
    const transitHint = this.computeTransitAdvice(prev, room);
    this.dispatchEvent(
      new CustomEvent("roomchange", {
        detail: { room, prev, source, transitHint },
      })
    );
    return { room, transitHint };
  }

  computeTransitAdvice(fromRoom, toRoom) {
    if (!fromRoom || !toRoom || fromRoom.id === toRoom.id) return "";
    const fw = fromRoom.wing;
    const tw = toRoom.wing;
    const fl = String(fromRoom.level);
    const tl = String(toRoom.level);

    if (
      (fw === "Denon" && tw === "Richelieu") ||
      (fw === "Richelieu" && tw === "Denon")
    ) {
      return `跨馆提示：${fw} 与 ${tw} 在 0/1/2 层不直通，请先经 Sully（叙利馆）中转，或下到 -2 层拿破仑厅换扶梯。`;
    }
    if (fl !== tl) {
      return `换层提示：从 ${fw} ${fl}层 前往 ${tw} ${tl}层（Salle ${toRoom.room}），留意最近的楼梯或直梯。`;
    }
    if (fw !== tw) {
      return `跨翼提示：平层从 ${fw} 馆过渡到 ${tw} 馆（Salle ${toRoom.room}）。`;
    }
    return "";
  }

  /**
   * Evaluates GPS coordinates against Louvre's 3 wings and emits a gentle suggestion
   * when inside the museum with decent accuracy (<= 35m).
   */
  evaluateCoords(lat, lon, accuracy = 15) {
    const pt = { lat, lon };
    const dPyr = Math.round(haversineMeters(pt, LOUVRE_PYRAMID));
    const dCar = Math.round(haversineMeters(pt, LOUVRE_CARROUSEL));
    const acc = Math.round(accuracy || 0);

    if (Math.min(dPyr, dCar) > 420) {
      const message = `当前距卢浮宫约 ${(dPyr / 1000).toFixed(1)} km（±${acc}m），已保持在 Salle ${this.currentRoom?.room || "703"}，可点顶部地图或 3 位厅号任意切换。`;
      this.lastGpsSummary = message;
      return { ok: true, inside: false, dPyr, dCar, acc, message };
    }

    const sortedWings = WING_ANCHORS.map((w) => ({
      ...w,
      dist: Math.round(haversineMeters(pt, w)),
    })).sort((a, b) => a.dist - b.dist);
    const best = sortedWings[0];

    const message =
      acc <= 35
        ? `📍 GPS 检测到你可能在 ${best.label} 附近（±${acc}m），可点下方展厅快速切换（不会强行跳页）。`
        : `已在卢浮宫内（室内信号精度 ±${acc}m 偏弱），建议直接点顶部地图或输入门框 3 位厅号精准定位。`;
    this.lastGpsSummary = message;

    if (acc <= 35 && best.wing !== this.currentRoom?.wing) {
      this.lastSuggestedWing = best.wing;
      this.dispatchEvent(
        new CustomEvent("gps_suggestion", {
          detail: { wing: best.wing, label: best.label, quickRooms: best.quickRooms, acc },
        })
      );
    }

    return {
      ok: true,
      inside: true,
      wing: best.wing,
      label: best.label,
      quickRooms: best.quickRooms,
      dPyr,
      dCar,
      acc,
      message,
    };
  }

  async checkOutdoorGps() {
    if (!("geolocation" in navigator)) {
      this.lastGpsSummary = "当前浏览器不支持 GPS 定位，请点顶部定位栏用地图或 3 位展厅号定位。";
      return { ok: false, message: this.lastGpsSummary };
    }
    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve(this.evaluateCoords(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy)),
        () => {
          this.lastGpsSummary = "未获取到 GPS 权限或馆内石墙遮挡，推荐点顶部定位栏直接点地图或输 3 位厅号。";
          resolve({ ok: false, message: this.lastGpsSummary });
        },
        { enableHighAccuracy: true, timeout: 6500, maximumAge: 15000 }
      );
    });
  }

  startGentleGpsWatch() {
    if (this.gpsWatchId !== null || !("geolocation" in navigator)) return;
    this.gpsWatchId = navigator.geolocation.watchPosition(
      (pos) => this.evaluateCoords(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy),
      () => {},
      { enableHighAccuracy: true, maximumAge: 20000, timeout: 10000 }
    );
  }

  stopGentleGpsWatch() {
    if (this.gpsWatchId !== null && "geolocation" in navigator) {
      navigator.geolocation.clearWatch(this.gpsWatchId);
      this.gpsWatchId = null;
    }
  }

  async enableCompass() {
    if (this.compassActive) return true;
    try {
      if (
        typeof window.DeviceOrientationEvent !== "undefined" &&
        typeof window.DeviceOrientationEvent.requestPermission === "function"
      ) {
        const res = await window.DeviceOrientationEvent.requestPermission();
        if (res !== "granted") return false;
      }
      window.addEventListener("deviceorientation", this.boundOrientation, true);
      this.compassActive = true;
      return true;
    } catch (_err) {
      return false;
    }
  }

  disableCompass() {
    window.removeEventListener("deviceorientation", this.boundOrientation, true);
    this.compassActive = false;
  }

  #onOrientation(ev) {
    let deg = null;
    if (typeof ev.webkitCompassHeading === "number") {
      deg = ev.webkitCompassHeading;
    } else if (typeof ev.alpha === "number") {
      deg = (360 - ev.alpha) % 360;
    }
    if (deg !== null && !Number.isNaN(deg)) {
      this.headingDeg = Math.round(deg);
      this.dispatchEvent(new CustomEvent("compass", { detail: { headingDeg: this.headingDeg } }));
    }
  }

  formatHeading() {
    if (this.headingDeg === null) return "";
    const dirs = ["北", "东北", "东", "东南", "南", "西南", "西", "西北"];
    const idx = Math.round(this.headingDeg / 45) % 8;
    return `${dirs[idx]} ${this.headingDeg}°`;
  }
}
