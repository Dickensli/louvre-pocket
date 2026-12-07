/**
 * Unified Multi-Museum Interactive SVG Floorplan Map Widget (Museum Pocket)
 *
 * Driven 100% by the active museum pack's `museum.json` (`levels`, `mapConfig`):
 * - Loads `./museums/<id>/maps/niveau<lvl>.svg` cleanly and caches per `${museumId}:${level}`.
 * - Binds room shapes strictly via `data-name` matching `rooms.json` keys.
 * - Dynamically injects crisp SVG `<text>` room numbers using SVGTransformList / CTM centers.
 * - Supports pan, wheel zoom, button zoom, pinch zoom, delegated tap-to-jump, and live museum hot-swap.
 */

import { clear, el, parseSanitizedSvg, svgEl } from "./dom.js";
import { resolveMuseumPath } from "../museum-registry.js";

const svgTextCache = new Map();

function fetchSvgTextCached(museumConfig, level) {
  const lvl = String(level);
  const cacheKey = `${museumConfig?.id || "louvre"}:${lvl}`;
  let pending = svgTextCache.get(cacheKey);
  if (!pending) {
    const levelEntry = (museumConfig?.levels || []).find((l) => String(l.id) === lvl);
    const relPath = levelEntry?.svg || `maps/niveau${lvl}.svg`;
    const url = resolveMuseumPath(museumConfig, relPath);
    pending = fetch(url)
      .then(async (resp) => {
        if (!resp.ok) return null;
        const ct = (resp.headers.get("content-type") || "").toLowerCase();
        if (ct.includes("text/html")) return null;
        const text = await resp.text();
        if (!text || !/<svg[\s>]/i.test(text)) return null;
        return text;
      })
      .catch(() => null);
    svgTextCache.set(cacheKey, pending);
    pending.then((val) => {
      if (!val && svgTextCache.get(cacheKey) === pending) {
        svgTextCache.delete(cacheKey);
      }
    });
  }
  return pending;
}

export class MuseumMapWidget {
  constructor(hostEl, ctx, { compact = false } = {}) {
    this.hostEl = hostEl;
    this.ctx = ctx;
    this.compact = compact;
    this.scale = 1;
    this.tx = 0;
    this.ty = 0;
    this.dragging = false;
    this.dragMoved = false;
    this.startPt = null;
    this.lastPt = null;
    this.capturedPointerId = null;
    this.pointers = new Map();
    this.pinchDist = 0;
    this.svgNode = null;
    this.loadedKey = null;
    this.loadingPromise = null;
    this.currentLevel = String(ctx.museum?.defaultLevel || "1");
    this.tourRoomKeys = new Set();

    this.rebuildForMuseum();
  }

  rebuildForMuseum() {
    this.loadedKey = null;
    this.loadingPromise = null;
    this.svgNode = null;
    const levels = this.ctx.museum?.levels || [{ id: "0", label: "0 层" }];
    this.currentLevel = String(this.ctx.museum?.defaultLevel || levels[0].id);
    const tourKeys = new Set();
    for (const s of this.ctx.catalog.tourRoute?.stops || []) {
      const primaryKey = s.roomKey || this.ctx.catalog.getRoomByNumber(s.room)?.id;
      if (primaryKey) tourKeys.add(String(primaryKey));
      for (const aid of s.artworkIds || []) {
        const art = this.ctx.catalog.getMasterpieceById(aid);
        const rk = art?.roomKey || (art ? this.ctx.catalog.getRoomByNumber(art.room)?.id : null);
        if (rk) tourKeys.add(String(rk));
      }
    }
    this.tourRoomKeys = tourKeys;
    this.#buildShell();
  }

