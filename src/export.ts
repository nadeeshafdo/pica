import { dirname, isAbsolute, resolve } from "node:path";
import { lstatSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { atomicWriteFile, loadXmlDoc, resolveSafePath, stripDebugOverlay } from "./rekix-file.js";
import { renderPngBuffer } from "./render.js";
import { captureFrames, screenshotAtTime } from "./chromium.js";
import { encodeWavPcm16, hasAudibleAudio, parseAudioTimeline, renderAudioTimeline } from "./audio.js";

async function readSvgClean(path: string): Promise<string> {
  const raw = await Bun.file(path).text();
  return stripDebugOverlay(raw);
}

async function ensureParentDir(outPath: string): Promise<void> {
  const dir = dirname(outPath);
  if (dir && dir !== "." && dir !== "") {
    await mkdir(dir, { recursive: true });
  }
}

function ffmpegQualityForJpg(quality: number): string {
  const q = Math.min(100, Math.max(0, quality));
  // map 100 -> 2 (best), 0 -> 31 (worst)
  return String(Math.round(31 - (q / 100) * 29));
}

function crfForQuality(quality: number): string {
  const q = Math.min(100, Math.max(0, quality));
  // map 100 -> 18 (high quality), 0 -> 51 (lowest)
  return String(Math.round(51 - (q / 100) * 33));
}

async function drainStderr(proc: ReturnType<typeof Bun.spawn>): Promise<string> {
  try {
    const s = proc.stderr;
    if (!s || typeof s === "number") return "";
    return await new Response(s as ReadableStream).text();
  } catch {
    return "";
  }
}

export function assertSafeFfmpegOutPath(rawOutPath: string, resolvedOutPath: string): void {
  const trimmed = rawOutPath.trim();
  if (trimmed.startsWith("-")) {
    throw new Error("Rejected: outPath must not look like an ffmpeg flag.");
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]+:/.test(trimmed)) {
    throw new Error("Rejected: outPath must not contain a URL protocol.");
  }
  if (trimmed.includes("://") || resolvedOutPath.includes("://")) {
    throw new Error("Rejected: outPath must not contain a URL protocol.");
  }
  if (!isAbsolute(resolvedOutPath)) {
    throw new Error("Rejected: outPath must resolve to an absolute path.");
  }
  if (resolvedOutPath.trim().startsWith("-")) {
    throw new Error("Rejected: outPath must not look like an ffmpeg flag.");
  }
}

