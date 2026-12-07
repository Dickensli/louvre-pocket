/**
 * Unified Room & Artwork Locator Drawer
 *
 * Opened directly from the Topbar Room Pill — combines:
 * 1) Official 4-floor interactive SVG Map (tap any room directly!)
 * 2) Giant 3-Digit Salle Keypad + quick famous rooms + gentle GPS check
 * 3) Instant 26,813-artwork offline search
 */

import { clear, el } from "./dom.js";
import { LouvreMapWidget } from "./map-view.js";

export function openLocatorDrawer(modalRoot, ctx, initialMode = "map") {
  let mode = initialMode; // "map" | "keypad" | "search"
  let digits = "";
  let searchQuery = "";
  let searchResults = { masterpieces: [], catalog: [] };
  let drawerMap = null;

  const close = () => {
    modalRoot.classList.add("hidden");
    clear(modalRoot);
  };

  const render = () => {
    clear(modalRoot);
    modalRoot.classList.remove("hidden");

    const sheet = el("div", { class: "modal-sheet" });
    sheet.addEventListener("click", (ev) => ev.stopPropagation());

    const header = el("div", { class: "modal-header" }, [
      el("h2", { class: "modal-title", text: "展厅定位 · 地图 / 3位厅号 / 全馆搜索" }),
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
        ["🗺️ 点静态地图"]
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
        ["🔢 敲3位厅号"]
      ),
      el(
        "button",
        {
          class: `tier-tab ${mode === "search" ? "active" : ""}`,
          type: "button",
          onClick: async () => {
            mode = "search";
            searchResults = await ctx.catalog.search(searchQuery, 24);
            render();
          },
        },
        ["🔎 搜26,813藏品"]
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
      drawerMap = new LouvreMapWidget(mapHost, mapCtx, { compact: false });
      drawerMap
        .syncToRoom(ctx.positioning.getRoom())
        .then(() => window.requestAnimationFrame(() => drawerMap.focusCurrentRoom()));

      body.appendChild(
        el("div", {
          class: "field-hint",
          style: { marginBottom: "8px" },
          text: "直接点击平面图上任意展厅即可秒切，下方也能一键直达热门展厅：",
        })
      );
      body.appendChild(renderQuickShortcuts());
    } else if (mode === "keypad") {
      const matched = digits ? ctx.catalog.getRoomByNumber(digits) : null;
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
            ? `✓ ${matched.wing} L${matched.level} · ${matched.name}${
                matched.status === "closed" ? "（⚠️ 2026闭馆）" : ""
              }`
            : digits.length >= 3
            ? "未查到该厅号，请核对门框上方 3 位数字"
            : "抬头看展厅门框上方 3 位数字（如 711、345、227）",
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
                  else if (digits.length < 3) digits += k;
                  render();
                },
              },
              [k]
            )
          )
        )
      );

      body.appendChild(renderQuickShortcuts());

      body.appendChild(
        el(
          "button",
          {
            class: "pill-btn pill-btn-gold",
            type: "button",
            style: { width: "100%", marginTop: "8px" },
            disabled: !matched,
            onClick: () => {
              if (!matched) return;
              ctx.goToRoom(matched.room, "keypad");
              close();
            },
          },
          [matched ? `进入 Salle ${matched.room}` : "输入有效 3 位厅号"]
        )
      );
    } else {
      const input = el("input", {
        id: "locator-catalog-search",
        name: "catalogSearch",
        class: "field-input",
        type: "search",
        value: searchQuery,
        placeholder: "搜中文/英文/法文名、画家或厅号（如 蒙娜丽莎、Vermeer、710）",
      });
      const listEl = el("div", { class: "search-result-list" });

      const fillResults = () => {
        clear(listEl);
        if (!searchResults.masterpieces.length && !searchResults.catalog.length) {
          listEl.appendChild(el("div", { class: "field-hint", text: "无匹配藏品，可试试英文名或作者姓氏。" }));
          return;
        }
        for (const art of searchResults.masterpieces) {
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
                    style: { fontWeight: "700", fontSize: "13px", color: "#E2C07A" },
                    text: `★ ${art.titleZh || art.titleEn} · ${art.titleEn || ""}`,
                  }),
                  el("div", {
                    class: "field-hint",
                    text: `${art.artistZh || art.artist || ""} · ${art.wing} L${art.level}`,
                  }),
                ]),
                el("span", { class: "room-pill-badge", text: art.room }),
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
                    text: `${row.artist || "官方名录"} · ${row.wing} L${row.level} · ${row.id}`,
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
        searchResults = await ctx.catalog.search(searchQuery, 24);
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

  function renderQuickShortcuts() {
    return el(
      "div",
      { class: "room-nav-strip" },
      [
        ["703", "胜利女神"],
        ["705", "阿波罗长廊"],
        ["711", "蒙娜丽莎"],
        ["702", "拿破仑加冕"],
        ["403", "爱神之吻"],
        ["345", "维纳斯"],
        ["635", "书吏"],
        ["227", "汉谟拉比"],
        ["229", "翼牛"],
        ["544", "拿破仑三世"],
        ["837", "维米尔"],
      ].map(([rn, lbl]) =>
        el(
          "button",
          {
            class: "pill-btn pill-btn-sm",
            type: "button",
            onClick: () => {
              ctx.goToRoom(rn, "quick");
              close();
            },
          },
          [`${rn} ${lbl}`]
        )
      )
    );
  }

  render();
}