  #buildShell() {
    clear(this.hostEl);
    this.levelBtns = new Map();
    const levels = this.ctx.museum?.levels || [{ id: "0", label: "0 层" }];
    const levelTabs = el(
      "div",
      { class: "level-tabs" },
      levels.map((lv) => {
        const btn = el(
          "button",
          {
            class: `level-tab ${String(lv.id) === this.currentLevel ? "active" : ""}`,
            type: "button",
            onClick: () => this.loadLevel(lv.id, false),
          },
          [lv.label]
        );
        this.levelBtns.set(String(lv.id), btn);
        return btn;
      })
    );

    this.transformLayer = el("div", { class: "map-transform-layer" });
    const floatControls = this.compact
      ? el("div", { class: "map-float-controls" }, [
          el("button", { class: "pill-btn pill-btn-sm", type: "button", onClick: () => this.zoomBy(1.3) }, ["+"]),
          el("button", { class: "pill-btn pill-btn-sm", type: "button", onClick: () => this.zoomBy(0.76) }, ["−"]),
          el("button", { class: "pill-btn pill-btn-sm pill-btn-ghost", type: "button", onClick: () => this.focusCurrentRoom() }, ["居中"]),
        ])
      : null;
    this.viewport = el("div", { class: "map-viewport" }, [this.transformLayer, floatControls]);

    this.#bindPanZoom(this.viewport);

    const toolbar = el("div", { class: "map-toolbar" }, [
      levelTabs,
      el("div", { style: { display: "flex", gap: "5px" } }, [
        el(
          "button",
          {
            class: "pill-btn pill-btn-sm",
            type: "button",
            "aria-label": "放大平面图",
            onClick: () => this.zoomBy(1.3),
          },
          ["+"]
        ),
        el(
          "button",
          {
            class: "pill-btn pill-btn-sm",
            type: "button",
            "aria-label": "缩小平面图",
            onClick: () => this.zoomBy(0.76),
          },
          ["−"]
        ),
        el(
          "button",
          {
            class: "pill-btn pill-btn-sm pill-btn-ghost",
            type: "button",
            onClick: () => this.focusCurrentRoom(),
          },
          ["居中"]
        ),
      ]),
    ]);

    const legendItems = this.ctx.museum?.mapConfig?.legend || [
      { dotClass: "legend-current", label: "当前厅" },
      { dotClass: "legend-tour", label: "精选路线" },
    ];
    const legend = el(
      "div",
      { class: "map-legend" },
      legendItems.map((item) =>
        el("span", {}, [el("i", { class: `legend-dot ${item.dotClass}` }), item.label])
      )
    );

    const shell = el("div", { class: "map-shell" }, [
      this.compact ? null : toolbar,
      this.viewport,
      legend,
    ]);
    this.hostEl.appendChild(shell);

