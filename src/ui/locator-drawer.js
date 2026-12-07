/**
 * Unified Multi-Museum Switcher, Floorplan & Catalog Locator Drawer (Museum Pocket)
 *
 * Opened from the Topbar Room Pill or Room Card Museum Switcher:
 * 0) One-tap Museum Pack Switcher (`🏛️ 卢浮宫` | `🕰️ 奥赛美术馆` | any future museum pack)
 * 1) Multi-floor interactive SVG Map (tap any room directly!)
 * 2) Giant Salle Keypad + Seasonal Exhibition Jump Pills + Famous Rooms + Gentle GPS Check
 * 3) Instant offline catalog search across the active museum
 */

import { clear, el } from "./dom.js";
import { MuseumMapWidget } from "./map-view.js";

export function openLocatorDrawer(modalRoot, ctx, initialMode = "map") {
  let mode = initialMode; // "map" | "keypad" | "search"
  let digits = "";
  let searchQuery = "";
  let searchResults = { masterpieces: [], catalog: [] };
  let drawerMap = null;
  let closed = false;
  let searchEpoch = 0;

  ctx.setModalCleanup(() => {
    closed = true;
    searchEpoch += 1;
  });

  const close = () => {
    ctx.closeModal();
  };

  const render = () => {
    if (closed) return;
    clear(modalRoot);
    modalRoot.classList.remove("hidden");

    const museum = ctx.museum;
    const museums = ctx.registry.listMuseums();
    const totalLabel = museum?.totalCatalogLabel || String(ctx.catalog.getTotalCatalogCount());

    const sheet = el("div", { class: "modal-sheet" });
    sheet.addEventListener("click", (ev) => ev.stopPropagation());

    const header = el("div", { class: "modal-header" }, [
      el("h2", {
        class: "modal-title",
        text: `${museum?.badge || "🏛️"} ${museum?.nameZh || "博物馆"}定位 · 地图 / 厅号 / 藏品`,
      }),
      el("div", { style: { display: "flex", gap: "6px" } }, [
        el(
          "button",
          {
            class: "pill-btn pill-btn-sm pill-btn-ghost",
            type: "button",
            onClick: () => ctx.checkOutdoorGps(),
          },
          ["📍 GPS 探测"]
        ),
        el("button", { class: "pill-btn pill-btn-sm", type: "button", onClick: close }, ["关闭"]),
      ]),
    ]);

    const body = el("div", { class: "modal-body" });

    // 0) One-tap Museum Switcher Strip
    if (museums.length > 1) {
      const switcher = el(
        "div",
        { class: "museum-switcher-bar", role: "tablist", "aria-label": "切换博物馆" },
        museums.map((m) =>
          el(
            "button",
            {
              class: `museum-switch-pill ${m.id === museum?.id ? "active" : ""}`,
              type: "button",
              "data-museum-id": m.id,
              onClick: async () => {
                if (m.id === ctx.museum?.id) return;
                digits = "";
                searchQuery = "";
                searchResults = { masterpieces: [], catalog: [] };
                const mySearch = ++searchEpoch;
                const switched = await ctx.switchMuseum(m.id);
                if (closed || !switched || mySearch !== searchEpoch) return;
                if (mode === "search") {
                  const res = await ctx.catalog.search("", 24);
                  if (closed || mySearch !== searchEpoch) return;
                  searchResults = res;
                }
                render();
              },
            },
            [
              el("span", { class: "museum-switch-title", text: `${m.badge || "🏛️"} ${m.nameZh}` }),
              el("span", { class: "museum-switch-sub", text: m.subtitleZh || m.nameEn }),
            ]
          )
        )
      );
      body.appendChild(switcher);
    }

    const tabs = el("div", { class: "tier-tabs" }, [
      el(
        "button",
        {
          class: `tier-tab ${mode === "map" ? "active" : ""}`,
          type: "button",
          onClick: () => {
            mode = "map";
            render();
          },
        },
        [museum?.mapTabLabelZh || "🗺️ 点平面图"]
      ),
      el(
        "button",
        {
          class: `tier-tab ${mode === "keypad" ? "active" : ""}`,
          type: "button",
          onClick: () => {
            mode = "keypad";
            render();
          },
        },
        [museum?.keypadTabLabelZh || "🔢 输厅号直达"]
      ),
      el(
        "button",
        {
          class: `tier-tab ${mode === "search" ? "active" : ""}`,
          type: "button",
          onClick: async () => {
            mode = "search";
            const mySearch = ++searchEpoch;
            const res = await ctx.catalog.search(searchQuery, 24);
            if (closed || mySearch !== searchEpoch) return;
            searchResults = res;
            render();
          },
        },
        [`🔎 搜${totalLabel}藏品`]
      ),
    ]);
    body.appendChild(tabs);

    if (mode === "map") {
      const mapHost = el("div", { class: "drawer-map-box" });
      body.appendChild(mapHost);
      const mapCtx = Object.assign(Object.create(ctx), {
        goToRoomKey: (key, src) => {
          ctx.goToRoomKey(key, src);
          close();
        },
        goToRoom: (rn, src) => {
          ctx.goToRoom(rn, src);
          close();
        },
      });
      drawerMap = new MuseumMapWidget(mapHost, mapCtx, { compact: false });
      drawerMap.syncToRoom(ctx.positioning.getRoom(), { center: true });

      body.appendChild(
        el("div", {
          class: "field-hint",
          style: { marginBottom: "6px" },
          text: "直接点击平面图任意展厅即可秒切，下方也能一键直达热门展厅：",
        })
      );
      const specials = renderSpecialPills();
      if (specials) body.appendChild(specials);
      body.appendChild(renderQuickShortcuts());
    } else if (mode === "keypad") {
      const matched = digits ? ctx.catalog.getRoomByNumber(digits) : null;
      const minDigits = Number(museum?.keypadMinDigits) || 1;
      body.appendChild(el("div", { class: "keypad-display", text: digits || "___" }));
      body.appendChild(
        el("div", {
          style: {
            textAlign: "center",
            fontSize: "12.5px",
            minHeight: "20px",
            marginBottom: "8px",
            color: matched ? "#34D399" : "#ABA497",
          },
          text: matched
            ? `✓ ${matched.wing} L${matched.level} · ${matched.nameZh || matched.name}${
                matched.status === "closed" ? "（⚠️ 临时闭馆）" : ""
              }`
            : digits.length >= minDigits
            ? museum?.keypadHintNotFound || "未查到该厅号，请核对展厅编号"
            : museum?.keypadHintEmpty || "输入展厅数字编号",
        })
      );

      const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "清空", "0", "⌫"];
      body.appendChild(
        el(
          "div",
          { class: "keypad-grid" },
          keys.map((k) =>
            el(
              "button",
              {
                class: "keypad-key",
                type: "button",
                onClick: () => {
                  if (k === "清空") digits = "";
                  else if (k === "⌫") digits = digits.slice(0, -1);
                  else if (digits.length < 4) digits += k;
                  render();
                },
              },
              [k]
            )
          )
        )
      );

      body.appendChild(
        el(
          "button",
          {
            class: "pill-btn pill-btn-gold",
            type: "button",
            disabled: !matched,
            style: { width: "100%", marginBottom: "14px", opacity: matched ? "1" : "0.45" },
            onClick: () => {
              if (matched) {
                ctx.goToRoom(matched.room, "keypad");
                close();
              }
            },
          },
          [matched ? `进入 Salle ${matched.room} →` : "输入完整厅号后进入"]
        )
      );

      const specials = renderSpecialPills();
      if (specials) {
        body.appendChild(el("div", { class: "section-eyebrow", text: "当期重点特展直达" }));
        body.appendChild(specials);
      }
      body.appendChild(el("div", { class: "section-eyebrow", text: "热门名画展厅直达" }));
      body.appendChild(renderQuickShortcuts());
    } else {
      const input = el("input", {
        id: "locator-catalog-search",
        name: "catalogSearch",
        class: "field-input",
        type: "search",
        value: searchQuery,
        placeholder: `搜中英文作品名、画家或厅号（本地离线覆盖 ${totalLabel} 件）…`,
      });
      const listEl = el("div", { class: "search-result-list", style: { marginTop: "10px" } });

      const fillResults = () => {
        clear(listEl);
        if (!searchResults.masterpieces.length && !searchResults.catalog.length) {
          listEl.appendChild(
            el("div", {
              class: "field-hint",
              style: { padding: "12px 6px", textAlign: "center" },
              text: searchQuery.trim()
                ? `未找到与「${searchQuery.trim()}」匹配的本地藏品，可尝试英文名、画家姓氏或展厅号。`
                : "输入中英文画名、画家或厅号即可秒搜全馆藏品。",
            })
          );
          return;
        }
        for (const art of searchResults.masterpieces) {
          const isLoaned = art.availability2026?.status === "on_loan";
          const prefix = isLoaned
            ? "✈️ "
            : art.isDec2026Special
            ? "🔥 "
            : "★ ";
          listEl.appendChild(
            el(
              "button",
              {
                class: "search-result-row",
                type: "button",
                onClick: () => {
                  ctx.openArtwork(art);
                  close();
                },
              },
              [
                el("div", {}, [
                  el("div", {
                    style: { fontWeight: "700", fontSize: "13.5px" },
                    text: `${prefix}${art.titleZh || art.titleEn} · ${art.titleEn || ""}`,
                  }),
                  el("div", {
                    class: "field-hint",
                    text: `${art.artistZh || art.artist || ""} · ${art.wing} L${art.level} · Salle ${art.room}${
                      isLoaned ? ` · ${art.availability2026.badge}` : ""
                    }`,
                  }),
                ]),
                el("span", { class: "pill-btn pill-btn-sm pill-btn-gold", text: `厅 ${art.room}` }),
              ]
            )
          );
        }
        for (const row of searchResults.catalog) {
          listEl.appendChild(
            el(
              "button",
              {
                class: "search-result-row",
                type: "button",
                onClick: () => {
                  ctx.openCatalogItem(row);
                  close();
                },
              },
              [
                el("div", {}, [
                  el("div", { style: { fontWeight: "600", fontSize: "13px" }, text: row.title || row.id }),
                  el("div", {
                    class: "field-hint",
                    text: `${row.artist || "馆藏名录"} · ${row.wing} L${row.level} · ${row.id}`,
                  }),
                ]),
                el("span", { class: "pill-btn pill-btn-sm", text: `厅 ${row.room}` }),
              ]
            )
          );
        }
      };

      input.addEventListener("input", async () => {
        searchQuery = input.value;
        const mySearch = ++searchEpoch;
        const res = await ctx.catalog.search(searchQuery, 24);
        if (closed || mySearch !== searchEpoch) return;
        searchResults = res;
        fillResults();
      });

      body.appendChild(input);
      body.appendChild(listEl);
      fillResults();
      window.setTimeout(() => input.focus(), 40);
    }

    sheet.appendChild(header);
    sheet.appendChild(body);
    modalRoot.appendChild(sheet);
    modalRoot.onclick = close;
  };

  function renderSpecialPills() {
    const specials = ctx.catalog.getSpecialHighlights().highlights;
    if (!specials.length) return null;
    return el(
      "div",
      { class: "room-nav-strip", style: { marginBottom: "6px" } },
      specials.map((h) =>
        el(
          "button",
          {
            class: "pill-btn pill-btn-sm pill-btn-ghost",
            type: "button",
            onClick: () => {
              const art = h.artworkId ? ctx.catalog.getMasterpieceById(h.artworkId) : null;
              if (art) {
                ctx.openArtwork(art);
              } else {
                ctx.goToRoom(h.room, "special");
              }
              close();
            },
          },
          [`${h.badge} · ${h.room}室`]
        )
      )
    );
  }

  function renderQuickShortcuts() {
    const quick = ctx.museum?.quickRooms || [];
    return el(
      "div",
      { class: "room-nav-strip" },
      quick.map((item) =>
        el(
          "button",
          {
            class: "pill-btn pill-btn-sm",
            type: "button",
            onClick: () => {
              ctx.goToRoom(item.room, "quick");
              close();
            },
          },
          [item.label || `Salle ${item.room}`]
        )
      )
    );
  }

  if (mode === "search") {
    const mySearch = ++searchEpoch;
    render();
    ctx.catalog.search(searchQuery, 24).then((res) => {
      if (closed || mySearch !== searchEpoch) return;
      searchResults = res;
      render();
    });
  } else {
    render();
  }
}
