import { z } from "zod";
import {
  assertNoScript,
  assertSafeAttrValue,
  assertSafeSvgTree,
  assertWellFormedXml,
  atomicWriteFile,
  buildRekixSvg,
  ensureRekixSkeleton,
  getElById,
  loadXmlDoc,
  parseDims,
  parseMeta,
  parseRekix,
  resolveSafePath,
  serializeDoc,
  stripDebugOverlay,
} from "../rekix-file.js";
import { ASPECT_PRESETS, PALETTES } from "../presets.js";

import { chromeMissingMessage, findChromeBinary, getExactBboxes } from "../chromium.js";

import { setCurrentSvg } from "../preview.js";

import { lintCanvas } from "../lint.js";
import { parseAudioTimeline, summarizeAudioTimeline } from "../audio.js";
import { errText, okText, previewField, type ToolResult } from "./shared.js";
import { type ConfigureSchema, type CreateSchema, type ReadSchema } from "./schemas.js";
import { recalcDurationMs } from "./animate.js";

export async function handleCreate(input: z.input<typeof CreateSchema>): Promise<ToolResult> {
  try {
    const safePath = resolveSafePath(input.path);
    const aspectDims = input.aspect ? (ASPECT_PRESETS[input.aspect] ?? undefined) : undefined;
    const paletteSpec = input.palette ? (PALETTES[input.palette] ?? undefined) : undefined;
    const width = input.width ?? aspectDims?.width ?? 800;
    const height = input.height ?? aspectDims?.height ?? 600;
    let background: string;
    if (input.background !== undefined) {
      background = input.background.trim();
      if (background.length === 0) throw new Error("rekix_create failed: background must not be empty.");
    } else {
      background = paletteSpec?.bg ?? "#ffffff";
    }
    assertSafeAttrValue("fill", background);
    const fps = input.fps ?? 30;
    const durationMs = input.durationMs ?? 2000;
    const svg = buildRekixSvg({
      width,
      height,
      background,
      fps,
      durationMs,
      defsSvg: paletteSpec?.defsSvg ?? "",
    });
    assertNoScript(svg);
    await atomicWriteFile(safePath, svg);
    setCurrentSvg(safePath, svg);
    return okText({
      ok: true,
      path: safePath,
      width,
      height,
      background,
      fps,
      durationMs,
      ...(input.palette && paletteSpec
        ? {
            palette: {
              name: input.palette,
              bg: paletteSpec.bg,
              surface: paletteSpec.surface,
              text: paletteSpec.text,
              muted: paletteSpec.muted,
              accent: paletteSpec.accent,
              accentAlt: paletteSpec.accentAlt,
              gradients: paletteSpec.gradients,
            },
          }
        : {}),
      ...previewField(),
    });
  } catch (e) {
    return errText(`rekix_create failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}


export async function handleRead(input: z.input<typeof ReadSchema>): Promise<ToolResult> {
  let safePath: string;
  try {
    safePath = resolveSafePath(input.path);
  } catch (e) {
    return errText(`rekix_read failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    const includeRaw = input.includeRaw ?? false;
    const bboxMode = input.bboxMode ?? "fast";
    const tree = input.tree ?? false;
    let raw: string;
    try {
      raw = await Bun.file(safePath).text();
    } catch {
      return errText(`rekix_read failed: file not found: ${safePath}. Create it first with rekix_create.`);
    }
    const parsed = parseRekix(raw);
    setCurrentSvg(safePath, stripDebugOverlay(raw));
    let nodes = parsed.nodesFlat;
    if (bboxMode === "exact") {
      if (!findChromeBinary()) {
        return errText(`rekix_read exact bbox failed: ${chromeMissingMessage()}`);
      }
      try {
        const exact = await getExactBboxes(raw, parsed.width, parsed.height);
        const byId = new Map(exact.map((e) => [e.id, e.bbox]));
        nodes = parsed.nodesFlat.map((n) => {
          const b = n.id ? byId.get(n.id) : undefined;
          return b ? { ...n, bbox: { x: b.x, y: b.y, w: b.w, h: b.h } } : n;
        });
      } catch (e) {
        return errText(`rekix_read exact bbox failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const out: Record<string, unknown> = {
      path: safePath,
      width: parsed.width,
      height: parsed.height,
      meta: parsed.meta,
      animations: parsed.animations,
      nodes,
      count: nodes.length,
      bboxMode,
      ...previewField(),
    };
    if (tree) out["tree"] = parsed.nodesTree;
    if (includeRaw) out["raw"] = raw;
    try {
      const lintDoc = loadXmlDoc(stripDebugOverlay(raw));
      const warnings = lintCanvas(lintDoc, parsed, nodes);
      if (warnings.length > 0) out["warnings"] = warnings;
    } catch {
      // lint is advisory only, never fail read
    }
    try {
      const audioDoc = loadXmlDoc(stripDebugOverlay(raw));
      const timeline = parseAudioTimeline(audioDoc);
      if (timeline && timeline.tracks.length > 0) {
        const summary = summarizeAudioTimeline(timeline);
        if (summary.eventCount > 0) {
          out["audio"] = {
            trackCount: summary.trackCount,
            eventCount: summary.eventCount,
            durationMs: summary.durationMs,
          };
        }
      }
    } catch {
      // audio summary advisory only
    }
    return okText(out);
  } catch (e) {
    return errText(`rekix_read failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}


export async function handleConfigure(input: z.input<typeof ConfigureSchema>): Promise<ToolResult> {
  let safePath: string;
  try {
    safePath = resolveSafePath(input.path);
  } catch (e) {
    return errText(`rekix_configure failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  let raw: string;
  try {
    raw = await Bun.file(safePath).text();
  } catch {
    return errText(`rekix_configure failed: file not found: ${safePath}. Create it first with rekix_create.`);
  }
  try {
    assertNoScript(raw);
    const doc = loadXmlDoc(raw);
    ensureRekixSkeleton(doc);
    const svg = doc.documentElement;
    if (!svg) throw new Error("rekix_configure failed: missing <svg> root.");
    const current = parseDims(doc);
    const meta = parseMeta(doc);
    const styleEl = getElById(doc, "rekix-anim");
    const css = (styleEl?.textContent ?? "").trim();
    const nextW = input.width ?? current.width;
    const nextH = input.height ?? current.height;
    if (input.width !== undefined) svg.setAttribute("width", String(nextW));
    if (input.height !== undefined) svg.setAttribute("height", String(nextH));
    if (input.width !== undefined || input.height !== undefined) {
      svg.setAttribute("viewBox", `0 0 ${nextW} ${nextH}`);
    }
    if (input.background !== undefined) {
      const trimmedBg = input.background.trim();
      if (trimmedBg.length === 0) throw new Error("rekix_configure failed: background must not be empty.");
      assertSafeAttrValue("fill", trimmedBg);
      const bg = getElById(doc, "rekix-bg");
      if (!bg) throw new Error("rekix_configure failed: #rekix-bg not found.");
      bg.setAttribute("fill", trimmedBg);
    }
    const metaEl = getElById(doc, "rekix-meta");
    if (!metaEl) throw new Error("rekix_configure failed: #rekix-meta not found.");
    const nextFps = input.fps ?? meta.fps;
    const nextBg = input.background !== undefined ? input.background.trim() : meta.background;
    const nextBase = input.durationMs ?? meta.baseDurationMs ?? meta.durationMs;
    const recalc = recalcDurationMs(css, nextBase);
    metaEl.textContent = JSON.stringify({
      ...meta,
      fps: nextFps,
      background: nextBg,
      baseDurationMs: nextBase,
      durationMs: recalc,
    });
    const out = serializeDoc(doc);
    assertNoScript(out);
    assertWellFormedXml(out);
    assertSafeSvgTree(loadXmlDoc(out));
    await atomicWriteFile(safePath, out);
    setCurrentSvg(safePath, out);
    const parsed = parseRekix(out);
    return okText({
      ok: true,
      path: safePath,
      width: parsed.width,
      height: parsed.height,
      background: parsed.meta.background,
      fps: parsed.meta.fps,
      durationMs: parsed.meta.durationMs,
      baseDurationMs: parsed.meta.baseDurationMs,
      ...previewField(),
    });
  } catch (e) {
    return errText(`rekix_configure failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