async function runFfmpegWithPngInput(args: string[], png: Buffer, outPath: string): Promise<void> {
  await ensureParentDir(outPath);
  const proc = Bun.spawn(["ffmpeg", "-loglevel", "error", ...args], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  // Drain stderr concurrently so a full pipe never blocks ffmpeg.
  const stderrPromise = drainStderr(proc);
  try {
    const writer = proc.stdin;
    if (!writer || typeof writer === "number") {
      throw new Error("Failed to open ffmpeg stdin pipe.");
    }
    const sink = writer as unknown as {
      write(c: Uint8Array): void | Promise<void>;
      flush(): void | Promise<void>;
      end(): void;
    };
    await sink.write(png);
    await sink.flush();
    sink.end();
    const exit = await proc.exited;
    const errText = await stderrPromise;
    if (exit !== 0) {
      console.error(`[rekix] ffmpeg pipe failed: ${errText.slice(0, 500)}`);
      throw new Error("ffmpeg encode failed.");
    }
  } finally {
    try {
      proc.kill();
    } catch {
      // already exited
    }
  }
}

export async function exportSvgClean(srcPath: string, outPath: string): Promise<void> {
  const safeSrc = resolveSafePath(srcPath);
  const safeOut = resolveSafePath(outPath);
  assertSafeFfmpegOutPath(outPath, safeOut);
  const clean = await readSvgClean(safeSrc);
  await atomicWriteFile(safeOut, clean);
}

export async function exportPng(srcPath: string, outPath: string, scale = 1): Promise<void> {
  const safeSrc = resolveSafePath(srcPath);
  const safeOut = resolveSafePath(outPath);
  assertSafeFfmpegOutPath(outPath, safeOut);
  const clean = await readSvgClean(safeSrc);
  const png = renderPngBuffer(clean, scale);
  await atomicWriteFile(safeOut, png);
}

export async function exportPngAtTime(
  svgText: string,
  width: number,
  height: number,
  outPath: string,
  scale = 1,
  timeMs = 0,
): Promise<void> {
  const safeOut = resolveSafePath(outPath);
  assertSafeFfmpegOutPath(outPath, safeOut);
  const png = await screenshotAtTime(svgText, width, height, Math.max(0, timeMs), scale);
  await atomicWriteFile(safeOut, png);
}

export async function exportStaticRaster(
  srcPath: string,
  outPath: string,
  format: "jpg" | "jpeg" | "webp",
  quality = 90,
  scale = 1,
): Promise<void> {
  const safeSrc = resolveSafePath(srcPath);
  const safeOut = resolveSafePath(outPath);
  assertSafeFfmpegOutPath(outPath, safeOut);
  const clean = await readSvgClean(safeSrc);
  const png = renderPngBuffer(clean, scale);
  const absOut = resolve(safeOut);
  if (format === "jpg" || format === "jpeg") {
    await runFfmpegWithPngInput(
      ["-y", "-f", "image2pipe", "-i", "-", "-q:v", ffmpegQualityForJpg(quality), absOut],
      png,
      safeOut,
    );
  } else {
    const q = Math.round(Math.min(100, Math.max(0, quality)));
    await runFfmpegWithPngInput(
      ["-y", "-f", "image2pipe", "-i", "-", "-quality", String(q), absOut],
      png,
      safeOut,
    );
  }
}

export async function exportStaticRasterAtTime(
  svgText: string,
  width: number,
  height: number,
  outPath: string,
  format: "jpg" | "jpeg" | "webp",
  quality = 90,
  scale = 1,
  timeMs = 0,
): Promise<void> {
  const safeOut = resolveSafePath(outPath);
  assertSafeFfmpegOutPath(outPath, safeOut);
  const absOut = resolve(safeOut);
  const png = await screenshotAtTime(svgText, width, height, Math.max(0, timeMs), scale);
  if (format === "jpg" || format === "jpeg") {
    await runFfmpegWithPngInput(
      ["-y", "-f", "image2pipe", "-i", "-", "-q:v", ffmpegQualityForJpg(quality), absOut],
      png,
      safeOut,
    );
  } else {
    const q = Math.round(Math.min(100, Math.max(0, quality)));
    await runFfmpegWithPngInput(
      ["-y", "-f", "image2pipe", "-i", "-", "-quality", String(q), absOut],
      png,
      safeOut,
    );
  }
}

async function exportAnimatedInternal(
  svgText: string,
  width: number,
  height: number,
  trustedOutPath: string,
  kind: "mp4" | "webp",
  fps: number,
  durationMs: number,
  scale: number,
  quality: number,
): Promise<void> {
  const safeOut = trustedOutPath;
  assertSafeFfmpegOutPath(safeOut, safeOut);
  const absOut = resolve(safeOut);
  await ensureParentDir(safeOut);
  const q = Math.round(Math.min(100, Math.max(0, quality)));
  const args =
    kind === "mp4"
      ? [
          "-y",
          "-f",
          "image2pipe",
          "-framerate",
          String(fps),
          "-i",
          "-",
          "-vf",
          "scale=ceil(iw/2)*2:ceil(ih/2)*2",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          "-crf",
          crfForQuality(q),
          "-movflags",
          "+faststart",
          "-r",
          String(fps),
          absOut,
        ]
      : [
          "-y",
          "-f",
          "image2pipe",
          "-framerate",
          String(fps),
          "-i",
          "-",
          "-c:v",
          "libwebp",
          "-quality",
          String(q),
          "-loop",
          "0",
          "-r",
          String(fps),
          absOut,
        ];
  const proc = Bun.spawn(["ffmpeg", "-loglevel", "error", ...args], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "pipe",
  });
  // Drain stderr concurrently while frames stream to stdin.
  const stderrPromise = drainStderr(proc);
  const writer = proc.stdin as unknown as {
    write(c: Uint8Array): void | Promise<void>;
    flush(): void | Promise<void>;
    end(): void;
  } | null;
  if (!writer) {
    try {
      proc.kill();
    } catch {
      // ignore
    }
    await stderrPromise;
    throw new Error("Failed to open ffmpeg stdin pipe.");
  }
  try {
    await captureFrames(svgText, width, height, durationMs, fps, scale, async (png) => {
      await writer.write(png);
      await writer.flush();
    });
    writer.end();
    const exit = await proc.exited;
    const errText = await stderrPromise;
    if (exit !== 0) {
      console.error(`[rekix] ffmpeg animated failed: ${errText.slice(0, 500)}`);
      throw new Error("ffmpeg animated encode failed.");
    }
  } catch (e) {
    try {
      writer.end();
    } catch {
      // ignore
    }
    try {
      proc.kill();
    } catch {
      // ignore
    }
    await stderrPromise;
    throw e;
  }
}

export async function exportAnimated(
  svgText: string,
  width: number,
  height: number,
  outPath: string,
  kind: "mp4" | "webp",
  fps: number,
  durationMs: number,
  scale: number,
  quality: number,
): Promise<void> {
  const safeOut = resolveSafePath(outPath);
  assertSafeFfmpegOutPath(outPath, safeOut);
  await exportAnimatedInternal(svgText, width, height, safeOut, kind, fps, durationMs, scale, quality);
}

function isExpectedAudioTempDir(dir: string): boolean {
  const base = basename(dir);
  if (!base.startsWith("rekix-audio-") && !base.startsWith("rekix-mux-")) return false;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch {
    return false;
  }
  return true;
}

