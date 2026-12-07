/**
 * Interactive Official 4-Floor Louvre SVG Map View
 *
 * Verified official binding invariant:
 * - Binds #salles rect elements strictly via `data-name` attribute matching rooms.json keys
 *   (391/392 = 99.7% official match; never uses id="_affichage").
 * - Dynamically injects crisp SVG <text> room number labels at each rect center because
 *   official Louvre SVGs omit room-number labels.
 * - Colors: current room (gold), 3h tour route stops (warm gold tint), 2026 closed (crimson),
 *   2026 advisory 700/705 (amber).
 * - Supports pan, wheel zoom, button zoom, pinch zoom, and tap-to-jump-to-room.
 */

import { clear, el, parseSanitizedSvg, svgEl } from "./dom.js";

const LEVELS = [
  { id: "-1", label: "-1 层" },
  { id: "0", label: "0 层" },
  { id: "1", label: "1 层" },
  { id: "2", label: "2 层" },
];

const svgTextCache = new Map();

function fetchSvgTextCached(level) {
  const lvl = String(level);
  let pending = svgTextCache.get(lvl);
  if (!pending) {
    pending = fetch(`./assets/maps/niveau${lvl}.svg`)
      .then((resp) => (resp.ok ? resp.text() : null))
      .catch(() => null);
    svgTextCache.set(lvl, pending);
  }
  return pending;
}

export class LouvreMapWidget {
  constructor(hostEl, ctx, { compact = false } = {}) {
    this.hostEl = hostEl;
    this.ctx = ctx;
    this.compact = compact;
    this.currentLevel = "1";
    this.loadedLevel = null;
    this.loadingPromise = null;
    this.scale = 1;
    this.tx = 0;
    this.ty = 0;
    this.dragging = false;
    this.dragMoved = false;
    this.lastPt = null;
    this.pointers = new Map();
    this.pinchDist = 0;
    this.svgNode = null;
    this.tourRoomKeys = new Set(
      (ctx.catalog.tourRoute?.stops || []).map((s) => String(s.roomKey))
    );

    this.#buildShell();
  }

