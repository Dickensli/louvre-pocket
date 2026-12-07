/**
 * Museum Registry — Plugin loader for drop-in Museum Content Packs (`museums/<id>/museum.json`).
 *
 * Adding a new museum requires zero changes to `src/`:
 * 1. Create `museums/<id>/museum.json` + `data/` + `maps/` + optional `audio/`.
 * 2. Register an entry in `museums/index.json`.
 */

export class MuseumRegistry {
  constructor() {
    this.index = null;
    this.configs = new Map();
  }

  async init() {
    const resp = await fetch("./museums/index.json");
    if (!resp.ok) {
      throw new Error(`Failed to load museums/index.json (${resp.status})`);
    }
    this.index = await resp.json();
    return this;
  }

  listMuseums() {
    return Array.isArray(this.index?.museums) ? this.index.museums : [];
  }

  getDefaultMuseumId() {
    return this.index?.defaultMuseumId || this.listMuseums()[0]?.id || "louvre";
  }

  hasMuseum(id) {
    return this.listMuseums().some((m) => m.id === id);
  }

  async loadMuseumConfig(id) {
    const targetId = this.hasMuseum(id) ? id : this.getDefaultMuseumId();
    if (this.configs.has(targetId)) {
      return this.configs.get(targetId);
    }
    const entry = this.listMuseums().find((m) => m.id === targetId);
    const path = entry?.configPath || `./museums/${encodeURIComponent(targetId)}/museum.json`;
    const resp = await fetch(path);
    if (!resp.ok) {
      throw new Error(`Failed to load museum config ${path} (${resp.status})`);
    }
    const cfg = await resp.json();
    this.configs.set(targetId, cfg);
    return cfg;
  }
}

export function resolveMuseumPath(museumConfig, relPath) {
  const base = (museumConfig?.basePath || `./museums/${museumConfig?.id || "louvre"}`).replace(/\/+$/, "");
  const clean = String(relPath || "").replace(/^\/+/, "");
  return `${base}/${clean}`;
}