async function cleanupTempDir(dir: string | null): Promise<void> {
  if (!dir || !isExpectedAudioTempDir(dir)) return;
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

export async function exportWav(svgText: string, durationMs: number, outPath: string): Promise<void> {
  const safeOut = resolveSafePath(outPath);
  assertSafeFfmpegOutPath(outPath, safeOut);
  const doc = loadXmlDoc(stripDebugOverlay(svgText));
  const timeline = parseAudioTimeline(doc);
  if (!timeline || !hasAudibleAudio(timeline)) {
    throw new Error("No audible audio: add tracks/events with rekix_audio first.");
  }
  const rendered = await renderAudioTimeline(timeline, durationMs);
  const wav = encodeWavPcm16(rendered.left, rendered.right, rendered.sampleRate);
  await atomicWriteFile(safeOut, wav);
}

export async function exportMp3(svgText: string, durationMs: number, outPath: string, quality = 90): Promise<void> {
  const safeOut = resolveSafePath(outPath);
  assertSafeFfmpegOutPath(outPath, safeOut);
  const absOut = resolve(safeOut);
  await ensureParentDir(safeOut);
  const doc = loadXmlDoc(stripDebugOverlay(svgText));
  const timeline = parseAudioTimeline(doc);
  if (!timeline || !hasAudibleAudio(timeline)) {
    throw new Error("No audible audio: add tracks/events with rekix_audio first.");
  }
  const rendered = await renderAudioTimeline(timeline, durationMs);
  const wav = encodeWavPcm16(rendered.left, rendered.right, rendered.sampleRate);
  let tmpDir: string | null = null;
  try {
    tmpDir = await mkdtemp(join(tmpdir(), "rekix-audio-"));
    const tmpWav = join(tmpDir, "stem.wav");
    await Bun.write(tmpWav, wav);
    const q = Math.round(Math.min(100, Math.max(0, quality)));
    const qa = String(Math.round(9 - (q / 100) * 9));
    const tmpOut = join(tmpDir, "out.mp3");
    const proc = Bun.spawn(
      ["ffmpeg", "-y", "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file", "-i", tmpWav, "-c:a", "libmp3lame", "-q:a", qa, tmpOut],
      { stdout: "ignore", stderr: "pipe" },
    );
    const errText = await drainStderr(proc);
    const exit = await proc.exited;
    if (exit !== 0) {
      console.error(`[rekix] ffmpeg mp3 encode failed: ${errText.slice(0, 500)}`);
      throw new Error("ffmpeg mp3 encode failed.");
    }
    await ensureParentDir(safeOut);
    try {
      await rename(tmpOut, absOut);
    } catch {
      const data = await Bun.file(tmpOut).arrayBuffer();
      await atomicWriteFile(safeOut, new Uint8Array(data));
      try {
        await unlink(tmpOut);
      } catch {
        // ignore
      }
    }
  } finally {
    await cleanupTempDir(tmpDir);
  }
}

export async function exportAnimatedMp4WithAudio(
  svgText: string,
  width: number,
  height: number,
  outPath: string,
  fps: number,
  durationMs: number,
  scale: number,
  quality: number,
): Promise<void> {
  const safeOut = resolveSafePath(outPath);
  assertSafeFfmpegOutPath(outPath, safeOut);
  const absOut = resolve(safeOut);
  await ensureParentDir(safeOut);
  let tmpDir: string | null = null;
  try {
    tmpDir = await mkdtemp(join(tmpdir(), "rekix-mux-"));
    const tmpVideo = join(tmpDir, "video.mp4");
    const tmpWav = join(tmpDir, "audio.wav");
    await exportAnimatedInternal(svgText, width, height, tmpVideo, "mp4", fps, durationMs, scale, quality);
    const doc = loadXmlDoc(stripDebugOverlay(svgText));
    const timeline = parseAudioTimeline(doc);
    if (!timeline || !hasAudibleAudio(timeline)) {
      throw new Error("No audible audio for mux.");
    }
    const rendered = await renderAudioTimeline(timeline, durationMs);
    const wav = encodeWavPcm16(rendered.left, rendered.right, rendered.sampleRate);
    await Bun.write(tmpWav, wav);
    const tmpOut = join(tmpDir, "muxed.mp4");
    const proc = Bun.spawn(
      [
        "ffmpeg",
        "-y",
        "-nostdin",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file",
        "-i",
        tmpVideo,
        "-i",
        tmpWav,
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-movflags",
        "+faststart",
        "-shortest",
        tmpOut,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );
    const errText = await drainStderr(proc);
    const exit = await proc.exited;
    if (exit !== 0) {
      console.error(`[rekix] ffmpeg mux failed: ${errText.slice(0, 500)}`);
      throw new Error("ffmpeg mux failed.");
    }
    await ensureParentDir(safeOut);
    try {
      await rename(tmpOut, absOut);
    } catch {
      const data = await Bun.file(tmpOut).arrayBuffer();
      await atomicWriteFile(safeOut, new Uint8Array(data));
      try {
        await unlink(tmpOut);
      } catch {
        // ignore
      }
    }
  } finally {
    await cleanupTempDir(tmpDir);
  }
}

export { isExpectedAudioTempDir };
