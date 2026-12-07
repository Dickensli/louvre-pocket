/**
 * Unified Guided Tour Route & Optional Seasonal Exhibitions View (Museum Pocket)
 */

import { clear, el } from "./dom.js";

export class TourView {
  constructor(container, ctx) {
    this.container = container;
    this.ctx = ctx;
    this.autoplayOnChip = false;
  }

  onEnter() {
    this.render();
    window.requestAnimationFrame(() => {
      const target =
        this.container.querySelector(".tour-stop-card.current") ||
        this.container.querySelector(".tour-stop-card:not(.done)");
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
  }

  render() {
    clear(this.container);
    const route = this.ctx.catalog.tourRoute;
    if (!route) return;

    const museum = this.ctx.museum;
    const curRoom = this.ctx.positioning.getRoom();
    const completed = new Set(this.ctx.journal.completedStops || []);
    const stops = Array.isArray(route.stops) ? route.stops : [];
    const pct = stops.length ? Math.round((completed.size / stops.length) * 100) : 0;
    const highlights = this.ctx.catalog.getSpecialHighlights().highlights;

    // 1) Header & pace bar
    this.container.appendChild(
      el("div", { class: "card card-gold" }, [
        el("div", {
          class: "section-eyebrow",
          text: `${route.startClock || ""}–${route.endClock || ""} · ${stops.length} 站防迷路串联`,
        }),
        el("h1", {
          class: "serif-title",
          style: { margin: "0 0 4px 0", fontSize: "20px" },
          text: route.title,
        }),
        el("div", { class: "room-bar-sub", text: route.subtitle }),
        el("div", { class: "tour-pace-bar" }, [
          el("div", { class: "tour-pace-fill", style: { width: `${pct}%` } }),
        ]),
        el("div", {
          class: "field-hint",
          text: `已完成 ${completed.size} / ${stops.length} 站（${pct}%）${route.dateNote ? ` · ${route.dateNote}` : ""}`,
        }),
        route.entryTip ? el("div", { class: "tour-cue", text: `入馆指引：${route.entryTip}` }) : null,
        el("div", { class: "art-action-row", style: { marginBottom: "0" } }, [
          el(
            "button",
            {
              class: "pill-btn pill-btn-sm pill-btn-ghost",
              type: "button",
              onClick: () => this.ctx.checkOutdoorGps(),
            },
            ["📍 入口 GPS 辅助定位"]
          ),
          el(
            "button",
            {
              class: `pill-btn pill-btn-sm ${this.autoplayOnChip ? "pill-btn-gold" : ""}`,
              type: "button",
              onClick: () => {
                this.autoplayOnChip = !this.autoplayOnChip;
                this.render();
              },
            },
            [this.autoplayOnChip ? "🔊 点作品直接开讲：开" : "🎧 点作品直接开讲：关"]
          ),
        ]),
      ])
    );

    // 2) Optional Seasonal Highlights / Special Exhibitions Grid
    if (highlights.length) {
      this.container.appendChild(
        el("div", { class: "card card-gold" }, [
          el("div", {
            class: "section-eyebrow",
            text: `🔥 ${museum?.nameZh || ""}当期重磅特展与新开一览`,
          }),
          el(
            "div",
            { class: "highlights-grid" },
            highlights.map((item) => {
              const art = item.artworkId
                ? this.ctx.catalog.getMasterpieceById(item.artworkId)
                : null;
              return el(
                "button",
                {
                  class: "highlight-card",
                  type: "button",
                  onClick: () => {
                    if (art) {
                      this.ctx.openArtwork(art, { autoplay: this.autoplayOnChip });
                    } else {
                      this.ctx.goToRoom(item.room, "highlight");
                    }
                    this.ctx.closeModal();
                  },
                },
                [
                  el("div", {}, [
                    el("span", { class: "highlight-badge", text: item.badge }),
                    el("div", {
                      style: { fontWeight: "700", fontSize: "13.5px", color: "#F2EDE4" },
                      text: item.title,
                    }),
                    el("div", {
                      class: "field-hint",
                      text: [item.floor, item.room ? `Salle ${item.room}` : "", item.dates]
                        .filter(Boolean)
                        .join(" · "),
                    }),
                  ]),
                  el("span", { class: "room-pill-badge", text: `→ ${item.room}` }),
                ]
              );
            })
          ),
        ])
      );
    }

    // 3) Architectural Anti-Lost Rules
    if (Array.isArray(route.architectureRules) && route.architectureRules.length) {
      this.container.appendChild(
        el("div", { class: "card" }, [
          el("div", {
            class: "section-eyebrow",
            text: museum?.architectureRulesTitle || "建筑防迷路铁律",
          }),
          ...route.architectureRules.map((rule) =>
            el("div", {
              style: { fontSize: "13px", color: "#ABA497", marginBottom: "6px" },
              text: `• ${rule}`,
            })
          ),
        ])
      );
    }

    // 4) Stops
    for (const stop of route.stops || []) {
      const isCurrent =
        Boolean(curRoom) &&
        (String(curRoom.room) === String(stop.room) ||
          (stop.artworkIds || []).some((id) => {
            const a = this.ctx.catalog.getMasterpieceById(id);
            return a && String(a.room) === String(curRoom.room);
          }));
      const isDone = completed.has(stop.step);
      const curArtId = this.ctx.currentArtwork?.id;
      const artBtns = (stop.artworkIds || [])
        .map((id) => this.ctx.catalog.getMasterpieceById(id))
        .filter(Boolean)
        .map((art) => {
          const isFocused = curArtId === art.id;
          const roomNote = String(art.room) !== String(stop.room) ? ` (Salle ${art.room})` : "";
          return el(
            "button",
            {
              class: `pill-btn pill-btn-sm ${isFocused ? "pill-btn-gold" : ""}`,
              type: "button",
              onClick: () => {
                this.ctx.openArtwork(art, { autoplay: this.autoplayOnChip });
                this.ctx.closeModal();
              },
            },
            [`${isFocused ? "▶ 正在看" : "🎧"} ${art.titleZh || art.titleEn}${roomNote}`]
          );
        });

      this.container.appendChild(
        el(
          "article",
          {
            class: `card tour-stop-card ${isCurrent ? "current" : ""} ${isDone ? "done" : ""}`,
          },
          [
            el("div", { class: "tour-stop-head" }, [
              el("span", {
                class: "tour-step-badge",
                text: `STOP ${String(stop.step).padStart(2, "0")} · ${stop.clockRange} (${stop.durationMin}m)`,
              }),
              el("span", {
                class: "room-pill-wing",
                text: `${stop.wing} L${stop.level} · Salle ${stop.room}`,
              }),
            ]),
            el("h2", {
              class: "serif-title",
              style: { margin: "4px 0 2px 0", fontSize: "17px" },
              text: stop.title,
            }),
            el("div", { class: "room-bar-sub", text: stop.subtitle }),
            stop.advisory
              ? el("div", {
                  class: "hotspot-callout",
                  style: { marginTop: "8px", marginBottom: "6px" },
                  text: `展厅提醒：${stop.advisory}`,
                })
              : null,
            el("div", { class: "tour-cue", text: `怎么走：${stop.walkingCue}` }),
            el("div", {
              style: { fontSize: "13px", color: "#E2C07A", marginBottom: "10px" },
              text: `耳机小贴士：${stop.earbudTip}`,
            }),
            artBtns.length
              ? el("div", { class: "art-action-row", style: { marginBottom: "10px" } }, artBtns)
              : null,
            el("div", { class: "art-action-row", style: { marginBottom: "0" } }, [
              el(
                "button",
                {
                  class: "pill-btn pill-btn-gold pill-btn-sm",
                  type: "button",
                  onClick: () => {
                    this.ctx.goToRoom(stop.room, "tour");
                    this.ctx.closeModal();
                  },
                },
                [`直达 Salle ${stop.room}`]
              ),
              el(
                "button",
                {
                  class: "pill-btn pill-btn-sm",
                  type: "button",
                  onClick: () => {
                    this.ctx.toggleCompletedStop(stop.step);
                    this.render();
                  },
                },
                [isDone ? "✓ 已走完" : "标记本站完成"]
              ),
            ]),
          ]
        )
      );
    }

    // 5) Optional Bonus Loop & Exit Tip
    if (route.bonusLoop || route.exitTip) {
      this.container.appendChild(
        el("div", { class: "card" }, [
          route.bonusLoop
            ? el("div", {
                class: "section-eyebrow",
                text: `✨ ${route.bonusLoop.title || "时间充裕加时彩蛋"}`,
              })
            : null,
          route.bonusLoop?.note
            ? el("div", {
                style: { fontSize: "13px", color: "#ABA497", marginBottom: "8px" },
                text: route.bonusLoop.note,
              })
            : null,
          route.bonusLoop?.rooms?.length
            ? el(
                "div",
                { class: "art-action-row", style: { marginBottom: "10px" } },
                route.bonusLoop.rooms.map((rn) =>
                  el(
                    "button",
                    {
                      class: "pill-btn pill-btn-sm",
                      type: "button",
                      onClick: () => {
                        this.ctx.goToRoom(rn, "bonus");
                        this.ctx.closeModal();
                      },
                    },
                    [`加时直达 Salle ${rn}`]
                  )
                )
              )
            : null,
          route.exitTip
            ? el("div", { class: "tour-cue", text: `离馆建议：${route.exitTip}` })
            : null,
        ])
      );
    }
  }
}