  #buildShell() {
    clear(this.hostEl);
    this.levelBtns = new Map();
    const levelTabs = el(
      "div",
      { class: "level-tabs" },
      LEVELS.map((lv) => {
        const btn = el(
          "button",
          {
            class: `level-tab ${lv.id === this.currentLevel ? "active" : ""}`,
            type: "button",
            onClick: () => this.loadLevel(lv.id, false),
          },
          [lv.label]
        );
        this.levelBtns.set(lv.id, btn);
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

    const legend = el("div", { class: "map-legend" }, [
      el("span", {}, [el("i", { class: "legend-dot legend-current" }), "当前厅"]),
      el("span", {}, [el("i", { class: "legend-dot legend-tour" }), "3h 路线"]),
      el("span", {}, [el("i", { class: "legend-dot legend-advisory" }), "2026 提示(700/705)"]),
      el("span", {}, [el("i", { class: "legend-dot legend-closed" }), "2026 闭馆"]),
    ]);

    const shell = el("div", { class: "map-shell" }, [
      this.compact ? null : toolbar,
      this.viewport,
      legend,
    ]);
    this.hostEl.appendChild(shell);

    if (this.compact) {
      // Allow external fold header to mount compact level tabs
      this.compactLevelTabs = levelTabs;
    }
  }

  getCompactLevelTabs() {
    return this.compactLevelTabs;
  }

  async syncToRoom(room) {
    if (!room) return;
    const lvl = String(room.level);
    if (this.currentLevel === lvl && this.loadingPromise) {
      await this.loadingPromise;
      this.#refreshHighlights();
      return;
    }
    if (this.loadedLevel !== lvl || !this.svgNode) {
      await this.loadLevel(lvl, true);
    } else {
      this.#refreshHighlights();
    }
  }

  async loadLevel(level, centerOnCurrent = false) {
    const reqLevel = String(level);
    if (this.currentLevel === reqLevel && this.loadingPromise) {
      await this.loadingPromise;
      if (centerOnCurrent && this.loadedLevel === reqLevel) {
        window.requestAnimationFrame(() => this.focusCurrentRoom());
      }
      return;
    }
    this.currentLevel = reqLevel;
    for (const [id, btn] of this.levelBtns.entries()) {
      btn.classList.toggle("active", id === reqLevel);
    }

    const loadTask = (async () => {
      const rawSvg = await fetchSvgTextCached(reqLevel);
      if (!rawSvg) {
        svgTextCache.delete(reqLevel);
        return;
      }
      if (this.currentLevel !== reqLevel) return;

      const parsed = parseSanitizedSvg(rawSvg);
      if (!parsed) return;
      parsed.classList.add("louvre-svg");
      parsed.setAttribute("preserveAspectRatio", "xMidYMid meet");

      // Mount SVG into DOM first so SVGMatrix / CTM calculations operate on a live SVG tree
      clear(this.transformLayer);
      this.transformLayer.appendChild(parsed);
      this.svgNode = parsed;
      this.loadedLevel = reqLevel;

      // Inject room number labels and bind clicks strictly via data-name -> rooms.json key
      const labelLayer = svgEl("g", { id: "louvre-injected-labels" });
      const rects = parsed.querySelectorAll("rect[data-name], polygon[data-name], path[data-name]");
      const seenLabel = new Set();

      rects.forEach((shape) => {
        const key = shape.getAttribute("data-name");
        const room = this.ctx.catalog.getRoomByKey(key);
        if (!room) return;

        shape.setAttribute("data-room-num", room.room);
        shape.classList.add("room-clickable");

        if (shape.tagName.toLowerCase() === "rect" && !seenLabel.has(key)) {
          const metrics = this.#getRectCenterInRoot(parsed, shape);
          if (metrics && metrics.w >= 5 && metrics.h >= 5) {
            seenLabel.add(key);
            const fontSize = Math.max(
              3.6,
              Math.min(10.5, Math.min(metrics.w * 0.38, metrics.h * 0.54))
            );
            const strokeW = Math.max(0.55, Math.min(1.2, fontSize * 0.16));
            const lbl = svgEl("text", {
              x: metrics.cx.toFixed(1),
              y: metrics.cy.toFixed(1),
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

    // Accumulate SVGTransformList matrices from svgRoot down to shape (works even when display:none)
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

    // Fallback to live CTM when visible if needed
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
      shape.classList.remove("room-current", "room-tour", "room-closed", "room-advisory");

      if (key === curKey) {
        shape.classList.add("room-current");
      } else if (room.status === "closed") {
        shape.classList.add("room-closed");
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
    if (String(room.level) !== this.currentLevel || this.loadedLevel !== this.currentLevel) {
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
    this.scale = 2.2;
    this.tx = vpRect.width / 2 - cx * this.scale;
    this.ty = vpRect.height / 2 - cy * this.scale;
    this.#applyTransform();
  }

  zoomBy(factor) {
    const vpRect = this.viewport.getBoundingClientRect();
    const cx = vpRect.width / 2;
    const cy = vpRect.height / 2;
    const nextScale = Math.max(0.85, Math.min(5.0, this.scale * factor));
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
    let capturedPtrId = null;

    // Delegated click handler on transformLayer — works cleanly because we do NOT
    // call setPointerCapture on pointerdown (which previously retargeted clicks onto vp!).
    this.transformLayer.addEventListener("click", (ev) => {
      if (this.dragMoved) return;
      const shape = ev.target && typeof ev.target.closest === "function"
        ? ev.target.closest("[data-name]")
        : null;
      if (!shape) return;
      const key = shape.getAttribute("data-name");
      if (!key || !this.ctx.catalog.getRoomByKey(key)) return;
      ev.stopPropagation();
      this.ctx.goToRoomKey(key, "map");
    });

    vp.addEventListener("pointerdown", (ev) => {
      // Ignore clicks on floating zoom buttons
      if (ev.target && typeof ev.target.closest === "function" && ev.target.closest(".map-float-controls")) {
        return;
      }
      this.pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
      if (this.pointers.size === 1) {
        this.dragging = true;
        this.dragMoved = false;
        this.lastPt = { x: ev.clientX, y: ev.clientY };
        this.downPt = { x: ev.clientX, y: ev.clientY };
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

      if (!this.dragging || !this.lastPt) return;
      const dx = ev.clientX - this.lastPt.x;
      const dy = ev.clientY - this.lastPt.y;
      const totalMoved = this.downPt
        ? Math.hypot(ev.clientX - this.downPt.x, ev.clientY - this.downPt.y)
        : Math.hypot(dx, dy);
      if (totalMoved > 6) {
        if (!this.dragMoved) {
          this.dragMoved = true;
          try {
            vp.setPointerCapture(ev.pointerId);
            capturedPtrId = ev.pointerId;
          } catch (_e) {
            // Ignore
          }
        }
        this.tx += dx;
        this.ty += dy;
        this.lastPt = { x: ev.clientX, y: ev.clientY };
        this.#applyTransform();
      }
    });

    const endPtr = (ev) => {
      this.pointers.delete(ev.pointerId);
      if (capturedPtrId === ev.pointerId) {
        try {
          vp.releasePointerCapture(ev.pointerId);
        } catch (_e) {
          // Ignore
        }
        capturedPtrId = null;
      }
      if (this.pointers.size === 0) {
        this.dragging = false;
        this.lastPt = null;
        this.downPt = null;
        window.setTimeout(() => {
          this.dragMoved = false;
        }, 60);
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
