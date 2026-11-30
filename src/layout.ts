import { fastBbox, offsetBbox, parseTranslate, unionBboxes } from "./bbox.js";
import type { Bbox } from "./rekix-file.js";

const CONTAINER_TAGS = new Set(["g", "a", "symbol", "svg"]);
const LEAF_SHIFT_TAGS = new Set(["rect", "image", "use", "text"]);
const CENTER_SHIFT_TAGS = new Set(["circle", "ellipse"]);

const PROTECTED_LAYOUT_IDS = new Set([
  "rekix-meta",
  "rekix-defs",
  "rekix-anim",
  "rekix-bg",
  "rekix-root",
  "rekix-debug-overlay",
]);

function num(v: string | null | undefined, fallback = 0): number {
  if (v === null || v === undefined) return fallback;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function tagOf(el: Element): string {
  return (el.tagName ?? "unknown").toLowerCase();
}

function textOf(el: Element, tag: string): string {
  if (tag === "text") return el.textContent ?? "";
  if (el.childNodes.length === 1 && el.firstChild?.nodeType === 3) return el.textContent ?? "";
  return "";
}

function attrsRecord(el: Element): Record<string, string> {
  const out: Record<string, string> = {};
  const attrs = el.attributes;
  for (let i = 0; i < attrs.length; i++) {
    const a = attrs[i] as Attr | undefined;
    if (!a) continue;
    out[a.name] = a.value;
  }
  return out;
}

function bboxWithAcc(el: Element, accDx: number, accDy: number): Bbox {
  const tag = tagOf(el);
  const t = parseTranslate(el.getAttribute("transform") ?? undefined);
  const nextDx = accDx + t.dx;
  const nextDy = accDy + t.dy;
  if (CONTAINER_TAGS.has(tag)) {
    const kids: Bbox[] = [];
    for (let i = 0; i < el.children.length; i++) {
      const c = el.children[i] as Element | undefined;
      if (!c) continue;
      kids.push(bboxWithAcc(c, nextDx, nextDy));
    }
    return unionBboxes(kids);
  }
  const attrs = attrsRecord(el);
  return offsetBbox(fastBbox(tag, attrs, textOf(el, tag)), nextDx, nextDy);
}

export function computeElementBboxInDoc(el: Element): Bbox {
  let accDx = 0;
  let accDy = 0;
  let cur = el.parentElement;
  const ancestors: Element[] = [];
  while (cur) {
    ancestors.push(cur);
    cur = cur.parentElement;
  }
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const a = ancestors[i] as Element;
    const t = parseTranslate(a.getAttribute("transform") ?? undefined);
    accDx += t.dx;
    accDy += t.dy;
  }
  return bboxWithAcc(el, accDx, accDy);
}

export function shiftElement(el: Element, dx: number, dy: number): void {
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return;
  const rdx = round2(dx);
  const rdy = round2(dy);
  const tag = tagOf(el);
  const existing = el.getAttribute("transform");
  if (!existing && LEAF_SHIFT_TAGS.has(tag)) {
    el.setAttribute("x", String(round2(num(el.getAttribute("x"), 0) + rdx)));
    el.setAttribute("y", String(round2(num(el.getAttribute("y"), 0) + rdy)));
    return;
  }
  if (!existing && CENTER_SHIFT_TAGS.has(tag)) {
    el.setAttribute("cx", String(round2(num(el.getAttribute("cx"), 0) + rdx)));
    el.setAttribute("cy", String(round2(num(el.getAttribute("cy"), 0) + rdy)));
    return;
  }
  if (!existing && tag === "line") {
    el.setAttribute("x1", String(round2(num(el.getAttribute("x1"), 0) + rdx)));
    el.setAttribute("y1", String(round2(num(el.getAttribute("y1"), 0) + rdy)));
    el.setAttribute("x2", String(round2(num(el.getAttribute("x2"), 0) + rdx)));
    el.setAttribute("y2", String(round2(num(el.getAttribute("y2"), 0) + rdy)));
    return;
  }
  const trimmed = (existing ?? "").trim();
  if (trimmed.startsWith("translate(") || /^translate\s*\(/.test(trimmed)) {
    const m = /^translate\s*\(\s*([^)]+)\)/.exec(trimmed);
    if (m) {
      const inner = (m[1] ?? "").split(/[\s,]+/).filter((p) => p.length > 0);
      const tx = Number.parseFloat(inner[0] ?? "");
      const tyRaw = inner.length > 1 ? Number.parseFloat(inner[1] ?? "") : 0;
      if (Number.isFinite(tx) && Number.isFinite(tyRaw)) {
        const ty = inner.length > 1 ? tyRaw : 0;
        const rest = trimmed.slice(m[0].length).trim();
        const next = `translate(${round2(tx + rdx)}, ${round2(ty + rdy)})`;
        el.setAttribute("transform", rest ? `${next} ${rest}` : next);
        return;
      }
    }
  }
  el.setAttribute("transform", trimmed ? `translate(${rdx}, ${rdy}) ${trimmed}` : `translate(${rdx}, ${rdy})`);
}

function getEl(doc: Document, id: string): Element | null {
  const d = doc as unknown as { getElementById(id: string): Element | null };
  return d.getElementById(id);
}

function isAncestor(anc: Element, desc: Element): boolean {
  let cur = desc.parentElement;
  while (cur) {
    if (cur === anc) return true;
    cur = cur.parentElement;
  }
  return false;
}

