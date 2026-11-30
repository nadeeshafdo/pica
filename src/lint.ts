import type { Bbox, ParsedRekix, RekixNode } from "./rekix-file.js";

const BACKDROP_RE = /(bg|vignette|backdrop|grid|orb|glow|flash|blackout|cut)/i;
const CONTAINER_TAGS = new Set(["g", "a", "symbol", "svg"]);

const NAMED_COLORS: Record<string, string> = {
  black: "#000000",
  white: "#ffffff",
  gray: "#808080",
  grey: "#808080",
  red: "#ff0000",
  green: "#008000",
  blue: "#0000ff",
  yellow: "#ffff00",
  cyan: "#00ffff",
  magenta: "#ff00ff",
};

function parseSolidColor(v: string | null | undefined): [number, number, number] | null {
  if (v === null || v === undefined) return null;
  const s = v.trim().toLowerCase();
  if (!s || s === "none" || s === "transparent") return null;
  if (s.startsWith("url(")) return null;
  if (NAMED_COLORS[s]) return parseSolidColor(NAMED_COLORS[s] as string);
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (/^[0-9a-f]{3}$/.test(hex)) {
      const c0 = hex[0] as string;
      const c1 = hex[1] as string;
      const c2 = hex[2] as string;
      const r = Number.parseInt(c0 + c0, 16);
      const g = Number.parseInt(c1 + c1, 16);
      const b = Number.parseInt(c2 + c2, 16);
      return [r, g, b];
    }
    if (/^[0-9a-f]{6}$/.test(hex)) {
      const r = Number.parseInt(hex.slice(0, 2), 16);
      const g = Number.parseInt(hex.slice(2, 4), 16);
      const b = Number.parseInt(hex.slice(4, 6), 16);
      return [r, g, b];
    }
    return null;
  }
  const m = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(s);
  if (m) {
    const r = Number(m[1] as string);
    const g = Number(m[2] as string);
    const b = Number(m[3] as string);
    if (r <= 255 && g <= 255 && b <= 255) return [r, g, b];
    return null;
  }
  return null;
}

function luminance(rgb: [number, number, number]): number {
  const lin = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * (lin[0] as number) + 0.7152 * (lin[1] as number) + 0.0722 * (lin[2] as number);
}

