import { describe, expect, test, afterAll } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureFrames,
  closeBrowser,
  ensureBrowser,
  findChromeBinary,
  getBrowserPid,
  getBrowserUserDir,
  getRenderedBboxesAtTime,
  screenshotAtTime,
  screenshotInspectSinglePass,
} from "../src/chromium.js";

import { extractKeyframesBody, resolveSafePath } from "../src/rekix-file.js";
import { normalizeFontAliases, renderPixels, renderPngBuffer } from "../src/render.js";
import {
  handleAnimate,
  handleAudio,
  handleConfigure,
  handleCreate,
  handleExport,
  handleInspect,
  handlePatch,
  handleRead,
} from "../src/tools.js";


function ffmpegAvailable(): boolean {
  const w = (Bun as unknown as { which?: (b: string) => string | null }).which;
  if (typeof w === "function") {
    try {
      return !!w("ffmpeg");
    } catch {
      return false;
    }
  }
  return true;
}

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  const first = res.content[0];
  if (!first || first.type !== "text") throw new Error("expected text content");
  return (first as { text: string }).text;
}

// File-level guard: no test block may ever exit leaving Chromium running.
afterAll(async () => {
  await closeBrowser().catch(() => undefined);
});


describe("rekix end-to-end", () => {

  test("create -> patch -> animate -> read -> inspect -> exports", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-test-"));
    try {
      const path = join(dir, "canvas.rekix.svg");

      // create
      const created = await handleCreate({
        path,
        width: 800,
        height: 600,
        background: "#ffffff",
        fps: 30,
        durationMs: 2000,
      });
      expect(created.isError).toBeFalsy();
      const createdJson = JSON.parse(textOf(created as never)) as { ok: boolean; path: string };
      expect(createdJson.ok).toBe(true);
      const raw0 = await Bun.file(path).text();
      expect(raw0).toContain('id="rekix-meta"');
      expect(raw0).toContain('id="rekix-defs"');
      expect(raw0).toContain('id="rekix-anim"');
      expect(raw0).toContain('id="rekix-bg"');
      expect(raw0).toContain('id="rekix-root"');

      // patch: add shapes
      const patched = await handlePatch({
        path,
        ops: [
          { op: "add", id: "r1", tag: "rect", attrs: { x: 10, y: 20, width: 100, height: 50, fill: "red" } },
          { op: "add", id: "c1", tag: "circle", attrs: { cx: 200, cy: 150, r: 40, fill: "blue" } },
          { op: "add", id: "t1", tag: "text", attrs: { x: 10, y: 300, "font-size": 20 }, textContent: "hello" },
        ],
      });
      expect(patched.isError).toBeFalsy();

      // patch: update + setDefs
      const patched2 = await handlePatch({
        path,
        ops: [
          { op: "update", id: "r1", attrs: { fill: "green" } },
          { op: "setDefs", defsSvg: `<linearGradient id="g1"><stop offset="0" stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient>` },
        ],
      });
      expect(patched2.isError).toBeFalsy();

      // patch: reorder + remove error case
      const reordered = await handlePatch({
        path,
        ops: [{ op: "reorder", id: "c1", newIndex: 0 }],
      });
      expect(reordered.isError).toBeFalsy();

      const missing = await handlePatch({
        path,
        ops: [{ op: "update", id: "nope-missing", attrs: { fill: "red" } }],
      });
      expect(missing.isError).toBe(true);
      expect(textOf(missing as never)).toMatch(/not found/i);

      // patch: reject script
      const evil = await handlePatch({
        path,
        ops: [{ op: "add", id: "evil", tag: "script", attrs: {} }],
      });
      expect(evil.isError).toBe(true);

      // animate
      const animated = await handleAnimate({
        path,
        name: "fadeUp",
        keyframes: "0%{opacity:0;transform:translateY(10px)}100%{opacity:1;transform:translateY(0)}",
        animations: [{ id: "r1", durationMs: 1200, easing: "ease-out" }],
        remove: false,
      });
      expect(animated.isError).toBeFalsy();

      // read fast
      const read = await handleRead({ path, includeRaw: false, bboxMode: "fast", tree: true });
      expect(read.isError).toBeFalsy();
      const readJson = JSON.parse(textOf(read as never)) as {
        width: number;
        height: number;
        nodes: Array<{ id: string; tag: string; bbox: { x: number; y: number; w: number; h: number } }>;
        animations: Array<{ name: string }>;
      };
      expect(readJson.width).toBe(800);
      expect(readJson.height).toBe(600);
      const r1 = readJson.nodes.find((n) => n.id === "r1");
      expect(r1).toBeDefined();
      expect(r1?.bbox).toEqual({ x: 10, y: 20, w: 100, h: 50 });
      const c1 = readJson.nodes.find((n) => n.id === "c1");
      expect(c1?.bbox).toEqual({ x: 160, y: 110, w: 80, h: 80 });
      expect(readJson.animations.some((a) => a.name === "fadeUp")).toBe(true);

      // read exact (chromium) - graceful if missing
      if (findChromeBinary()) {
        const exact = await handleRead({ path, includeRaw: false, bboxMode: "exact", tree: false });
        expect(exact.isError).toBeFalsy();
        const ej = JSON.parse(textOf(exact as never)) as { nodes: Array<{ id: string }> };
        expect(ej.nodes.length).toBeGreaterThan(0);
      } else {
        console.error("skip exact bbox: chromium missing");
      }

      // inspect static with overlays
      const inspected = await handleInspect({ path, timeMs: 0, showGrid: true, showIds: true, scale: 1 });
      expect(inspected.isError).toBeFalsy();
      const imgBlock = inspected.content[0] as { type: string; data: string; mimeType: string };
      expect(imgBlock.type).toBe("image");
      expect(imgBlock.mimeType).toBe("image/png");
      expect(imgBlock.data.length).toBeGreaterThan(1000);

      // static exports
      const svgOut = join(dir, "out.svg");
      const pngOut = join(dir, "out.png");
      const jpgOut = join(dir, "out.jpg");
      const e1 = await handleExport({ path, format: "svg", outPath: svgOut, scale: 1, quality: 90, animated: false });
      expect(e1.isError).toBeFalsy();
      expect(await Bun.file(svgOut).exists()).toBe(true);
      expect((await Bun.file(svgOut).text()).includes("rekix-debug-overlay")).toBe(false);

      const e2 = await handleExport({ path, format: "png", outPath: pngOut, scale: 2, quality: 90, animated: false });
      expect(e2.isError).toBeFalsy();
      expect((await Bun.file(pngOut).arrayBuffer()).byteLength).toBeGreaterThan(1000);

      if (ffmpegAvailable()) {
        const e3 = await handleExport({ path, format: "jpg", outPath: jpgOut, scale: 1, quality: 85, animated: false });
        expect(e3.isError).toBeFalsy();
        expect((await Bun.file(jpgOut).arrayBuffer()).byteLength).toBeGreaterThan(500);
      } else {
        console.error("skip jpg: ffmpeg missing");
      }

      // animated mp4 (skip gracefully if deps missing)
      if (findChromeBinary() && ffmpegAvailable()) {
        const mp4Out = join(dir, "out.mp4");
        const e4 = await handleExport({
          path,
          format: "mp4",
          outPath: mp4Out,
          scale: 1,
          quality: 90,
          fps: 10,
          animated: false,
        });
        expect(e4.isError).toBeFalsy();
        expect((await Bun.file(mp4Out).arrayBuffer()).byteLength).toBeGreaterThan(1000);
      } else {
        console.error("skip animated mp4: chromium or ffmpeg missing");
      }

      // animate remove
      const removed = await handleAnimate({ path, name: "fadeUp", remove: true });
      expect(removed.isError).toBeFalsy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120000);

});

describe("chromium", () => {

  afterAll(async () => {
    await closeBrowser();
  });


  test("exact bbox, timed inspect, animated mp4/webp", async () => {
    if (!findChromeBinary()) {
      console.error("skip chromium tests: chromium missing");
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "rekix-browsertest-"));
    try {
      const path = join(dir, "chrome.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 150, fps: 5, durationMs: 500 })).isError).toBeFalsy();
      expect(
        (
          await handlePatch({
            path,
            ops: [
              { op: "add", id: "r1", tag: "rect", attrs: { x: 10, y: 20, width: 100, height: 50, fill: "red" } },
            ],
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (
          await handleAnimate({
            path,
            name: "slide",
            keyframes: "0%{transform:translateX(0)}100%{transform:translateX(40px)}",
            animations: [{ id: "r1", durationMs: 500 }],
          })
        ).isError,
      ).toBeFalsy();

      // exact bbox matches geometry for a plain rect
      const exact = await handleRead({ path, bboxMode: "exact" });
      expect(exact.isError).toBeFalsy();
      const ej = JSON.parse(textOf(exact as never)) as {
        nodes: Array<{ id: string; bbox: { x: number; y: number; w: number; h: number } }>;
      };
      const r1 = ej.nodes.find((n) => n.id === "r1");
      expect(r1).toBeDefined();
      expect(r1?.bbox.x).toBeCloseTo(10, 0);
      expect(r1?.bbox.y).toBeCloseTo(20, 0);
      expect(r1?.bbox.w).toBeCloseTo(100, 0);
      expect(r1?.bbox.h).toBeCloseTo(50, 0);

      // timed capture returns a real PNG frame
      const timed = await handleInspect({ path, timeMs: 250, scale: 1, maxWidth: 1024 });
      expect(timed.isError).toBeFalsy();
      const frame = timed.content[0] as { type: string; data: string; mimeType: string };
      expect(frame.type).toBe("image");
      expect(frame.mimeType).toBe("image/png");
      expect(frame.data.length).toBeGreaterThan(500);

      if (!ffmpegAvailable()) {
        console.error("skip animated exports: ffmpeg missing");
        return;
      }
      const mp4Out = join(dir, "anim.mp4");
      const mp4 = await handleExport({ path, format: "mp4", outPath: mp4Out, scale: 1, quality: 80, fps: 5 });
      expect(mp4.isError).toBeFalsy();
      const mp4Bytes = (await Bun.file(mp4Out).arrayBuffer()).byteLength;
      expect(mp4Bytes).toBeGreaterThan(1000);

      const webpOut = join(dir, "anim.webp");
      const webp = await handleExport({ path, format: "webp", outPath: webpOut, scale: 1, quality: 80, animated: true, fps: 5 });
      expect(webp.isError).toBeFalsy();
      const webpBytes = (await Bun.file(webpOut).arrayBuffer()).byteLength;
      expect(webpBytes).toBeGreaterThan(500);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 180000);


  test("captureFrames produces exact integer frame counts", async () => {
    if (!findChromeBinary()) {
      console.error("skip frame-count test: chromium missing");
      return;
    }
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">` +
      `<rect width="64" height="64" fill="#111113"/>` +
      `<circle id="c" cx="32" cy="32" r="10" fill="#ffb224"/>` +
      `</svg>`;
    let n5 = 0;
    await captureFrames(svg, 64, 64, 500, 10, 1, () => {
      n5++;
    });
    expect(n5).toBe(5);
    let n72 = 0;
    await captureFrames(svg, 64, 64, 2400, 30, 1, () => {
      n72++;
    });
    expect(n72).toBe(72);
  }, 180000);


  test("parallel timed inspects serialize through the CDP lock", async () => {
    if (!findChromeBinary()) {
      console.error("skip parallel inspect test: chromium missing");
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "rekix-par-"));
    try {
      const path = join(dir, "par.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 150, durationMs: 1000 })).isError).toBeFalsy();
      expect(
        (
          await handlePatch({
            path,
            ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 10, y: 10, width: 40, height: 40, fill: "red" } }],
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (
          await handleAnimate({
            path,
            name: "fadeUp",
            keyframes: "0%{opacity:0}100%{opacity:1}",
            animations: [{ id: "r1", durationMs: 1000 }],
          })
        ).isError,
      ).toBeFalsy();
      const [a, b] = await Promise.all([
        handleInspect({ path, timeMs: 100, maxWidth: 1024 }),
        handleInspect({ path, timeMs: 400, maxWidth: 1024 }),
      ]);
      expect(a.isError).toBeFalsy();
      expect(b.isError).toBeFalsy();
      expect((a.content[0] as { type: string }).type).toBe("image");
      expect((b.content[0] as { type: string }).type).toBe("image");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 180000);


  test("closeBrowser removes its rekix-chrome temp directory", async () => {
    if (!findChromeBinary()) {
      console.error("skip temp cleanup test: chromium missing");
      return;
    }
    const { readdir } = await import("node:fs/promises");
    await closeBrowser();
    const before = (await readdir(tmpdir())).filter((n) => n.startsWith("rekix-chrome-"));
    await ensureBrowser();
    const during = (await readdir(tmpdir())).filter((n) => n.startsWith("rekix-chrome-"));
    const created = during.filter((n) => !before.includes(n));
    expect(created.length).toBeGreaterThan(0);
    await closeBrowser();
    let after: string[] = [];
    for (let i = 0; i < 25; i++) {
      after = (await readdir(tmpdir())).filter((n) => n.startsWith("rekix-chrome-"));
      if (created.every((n) => !after.includes(n))) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    for (const n of created) {
      expect(after).not.toContain(n);
    }
  }, 120000);

});

describe("hardening", () => {

  test("REKIX_ROOT traversal and ffmpeg outPath guard", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-root-"));
    const old = process.env["REKIX_ROOT"];
    try {
      const path = join(dir, "c.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200 })).isError).toBeFalsy();
      process.env["REKIX_ROOT"] = dir;
      const escape = join(dir, "..", "escape.rekix.svg");
      const trav = await handleCreate({ path: escape, width: 100, height: 100 });
      expect(trav.isError).toBe(true);
      expect(textOf(trav as never)).toMatch(/escapes REKIX_ROOT/i);
      expect(() => resolveSafePath(`${dir}/a\0b.svg`)).toThrow();
      // Flag/protocol checks must run with REKIX_ROOT unset so the raw
      // outPath guard (not the jail) is what rejects them.
      if (old === undefined) delete process.env["REKIX_ROOT"];
      else process.env["REKIX_ROOT"] = old;
      const flag = await handleExport({ path, format: "png", outPath: "-evil.png", scale: 1, quality: 90, animated: false });
      expect(flag.isError).toBe(true);
      expect(textOf(flag as never)).toMatch(/ffmpeg flag/i);
      const proto = await handleExport({ path, format: "png", outPath: "http://evil/x.png", scale: 1, quality: 90, animated: false });
      expect(proto.isError).toBe(true);
      expect(textOf(proto as never)).toMatch(/protocol/i);
    } finally {
      if (old === undefined) delete process.env["REKIX_ROOT"];
      else process.env["REKIX_ROOT"] = old;
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

});

describe("chromium hardening and timed export", () => {

  afterAll(async () => {
    await closeBrowser();
  });


  test("blocks external http from svg image", async () => {
    if (!findChromeBinary()) {
      console.error("skip block test: chromium missing");
      return;
    }
    let hits = 0;
    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => {
        hits++;
        return new Response("evil", { headers: { "Content-Type": "text/plain" } });
      },
    });
    try {
      const evilUrl = `http://127.0.0.1:${srv.port}/evil.png`;
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="150">` +
        `<rect width="200" height="150" fill="#ffffff"/>` +
        `<image href="${evilUrl}" x="0" y="0" width="50" height="50"/>` +
        `</svg>`;
      await screenshotAtTime(svg, 200, 150, 0, 1).then(
        () => undefined,
        (e) => {
          expect(String(e instanceof Error ? e.message : e)).toMatch(/Rejected|external/i);
        },
      );
      await new Promise((r) => setTimeout(r, 200));
      expect(hits).toBe(0);
    } finally {
      try {
        srv.stop();
      } catch {
        // ignore
      }
    }
  }, 120000);


  test("exact bboxes at time reflect motion", async () => {
    if (!findChromeBinary()) {
      console.error("skip exact bbox time test: chromium missing");
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "rekix-bbox-t-"));
    try {
      const path = join(dir, "b.rekix.svg");
      expect((await handleCreate({ path, width: 300, height: 200 })).isError).toBeFalsy();
      expect(
        (await handlePatch({ path, ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 10, y: 20, width: 40, height: 30, fill: "red" } }] })).isError,
      ).toBeFalsy();
      expect(
        (await handleAnimate({ path, name: "slide", keyframes: "0%{transform:translateX(0)}100%{transform:translateX(80px)}", animations: [{ id: "r1", durationMs: 1000 }] })).isError,
      ).toBeFalsy();
      const raw = await Bun.file(path).text();
      const { parseRekix, stripDebugOverlay } = await import("../src/rekix-file.js");
      const parsed = parseRekix(stripDebugOverlay(raw));
      void parsed;
      const b0 = await getRenderedBboxesAtTime(stripDebugOverlay(raw), 300, 200, 0);
      const b1 = await getRenderedBboxesAtTime(stripDebugOverlay(raw), 300, 200, 1000);
      const r0 = b0.find((b) => b.id === "r1");
      const r1 = b1.find((b) => b.id === "r1");
      expect(r0).toBeDefined();
      expect(r1).toBeDefined();
      expect(Math.abs((r1!.bbox.x - r0!.bbox.x) - 80)).toBeLessThan(6);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120000);


  test("static export timeMs uses chromium frame", async () => {
    if (!findChromeBinary()) {
      console.error("skip timed export test: chromium missing");
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "rekix-texp-"));
    try {
      const path = join(dir, "t.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 150 })).isError).toBeFalsy();
      expect(
        (await handlePatch({ path, ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 10, y: 10, width: 30, height: 30, fill: "red" } }] })).isError,
      ).toBeFalsy();
      expect(
        (await handleAnimate({ path, name: "slide", keyframes: "0%{transform:translateX(0)}100%{transform:translateX(100px)}", animations: [{ id: "r1", durationMs: 1000 }] })).isError,
      ).toBeFalsy();
      const out0 = join(dir, "t0.png");
      const out1 = join(dir, "t1.png");
      const e0 = await handleExport({ path, format: "png", outPath: out0, scale: 1, quality: 90, animated: false, timeMs: 0 });
      expect(e0.isError).toBeFalsy();
      const e1 = await handleExport({ path, format: "png", outPath: out1, scale: 1, quality: 90, animated: false, timeMs: 1000 });
      expect(e1.isError).toBeFalsy();
      const b0 = await Bun.file(out0).arrayBuffer();
      const b1 = await Bun.file(out1).arrayBuffer();
      expect(b0.byteLength).toBeGreaterThan(200);
      expect(b1.byteLength).toBeGreaterThan(200);
      expect(Buffer.from(b0).equals(Buffer.from(b1))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120000);

});

describe("geometry and render polish", () => {

  test("single-pass inspect renders grid and ids via chromium when available", async () => {
    if (!findChromeBinary()) {
      console.error("skip single-pass test: chromium missing");
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "rekix-single-"));
    try {
      const path = join(dir, "s.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 150 })).isError).toBeFalsy();
      expect(
        (
          await handlePatch({
            path,
            ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 10, y: 10, width: 40, height: 30, fill: "red" } }],
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (
          await handleAnimate({
            path,
            name: "fadeUp",
            keyframes: "0%{opacity:0}100%{opacity:1}",
            animations: [{ id: "r1", durationMs: 1000 }],
          })
        ).isError,
      ).toBeFalsy();
      const raw = await Bun.file(path).text();
      const { stripDebugOverlay } = await import("../src/rekix-file.js");
      const clean = stripDebugOverlay(raw);
      const png = await screenshotInspectSinglePass(clean, 200, 150, 500, 1, true, true);
      expect(png.length).toBeGreaterThan(500);
      const insp = await handleInspect({ path, timeMs: 500, showGrid: true, showIds: true, scale: 1 });
      expect(insp.isError).toBeFalsy();
      const blk = insp.content[0] as { type: string; mimeType: string; data: string };
      expect(blk.type).toBe("image");
      expect(blk.data.length).toBeGreaterThan(500);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120000);

});

describe("input handling and bounds", () => {

  test("hand-edited markup is rejected on read, inspect, and export", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-markup-"));
    try {
      const base = join(dir, "base.rekix.svg");
      expect((await handleCreate({ path: base, width: 200, height: 150 })).isError).toBeFalsy();
      const raw = await Bun.file(base).text();
      const withForeign = raw.replace("</g>", `<foreignObject width="10" height="10"><div>hi</div></foreignObject></g>`);
      const foreignPath = join(dir, "foreign.rekix.svg");
      await Bun.write(foreignPath, withForeign);
      const withHandler = raw.replace('id="rekix-root"', 'id="rekix-root" onload="doThing()"');
      const handlerPath = join(dir, "handler.rekix.svg");
      await Bun.write(handlerPath, withHandler);
      for (const p of [foreignPath, handlerPath]) {
        if (findChromeBinary()) {
          const exact = await handleRead({ path: p, bboxMode: "exact" });
          expect(exact.isError).toBe(true);
        } else {
          console.error("skip exact markup check: chromium missing");
        }
        const insp = await handleInspect({ path: p, timeMs: 100 });
        expect(insp.isError).toBe(true);
        const exp = await handleExport({ path: p, format: "png", outPath: join(dir, "out.png") });
        expect(exp.isError).toBe(true);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120000);


  test("ffmpeg out path handling for protocol-like and drive-like inputs", async () => {
    const { assertSafeFfmpegOutPath } = await import("../src/export.js");
    expect(() => assertSafeFfmpegOutPath("pipe:1", "/tmp/x.mp4")).toThrow();
    expect(() => assertSafeFfmpegOutPath("concat:foo", "/tmp/x.mp4")).toThrow();
    expect(() => assertSafeFfmpegOutPath("/tmp/x.mp4", "/tmp/x.mp4")).not.toThrow();
    expect(() => assertSafeFfmpegOutPath("C:\\out\\v.mp4", "/tmp/v.mp4")).not.toThrow();
    expect(() => assertSafeFfmpegOutPath("-y out.mp4", "/tmp/out.mp4")).toThrow();
  });


  test("out-of-range canvas values are rejected", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-bounds-"));
    try {
      const path = join(dir, "b.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200 })).isError).toBeFalsy();
      const raw = await Bun.file(path).text();
      const wide = raw.replace('width="200"', 'width="9000"');
      const widePath = join(dir, "wide.rekix.svg");
      await Bun.write(widePath, wide);
      expect((await handleInspect({ path: widePath })).isError).toBe(true);
      expect(textOf((await handleInspect({ path: widePath })) as never)).toMatch(/out of range/i);
      const overPath = join(dir, "over.rekix.svg");
      expect((await handleCreate({ path: overPath, width: 200, height: 200 })).isError).toBeFalsy();
      expect((await handleConfigure({ path: overPath, durationMs: 700000 })).isError).toBeFalsy();
      expect((await handleExport({ path: overPath, format: "png", outPath: join(dir, "o.png") })).isError).toBe(true);
      if (findChromeBinary()) {
        const { captureFrames } = await import("../src/chromium.js");
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="red"/></svg>`;
        let threw = false;
        try {
          await captureFrames(svg, 64, 64, 600000, 120, 1, () => {});
        } catch (e) {
          threw = true;
          expect(String(e instanceof Error ? e.message : e)).toMatch(/18000/);
        }
        expect(threw).toBe(true);
      } else {
        console.error("skip frame count check: chromium missing");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120000);

});

describe("v0.1.3 reliability", () => {

  test("invalid svg fails before chromium boot", async () => {
    await closeBrowser().catch(() => undefined);
    const bad = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><script>alert(1)</script></svg>';
    let threwShot = false;
    try {
      await screenshotAtTime(bad, 64, 64, 0, 1);
    } catch {
      threwShot = true;
    }
    expect(threwShot).toBe(true);
    let threwFrames = false;
    try {
      await captureFrames(bad, 64, 64, 500, 5, 1, () => {});
    } catch {
      threwFrames = true;
    }
    expect(threwFrames).toBe(true);
    await closeBrowser().catch(() => undefined);
  }, 60000);


  test("1px animated mp4 export succeeds with chromium and ffmpeg", async () => {
    if (!findChromeBinary() || !ffmpegAvailable()) {
      console.error("skip 1px mp4: chromium or ffmpeg missing");
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "rekix-1px-"));
    try {
      const path = join(dir, "tiny.rekix.svg");
      expect((await handleCreate({ path, width: 1, height: 8, durationMs: 500 })).isError).toBeFalsy();
      expect((await handlePatch({ path, ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 1, height: 8, fill: "red" } }] })).isError).toBeFalsy();
      const out = join(dir, "tiny.mp4");
      const res = await handleExport({ path, format: "mp4", outPath: out });
      expect(res.isError).toBeFalsy();
      expect((await Bun.file(out).arrayBuffer()).byteLength).toBeGreaterThan(100);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120000);

});

describe("v0.1.7 chromium cleanup", () => {

  async function waitForPidGone(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch (e) {
        if ((e as { code?: string })?.code === "ESRCH") return true;
        throw e;
      }
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async function waitForGroupGone(pid: number, timeoutMs: number): Promise<boolean> {
    if (process.platform === "win32") return true;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        process.kill(-pid, 0);
      } catch (e) {
        if ((e as { code?: string })?.code === "ESRCH") return true;
        throw e;
      }
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async function chromeTempDirs(): Promise<string[]> {
    return (await readdir(tmpdir())).filter((n) => n.startsWith("rekix-chrome-"));
  }


  test("closeBrowser reaps the process group and removes the temp dir", async () => {
    if (!findChromeBinary()) {
      console.error("skip chromium cleanup test: chromium missing");
      return;
    }
    const before = new Set(await chromeTempDirs());
    await ensureBrowser();
    const pid = getBrowserPid();
    expect(pid).not.toBeNull();
    const dir = getBrowserUserDir();
    expect(dir).not.toBeNull();
    await closeBrowser();
    expect(getBrowserPid()).toBeNull();
    expect(getBrowserUserDir()).toBeNull();
    if (pid !== null) {
      expect(await waitForPidGone(pid, 5000)).toBe(true);
      expect(await waitForGroupGone(pid, 5000)).toBe(true);
    }
    const leaked = (await chromeTempDirs()).filter((n) => !before.has(n));
    expect(leaked).toEqual([]);
  }, 60000);


  test("abrupt child exit kills the process group and deletes the temp dir", async () => {
    if (!findChromeBinary()) {
      console.error("skip chromium exit-handler test: chromium missing");
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "rekix-childexit-"));
    try {
      const chromiumPath = new URL("../src/chromium.ts", import.meta.url).pathname;
      const childPath = join(dir, "child.ts");
      await Bun.write(
        childPath,
        `import { ensureBrowser, getBrowserPid, getBrowserUserDir } from ${JSON.stringify(chromiumPath)};\n` +
          `await ensureBrowser();\n` +
          `const pid = getBrowserPid();\n` +
          `const userDir = getBrowserUserDir();\n` +
          `if (pid === null || userDir === null) { console.error("child: browser did not start"); process.exit(2); }\n` +
          `console.log("BROWSER_PID=" + pid);\n` +
          `console.log("BROWSER_DIR=" + userDir);\n`,
      );
      const proc = Bun.spawnSync([process.execPath, childPath], { stdout: "pipe", stderr: "pipe" });
      expect(proc.exitCode).toBe(0);
      const out = proc.stdout.toString();
      const pidLine = out.split("\n").find((l) => l.startsWith("BROWSER_PID="));
      const dirLine = out.split("\n").find((l) => l.startsWith("BROWSER_DIR="));
      if (!pidLine || !dirLine) {
        console.error(`child output: ${out}\nchild stderr: ${proc.stderr.toString()}`);
      }
      expect(pidLine).toBeDefined();
      expect(dirLine).toBeDefined();
      const childPid = Number((pidLine as string).slice("BROWSER_PID=".length));
      const childDir = (dirLine as string).slice("BROWSER_DIR=".length);
      expect(Number.isFinite(childPid)).toBe(true);
      expect(childDir.startsWith(join(tmpdir(), "rekix-chrome-"))).toBe(true);
      expect(await waitForPidGone(childPid, 5000)).toBe(true);
      expect(await waitForGroupGone(childPid, 5000)).toBe(true);
      expect(existsSync(childDir)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 90000);

});

describe("v0.2.0 presets and palettes", () => {

  test("chromium presets render and change over time", async () => {
    if (!findChromeBinary()) {
      console.error("skip preset chromium test: chromium missing");
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), "rekix-presetcdp-"));
    try {
      const path = join(dir, "cdp.rekix.svg");
      await handleCreate({ path, width: 640, height: 360 } as never);
      await handlePatch({
        path,
        ops: [
          { op: "add", id: "bar", tag: "rect", attrs: { x: "50", y: "100", width: "200", height: "60", fill: "#38bdf8" } },
          { op: "add", id: "line", tag: "path", attrs: { d: "M50 250 L590 250", stroke: "#ffffff", "stroke-width": "6", fill: "none" } },
        ],
      } as never);
      await handleAnimate({ path, preset: "clipReveal", animations: [{ id: "bar" }] } as never);
      await handleAnimate({ path, preset: "drawPath", animations: [{ id: "line" }] } as never);
      const pngAt = async (t: number): Promise<Buffer> => {
        const r = await handleInspect({ path, timeMs: t } as never);
        expect(r.isError).toBeFalsy();
        const img = (r.content as Array<{ type: string; data?: string }>).find((c) => c.type === "image");
        expect(img?.data).toBeDefined();
        return Buffer.from(img?.data as string, "base64");
      };
      const b0 = await pngAt(0);
      const b350 = await pngAt(350);
      const b1200 = await pngAt(1200);
      expect(b0.length).toBeGreaterThan(1000);
      expect(b350.length).toBeGreaterThan(1000);
      expect(b1200.length).toBeGreaterThan(1000);
      expect(b0.equals(b1200)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

});

describe("v0.3.0 audio engine", () => {

  test("standalone wav export works, mp3/muxed mp4 when tools present", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-wav-"));
    try {
      const path = join(dir, "w.rekix.svg");
      const outWav = join(dir, "out.wav");
      await handleCreate({ path, width: 320, height: 240 } as never);
      await handleAudio({ action: "add-sfx", path, preset: "pop", startMs: 0, seed: 11 } as never);
      const r = await handleExport({ path, format: "wav", outPath: outWav } as never);
      expect(r.isError).toBeFalsy();
      const buf = new Uint8Array(await Bun.file(outWav).arrayBuffer());
      expect(buf.slice(0, 4)).toEqual(new Uint8Array([82, 73, 70, 70]));
      expect(buf.length).toBeGreaterThan(1000);
      if (ffmpegAvailable()) {
        const outMp3 = join(dir, "out.mp3");
        const r2 = await handleExport({ path, format: "mp3", outPath: outMp3 } as never);
        expect(r2.isError).toBeFalsy();
        expect((await Bun.file(outMp3).arrayBuffer()).byteLength).toBeGreaterThan(500);
      } else {
        console.error("skip mp3: ffmpeg missing");
      }
      if (ffmpegAvailable() && findChromeBinary()) {
        const outMp4 = join(dir, "out.mp4");
        const r3 = await handleExport({ path, format: "mp4", outPath: outMp4 } as never);
        expect(r3.isError).toBeFalsy();
        const proc = Bun.spawn(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type,codec_name", "-of", "json", outMp4], { stdout: "pipe", stderr: "pipe" });
        const txt = await new Response(proc.stdout as unknown as ReadableStream).text();
        await proc.exited;
        const j = JSON.parse(txt) as { streams: Array<{ codec_type: string }> };
        const kinds = j.streams.map((s) => s.codec_type).sort();
        expect(kinds).toContain("audio");
        expect(kinds).toContain("video");
      } else {
        console.error("skip muxed mp4: ffmpeg/chromium missing");
      }
      const { closeBrowser: closeB } = await import("../src/chromium.js");
      await closeB().catch(() => undefined);
      const leftovers = (await readdir(tmpdir())).filter((n) => n.startsWith("rekix-audio-") || n.startsWith("rekix-mux-") || n.startsWith("rekix-chrome-"));
      expect(leftovers).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 120000);

});

describe("v0.3.3 CLI flags", () => {

  async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
    const proc = Bun.spawn(["bun", "src/index.ts", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout as unknown as ReadableStream).text(),
      new Response(proc.stderr as unknown as ReadableStream).text(),
      proc.exited,
    ]);
    return { stdout: out, stderr: err, code };
  }


  test("--help prints usage with env vars and showcase link", async () => {
    const r = await runCli(["--help"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    for (const needle of [
      "rekix-mcp",
      "stdio",
      "REKIX_PORT",
      "REKIX_ROOT",
      "CHROME_PATH",
      "REKIX_CHROME_NO_SANDBOX",
      "https://rekix.nadeeshafdo.dev",
    ]) {
      expect(r.stdout).toContain(needle);
    }
    expect(r.stdout).not.toContain("127.0.0.1:4173/");
    expect(r.stderr).not.toContain("rekix MCP server running");
  }, 15000);

});

describe("phase1 regressions (media)", () => {
  test("REKIX_ROOT audio-muxed mp4 succeeds inside root and rejects outside", async () => {
    const { findChromeBinary } = await import("../src/chromium.js");
    const w = (Bun as unknown as { which?: (b: string) => string | null }).which;
    let hasFfmpeg = false;
    try {
      hasFfmpeg = typeof w === "function" ? !!w("ffmpeg") : true;
    } catch {
      hasFfmpeg = true;
    }
    if (!findChromeBinary() || !hasFfmpeg) {
      console.error("skip REKIX_ROOT mux test: chromium/ffmpeg missing");
      return;
    }
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { handleAudio, handleCreate, handleExport } = await import("../src/tools.js");
    const root = await mkdtemp(join(tmpdir(), "rekix-rootmux-"));
    const oldRoot = process.env["REKIX_ROOT"];
    process.env["REKIX_ROOT"] = root;
    try {
      const path = join(root, "m.rekix.svg");
      await handleCreate({ path, width: 320, height: 240, durationMs: 1200 } as never);
      await handleAudio({ action: "add-sfx", path, preset: "pop", startMs: 0, seed: 1 } as never);
      const ok = await handleExport({ path, format: "mp4", outPath: join(root, "out.mp4"), fps: 5 } as never);
      expect(ok.isError).toBeFalsy();
      const outside = join(tmpdir(), "rekix-outside-" + String(Date.now()) + ".mp4");
      const rej = await handleExport({ path, format: "mp4", outPath: outside, fps: 5 } as never);
      expect(rej.isError).toBe(true);
    } finally {
      if (oldRoot === undefined) delete process.env["REKIX_ROOT"];
      else process.env["REKIX_ROOT"] = oldRoot;
      await rm(root, { recursive: true, force: true });
    }
  }, 120000);
});

describe("v0.3.3 CLI flags", () => {

  async function runCli(args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
    const proc = Bun.spawn(["bun", "src/index.ts", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout as unknown as ReadableStream).text(),
      new Response(proc.stderr as unknown as ReadableStream).text(),
      proc.exited,
    ]);
    return { stdout: out, stderr: err, code };
  }


  test("--version prints rekix-mcp <semver> and exits without preview", async () => {
    const { REKIX_VERSION, SEMVER_RE } = await import("../src/version.js");
    expect(SEMVER_RE.test(REKIX_VERSION)).toBe(true);
    const r = await runCli(["--version"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(`rekix-mcp ${REKIX_VERSION}`);
    expect(r.stderr).toBe("");
    expect(r.stdout).not.toContain("127.0.0.1");
    expect(r.stderr).not.toContain("rekix MCP server running");
  }, 15000);


  test("-v alias behaves like --version", async () => {
    const { REKIX_VERSION: V } = await import("../src/version.js");
    const r = await runCli(["-v"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(`rekix-mcp ${V}`);
    expect(r.stderr).toBe("");
  }, 15000);


  test("-h alias behaves like --help", async () => {
    const r = await runCli(["-h"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("REKIX_PORT");
    expect(r.stdout).toContain("https://rekix.nadeeshafdo.dev");
  }, 15000);

});

describe("chromium", () => {

  afterAll(async () => {
    await closeBrowser();
  });


  test("extractKeyframesBody with fadeUp before fade", () => {
    const css =
      "@keyframes fadeUp { 0%{opacity:0}100%{opacity:1} } " +
      "#r1 { animation: fadeUp 1s ease 0ms 1 normal both; } " +
      "@keyframes fade { 0%{opacity:0}100%{opacity:0.5} }";
    expect(extractKeyframesBody(css, "fade")).toBe("0%{opacity:0}100%{opacity:0.5}");
    expect(extractKeyframesBody(css, "fadeUp")).toBe("0%{opacity:0}100%{opacity:1}");
    expect(extractKeyframesBody(css, "missing")).toBe("");
  });


  test("renderPngBuffer draws text with Inter/system-ui stack", () => {
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100">` +
      `<rect width="200" height="100" fill="#111113"/>` +
      `<text x="100" y="65" font-size="40" text-anchor="middle" fill="#f5f5f0" font-family="Inter, system-ui, sans-serif">rekix</text>` +
      `</svg>`;
    const { pixels, width, height } = renderPixels(svg, 1);
    expect(width).toBe(200);
    expect(height).toBe(100);
    void renderPngBuffer(svg, 1);
    let bright = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i] as number;
      if (r > 150) bright++;
    }
    // "rekix" at 40px must produce hundreds of near-white pixels, not a flat bg.
    expect(bright).toBeGreaterThan(200);
  }, 30000);


  test("normalizeFontAliases only touches font-family declarations", () => {
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100">` +
      `<style>.a{font-family: Inter, system-ui, sans-serif}</style>` +
      `<text x="10" y="50" font-family="Inter, system-ui, -apple-system, BlinkMacSystemFont, sans-serif">Use system-ui font</text>` +
      `</svg>`;
    const out = normalizeFontAliases(svg);
    expect(out).toContain(`font-family="Inter, sans-serif, sans-serif, sans-serif, sans-serif"`);
    expect(out).toContain(`font-family: Inter, sans-serif, sans-serif`);
    expect(out).toContain(`>Use system-ui font</text>`);
  });

});
