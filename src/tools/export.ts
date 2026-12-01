import { z } from "zod";
import { assertSafeSvgTree, loadXmlDoc, parseRekix, resolveSafePath, stripDebugOverlay } from "../rekix-file.js";


import { chromeMissingMessage, findChromeBinary } from "../chromium.js";
import {
  assertSafeFfmpegOutPath,
  exportAnimated,
  exportAnimatedMp4WithAudio,
  exportMp3,
  exportPng,
  exportPngAtTime,
  exportStaticRaster,
  exportStaticRasterAtTime,
  exportSvgClean,
  exportWav,
} from "../export.js";



import { hasAudibleAudio, parseAudioTimeline } from "../audio.js";
import { assertCanvasBounds, errText, okText, type ToolResult } from "./shared.js";
import { type ExportSchema } from "./schemas.js";

function ffmpegExists(): boolean {
  const w = (Bun as unknown as { which?: (bin: string) => string | null }).which;
  if (typeof w === "function") {
    try {
      return !!w("ffmpeg");
    } catch {
      return false;
    }
  }
  return true;
}


export async function handleExport(input: z.input<typeof ExportSchema>): Promise<ToolResult> {
  const scale = input.scale ?? 1;
  const quality = input.quality ?? 90;
  const animated = input.animated ?? false;
  const timeMs = input.timeMs ?? 0;
  let safePath: string;
  let safeOut: string;
  try {
    safePath = resolveSafePath(input.path);
    safeOut = resolveSafePath(input.outPath);
    assertSafeFfmpegOutPath(input.outPath, safeOut);
  } catch (e) {
    return errText(`rekix_export failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  let raw: string;
  try {
    raw = await Bun.file(safePath).text();
  } catch {
    return errText(`rekix_export failed: file not found: ${safePath}.`);
  }
  try {
    const parsed = parseRekix(raw);
    assertCanvasBounds(parsed.width, parsed.height, parsed.meta.fps, parsed.meta.durationMs);
    const clean = stripDebugOverlay(raw);
    assertSafeSvgTree(loadXmlDoc(clean));
    const w = Math.round(parsed.width * scale);
    const h = Math.round(parsed.height * scale);

    if (input.format === "svg") {
      if (timeMs !== 0) {
        return errText("rekix_export failed: timeMs is only supported for raster/video exports.");
      }
      await exportSvgClean(safePath, safeOut);
      return okText({ ok: true, format: "svg", outPath: safeOut, width: parsed.width, height: parsed.height });
    }
    const needsChromiumFrame = timeMs > 0 || (parsed.animations.length > 0 && !!findChromeBinary());
    if (input.format === "png") {
      if (timeMs > 0 && !findChromeBinary()) {
        return errText(`rekix_export failed at timeMs=${timeMs}: ${chromeMissingMessage()}`);
      }
      if (needsChromiumFrame && findChromeBinary()) {
        await exportPngAtTime(clean, parsed.width, parsed.height, safeOut, scale, timeMs);
      } else {
        await exportPng(safePath, safeOut, scale);
      }
      return okText({ ok: true, format: "png", outPath: safeOut, width: w, height: h, timeMs });
    }
    if (input.format === "jpg" || input.format === "jpeg") {
      if (!ffmpegExists()) {
        return errText("rekix_export failed: ffmpeg not found in PATH. Install ffmpeg for jpg/jpeg encoding.");
      }
      if (timeMs > 0 && !findChromeBinary()) {
        return errText(`rekix_export failed at timeMs=${timeMs}: ${chromeMissingMessage()}`);
      }
      if (needsChromiumFrame && findChromeBinary()) {
        await exportStaticRasterAtTime(clean, parsed.width, parsed.height, safeOut, "jpg", quality, scale, timeMs);
      } else {
        await exportStaticRaster(safePath, safeOut, "jpg", quality, scale);
      }
      return okText({ ok: true, format: input.format, outPath: safeOut, width: w, height: h, quality, timeMs });
    }
    if (input.format === "webp" && !animated) {
      if (!ffmpegExists()) {
        return errText("rekix_export failed: ffmpeg not found in PATH. Install ffmpeg for webp encoding.");
      }
      if (timeMs > 0 && !findChromeBinary()) {
        return errText(`rekix_export failed at timeMs=${timeMs}: ${chromeMissingMessage()}`);
      }
      if (needsChromiumFrame && findChromeBinary()) {
        await exportStaticRasterAtTime(clean, parsed.width, parsed.height, safeOut, "webp", quality, scale, timeMs);
      } else {
        await exportStaticRaster(safePath, safeOut, "webp", quality, scale);
      }
      return okText({ ok: true, format: "webp", animated: false, outPath: safeOut, width: w, height: h, timeMs });
    }
    const fps = input.fps ?? parsed.meta.fps ?? 30;
    const durationMs = parsed.meta.durationMs ?? 2000;
    if (input.format === "wav") {
      try {
        await exportWav(clean, durationMs, safeOut);
      } catch (e) {
        return errText(`rekix_export failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      return okText({ ok: true, format: "wav", outPath: safeOut, durationMs });
    }
    if (input.format === "mp3") {
      if (!ffmpegExists()) {
        return errText("rekix_export failed: ffmpeg not found in PATH. Install ffmpeg for mp3 encoding.");
      }
      try {
        await exportMp3(clean, durationMs, safeOut, quality);
      } catch (e) {
        return errText(`rekix_export failed: ${e instanceof Error ? e.message : String(e)}`);
      }
      return okText({ ok: true, format: "mp3", outPath: safeOut, durationMs, quality });
    }
    // Animated video paths need chromium + ffmpeg
    if (!findChromeBinary()) {
      return errText(`rekix_export failed: ${chromeMissingMessage()}`);
    }
    if (!ffmpegExists()) {
      return errText("rekix_export failed: ffmpeg not found in PATH. Install ffmpeg for video encoding.");
    }
    if (input.format === "mp4") {
      const includeAudio = input.includeAudio ?? true;
      let withAudio = false;
      if (includeAudio) {
        try {
          const audioDoc = loadXmlDoc(clean);
          const timeline = parseAudioTimeline(audioDoc);
          withAudio = !!timeline && hasAudibleAudio(timeline);
        } catch {
          withAudio = false;
        }
      }
      if (withAudio) {
        await exportAnimatedMp4WithAudio(clean, parsed.width, parsed.height, safeOut, fps, durationMs, scale, quality);
        return okText({ ok: true, format: "mp4", outPath: safeOut, width: w, height: h, fps, durationMs, hasAudio: true });
      }
      await exportAnimated(clean, parsed.width, parsed.height, safeOut, "mp4", fps, durationMs, scale, quality);
      return okText({ ok: true, format: "mp4", outPath: safeOut, width: w, height: h, fps, durationMs });
    }
    // animated webp
    await exportAnimated(clean, parsed.width, parsed.height, safeOut, "webp", fps, durationMs, scale, quality);
    return okText({ ok: true, format: "webp", animated: true, outPath: safeOut, width: w, height: h, fps, durationMs });
  } catch (e) {
    return errText(`rekix_export failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
