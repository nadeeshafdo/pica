import { z } from "zod";
import {
  assertSafeSvgTree,
  loadXmlDoc,
  parseRekix,
  resolveSafePath,
  stripDebugOverlay,
  type Bbox,
} from "../rekix-file.js";

import { renderPngBuffer } from "../render.js";
import {
  chromeMissingMessage,
  findChromeBinary,
  screenshotAtTime,
  screenshotInspectSinglePass,
} from "../chromium.js";

import { getPreviewUrl, setCurrentSvg } from "../preview.js";

import { lintCanvas } from "../lint.js";

import { errText, assertCanvasBounds, type ToolResult } from "./shared.js";
import { type InspectSchema } from "./schemas.js";

function buildDebugOverlay(width: number, height: number, nodes: Array<{ id: string; bbox: Bbox }>, showGrid: boolean, showIds: boolean): string {
  if (!showGrid && !showIds) return "";
  let inner = "";
  if (showGrid) {
    for (let x = 100; x < width; x += 100) {
      inner += `<line x1="${x}" y1="0" x2="${x}" y2="${height}" stroke="#d4d4d8" stroke-width="1" opacity="0.7"/>`;
    }
    for (let y = 100; y < height; y += 100) {
      inner += `<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="#d4d4d8" stroke-width="1" opacity="0.7"/>`;
    }
    inner += `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" fill="none" stroke="#a1a1aa" stroke-width="1"/>`;
  }
  if (showIds) {
    for (const n of nodes) {
      if (!n.id || n.bbox.w <= 0 || n.bbox.h <= 0) continue;
      // biome-ignore: overlay only
      inner += `<rect x="${n.bbox.x}" y="${n.bbox.y}" width="${n.bbox.w}" height="${n.bbox.h}" fill="none" stroke="#2563eb" stroke-width="1.5"/>`;
      const lx = n.bbox.x + 2;
      const ly = Math.max(10, n.bbox.y - 4);
      inner += `<text x="${lx}" y="${ly}" font-size="11" font-family="monospace" fill="#1d4ed8">#${n.id}</text>`;
    }
  }
  return `<g id="rekix-debug-overlay" pointer-events="none">${inner}</g>`;
}


export async function handleInspect(input: z.input<typeof InspectSchema>): Promise<ToolResult> {
  const showGrid = input.showGrid ?? false;
  const showIds = input.showIds ?? false;
  const requestedScale = input.scale ?? 1;
  const maxWidth = input.maxWidth ?? 1024;
  const timeMs = input.timeMs ?? 0;
  let safePath: string;
  try {
    safePath = resolveSafePath(input.path);
  } catch (e) {
    return errText(`rekix_inspect failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  let raw: string;
  try {
    raw = await Bun.file(safePath).text();
  } catch {
    return errText(`rekix_inspect failed: file not found: ${safePath}.`);
  }
  try {
    const parsed = parseRekix(stripDebugOverlay(raw));
    assertCanvasBounds(parsed.width, parsed.height, parsed.meta.fps, parsed.meta.durationMs);
    const clean = stripDebugOverlay(raw);
    assertSafeSvgTree(loadXmlDoc(clean));
    setCurrentSvg(safePath, clean);
    const animated = parsed.animations.length > 0;
    // Cap preview width so 4K canvases never flood agent context.
    const effScale = Math.max(
      0.05,
      Math.min(requestedScale, maxWidth / Math.max(1, parsed.width)),
    );
    let png: Buffer;
    let renderer = "resvg";
    let note = "";
    if (timeMs === 0 && !animated) {
      let svgForRender = clean;
      if (showGrid || showIds) {
        const overlay = buildDebugOverlay(parsed.width, parsed.height, parsed.nodesFlat, showGrid, showIds);
        svgForRender = clean.replace(/<\/svg\s*>\s*$/i, `${overlay}</svg>`);
      }
      png = renderPngBuffer(svgForRender, effScale);
    } else if (findChromeBinary()) {
      if (showGrid || showIds) {
        png = await screenshotInspectSinglePass(clean, parsed.width, parsed.height, timeMs, effScale, showGrid, showIds);
      } else {
        png = await screenshotAtTime(clean, parsed.width, parsed.height, timeMs, effScale);
      }
      renderer = "chromium-cdp";
    } else if (timeMs === 0) {
      // No Chromium: fall back to a static resvg render; CSS keyframes
      // (e.g. opacity:0 initial states) are not evaluated.
      let svgForRender = clean;
      if (showGrid || showIds) {
        const overlay = buildDebugOverlay(parsed.width, parsed.height, parsed.nodesFlat, showGrid, showIds);
        svgForRender = clean.replace(/<\/svg\s*>\s*$/i, `${overlay}</svg>`);
      }
      png = renderPngBuffer(svgForRender, effScale);
      note = " (static fallback: CSS animations not evaluated, Chromium missing)";
    } else {
      return errText(`rekix_inspect failed at timeMs=${timeMs}: ${chromeMissingMessage()}`);
    }
    let summary =
      `Preview ${parsed.width}x${parsed.height} (scale ${effScale}) at t=${timeMs}ms via ${renderer}${note}. ` +
      `${parsed.nodesFlat.length} nodes, ${parsed.animations.length} keyframes. ` +
      `${showGrid ? "grid on. " : ""}${showIds ? "ids on." : ""}`.trim();
    try {
      const lintDoc = loadXmlDoc(clean);
      const warnings = lintCanvas(lintDoc, parsed);
      if (warnings.length > 0) summary += `\nWarnings: ${warnings.join("; ")}`;
    } catch {
      // lint advisory only
    }
    const previewUrl = getPreviewUrl();
    if (previewUrl) summary += `\nLive preview: ${previewUrl}`;
    return {
      content: [
        { type: "image", data: png.toString("base64"), mimeType: "image/png" },
        { type: "text", text: summary },
      ],
    };
  } catch (e) {
    return errText(`rekix_inspect failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

