/**
 * Strict XSS-Safe DOM Construction Helpers
 *
 * Security invariant:
 * - Zero innerHTML, outerHTML, insertAdjacentHTML, or document.write anywhere in the app.
 * - All text is inserted via textContent / createTextNode.
 * - SVGs are parsed via DOMParser('image/svg+xml') with explicit stripping of <script>,
 *   <foreignObject>, javascript: URLs, and on* event handler attributes.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class" || k === "className") {
      node.className = String(v);
    } else if (k === "text") {
      node.textContent = String(v);
    } else if (k === "dataset" && typeof v === "object") {
      for (const [dk, dv] of Object.entries(v)) {
        if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
      }
    } else if (k === "style" && typeof v === "object") {
      for (const [sk, sv] of Object.entries(v)) {
        node.style[sk] = String(sv);
      }
    } else if (k.startsWith("on") && typeof v === "function") {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === "src" || k === "href") {
      const url = String(v).trim();
      // Only permit safe protocols
      if (/^(https?:|\/|\.\/|data:image\/|blob:)/i.test(url)) {
        node.setAttribute(k, url);
      }
    } else if (v === true) {
      node.setAttribute(k, "");
    } else {
      node.setAttribute(k, String(v));
    }
  }

  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === "string" || typeof child === "number") {
      node.appendChild(document.createTextNode(String(child)));
    } else if (child instanceof Node) {
      node.appendChild(child);
    }
  }
  return node;
}

export function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null) continue;
    node.setAttribute(k, String(v));
  }
  return node;
}

export function clear(node) {
  if (node) node.replaceChildren();
}

export function parseSanitizedSvg(svgText) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || root.tagName.toLowerCase() !== "svg") {
    return null;
  }

  // Strip dangerous nodes, inline <style> (strict CSP-safe), SMIL animations & external <use>
  const forbidden = root.querySelectorAll(
    "script, style, foreignObject, iframe, object, embed, animate, animateTransform, set"
  );
  forbidden.forEach((n) => n.remove());
  root.querySelectorAll("use").forEach((n) => {
    const href = (n.getAttribute("href") || n.getAttribute("xlink:href") || "").trim();
    if (!href.startsWith("#")) n.remove();
  });

  // Strip event handlers, inline style attributes & unsafe hrefs
  const all = [root, ...root.querySelectorAll("*")];
  for (const node of all) {
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      if (name.startsWith("on") || name === "style") {
        node.removeAttribute(attr.name);
      } else if (
        (name === "href" || name === "xlink:href") &&
        (val.startsWith("javascript:") || val.startsWith("data:") || val.startsWith("vbscript:"))
      ) {
        node.removeAttribute(attr.name);
      }
    }
  }

  return document.importNode(root, true);
}

export function showToast(message, durationMs = 2600) {
  const root = document.getElementById("toast-root");
  if (!root) return;
  const item = el("div", { class: "toast-item", text: message });
  root.appendChild(item);
  window.setTimeout(() => {
    item.remove();
  }, durationMs);
}
