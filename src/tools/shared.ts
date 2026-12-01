import { getPreviewUrl } from "../preview.js";
import { assertSafeAttributesRecord, assertSafeDefsSvg, isForbiddenTag } from "../rekix-file.js";

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  content: McpContent[];
  isError?: boolean;
  [key: string]: unknown;
}

export function okText(obj: unknown): ToolResult {
  return { content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] };
}

export function errText(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

export function previewField(): { previewUrl?: string } {
  const url = getPreviewUrl();
  return url ? { previewUrl: url } : {};
}

export function assertCanvasBounds(width: number, height: number, fps: number, durationMs: number): void {
  if (!Number.isFinite(width) || width < 1 || width > 8192) {
    throw new Error(`Canvas width ${width} out of range [1, 8192].`);
  }
  if (!Number.isFinite(height) || height < 1 || height > 8192) {
    throw new Error(`Canvas height ${height} out of range [1, 8192].`);
  }
  if (!Number.isFinite(fps) || fps <= 0 || fps > 120) {
    throw new Error(`Canvas fps ${fps} out of range (0, 120].`);
  }
  if (!Number.isFinite(durationMs) || durationMs < 1 || durationMs > 600000) {
    throw new Error(`Canvas durationMs ${durationMs} out of range [1, 600000].`);
  }
}

export const PROTECTED_IDS = new Set(["rekix-meta", "rekix-defs", "rekix-anim", "rekix-bg", "rekix-root", "rekix-debug-overlay", "rekix-audio"]);
export const UPDATE_PROTECTED_IDS = new Set(["rekix-meta", "rekix-defs", "rekix-anim", "rekix-root", "rekix-debug-overlay", "rekix-audio"]);
export const SAFE_BG_ATTRS = new Set(["fill", "opacity", "fill-opacity"]);
export const SVG_NS = "http://www.w3.org/2000/svg";

export const ID_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;

export const MAX_AUDIO_MS = 600000;

export function sanitizeTag(tag: string): void {
  const local = tag.includes(":") ? (tag.split(":").pop() ?? tag).toLowerCase() : tag.toLowerCase();
  if (isForbiddenTag(tag) || local === "script") {
    throw new Error(`Rejected: <${tag}> elements are not allowed.`);
  }
  if (!/^[A-Za-z][\w-]*$/.test(tag)) throw new Error(`Invalid tag name: ${tag}.`);
  if (/^script$/i.test(tag)) throw new Error("Rejected: <script> elements are not allowed.");
}

export function sanitizeAttrs(attrs: Record<string, string | number | null> | undefined): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  if (!attrs) return out;
  const record: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null) {
      record[k] = null;
      continue;
    }
    record[k] = String(v);
  }
  assertSafeAttributesRecord(record);
  for (const [k, v] of Object.entries(record)) {
    out[k] = v;
  }
  if (Object.keys(out).some((k) => isForbiddenTag(k))) {
    throw new Error("Rejected: forbidden tag name in attributes.");
  }
  return out;
}

export function sanitizeDefsSvg(defsSvg: string): void {
  assertSafeDefsSvg(defsSvg);
}
