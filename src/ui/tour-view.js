/**
 * 3-Hour Anti-Lost Solo Guided Tour View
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

    const curRoom = this.ctx.positioning.getRoom();
    const completed = new Set(this.ctx.journal.completedStops || []);
    const pct = Math.round((completed.size / route.stops.length) * 100);

    // Header & pace bar
    this.container.appendChild(
      el("div", { class: "card card-gold" }, [
        el("div", {
          class: "section-eyebrow",
          text: `${route.startClock}–${route.endClock} · ${route.stops.length} 站防迷路串联`,
        }),
        el("h1", {
          class: "serif-title",
          style: { margin: "0 0 4px 0", fontSize: "20px" },
          text: route.title,
        }),
        el("div", { class: "room-hero-sub", text: route.subtitle }),
        el("div", { class: "tour-pace-bar" }, [
          el("div", { class: "tour-pace-fill", style: { width: `${pct}%` } }),
        ]),
        el("div", {
          class: "field-hint",
          text: `已完成 ${completed.size} / ${route.stops.length} 站（${pct}%） · ${route.dateNote}`,
        }),
        el("div", { class: "tour-cue", text: `入馆口令：${route.entryTip}` }),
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

    // Architectural Anti-Lost Rules
    this.container.appendChild(
      el("div", { class: "card" }, [
        el("div", {
          class: "section-eyebrow",
          text: "卢浮宫建筑防迷路铁律",
        }),
        ...route.architectureRules.map((rule) =>
          el("div", {
            style: { fontSize: "13px", color: "#ABA497", marginBottom: "6px" },
            text: `• ${rule}`,
          })
        ),
      ])
    );

    // Stops
    for (const stop of route.stops) {
      const isCurrent = curRoom && curRoom.room === stop.room;
      const isDone = completed.has(stop.step);

      const curArtId = this.ctx.currentArtwork?.id;
      const artBtns = (stop.artworkIds || [])
        .map((id) => this.ctx.catalog.getMasterpieceById(id))
        .filter(Boolean)
        .map((art) => {
          const isFocused = curArtId === art.id;
          const roomNote = art.room !== stop.room ? ` (Salle ${art.room})` : "";
          return el(
            "button",
            {
              class: `pill-btn pill-btn-sm ${isFocused ? "pill-btn-gold" : ""}`,
              type: "button",
              onClick: () => this.ctx.openArtwork(art, { autoplay: this.autoplayOnChip }),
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
            el("div", { class: "room-hero-sub", text: stop.subtitle }),
            stop.advisory
              ? el("div", {
                  class: "hotspot-callout",
                  style: { marginTop: "8px", marginBottom: "6px" },
                  text: `2026 提醒：${stop.advisory}`,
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
                [`到达 Salle ${stop.room}`]
              ),
              el(
                "button",
                {
                  class: "pill-btn pill-btn-sm",
                  type: "button",
                  onClick: () => {
                    this.ctx.goToRoom(stop.room, "tour");
                    this.ctx.focusRoomOnMap();
                  },
                },
                ["看地图"]
              ),
              el(
                "button",
                {
                  class: "pill-btn pill-btn-ghost pill-btn-sm",
                  type: "button",
                  onClick: () => {
                    this.ctx.toggleStopCompleted(stop.step);
                    this.render();
                  },
                },
                [isDone ? "✓ 已完成" : "标记走完"]
              ),
            ]),
          ]
        )
      );
    }

    // Bonus loop + exit tip
    if (route.bonusLoop) {
      this.container.appendChild(
        el("div", { class: "card" }, [
          el("div", { class: "section-eyebrow", text: "余兴加时彩蛋" }),
          el("h3", {
            class: "serif-title",
            style: { margin: "0 0 6px 0", fontSize: "16px" },
            text: route.bonusLoop.title,
          }),
          el("div", {
            style: { fontSize: "13px", color: "#ABA497", marginBottom: "10px" },
            text: route.bonusLoop.note,
          }),
          el(
            "div",
            { class: "art-action-row", style: { marginBottom: "0" } },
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
                [`直达 Salle ${rn}`]
              )
            )
          ),
          el("div", { class: "tour-cue", text: `出馆衔接：${route.exitTip}` }),
        ])
      );
    }
  }
}
