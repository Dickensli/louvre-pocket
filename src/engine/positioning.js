/**
 * Museum-Agnostic Positioning & Spatial Navigation Engine (Museum Pocket)
 *
 * Driven 100% by the active museum pack's `museum.json` (`gps.center`, `gps.anchors`, `gps.transitRules`):
 * 1. Gentle GPS Zone/Wing Suggestion when accuracy <= 35m inside the museum footprint (never hijacks UI).
 * 2. Instant Salle keypad & interactive multi-floor SVG map tap calibration.
 * 3. Declarative architectural routing rules (e.g., Louvre Denon<->Richelieu no-bridge rule,
 *    Orsay 5F->2F->0F escalator rules).
 * 4. Optional DeviceOrientation compass heading.
 */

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
  constructor(catalog) {
    super();
    this.catalog = catalog;
    this.museumConfig = null;
    this.currentRoom = null;
    this.headingDeg = null;
    this.compassActive = false;
    this.lastGpsSummary = "";
    this.gpsWatchId = null;
    this.lastSuggestedWing = "";
    this.boundOrientation = (ev) => this.#onOrientation(ev);
  }

  configureForMuseum(museumConfig, initialRoomOrKey = null) {
    this.museumConfig = museumConfig;
    this.lastSuggestedWing = "";
    this.lastGpsSummary = "";
    const fallbackRoom = museumConfig?.defaultRoom || "703";
    const fallbackKey = museumConfig?.defaultRoomKey || fallbackRoom;
    this.currentRoom =
      (initialRoomOrKey &&
        (this.catalog.getRoomByKey(initialRoomOrKey) ||
          this.catalog.getRoomByNumber(initialRoomOrKey))) ||
      this.catalog.getRoomByKey(fallbackKey) ||
      this.catalog.getRoomByNumber(fallbackRoom) ||
      Object.values(this.catalog.rooms)[0] ||
      null;
    return this.currentRoom;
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
    const fw = fromRoom.wing || "";
    const tw = toRoom.wing || "";
    const fl = String(fromRoom.level);
    const tl = String(toRoom.level);

    const rules = this.museumConfig?.gps?.transitRules || [];
    for (const rule of rules) {
      if (rule.type === "wing_pair" && Array.isArray(rule.wings) && rule.wings.length === 2) {
        const [a, b] = rule.wings;
        if ((fw === a && tw === b) || (fw === b && tw === a)) {
          return String(rule.message || "")
            .replaceAll("{fromWing}", fw)
            .replaceAll("{toWing}", tw)
            .replaceAll("{toRoom}", toRoom.room);
        }
      } else if (rule.type === "level_pair") {
        if (fl === String(rule.from) && tl === String(rule.to)) {
          return String(rule.message || "")
            .replaceAll("{fromLevel}", fl)
            .replaceAll("{toLevel}", tl)
            .replaceAll("{toRoom}", toRoom.room);
        }
      }
    }

    if (fl !== tl) {
      return `换层提示：从 ${fl} 层前往 ${tl} 层（Salle ${toRoom.room}），留意最近的扶梯或直梯。`;
    }
    if (fw && tw && fw !== tw) {
      return `跨区提示：平层从 ${fw} 过渡到 ${tw}（Salle ${toRoom.room}）。`;
    }
    return "";
  }

  evaluateCoords(lat, lon, accuracy = 15) {
    const gpsCfg = this.museumConfig?.gps;
    const center = gpsCfg?.center || { lat: 48.860611, lon: 2.337644 };
    const radius = Number(gpsCfg?.radiusMeters) || 500;
    const anchors = Array.isArray(gpsCfg?.anchors) ? gpsCfg.anchors : [];
    const museumName = this.museumConfig?.nameZh || "博物馆";

    const pt = { lat, lon };
    const dist = Math.round(haversineMeters(pt, center));
    const acc = Math.round(accuracy || 0);

    if (dist > radius) {
      const distLabel = dist >= 1000 ? `${(dist / 1000).toFixed(1)} km` : `${dist} m`;
      const message = `当前距${museumName}约 ${distLabel}（±${acc}m），已保持在 Salle ${this.currentRoom?.room || ""}，可点顶部地图或厅号任意切换。`;
      this.lastGpsSummary = message;
      return { ok: true, inside: false, dist, acc, message };
    }

    const sortedAnchors = anchors
      .map((w) => ({ ...w, dist: Math.round(haversineMeters(pt, w)) }))
      .sort((a, b) => a.dist - b.dist);
    const best = sortedAnchors[0];

    if (!best) {
      const message = `已在${museumName}附近（±${acc}m），可点顶部平面图或厅号精准定位。`;
      this.lastGpsSummary = message;
      return { ok: true, inside: true, dist, acc, message };
    }

    const message =
      acc <= 35
        ? `📍 GPS 检测到你可能在 ${best.label} 附近（±${acc}m），可点下方展厅快速切换（不会强行跳页）。`
        : `已在${museumName}内（室内信号精度 ±${acc}m 偏弱），建议直接点顶部平面图或输入展厅号精准定位。`;
    this.lastGpsSummary = message;

    if (acc <= 35 && best.wing !== this.currentRoom?.wing) {
      this.lastSuggestedWing = best.wing;
      this.dispatchEvent(
        new CustomEvent("gps_suggestion", {
          detail: { wing: best.wing, label: best.label, quickRooms: best.quickRooms || [], acc },
        })
      );
    }

    return {
      ok: true,
      inside: true,
      wing: best.wing,
      label: best.label,
      quickRooms: best.quickRooms || [],
      dist,
      acc,
      message,
    };
  }

  async checkOutdoorGps() {
    if (!("geolocation" in navigator)) {
      this.lastGpsSummary = "当前浏览器不支持 GPS 定位，请点顶部定位栏用地图或展厅号定位。";
      return { ok: false, message: this.lastGpsSummary };
    }
    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) =>
          resolve(
            this.evaluateCoords(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy)
          ),
        () => {
          this.lastGpsSummary = "未获取到 GPS 权限或馆内石墙遮挡，推荐点顶部定位栏直接点地图或输厅号。";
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
      this.dispatchEvent(
        new CustomEvent("compass", { detail: { headingDeg: this.headingDeg } })
      );
    }
  }

  formatHeading() {
    if (this.headingDeg === null) return "";
    const dirs = ["北", "东北", "东", "东南", "南", "西南", "西", "西北"];
    const idx = Math.round(this.headingDeg / 45) % 8;
    return `${dirs[idx]} ${this.headingDeg}°`;
  }
}
