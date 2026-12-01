import { z } from "zod";
import {
  assertNoScript,
  assertSafeSvgTree,
  assertWellFormedXml,
  atomicWriteFile,
  ensureRekixSkeleton,
  getElById,
  isForbiddenTag,
  loadXmlDoc,
  localAttrName,
  parseDims,
  parseMeta,
  resolveSafePath,
  serializeDoc,
} from "../rekix-file.js";




import { setCurrentSvg } from "../preview.js";
import { applyAlignOp, applyStackOp } from "../layout.js";


import {
  ID_RE,
  PROTECTED_IDS,
  SAFE_BG_ATTRS,
  SVG_NS,
  UPDATE_PROTECTED_IDS,
  errText,
  okText,
  previewField,
  sanitizeAttrs,
  sanitizeDefsSvg,
  sanitizeTag,
  type ToolResult,
} from "./shared.js";
import { type PatchSchema } from "./schemas.js";

export async function handlePatch(input: z.input<typeof PatchSchema>): Promise<ToolResult> {
  let safePath: string;
  try {
    safePath = resolveSafePath(input.path);
  } catch (e) {
    return errText(`rekix_patch failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  let raw: string;
  try {
    raw = await Bun.file(safePath).text();
  } catch {
    return errText(`rekix_patch failed: file not found: ${safePath}. Create it first with rekix_create.`);
  }
  try {
    assertNoScript(raw);
    const doc = loadXmlDoc(raw);
    ensureRekixSkeleton(doc);

    for (const op of input.ops) {
      if (op.op === "add") {
        const localTag = op.tag.includes(":") ? (op.tag.split(":").pop() ?? op.tag).toLowerCase() : op.tag.toLowerCase();
        if (localTag === "style") {
          throw new Error('rekix_patch add failed: <style> elements are managed by rekix_animate.');
        }
        sanitizeTag(op.tag);
        if (!ID_RE.test(op.id)) {
          throw new Error(
            `rekix_patch add failed: invalid id '#${op.id}'. Use /^[a-zA-Z_][a-zA-Z0-9_-]*$/.`,
          );
        }
        if (isForbiddenTag(op.id)) {
          throw new Error(`rekix_patch add failed: id '#${op.id}' is forbidden.`);
        }
        if (PROTECTED_IDS.has(op.id)) {
          throw new Error(`rekix_patch add failed: '#${op.id}' is protected and cannot be added.`);
        }
        const attrs = sanitizeAttrs(op.attrs);
        if (op.textContent) assertNoScript(op.textContent);
        if (getElById(doc, op.id)) throw new Error(`rekix_patch add failed: id '#${op.id}' already exists.`);
        const parent = getElById(doc, op.parentId ?? "rekix-root");
        if (!parent) throw new Error(`rekix_patch add failed: parent '#${op.parentId ?? "rekix-root"}' not found.`);
        const el = doc.createElementNS(SVG_NS, op.tag);
        el.setAttribute("id", op.id);
        for (const [k, v] of Object.entries(attrs)) {
          if (v === null) {
            throw new Error(`rekix_patch add failed: attribute '${k}' cannot be null on add.`);
          }
          if (localAttrName(k).startsWith("on")) {
            throw new Error(`rekix_patch add failed: event-handler attribute '${k}' is not allowed.`);
          }
          el.setAttribute(k, v);
        }
        if (op.textContent !== undefined) el.textContent = op.textContent;
        if (op.position !== undefined) {
          const idx = op.position;
          const kids = parent.children;
          if (idx >= kids.length) parent.appendChild(el);
          else {
            const ref = kids[idx];
            if (ref) parent.insertBefore(el, ref);
            else parent.appendChild(el);
          }
        } else {
          parent.appendChild(el);
        }
      } else if (op.op === "update") {
        if (UPDATE_PROTECTED_IDS.has(op.id)) {
          throw new Error(`rekix_patch update failed: '#${op.id}' is protected and cannot be updated.`);
        }
        const el = getElById(doc, op.id);
        if (!el) throw new Error(`rekix_patch update failed: target '#${op.id}' not found.`);
        if (op.id === "rekix-bg") {
          if (op.textContent !== undefined) {
            throw new Error("rekix_patch update failed: '#rekix-bg' cannot have textContent.");
          }
          const attrs = sanitizeAttrs(op.attrs);
          for (const [k] of Object.entries(attrs)) {
            if (localAttrName(k) === "id" || k.toLowerCase() === "id") {
              throw new Error("rekix_patch update failed: '#rekix-bg' id cannot be changed.");
            }
            if (!SAFE_BG_ATTRS.has(localAttrName(k))) {
              throw new Error(`rekix_patch update failed: attribute '${k}' is not allowed on '#rekix-bg'. Allowed: fill, opacity, fill-opacity.`);
            }
          }
          for (const [k, v] of Object.entries(attrs)) {
            if (v === null) el.removeAttribute(k);
            else el.setAttribute(k, v);
          }
          if (Object.prototype.hasOwnProperty.call(attrs, "fill")) {
            const fillVal = attrs["fill"];
            if (typeof fillVal === "string") {
              const metaEl = getElById(doc, "rekix-meta");
              if (metaEl?.textContent) {
                try {
                  const meta = parseMeta(doc);
                  metaEl.textContent = JSON.stringify({ ...meta, background: fillVal });
                } catch {
                  // keep existing metadata on parse issues
                }
              }
            }
          }
        } else {
          const attrs = sanitizeAttrs(op.attrs);
          for (const [k] of Object.entries(attrs)) {
            if (localAttrName(k) === "id") {
              throw new Error("rekix_patch update failed: id attribute cannot be changed or removed.");
            }
          }
          for (const [k, v] of Object.entries(attrs)) {
            if (v === null) el.removeAttribute(k);
            else el.setAttribute(k, v);
          }
          if (op.textContent !== undefined) {
            assertNoScript(op.textContent);
            el.textContent = op.textContent;
          }
        }
      } else if (op.op === "remove") {
        if (PROTECTED_IDS.has(op.id)) {
          throw new Error(`rekix_patch remove failed: '#${op.id}' is a protected skeleton element.`);
        }
        const el = getElById(doc, op.id);
        if (!el) throw new Error(`rekix_patch remove failed: target '#${op.id}' not found.`);
        el.remove();
      } else if (op.op === "reorder") {
        const el = getElById(doc, op.id);
        if (!el) throw new Error(`rekix_patch reorder failed: target '#${op.id}' not found.`);
        if (PROTECTED_IDS.has(op.id)) {
          throw new Error(`rekix_patch reorder failed: '#${op.id}' is protected and cannot be moved.`);
        }
        const newParentId = op.parentId ?? (el.parentElement?.getAttribute("id") ?? "rekix-root");
        const newParent = getElById(doc, newParentId);
        if (!newParent) throw new Error(`rekix_patch reorder failed: parent '#${newParentId}' not found.`);
        // Guard: never move an element into itself or one of its descendants.
        let cursor: Element | null = newParent;
        while (cursor) {
          if (cursor === el) {
            throw new Error(`rekix_patch reorder failed: cannot move '#${op.id}' into itself or its own descendant.`);
          }
          cursor = cursor.parentElement;
        }
        el.remove();
        if (op.beforeId) {
          const ref = getElById(doc, op.beforeId);
          if (!ref || ref.parentElement !== newParent) {
            throw new Error(`rekix_patch reorder failed: beforeId '#${op.beforeId}' not found in parent '#${newParentId}'.`);
          }
          newParent.insertBefore(el, ref);
        } else if (op.newIndex !== undefined) {
          const kids = newParent.children;
          if (op.newIndex >= kids.length) newParent.appendChild(el);
          else {
            const ref = kids[op.newIndex];
            if (ref) newParent.insertBefore(el, ref);
            else newParent.appendChild(el);
          }
        } else {
          newParent.appendChild(el);
        }
      } else if (op.op === "setDefs") {
        sanitizeDefsSvg(op.defsSvg);
        const defs = getElById(doc, "rekix-defs");
        if (!defs) throw new Error("rekix_patch setDefs failed: #rekix-defs not found.");
        defs.innerHTML = op.defsSvg;
      } else if (op.op === "align") {
        const dims = parseDims(doc);
        applyAlignOp(doc, dims.width, dims.height, {
          ids: op.ids,
          mode: op.mode,
          relativeTo: op.relativeTo,
          margin: op.margin,
        });
      } else if (op.op === "stack") {
        applyStackOp(doc, {
          ids: op.ids,
          direction: op.direction,
          gap: op.gap,
          alignItems: op.alignItems,
          x: op.x,
          y: op.y,
        });
      }
    }

    ensureRekixSkeleton(doc);
    const out = serializeDoc(doc);
    assertNoScript(out);
    assertWellFormedXml(out);
    assertSafeSvgTree(loadXmlDoc(out));
    await atomicWriteFile(safePath, out);
    setCurrentSvg(safePath, out);
    return okText({ ok: true, path: safePath, applied: input.ops.length, ...previewField() });
  } catch (e) {
    return errText(`rekix_patch failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