function validateTargets(doc: Document, ids: string[], opName: string): Element[] {
  if (ids.length === 0) throw new Error(`rekix_patch ${opName} failed: ids must not be empty.`);
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) throw new Error(`rekix_patch ${opName} failed: duplicate id '#${id}'.`);
    seen.add(id);
  }
  const els: Element[] = [];
  for (const id of ids) {
    if (PROTECTED_LAYOUT_IDS.has(id)) {
      throw new Error(`rekix_patch ${opName} failed: '#${id}' is protected.`);
    }
    const el = getEl(doc, id);
    if (!el) throw new Error(`rekix_patch ${opName} failed: target '#${id}' not found.`);
    els.push(el);
  }
  for (let i = 0; i < els.length; i++) {
    for (let j = 0; j < els.length; j++) {
      if (i === j) continue;
      const a = els[i] as Element;
      const b = els[j] as Element;
      if (isAncestor(a, b)) {
        throw new Error(`rekix_patch ${opName} failed: '#${a.getAttribute("id")}' is an ancestor of '#${b.getAttribute("id")}'.`);
      }
    }
  }
  return els;
}

export interface AlignOp {
  ids: string[];
  mode: "left" | "center" | "right" | "top" | "middle" | "bottom" | "center-canvas";
  relativeTo?: "canvas" | "selection";
  margin?: number;
}

export function applyAlignOp(doc: Document, canvasW: number, canvasH: number, op: AlignOp): void {
  const ids = op.ids ?? [];
  const mode = op.mode;
  const relativeTo = op.relativeTo ?? "selection";
  const margin = op.margin ?? 0;
  if (!Number.isFinite(margin) || margin < 0 || margin > 2048) {
    throw new Error("rekix_patch align failed: margin must be in [0, 2048].");
  }
  const els = validateTargets(doc, ids, "align");
  if (mode === "center-canvas") {
    const boxes = els.map((e) => computeElementBboxInDoc(e));
    const union = unionBboxes(boxes);
    const dx = canvasW / 2 - (union.x + union.w / 2);
    const dy = canvasH / 2 - (union.y + union.h / 2);
    for (const el of els) shiftElement(el, dx, dy);
    return;
  }
  let ref: Bbox;
  if (relativeTo === "canvas" || ids.length === 1) {
    ref = { x: margin, y: margin, w: Math.max(0, canvasW - margin * 2), h: Math.max(0, canvasH - margin * 2) };
  } else {
    ref = unionBboxes(els.map((e) => computeElementBboxInDoc(e)));
  }
  for (const el of els) {
    const b = computeElementBboxInDoc(el);
    let dx = 0;
    let dy = 0;
    if (mode === "left") dx = ref.x - b.x;
    else if (mode === "center") dx = ref.x + ref.w / 2 - (b.x + b.w / 2);
    else if (mode === "right") dx = ref.x + ref.w - (b.x + b.w);
    else if (mode === "top") dy = ref.y - b.y;
    else if (mode === "middle") dy = ref.y + ref.h / 2 - (b.y + b.h / 2);
    else if (mode === "bottom") dy = ref.y + ref.h - (b.y + b.h);
    shiftElement(el, dx, dy);
  }
}

export interface StackOp {
  ids: string[];
  direction?: "row" | "column";
  gap?: number;
  alignItems?: "start" | "center" | "end" | "none";
  x?: number;
  y?: number;
}

export function applyStackOp(doc: Document, op: StackOp): void {
  const ids = op.ids ?? [];
  const direction = op.direction ?? "column";
  const gap = op.gap ?? 16;
  const alignItems = op.alignItems ?? "none";
  if (!Number.isFinite(gap) || gap < -1000 || gap > 2048) {
    throw new Error("rekix_patch stack failed: gap must be in [-1000, 2048].");
  }
  const els = validateTargets(doc, ids, "stack");
  const sizes = els.map((e) => computeElementBboxInDoc(e));
  const first = sizes[0] as Bbox;
  const startX = op.x ?? first.x;
  const startY = op.y ?? first.y;
  if (op.x !== undefined && !Number.isFinite(op.x)) throw new Error("rekix_patch stack failed: x must be finite.");
  if (op.y !== undefined && !Number.isFinite(op.y)) throw new Error("rekix_patch stack failed: y must be finite.");
  if (direction === "column") {
    const maxW = Math.max(...sizes.map((b) => b.w));
    let cursorY = startY;
    for (let i = 0; i < els.length; i++) {
      const el = els[i] as Element;
      const s = sizes[i] as Bbox;
      const cur = computeElementBboxInDoc(el);
      let targetX = cur.x;
      if (alignItems === "start") targetX = startX;
      else if (alignItems === "center") targetX = startX + (maxW - s.w) / 2;
      else if (alignItems === "end") targetX = startX + (maxW - s.w);
      const targetY = cursorY;
      shiftElement(el, targetX - cur.x, targetY - cur.y);
      cursorY += s.h + gap;
    }
  } else {
    const maxH = Math.max(...sizes.map((b) => b.h));
    let cursorX = startX;
    for (let i = 0; i < els.length; i++) {
      const el = els[i] as Element;
      const s = sizes[i] as Bbox;
      const cur = computeElementBboxInDoc(el);
      let targetY = cur.y;
      if (alignItems === "start") targetY = startY;
      else if (alignItems === "center") targetY = startY + (maxH - s.h) / 2;
      else if (alignItems === "end") targetY = startY + (maxH - s.h);
      const targetX = cursorX;
      shiftElement(el, targetX - cur.x, targetY - cur.y);
      cursorX += s.w + gap;
    }
  }
}
