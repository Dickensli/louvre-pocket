/**
 * Visit Footprint & Live Q&A Journal View (Per-Museum Isolated + 1-Click Markdown Export)
 */

import { clear, el, showToast } from "./dom.js";

export class FootprintView {
  constructor(container, ctx) {
    this.container = container;
    this.ctx = ctx;
  }

  render() {
    clear(this.container);
    const museum = this.ctx.museum;
    const j = this.ctx.journal;
    const rooms = j.visitedRooms || [];
    const uniqueRooms = Array.from(new Set(rooms));
    const arts = (j.visitedArtworks || [])
      .map((id) => this.ctx.catalog.getMasterpieceById(id))
      .filter(Boolean);
    const qaLog = j.qaLog || [];

    this.container.appendChild(
      el("div", { class: "card card-gold" }, [
        el("div", {
          class: "section-eyebrow",
          text: `${(museum?.nameEn || "MUSEUM").toUpperCase()} VISIT JOURNAL`,
        }),
        el("h1", {
          class: "serif-title",
          style: { margin: "0 0 6px 0", fontSize: "20px" },
          text: `我的${museum?.nameZh || "博物馆"}足迹与问答笔记`,
        }),
        el("div", {
          class: "room-bar-sub",
          text: `已走过 ${uniqueRooms.length} 个展厅（共 ${rooms.length} 段轨迹） · 已打卡 ${arts.length} 件名作 · 记录 ${qaLog.length} 条 AI 问答`,
        }),
        el("div", { class: "art-action-row", style: { marginTop: "12px", marginBottom: "0" } }, [
          el(
            "button",
            {
              class: "pill-btn pill-btn-gold pill-btn-sm",
              type: "button",
              onClick: () => this.#exportMarkdown(),
            },
            ["📥 导出 Markdown 游记"]
          ),
        ]),
      ])
    );

    this.container.appendChild(
      el("div", { class: "card" }, [
        el("div", { class: "section-eyebrow", text: "走过的展厅轨迹" }),
        el(
          "div",
          { class: "art-action-row", style: { marginBottom: "0" } },
          rooms.map((rn) =>
            el(
              "button",
              {
                class: "pill-btn pill-btn-sm",
                type: "button",
                onClick: () => {
                  this.ctx.goToRoom(rn, "footprint");
                  this.ctx.closeModal();
                },
              },
              [`Salle ${rn}`]
            )
          )
        ),
      ])
    );

    this.container.appendChild(
      el("div", { class: "card" }, [
        el("div", { class: "section-eyebrow", text: "已打卡名作" }),
        arts.length
          ? el(
              "div",
              { class: "search-result-list", style: { maxHeight: "none" } },
              arts.map((art) =>
                el(
                  "button",
                  {
                    class: "search-result-row",
                    type: "button",
                    onClick: () => {
                      this.ctx.openArtwork(art);
                      this.ctx.closeModal();
                    },
                  },
                  [
                    el("div", {}, [
                      el("div", { style: { fontWeight: "700" }, text: art.titleZh || art.titleEn }),
                      el("div", {
                        class: "field-hint",
                        text: `${art.artistZh || art.artist || art.artistEn || "馆藏"} · Salle ${art.room}`,
                      }),
                    ]),
                    el("span", { class: "room-pill-wing", text: "回看" }),
                  ]
                )
              )
            )
          : el("div", {
              class: "field-hint",
              text: "在展厅卡片点「+ 打卡」即可自动沉淀到这里。",
            }),
      ])
    );

    this.container.appendChild(
      el("div", { class: "card" }, [
        el("div", { class: "section-eyebrow", text: "实时问答记录" }),
        qaLog.length
          ? el(
              "div",
              { class: "qa-chips" },
              qaLog
                .slice()
                .reverse()
                .map((entry) =>
                  el("div", { class: "qa-chip-card", style: { padding: "10px 12px" } }, [
                    el("div", {
                      style: { fontSize: "12px", color: "#C8A45D", marginBottom: "4px" },
                      text: `${entry.time} · Salle ${entry.room || "?"} ${entry.artwork ? `· ${entry.artwork}` : ""}`,
                    }),
                    el("div", {
                      style: { fontWeight: "600", marginBottom: "4px" },
                      text: `Q: ${entry.q}`,
                    }),
                    el("div", { style: { fontSize: "13.5px", color: "#ABA497" }, text: entry.a }),
                  ])
                )
            )
          : el("div", {
              class: "field-hint",
              text: "在展厅底部输入栏或 Live 语音中发出的提问和回答会自动记录在此，游览结束后一键导出。",
            }),
      ])
    );
  }

  #exportMarkdown() {
    const museum = this.ctx.museum;
    const mid = museum?.id || "museum";
    const mName = museum?.nameZh || "博物馆";
    const j = this.ctx.journal;
    const rooms = j.visitedRooms || [];
    const uniqueRooms = Array.from(new Set(rooms));
    const lines = [
      `# 我的${mName}单人导览游记（Museum Pocket）`,
      "",
      `- 走过展厅（${uniqueRooms.length} 个不重复展厅，共 ${rooms.length} 段轨迹）：${rooms.map((r) => `Salle ${r}`).join(" → ")}`,
      "",
      "## 打卡名作",
    ];
    for (const id of j.visitedArtworks || []) {
      const a = this.ctx.catalog.getMasterpieceById(id);
      if (a) lines.push(`- **${a.titleZh || a.titleEn}**（${a.artistZh || a.artist || a.artistEn || "馆藏"}，Salle ${a.room}）`);
    }
    lines.push("", "## 现场问答笔记");
    for (const e of j.qaLog || []) {
      lines.push(`### ${e.time} · Salle ${e.room || "?"} ${e.artwork ? `· ${e.artwork}` : ""}`);
      lines.push(`- **问**：${e.q}`);
      lines.push(`- **答**：${e.a}`, "");
    }

    const filename = `museum-pocket-${mid}-journal.md`;
    const blob = new Blob([lines.join("\n")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = el("a", { href: url, download: filename });
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 2000);
    showToast(`已导出 ${filename}`);
  }
}