    if (this.compact) {
      this.compactLevelTabs = levelTabs;
    }
  }

  getCompactLevelTabs() {
    return this.compactLevelTabs;
  }

  async syncToRoom(room, { center = false } = {}) {
    if (!room) return;
    const lvl = String(room.level);
    const targetKey = `${this.ctx.museum?.id || "louvre"}:${lvl}`;
    if (this.currentLevel === lvl && this.loadingPromise) {
      await this.loadingPromise;
      this.#refreshHighlights();
      if (center) window.requestAnimationFrame(() => this.focusCurrentRoom());
      return;
    }
    if (this.loadedKey !== targetKey || !this.svgNode) {
      await this.loadLevel(lvl, center);
    } else {
      this.#refreshHighlights();
      if (center) window.requestAnimationFrame(() => this.focusCurrentRoom());
    }
  }

  async loadLevel(level, centerOnCurrent = false) {
    const reqLevel = String(level);
    const museumCfg = this.ctx.museum;
    const museumId = museumCfg?.id || "louvre";
    const targetKey = `${museumId}:${reqLevel}`;

    if (this.currentLevel === reqLevel && this.loadingPromise) {
      await this.loadingPromise;
      if (centerOnCurrent && this.loadedKey === targetKey) {
        window.requestAnimationFrame(() => this.focusCurrentRoom());
      }
      return;
    }
    this.currentLevel = reqLevel;
    for (const [id, btn] of this.levelBtns.entries()) {
      btn.classList.toggle("active", id === reqLevel);
    }

    const loadTask = (async () => {
      const rawSvg = await fetchSvgTextCached(museumCfg, reqLevel);
      if (!rawSvg) {
        svgTextCache.delete(targetKey);
        return;
      }
      if (this.currentLevel !== reqLevel || this.ctx.museum?.id !== museumId) return;

      const parsed = parseSanitizedSvg(rawSvg);
      if (!parsed) {
        svgTextCache.delete(targetKey);
        return;
      }
      const svgClass = museumCfg?.mapConfig?.svgClass || "louvre-svg";
      const labelLayerId = museumCfg?.mapConfig?.labelLayerId || "museum-injected-labels";
      const minLabelSize = Number(museumCfg?.mapConfig?.minLabelSize) || 5;
      const isArchitectural =
        museumCfg?.mapConfig?.labelStyle === "architectural" || svgClass === "orsay-svg";

      parsed.classList.add("museum-svg", svgClass);
      parsed.setAttribute("preserveAspectRatio", "xMidYMid meet");

      clear(this.transformLayer);
      this.transformLayer.appendChild(parsed);
      this.svgNode = parsed;
      this.loadedKey = targetKey;

      const labelLayer = svgEl("g", { id: labelLayerId });
      const shapes = parsed.querySelectorAll("rect[data-name], polygon[data-name], path[data-name]");
      const seenLabel = new Set();

      shapes.forEach((shape) => {
        const key = shape.getAttribute("data-name");
        const room = this.ctx.catalog.getRoomByKey(key);
        if (!room) return;

        shape.setAttribute("data-room-num", room.room);
        shape.classList.add("room-clickable");

        if (!seenLabel.has(key)) {
          const metrics = this.#getRectCenterInRoot(parsed, shape);
          if (metrics && metrics.w >= minLabelSize && metrics.h >= minLabelSize) {
            seenLabel.add(key);
            const fontSize = isArchitectural
              ? Math.max(15, Math.min(28, Math.min(metrics.w * 0.28, metrics.h * 0.34)))
              : Math.max(6.5, Math.min(13, Math.min(metrics.w * 0.38, metrics.h * 0.45)));
            const strokeW = isArchitectural
              ? Math.max(2.0, fontSize * 0.14)
              : Math.max(1.2, fontSize * 0.18);
            const yPos = isArchitectural ? metrics.cy - 10 : metrics.cy;
            const lbl = svgEl("text", {
              x: metrics.cx.toFixed(1),
              y: yPos.toFixed(1),
              class: "room-label-injected",
              "font-size": fontSize.toFixed(1),
              "stroke-width": strokeW.toFixed(2),
            });
            lbl.textContent = room.room;
            labelLayer.appendChild(lbl);
          }
        }
      });

      parsed.appendChild(labelLayer);

      this.#refreshHighlights();
      this.resetView();
      if (centerOnCurrent) {
        window.requestAnimationFrame(() => this.focusCurrentRoom());
      }
    })();

    this.loadingPromise = loadTask;
    try {
      await loadTask;
    } finally {
      if (this.loadingPromise === loadTask) {
        this.loadingPromise = null;
      }
    }
  }

  #getRectCenterInRoot(svgRoot, shape) {
    let x = parseFloat(shape.getAttribute("x") || "0");
    let y = parseFloat(shape.getAttribute("y") || "0");
    let w = parseFloat(shape.getAttribute("width") || "0");
    let h = parseFloat(shape.getAttribute("height") || "0");
    if ((!w || !h) && typeof shape.getBBox === "function") {
      try {
        const bbox = shape.getBBox();
        if (bbox.width > 0 && bbox.height > 0) {
          x = bbox.x;
          y = bbox.y;
          w = bbox.width;
          h = bbox.height;
        }
      } catch (_err) {
        // Ignore
      }
    }
    if (!w || !h) return null;

    const localCx = x + w / 2;
    const localCy = y + h / 2;

    const chain = [];
    let cur = shape;
    while (cur && cur !== svgRoot) {
      chain.push(cur);
      cur = cur.parentNode;
    }
    chain.reverse();

    let m = svgRoot.createSVGMatrix();
    let hasBaseTransform = false;
    for (const node of chain) {
      const baseVal = node.transform?.baseVal;
      if (baseVal && baseVal.numberOfItems > 0) {
        hasBaseTransform = true;
        for (let i = 0; i < baseVal.numberOfItems; i += 1) {
          m = m.multiply(baseVal.getItem(i).matrix);
        }
      }
    }

    if (!hasBaseTransform && typeof shape.getCTM === "function" && typeof svgRoot.getCTM === "function") {
      const rect = shape.getBoundingClientRect();
      if (rect.width > 0) {
        const rootCtm = svgRoot.getCTM();
        const ctm = shape.getCTM();
        if (rootCtm && ctm && rootCtm.a !== 0) {
          m = rootCtm.inverse().multiply(ctm);
        }
      }
    }

    return {
      cx: m.a * localCx + m.c * localCy + m.e,
      cy: m.b * localCx + m.d * localCy + m.f,
      w,
      h,
    };
  }

  #refreshHighlights() {
    if (!this.svgNode) return;
    const curRoom = this.ctx.positioning.getRoom();
    const curKey = curRoom ? String(curRoom.id) : "";

    const shapes = this.svgNode.querySelectorAll("[data-name]");
    shapes.forEach((shape) => {
      const key = shape.getAttribute("data-name");
      const room = this.ctx.catalog.getRoomByKey(key);
      if (!room) return;
      shape.classList.remove(
        "room-current",
        "room-tour",
        "room-closed",
        "room-advisory",
        "room-special",
        "room-new2026"
      );

      if (key === curKey) {
        shape.classList.add("room-current");
      } else if (room.status === "closed") {
        shape.classList.add("room-closed");
      } else if (room.status === "new2026") {
        shape.classList.add("room-new2026");
      } else if (room.status === "special") {
        shape.classList.add("room-special");
      } else if (room.status === "advisory") {
        shape.classList.add("room-advisory");
      } else if (this.tourRoomKeys.has(key)) {
        shape.classList.add("room-tour");
      }
    });
  }

  resetView() {
    this.scale = 1;
    this.tx = 0;
    this.ty = 0;
    this.#applyTransform();
  }

  focusCurrentRoom() {
    const room = this.ctx.positioning.getRoom();
    if (!room) {
      this.resetView();
      return;
    }
    const targetKey = `${this.ctx.museum?.id || "louvre"}:${room.level}`;
    if (String(room.level) !== this.currentLevel || this.loadedKey !== targetKey) {
      this.loadLevel(room.level, true);
      return;
    }
    this.resetView();
    const target = this.svgNode?.querySelector(`[data-name="${CSS.escape(String(room.id))}"]`);
    if (!target) return;
    const vpRect = this.viewport.getBoundingClientRect();
    const elRect = target.getBoundingClientRect();
    if (!vpRect.width || !elRect.width) return;
    const cx = elRect.left - vpRect.left + elRect.width / 2;
    const cy = elRect.top - vpRect.top + elRect.height / 2;
    this.scale = 1.65;
    this.tx = vpRect.width / 2 - cx * this.scale;
    this.ty = vpRect.height / 2 - cy * this.scale;
    this.#applyTransform();
  }

  zoomBy(factor) {
    const vpRect = this.viewport.getBoundingClientRect();
    const cx = vpRect.width / 2;
    const cy = vpRect.height / 2;
    const nextScale = Math.max(0.85, Math.min(4.5, this.scale * factor));
    const ratio = nextScale / this.scale;
    this.tx = cx - (cx - this.tx) * ratio;
    this.ty = cy - (cy - this.ty) * ratio;
    this.scale = nextScale;
    this.#applyTransform();
  }

  #applyTransform() {
    this.transformLayer.style.transform = `translate(${this.tx.toFixed(1)}px, ${this.ty.toFixed(1)}px) scale(${this.scale.toFixed(3)})`;
  }

  #bindPanZoom(vp) {
    // Delegated click handler on transformLayer so every room rect tap succeeds cleanly
    this.transformLayer.addEventListener("click", (ev) => {
      if (this.dragMoved) return;
      const shape =
        ev.target && typeof ev.target.closest === "function"
          ? ev.target.closest("[data-name]")
          : null;
      if (!shape) return;
      const key = shape.getAttribute("data-name");
      if (!key || !this.ctx.catalog.getRoomByKey(key)) return;
      ev.stopPropagation();
      this.ctx.goToRoomKey(key, "map");
    });

    vp.addEventListener("pointerdown", (ev) => {
      if (ev.target?.closest?.(".map-float-controls, button")) return;
      if (ev.pointerType === "mouse" && ev.button !== 0) return;
      this.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (this.pointers.size === 1) {
        this.dragging = true;
        this.dragMoved = false;
        this.startPt = { x: ev.clientX, y: ev.clientY };
        this.lastPt = { x: ev.clientX, y: ev.clientY };
        this.capturedPointerId = null;
      } else if (this.pointers.size === 2) {
        const [a, b] = Array.from(this.pointers.values());
        this.pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      }
    });

    vp.addEventListener("pointermove", (ev) => {
      if (!this.pointers.has(ev.pointerId)) return;
      this.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });

      if (this.pointers.size === 2) {
        const [a, b] = Array.from(this.pointers.values());
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (this.pinchDist > 10) {
          this.zoomBy(dist / this.pinchDist);
          this.dragMoved = true;
        }
        this.pinchDist = dist;
        return;
      }

      if (!this.dragging || !this.lastPt || !this.startPt) return;
      const totalMoved = Math.hypot(ev.clientX - this.startPt.x, ev.clientY - this.startPt.y);
      if (!this.dragMoved && totalMoved > 4) {
        this.dragMoved = true;
        try {
          vp.setPointerCapture(ev.pointerId);
          this.capturedPointerId = ev.pointerId;
        } catch (_err) {
          // Ignore environments where pointer capture is unavailable
        }
      }
      if (!this.dragMoved) return;
      const dx = ev.clientX - this.lastPt.x;
      const dy = ev.clientY - this.lastPt.y;
      this.tx += dx;
      this.ty += dy;
      this.lastPt = { x: ev.clientX, y: ev.clientY };
      this.#applyTransform();
    });

    const endPtr = (ev) => {
      if (this.capturedPointerId === ev.pointerId) {
        try {
          if (vp.hasPointerCapture?.(ev.pointerId)) {
            vp.releasePointerCapture(ev.pointerId);
          }
        } catch (_err) {
          // Ignore
        }
        this.capturedPointerId = null;
      }
      this.pointers.delete(ev.pointerId);
      if (this.pointers.size === 1) {
        // Re-anchor pan smoothly when lifting one finger after a 2-finger pinch
        const [rem] = Array.from(this.pointers.values());
        this.startPt = { x: rem.x, y: rem.y };
        this.lastPt = { x: rem.x, y: rem.y };
        this.pinchDist = 0;
      } else if (this.pointers.size === 0) {
        this.dragging = false;
        this.startPt = null;
        this.lastPt = null;
        this.pinchDist = 0;
        window.setTimeout(() => {
          this.dragMoved = false;
        }, 40);
      }
    };
    vp.addEventListener("pointerup", endPtr);
    vp.addEventListener("pointercancel", endPtr);

    vp.addEventListener(
      "wheel",
      (ev) => {
        ev.preventDefault();
        this.zoomBy(ev.deltaY < 0 ? 1.15 : 0.87);
      },
      { passive: false }
    );
  }
}