function contrastRatio(a: [number, number, number], b: [number, number, number]): number {
  const la = luminance(a);
  const lb = luminance(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

function getEl(doc: Document, id: string): Element | null {
  const d = doc as unknown as { getElementById(id: string): Element | null };
  return d.getElementById(id);
}

function hasOpacityZero(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    const o = cur.getAttribute("opacity");
    if (o !== null) {
      const n = Number.parseFloat(o.trim());
      if (Number.isFinite(n) && n === 0) return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

function effectiveFill(el: Element): string | null {
  let cur: Element | null = el;
  while (cur) {
    const f = cur.getAttribute("fill");
    if (f !== null && f !== undefined) return f;
    if (cur.getAttribute("id") === "rekix-root") break;
    cur = cur.parentElement;
  }
  return null;
}

function fontSizeOf(el: Element): number {
  let cur: Element | null = el;
  while (cur) {
    const fs = cur.getAttribute("font-size");
    if (fs !== null) {
      const n = Number.parseFloat(fs);
      if (Number.isFinite(n)) return n;
    }
    if (cur.getAttribute("id") === "rekix-root") break;
    cur = cur.parentElement;
  }
  return 16;
}

function isBold(el: Element): boolean {
  let cur: Element | null = el;
  while (cur) {
    const w = cur.getAttribute("font-weight");
    if (w !== null) {
      const s = w.trim().toLowerCase();
      if (s === "bold") return true;
      const n = Number.parseFloat(s);
      if (Number.isFinite(n) && n >= 700) return true;
    }
    if (cur.getAttribute("id") === "rekix-root") break;
    cur = cur.parentElement;
  }
  return false;
}

function topGroupId(doc: Document, el: Element): string {
  const root = getEl(doc, "rekix-root");
  if (!root) return "";
  let cur: Element | null = el;
  let top: Element | null = null;
  while (cur && cur !== root) {
    const par: Element | null = cur.parentElement;
    if (par === root) {
      top = cur;
      break;
    }
    cur = par;
  }
  if (!top) return "";
  return top.getAttribute("id") ?? "";
}

export function lintCanvas(doc: Document, parsed: ParsedRekix, nodesOverride?: RekixNode[]): string[] {
  const warnings: string[] = [];
  const nodes = nodesOverride ?? parsed.nodesFlat;
  const byId = new Map<string, RekixNode>();
  for (const n of nodes) {
    if (n.id) byId.set(n.id, n);
  }
  const width = parsed.width;
  const height = parsed.height;

  // 1. Clipping
  for (const n of nodes) {
    if (CONTAINER_TAGS.has(n.tag)) continue;
    const b: Bbox = n.bbox;
    if (!(b.w > 0 && b.h > 0)) continue;
    const el = n.id ? getEl(doc, n.id) : null;
    if (el && hasOpacityZero(el)) continue;
    if (BACKDROP_RE.test(n.id)) continue;
    if (b.w >= width * 0.95 && b.h >= height * 0.95) continue;
    const left = n.bbox.x < -1 ? Math.round(-n.bbox.x) : 0;
    const top = n.bbox.y < -1 ? Math.round(-n.bbox.y) : 0;
    const right = n.bbox.x + n.bbox.w > width + 1 ? Math.round(n.bbox.x + n.bbox.w - width) : 0;
    const bottom = n.bbox.y + n.bbox.h > height + 1 ? Math.round(n.bbox.y + n.bbox.h - height) : 0;
    if (left === 0 && top === 0 && right === 0 && bottom === 0) continue;
    const opts: Array<[string, number]> = [
      ["left", left],
      ["top", top],
      ["right", right],
      ["bottom", bottom],
    ];
    opts.sort((a, b) => (b[1] as number) - (a[1] as number));
    const best = opts[0] as [string, number];
    warnings.push(`clip:#${n.id} (${best[0]} +${best[1]}px)`);
  }

  // 2. Text overlap
  const texts = nodes.filter((n) => n.tag === "text" && n.bbox.w > 0 && n.bbox.h > 0);
  const groups = new Map<string, string>();
  for (const t of texts) {
    const el = t.id ? getEl(doc, t.id) : null;
    groups.set(t.id, el ? topGroupId(doc, el) : "");
  }
  const animated = parsed.animations.length > 0;
  for (let i = 0; i < texts.length; i++) {
    for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i] as RekixNode;
      const b = texts[j] as RekixNode;
      if (animated && groups.get(a.id) !== groups.get(b.id)) continue;
      const ix = Math.min(a.bbox.x + a.bbox.w, b.bbox.x + b.bbox.w) - Math.max(a.bbox.x, b.bbox.x);
      const iy = Math.min(a.bbox.y + a.bbox.h, b.bbox.y + b.bbox.h) - Math.max(a.bbox.y, b.bbox.y);
      if (!(ix > 0 && iy > 0)) continue;
      if (ix <= 2 || iy <= 2) continue;
      if (ix * iy <= 4) continue;
      warnings.push(`overlap:#${a.id},#${b.id}`);
    }
  }

  // 3. Tiny font
  for (const n of nodes) {
    if (n.tag !== "text") continue;
    const el = n.id ? getEl(doc, n.id) : null;
    if (!el) continue;
    const fs = fontSizeOf(el);
    if (!(fs < 10)) continue;
    const label = Number.isInteger(fs) ? `${fs}px` : `${fs}px`;
    warnings.push(`tiny-font:#${n.id} (${label})`);
  }

  // 4. Contrast
  const metaBg = parseSolidColor(parsed.meta.background);
  for (const n of nodes) {
    if (n.tag !== "text") continue;
    const el = n.id ? getEl(doc, n.id) : null;
    if (!el) continue;
    if (!(n.bbox.w > 0 && n.bbox.h > 0)) continue;
    const rawFill = effectiveFill(el);
    const fillStr = rawFill ?? "#000000";
    const fg = parseSolidColor(fillStr);
    if (!fg) continue;
    const cx = n.bbox.x + n.bbox.w / 2;
    const cy = n.bbox.y + n.bbox.h / 2;
    let bg: [number, number, number] | null = null;
    const parent = el.parentElement;
    if (parent) {
      for (let i = 0; i < parent.children.length; i++) {
        const sib = parent.children[i] as Element | undefined;
        if (!sib || sib === el) break;
        if ((sib.tagName ?? "").toLowerCase() !== "rect") continue;
        const rid = sib.getAttribute("id") ?? "";
        const rb = rid ? byId.get(rid)?.bbox : undefined;
        let rx = 0;
        let ry = 0;
        let rw = 0;
        let rh = 0;
        if (rb) {
          rx = rb.x;
          ry = rb.y;
          rw = rb.w;
          rh = rb.h;
        } else {
          rx = Number.parseFloat(sib.getAttribute("x") ?? "0");
          ry = Number.parseFloat(sib.getAttribute("y") ?? "0");
          rw = Number.parseFloat(sib.getAttribute("width") ?? "0");
          rh = Number.parseFloat(sib.getAttribute("height") ?? "0");
          if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rw) || !Number.isFinite(rh)) continue;
        }
        if (cx >= rx && cx <= rx + rw && cy >= ry && cy <= ry + rh) {
          const c = parseSolidColor(sib.getAttribute("fill"));
          if (c) bg = c;
        }
      }
    }
    if (!bg) {
      if (!metaBg) continue;
      bg = metaBg;
    }
    const fs = fontSizeOf(el);
    const large = fs >= 24 || (fs >= 18.66 && isBold(el));
    const threshold = large ? 3.0 : 4.5;
    const ratio = contrastRatio(fg, bg);
    if (ratio < threshold) {
      warnings.push(`contrast:#${n.id} (${ratio.toFixed(1)}:1)`);
    }
  }

  if (warnings.length <= 8) return warnings;
  const first = warnings.slice(0, 7);
  first.push(`+${warnings.length - 7} more warnings`);
  return first;
}
