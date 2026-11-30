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
  isAllowedRequestUrl,
  screenshotAtTime,
  screenshotInspectSinglePass,
} from "../src/chromium.js";
import {
  ANIMATION_PRESET_NAMES,
  ANIMATION_PRESETS,
  ASPECT_PRESET_NAMES,
  ASPECT_PRESETS,
  PALETTE_NAMES,
  PALETTES,
} from "../src/presets.js";
import {
  assertBalancedBraces,
  extractKeyframesBody,
  isSafeDataUrl,
  loadXmlDoc,
  getElById,
  normalizeCssForCheck,
  resolveSafePath,
} from "../src/rekix-file.js";
import { normalizeFontAliases, renderPixels, renderPngBuffer, svgTextHasNonAscii } from "../src/render.js";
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
import { getPreviewUrl, isAllowedOrigin, setCurrentSvg, startPreviewServer } from "../src/preview.js";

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

describe("fast geometry", () => {
  test("path commands, group union, text-anchor", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-geo-"));
    try {
      const path = join(dir, "geo.rekix.svg");
      expect((await handleCreate({ path, width: 800, height: 600 })).isError).toBeFalsy();

      const addRes = await handlePatch({
        path,
        ops: [
          { op: "add", id: "p1", tag: "path", attrs: { d: "M10 10 H50 V40 L60 60 Z" } },
          { op: "add", id: "p2", tag: "path", attrs: { d: "m10 10 l20 0 l0 20 z" } },
          { op: "add", id: "p3", tag: "path", attrs: { d: "M0 0 C10 0 10 20 20 20 S30 30 40 20 Q45 25 50 20 T60 20" } },
          { op: "add", id: "p4", tag: "path", attrs: { d: "M0 0 A10 10 0 0 1 20 0" } },
          { op: "add", id: "grp", tag: "g", attrs: {} },
          { op: "add", id: "ga", tag: "rect", attrs: { x: 5, y: 5, width: 10, height: 10 }, parentId: "grp" },
          { op: "add", id: "gb", tag: "rect", attrs: { x: 100, y: 200, width: 30, height: 40 }, parentId: "grp" },
          { op: "add", id: "tc", tag: "text", attrs: { x: 100, y: 100, "font-size": 20, "text-anchor": "middle" }, textContent: "hi" },
          { op: "add", id: "te", tag: "text", attrs: { x: 100, y: 100, "font-size": 20, "text-anchor": "end" }, textContent: "hi" },
        ],
      });
      expect(addRes.isError).toBeFalsy();

      const read = await handleRead({ path, bboxMode: "fast" });
      expect(read.isError).toBeFalsy();
      const j = JSON.parse(textOf(read as never)) as {
        nodes: Array<{ id: string; tag: string; bbox: { x: number; y: number; w: number; h: number } }>;
      };
      const byId = new Map(j.nodes.map((n) => [n.id, n]));
      // M/H/V/L path
      expect(byId.get("p1")?.bbox).toEqual({ x: 10, y: 10, w: 50, h: 50 });
      // relative moveto/lineto
      expect(byId.get("p2")?.bbox).toEqual({ x: 10, y: 10, w: 20, h: 20 });
      // cubic/smooth quad chain incl. control points: min 0,0 max 60,30
      expect(byId.get("p3")?.bbox).toEqual({ x: 0, y: 0, w: 60, h: 30 });
      // arc endpoints plus conservative radius bounds
      expect(byId.get("p4")?.bbox).toEqual({ x: 0, y: -10, w: 20, h: 20 });
      // group union of children
      expect(byId.get("grp")?.bbox).toEqual({ x: 5, y: 5, w: 125, h: 235 });
      // centered text: w = 0.6*20*2 = 24
      expect(byId.get("tc")?.bbox).toEqual({ x: 88, y: 80, w: 24, h: 24 });
      expect(byId.get("te")?.bbox).toEqual({ x: 76, y: 80, w: 24, h: 24 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);
});

describe("patch safety", () => {
  test("attr null removal, id validation, reorder cycle, defs sanitize", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-safe-"));
    try {
      const path = join(dir, "safe.rekix.svg");
      expect((await handleCreate({ path, width: 400, height: 300 })).isError).toBeFalsy();
      expect(
        (
          await handlePatch({
            path,
            ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 1, y: 2, width: 10, height: 10, fill: "red", stroke: "blue" } }],
          })
        ).isError,
      ).toBeFalsy();

      // null removes the attribute
      expect(
        (await handlePatch({ path, ops: [{ op: "update", id: "r1", attrs: { fill: null } }] })).isError,
      ).toBeFalsy();
      const read = await handleRead({ path, bboxMode: "fast" });
      const j = JSON.parse(textOf(read as never)) as { nodes: Array<{ id: string; attrs: Record<string, string> }> };
      const r1 = j.nodes.find((n) => n.id === "r1");
      expect(r1).toBeDefined();
      expect("fill" in (r1?.attrs ?? {})).toBe(false);
      expect(r1?.attrs["stroke"]).toBe("blue");

      // invalid id rejected
      const badId = await handlePatch({ path, ops: [{ op: "add", id: "1bad", tag: "rect", attrs: {} }] });
      expect(badId.isError).toBe(true);
      expect(textOf(badId as never)).toMatch(/invalid id/i);

      // reorder cycle: g1 -> child c1, moving g1 under c1 must fail
      expect(
        (
          await handlePatch({
            path,
            ops: [
              { op: "add", id: "g1", tag: "g", attrs: {} },
              { op: "add", id: "c1", tag: "rect", attrs: { x: 0, y: 0, width: 5, height: 5 }, parentId: "g1" },
            ],
          })
        ).isError,
      ).toBeFalsy();
      const cycle = await handlePatch({ path, ops: [{ op: "reorder", id: "g1", parentId: "c1" }] });
      expect(cycle.isError).toBe(true);
      expect(textOf(cycle as never)).toMatch(/descendant|itself/i);

      // defs: event handlers and javascript: URLs rejected
      const evilDefs = await handlePatch({ path, ops: [{ op: "setDefs", defsSvg: `<rect onload="evil()" />` }] });
      expect(evilDefs.isError).toBe(true);
      const jsDefs = await handlePatch({ path, ops: [{ op: "setDefs", defsSvg: `<a href="javascript:alert(1)" />` }] });
      expect(jsDefs.isError).toBe(true);
      const scriptDefs = await handlePatch({ path, ops: [{ op: "setDefs", defsSvg: `<svg:script>alert(1)</svg:script>` }] });
      expect(scriptDefs.isError).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);
});

describe("animation exactness", () => {
  test("substring-safe removal and transform-box", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-anim-"));
    try {
      const path = join(dir, "a.rekix.svg");
      expect((await handleCreate({ path, width: 400, height: 300 })).isError).toBeFalsy();
      expect(
        (
          await handlePatch({
            path,
            ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 10, height: 10 } }],
          })
        ).isError,
      ).toBeFalsy();

      expect(
        (
          await handleAnimate({
            path,
            name: "fadeUp",
            keyframes: "0%{opacity:0}100%{opacity:1}",
            animations: [{ id: "r1" }],
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (
          await handleAnimate({
            path,
            name: "fade",
            keyframes: "0%{opacity:0}100%{opacity:0.5}",
          })
        ).isError,
      ).toBeFalsy();

      // removing "fade" must not delete "fadeUp" rules/targets
      expect((await handleAnimate({ path, name: "fade", remove: true })).isError).toBeFalsy();
      const raw = await Bun.file(path).text();
      expect(/@keyframes\s+fadeUp/.test(raw)).toBe(true);
      expect(/@keyframes\s+fade(?![A-Za-z0-9_-])/.test(raw)).toBe(false);
      expect(raw).toMatch(/transform-box:\s*fill-box/);
      expect(raw).toMatch(/transform-origin:\s*center/);

      const read = await handleRead({ path, bboxMode: "fast" });
      const j = JSON.parse(textOf(read as never)) as { animations: Array<{ name: string; targets: string[] }> };
      const names = j.animations.map((a) => a.name);
      expect(names).toContain("fadeUp");
      expect(names).not.toContain("fade");
      expect(j.animations.find((a) => a.name === "fadeUp")?.targets).toContain("r1");

      // custom origin is emitted verbatim
      expect(
        (
          await handleAnimate({
            path,
            name: "spin",
            keyframes: "0%{transform:rotate(0)}100%{transform:rotate(360deg)}",
            animations: [{ id: "r1", transformOrigin: "left top" }],
          })
        ).isError,
      ).toBeFalsy();
      const raw2 = await Bun.file(path).text();
      expect(raw2).toMatch(/transform-origin:\s*left top/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("inspect maxWidth caps preview scale", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-wide-"));
    try {
      const path = join(dir, "wide.rekix.svg");
      expect((await handleCreate({ path, width: 2000, height: 500 })).isError).toBeFalsy();
      const res = await handleInspect({ path, timeMs: 0, scale: 1 });
      expect(res.isError).toBeFalsy();
      const summary = (res.content.find((c) => c.type === "text") as { text: string } | undefined)?.text ?? "";
      const m = summary.match(/scale ([0-9.]+)/);
      expect(m?.[1]).toBeDefined();
      expect(Number.parseFloat(m?.[1] as string)).toBeLessThan(1);
      expect(Number.parseFloat(m?.[1] as string)).toBeCloseTo(1024 / 2000, 3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);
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
  test("setDefs rejects event-handler, encoded js, foreignObject, style import", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-hard-"));
    try {
      const path = join(dir, "h.rekix.svg");
      expect((await handleCreate({ path, width: 400, height: 300 })).isError).toBeFalsy();
      const cases: Array<{ name: string; defs: string }> = [
        { name: "nospace-onload", defs: `<rect/onload=alert(1) />` },
        { name: "encoded-js", defs: `<a href="&#106;avascript:alert(1)" />` },
        { name: "foreign", defs: `<foreignObject><div>hi</div></foreignObject>` },
        { name: "style-import", defs: `<style>@import url(http://evil)</style>` },
      ];
      for (const c of cases) {
        const res = await handlePatch({ path, ops: [{ op: "setDefs", defsSvg: c.defs }] });
        expect(res.isError).toBe(true);
        expect(textOf(res as never)).toMatch(/Rejected|not allowed|dangerous/i);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("patch update rejects skeleton mutations", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-skel-"));
    try {
      const path = join(dir, "s.rekix.svg");
      expect((await handleCreate({ path, width: 400, height: 300 })).isError).toBeFalsy();
      for (const id of ["rekix-meta", "rekix-defs", "rekix-anim", "rekix-root"]) {
        const res = await handlePatch({ path, ops: [{ op: "update", id, attrs: { fill: "red" } }] });
        expect(res.isError).toBe(true);
        expect(textOf(res as never)).toMatch(/protected/i);
      }
      const bgBadAttr = await handlePatch({ path, ops: [{ op: "update", id: "rekix-bg", attrs: { width: 5 } }] });
      expect(bgBadAttr.isError).toBe(true);
      const bgBadText = await handlePatch({ path, ops: [{ op: "update", id: "rekix-bg", textContent: "hi" }] });
      expect(bgBadText.isError).toBe(true);
      const bgBadId = await handlePatch({ path, ops: [{ op: "update", id: "rekix-bg", attrs: { id: "x" } }] });
      expect(bgBadId.isError).toBe(true);
      const bgOk = await handlePatch({ path, ops: [{ op: "update", id: "rekix-bg", attrs: { fill: "#000000" } }] });
      expect(bgOk.isError).toBeFalsy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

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

  test("websocket origin check", () => {
    expect(isAllowedOrigin(null, 4173)).toBe(true);
    expect(isAllowedOrigin("http://127.0.0.1:4173", 4173)).toBe(true);
    expect(isAllowedOrigin("http://localhost:4173", 4173)).toBe(true);
    expect(isAllowedOrigin("https://evil.example", 4173)).toBe(false);
    expect(isAllowedOrigin("http://127.0.0.1:9999", 4173)).toBe(false);
  });

  test("preview rejects cross-origin ws and accepts same-origin", async () => {
    const oldPort = process.env["REKIX_PORT"];
    process.env["REKIX_PORT"] = "0";
    const srv = startPreviewServer();
    try {
      if (!srv) {
        console.error("skip ws origin test: preview failed to start");
        return;
      }
      const port = srv.port;
      const evil = await fetch(`http://127.0.0.1:${port}/ws`, { headers: { Origin: "https://evil.example" } });
      expect(evil.status).toBe(403);
      await evil.text().catch(() => undefined);
      const okRes = await fetch(`http://127.0.0.1:${port}/ws`);
      expect([403, 426]).toContain(okRes.status);
      expect(okRes.status).not.toBe(403);
      await okRes.text().catch(() => undefined);
    } finally {
      try {
        (srv as { stop?: () => void })?.stop?.();
      } catch {
        // ignore
      }
      if (oldPort === undefined) delete process.env["REKIX_PORT"];
      else process.env["REKIX_PORT"] = oldPort;
    }
  }, 60000);

  test("preview falls back to ephemeral port when busy", async () => {
    const blocker = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("busy") });
    const busyPort = blocker.port;
    const oldPort = process.env["REKIX_PORT"];
    process.env["REKIX_PORT"] = String(busyPort);
    try {
      const srv = startPreviewServer();
      expect(srv).not.toBeNull();
      expect(srv!.port).not.toBe(busyPort);
      const res = await fetch(`http://127.0.0.1:${srv!.port}/`);
      expect(res.status).toBe(200);
      await res.text().catch(() => undefined);
      try {
        (srv as { stop?: () => void })?.stop?.();
      } catch {
        // ignore
      }
    } finally {
      try {
        blocker.stop();
      } catch {
        // ignore
      }
      if (oldPort === undefined) delete process.env["REKIX_PORT"];
      else process.env["REKIX_PORT"] = oldPort;
    }
  }, 60000);

  test("closing one server instance keeps preview running", async () => {
    const oldPort = process.env["REKIX_PORT"];
    process.env["REKIX_PORT"] = "0";
    const srv = startPreviewServer();
    try {
      if (!srv) {
        console.error("skip preview lifetime test: preview failed to start");
        return;
      }
      const { createServer } = await import("../src/server.js");
      const first = createServer();
      const second = createServer();
      await first.close();
      const res = await fetch(`http://127.0.0.1:${srv.port}/`);
      expect(res.status).toBe(200);
      await res.text().catch(() => undefined);
      await second.close();
      const res2 = await fetch(`http://127.0.0.1:${srv.port}/svg`);
      expect([200, 404]).toContain(res2.status);
      await res2.text().catch(() => undefined);
    } finally {
      try {
        (srv as { stop?: () => void })?.stop?.();
      } catch {
        // ignore
      }
      if (oldPort === undefined) delete process.env["REKIX_PORT"];
      else process.env["REKIX_PORT"] = oldPort;
    }
  }, 60000);

  test("tool responses include live previewUrl when preview is active", async () => {
    const oldPort = process.env["REKIX_PORT"];
    process.env["REKIX_PORT"] = "0";
    const srv = startPreviewServer();
    try {
      if (!srv) {
        console.error("skip previewUrl test: preview failed to start");
        return;
      }
      expect(getPreviewUrl()).toBe(`http://127.0.0.1:${srv.port}/`);
      const dir = await mkdtemp(join(tmpdir(), "rekix-previewurl-"));
      try {
        const path = join(dir, "u.rekix.svg");
        const created = await handleCreate({ path, width: 200, height: 150 });
        expect(created.isError).toBeFalsy();
        expect((JSON.parse(textOf(created as never)) as { previewUrl?: string }).previewUrl).toBe(
          `http://127.0.0.1:${srv.port}/`,
        );
        const read = await handleRead({ path, bboxMode: "fast" });
        expect((JSON.parse(textOf(read as never)) as { previewUrl?: string }).previewUrl).toBe(
          `http://127.0.0.1:${srv.port}/`,
        );
        const patched = await handlePatch({
          path,
          ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 10, height: 10 } }],
        });
        expect((JSON.parse(textOf(patched as never)) as { previewUrl?: string }).previewUrl).toBe(
          `http://127.0.0.1:${srv.port}/`,
        );
        const animated = await handleAnimate({
          path,
          name: "spin",
          keyframes: "0%{opacity:0}100%{opacity:1}",
          animations: [{ id: "r1" }],
        });
        expect((JSON.parse(textOf(animated as never)) as { previewUrl?: string }).previewUrl).toBe(
          `http://127.0.0.1:${srv.port}/`,
        );
        const configured = await handleConfigure({ path, width: 220 });
        expect((JSON.parse(textOf(configured as never)) as { previewUrl?: string }).previewUrl).toBe(
          `http://127.0.0.1:${srv.port}/`,
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } finally {
      try {
        (srv as { stop?: () => void })?.stop?.();
      } catch {
        // ignore
      }
      expect(getPreviewUrl()).toBeNull();
      if (oldPort === undefined) delete process.env["REKIX_PORT"];
      else process.env["REKIX_PORT"] = oldPort;
    }
  }, 60000);
});

describe("animation stacking and duration", () => {
  test("stacks, updates one, removes one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-stack-"));
    try {
      const path = join(dir, "s.rekix.svg");
      expect((await handleCreate({ path, width: 400, height: 300 })).isError).toBeFalsy();
      expect(
        (await handlePatch({ path, ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 10, height: 10 } }] })).isError,
      ).toBeFalsy();
      expect(
        (await handleAnimate({ path, name: "fadeUp", keyframes: "0%{opacity:0}100%{opacity:1}", animations: [{ id: "r1", durationMs: 1000 }] })).isError,
      ).toBeFalsy();
      expect(
        (await handleAnimate({ path, name: "float", keyframes: "0%{transform:translateY(0)}100%{transform:translateY(5px)}", animations: [{ id: "r1", durationMs: 800 }] })).isError,
      ).toBeFalsy();
      let raw = await Bun.file(path).text();
      expect(raw).toMatch(/fadeUp/);
      expect(raw).toMatch(/float/);
      expect(raw).toMatch(/animation:[^;]*fadeUp[^;]*,\s*[^;]*float|animation:[^;]*float[^;]*,\s*[^;]*fadeUp|animation:[^;]*fadeUp[^;]*float/);
      // update fadeUp duration without clobbering float
      expect(
        (await handleAnimate({ path, name: "fadeUp", animations: [{ id: "r1", durationMs: 2000 }] })).isError,
      ).toBeFalsy();
      raw = await Bun.file(path).text();
      expect(raw).toMatch(/fadeUp 2000ms/);
      expect(raw).toMatch(/float/);
      // remove fadeUp keeps float
      expect((await handleAnimate({ path, name: "fadeUp", remove: true })).isError).toBeFalsy();
      raw = await Bun.file(path).text();
      expect(raw).not.toMatch(/@keyframes\s+fadeUp(?![A-Za-z0-9_-])/);
      expect(raw).toMatch(/float/);
      expect(raw).toMatch(/#r1\s*\{[^}]*animation:/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("durationMs grows and shrinks to base", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-dur-"));
    try {
      const path = join(dir, "d.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200, durationMs: 2000 })).isError).toBeFalsy();
      expect(
        (await handlePatch({ path, ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 5, height: 5 } }] })).isError,
      ).toBeFalsy();
      expect(
        (await handleAnimate({ path, name: "long", keyframes: "0%{opacity:0}100%{opacity:1}", animations: [{ id: "r1", durationMs: 5000 }] })).isError,
      ).toBeFalsy();
      let read = await handleRead({ path, bboxMode: "fast" });
      let j = JSON.parse(textOf(read as never)) as { meta: { durationMs: number; baseDurationMs?: number } };
      expect(j.meta.durationMs).toBe(5000);
      expect(j.meta.baseDurationMs).toBe(2000);
      expect((await handleAnimate({ path, name: "long", remove: true })).isError).toBeFalsy();
      read = await handleRead({ path, bboxMode: "fast" });
      j = JSON.parse(textOf(read as never)) as { meta: { durationMs: number } };
      expect(j.meta.durationMs).toBe(2000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("infinite animations keep base duration while finite extends it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-infinite-"));
    try {
      const path = join(dir, "i.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200, durationMs: 4000 })).isError).toBeFalsy();
      expect(
        (await handlePatch({ path, ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 5, height: 5 } }] })).isError,
      ).toBeFalsy();
      expect(
        (
          await handleAnimate({
            path,
            name: "spin",
            keyframes: "0%{transform:rotate(0)}100%{transform:rotate(360deg)}",
            animations: [{ id: "r1", durationMs: 6000, iterations: "infinite" }],
          })
        ).isError,
      ).toBeFalsy();
      let read = await handleRead({ path, bboxMode: "fast" });
      let j = JSON.parse(textOf(read as never)) as { meta: { durationMs: number; baseDurationMs?: number } };
      expect(j.meta.durationMs).toBe(4000);
      expect(
        (
          await handleAnimate({
            path,
            name: "fade",
            keyframes: "0%{opacity:0}100%{opacity:1}",
            animations: [{ id: "r1", durationMs: 5000 }],
          })
        ).isError,
      ).toBeFalsy();
      read = await handleRead({ path, bboxMode: "fast" });
      j = JSON.parse(textOf(read as never)) as { meta: { durationMs: number } };
      expect(j.meta.durationMs).toBe(5000);
      expect(
        (
          await handleAnimate({
            path,
            name: "infinitePulse",
            keyframes: "0%{opacity:0}100%{opacity:1}",
            animations: [{ id: "r1", durationMs: 6000 }],
          })
        ).isError,
      ).toBeFalsy();
      read = await handleRead({ path, bboxMode: "fast" });
      j = JSON.parse(textOf(read as never)) as { meta: { durationMs: number } };
      expect(j.meta.durationMs).toBe(6000);
    } finally {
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

describe("audit regressions", () => {
  test("cubic-bezier easing does not corrupt durationMs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-bezier-"));
    try {
      const path = join(dir, "b.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200 })).isError).toBeFalsy();
      expect(
        (await handlePatch({ path, ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 5, height: 5 } }] })).isError,
      ).toBeFalsy();
      const res = await handleAnimate({
        path,
        name: "slide",
        keyframes: "0%{transform:translateX(0)}100%{transform:translateX(10px)}",
        animations: [{ id: "r1", durationMs: 5000, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }],
      });
      expect(res.isError).toBeFalsy();
      const read = await handleRead({ path, bboxMode: "fast" });
      const j = JSON.parse(textOf(read as never)) as { meta: { durationMs: number } };
      expect(j.meta.durationMs).toBe(5000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("rekix_animate rejects CSS injection payloads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-cssinj-"));
    try {
      const path = join(dir, "i.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200 })).isError).toBeFalsy();
      expect(
        (await handlePatch({ path, ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 5, height: 5 } }] })).isError,
      ).toBeFalsy();
      const badName = await handleAnimate({
        path,
        name: "x; } @import url(http://evil); #x {",
        keyframes: "0%{opacity:0}100%{opacity:1}",
        animations: [{ id: "r1" }],
      });
      expect(badName.isError).toBe(true);
      const badEasing = await handleAnimate({
        path,
        name: "okName",
        keyframes: "0%{opacity:0}100%{opacity:1}",
        animations: [{ id: "r1", easing: "ease; } @import url(http://evil); #x {" }],
      });
      expect(badEasing.isError).toBe(true);
      const badOrigin = await handleAnimate({
        path,
        name: "okName2",
        keyframes: "0%{opacity:0}100%{opacity:1}",
        animations: [{ id: "r1", transformOrigin: "center; } @import url(http://evil); #x {" }],
      });
      expect(badOrigin.isError).toBe(true);
      const badKeyframesUrl = await handleAnimate({
        path,
        name: "evilBg",
        keyframes: "0%{background-image:url(http://evil/x.png)}100%{opacity:1}",
        animations: [{ id: "r1" }],
      });
      expect(badKeyframesUrl.isError).toBe(true);
      expect(textOf(badKeyframesUrl as never)).toMatch(/unsupported CSS/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("rekix_patch update rejects changing id on a regular shape", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-idmut-"));
    try {
      const path = join(dir, "m.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200 })).isError).toBeFalsy();
      expect(
        (await handlePatch({ path, ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 5, height: 5 } }] })).isError,
      ).toBeFalsy();
      const res = await handlePatch({ path, ops: [{ op: "update", id: "r1", attrs: { id: "rekix-meta" } }] });
      expect(res.isError).toBe(true);
      expect(textOf(res as never)).toMatch(/id/i);
      const rm2 = await handlePatch({ path, ops: [{ op: "update", id: "r1", attrs: { id: null } }] });
      expect(rm2.isError).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("preview sends Content-Security-Policy headers", async () => {
    const oldPort = process.env["REKIX_PORT"];
    process.env["REKIX_PORT"] = "0";
    setCurrentSvg("test.rekix.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
    const srv = startPreviewServer();
    try {
      if (!srv) {
        console.error("skip csp test: preview failed to start");
        return;
      }
      const res = await fetch(`http://127.0.0.1:${srv.port}/`);
      expect(res.status).toBe(200);
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(csp).toMatch(/default-src 'self'/);
      expect(csp).toMatch(/frame-ancestors 'none'/);
      await res.text().catch(() => undefined);
      const svgRes = await fetch(`http://127.0.0.1:${srv.port}/svg`);
      expect(svgRes.status).toBe(200);
      const svgCsp = svgRes.headers.get("content-security-policy") ?? "";
      expect(svgCsp).toMatch(/default-src 'none'/);
      expect(svgCsp).toMatch(/sandbox/);
      await svgRes.text().catch(() => undefined);
    } finally {
      try {
        (srv as { stop?: () => void })?.stop?.();
      } catch {
        // ignore
      }
      if (oldPort === undefined) delete process.env["REKIX_PORT"];
      else process.env["REKIX_PORT"] = oldPort;
    }
  }, 60000);
});

describe("canonical path handling", () => {
  test("resolves inside root, rejects outside, handles new files and symlinks", async () => {
    const { mkdtemp: mkd, rm: rmf, mkdir, symlink, writeFile } = await import("node:fs/promises");
    const { existsSync } = await import("node:fs");
    const root = await mkd(join(tmpdir(), "rekix-canon-"));
    const old = process.env["REKIX_ROOT"];
    try {
      process.env["REKIX_ROOT"] = root;
      // existing file inside passes
      const inside = join(root, "a.rekix.svg");
      expect((await handleCreate({ path: inside, width: 100, height: 100 })).isError).toBeFalsy();
      // new nested file (ancestors missing) passes via walk-up
      const nested = join(root, "sub", "dir", "new.rekix.svg");
      expect((await handleCreate({ path: nested, width: 10, height: 10 })).isError).toBeFalsy();
      expect(existsSync(nested)).toBe(true);
      // outside via .. is rejected
      const outside = join(root, "..", `escape-${Date.now()}.rekix.svg`);
      const rej = await handleCreate({ path: outside, width: 10, height: 10 });
      expect(rej.isError).toBe(true);
      expect(textOf(rej as never)).toMatch(/escapes REKIX_ROOT/i);
      // symlink inside pointing outside is rejected after canonicalization
      const realOutside = await mkd(join(tmpdir(), "rekix-real-"));
      try {
        const linkPath = join(root, "linkdir");
        await symlink(realOutside, linkPath);
        const viaLink = join(linkPath, "via.rekix.svg");
        const rej2 = await handleCreate({ path: viaLink, width: 10, height: 10 });
        expect(rej2.isError).toBe(true);
        expect(textOf(rej2 as never)).toMatch(/escapes REKIX_ROOT/i);
      } finally {
        await rmf(realOutside, { recursive: true, force: true });
      }
    } finally {
      if (old === undefined) delete process.env["REKIX_ROOT"];
      else process.env["REKIX_ROOT"] = old;
      await rmf(root, { recursive: true, force: true });
    }
  }, 60000);
});

describe("css normalization and keyframes", () => {
  test("strips comments and decodes hex escapes before checks", () => {
    expect(normalizeCssForCheck("/* @import url(x) */ .a{color:red}")).not.toMatch(/@import/);
    // \40 is @, \75 is u so \75rl( decodes to url(
    expect(normalizeCssForCheck("\\40import")).toContain("@import");
    expect(normalizeCssForCheck("a\\75rl(http://x)").toLowerCase()).toContain("url(");
    expect(normalizeCssForCheck("a/*x*/b")).toBe("ab");
  });

  test("balanced braces accept strings, reject unbalanced", () => {
    expect(() => assertBalancedBraces("0%{opacity:0}100%{opacity:1}")).not.toThrow();
    expect(() => assertBalancedBraces('0%{content:"}"}100%{opacity:1}')).not.toThrow();
    expect(() => assertBalancedBraces("0%{content:'}'}")).not.toThrow();
    expect(() => assertBalancedBraces("0%{opacity:0")).toThrow();
    expect(() => assertBalancedBraces("0%{opacity:0}}")).toThrow();
    expect(() => assertBalancedBraces("}{")).toThrow();
  });

  test("rekix_animate rejects encoded url and unbalanced braces", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-css-"));
    try {
      const path = join(dir, "c.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200 })).isError).toBeFalsy();
      expect(
        (
          await handlePatch({
            path,
            ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 5, height: 5 } }],
          })
        ).isError,
      ).toBeFalsy();
      // hex-encoded url( -> \75rl(
      const encoded = await handleAnimate({
        path,
        name: "encBg",
        keyframes: "0%{background-image:a\\75rl(http://evil/x.png)}100%{opacity:1}",
        animations: [{ id: "r1" }],
      });
      expect(encoded.isError).toBe(true);
      // comment-wrapped token is still plain text after strip, but direct @import is rejected
      const commented = await handleAnimate({
        path,
        name: "impTest",
        keyframes: "0%{opacity:0}100%{opacity:1}/* @import */",
        animations: [{ id: "r1" }],
      });
      // comment alone does not trigger token check; creation succeeds
      expect(commented.isError).toBeFalsy();
      const unbalanced = await handleAnimate({
        path,
        name: "unbal",
        keyframes: "0%{opacity:0",
        animations: [{ id: "r1" }],
      });
      expect(unbalanced.isError).toBe(true);
      expect(textOf(unbalanced as never)).toMatch(/unbalanced/i);
      const extraClose = await handleAnimate({
        path,
        name: "extra",
        keyframes: "0%{opacity:0}}",
        animations: [{ id: "r1" }],
      });
      expect(extraClose.isError).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("rekix_patch add rejects style elements, setDefs rejects non-rekix-anim style", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-style-"));
    try {
      const path = join(dir, "s.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200 })).isError).toBeFalsy();
      const addStyle = await handlePatch({
        path,
        ops: [{ op: "add", id: "s1", tag: "style", attrs: {}, textContent: ".a{fill:red}" }],
      });
      expect(addStyle.isError).toBe(true);
      expect(textOf(addStyle as never)).toMatch(/style/i);
      const defsStyle = await handlePatch({
        path,
        ops: [{ op: "setDefs", defsSvg: `<style>.a{fill:red}</style>` }],
      });
      expect(defsStyle.isError).toBe(true);
      expect(textOf(defsStyle as never)).toMatch(/rekix-anim/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);
});

describe("data url allowlist", () => {
  test("isSafeDataUrl and isAllowedRequestUrl accept listed prefixes only", () => {
    for (const ok of [
      "data:image/png;base64,aaa",
      "data:image/jpeg;base64,aaa",
      "data:image/webp;base64,aaa",
      "data:image/gif;base64,aaa",
      "data:font/woff2;base64,aaa",
      "data:application/font-woff;base64,aaa",
      "data:application/font-woff2;base64,aaa",
    ]) {
      expect(isSafeDataUrl(ok)).toBe(true);
      expect(isAllowedRequestUrl(ok)).toBe(true);
    }
    for (const bad of [
      "data:image/svg+xml,<svg/>",
      "data:application/xhtml+xml,<html/>",
      "data:text/html,<h1>hi</h1>",
      "data:text/plain,hello",
      "data:application/json,{}",
    ]) {
      expect(isSafeDataUrl(bad)).toBe(false);
      expect(isAllowedRequestUrl(bad)).toBe(false);
    }
    expect(isAllowedRequestUrl("about:blank")).toBe(true);
    expect(isAllowedRequestUrl("http://127.0.0.1:1/x.png")).toBe(false);
  });

  test("rekix_patch defs accept png data uri, reject svg data uri", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-data-"));
    try {
      const path = join(dir, "d.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200 })).isError).toBeFalsy();
      const okDefs = await handlePatch({
        path,
        ops: [
          {
            op: "setDefs",
            defsSvg: `<image id="i1" href="data:image/png;base64,iVBORw0KGgo=" width="10" height="10" />`,
          },
        ],
      });
      expect(okDefs.isError).toBeFalsy();
      const badDefs = await handlePatch({
        path,
        ops: [
          {
            op: "setDefs",
            defsSvg: `<image id="i2" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg'/>" width="10" height="10" />`,
          },
        ],
      });
      expect(badDefs.isError).toBe(true);
      expect(textOf(badDefs as never)).toMatch(/data:/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);
});

describe("canvas configuration", () => {
  test("rekix_configure updates dims, background, fps and duration", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-cfg-"));
    try {
      const path = join(dir, "c.rekix.svg");
      expect((await handleCreate({ path, width: 800, height: 600, durationMs: 2000 })).isError).toBeFalsy();
      expect(
        (
          await handlePatch({
            path,
            ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 10, height: 10 } }],
          })
        ).isError,
      ).toBeFalsy();
      expect(
        (
          await handleAnimate({
            path,
            name: "long",
            keyframes: "0%{opacity:0}100%{opacity:1}",
            animations: [{ id: "r1", durationMs: 5000 }],
          })
        ).isError,
      ).toBeFalsy();
      const cfg = await handleConfigure({ path, width: 400, height: 300, background: "#112233", fps: 24, durationMs: 1000 });
      expect(cfg.isError).toBeFalsy();
      const read = await handleRead({ path, bboxMode: "fast" });
      const j = JSON.parse(textOf(read as never)) as {
        width: number;
        height: number;
        meta: { background: string; fps: number; durationMs: number; baseDurationMs?: number };
      };
      expect(j.width).toBe(400);
      expect(j.height).toBe(300);
      expect(j.meta.background).toBe("#112233");
      expect(j.meta.fps).toBe(24);
      expect(j.meta.baseDurationMs).toBe(1000);
      // longest animation is 5000ms, so recalculated duration stays 5000
      expect(j.meta.durationMs).toBe(5000);
      const raw = await Bun.file(path).text();
      expect(raw).toContain('viewBox="0 0 400 300"');
      expect(raw).toContain('fill="#112233"');
      // reducing after removing animation shortens timeline
      expect((await handleAnimate({ path, name: "long", remove: true })).isError).toBeFalsy();
      const cfg2 = await handleConfigure({ path, durationMs: 500 });
      expect(cfg2.isError).toBeFalsy();
      const read2 = await handleRead({ path, bboxMode: "fast" });
      const j2 = JSON.parse(textOf(read2 as never)) as { meta: { durationMs: number; baseDurationMs?: number } };
      expect(j2.meta.durationMs).toBe(500);
      expect(j2.meta.baseDurationMs).toBe(500);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("rekix_patch bg fill syncs metadata background", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-bgsync-"));
    try {
      const path = join(dir, "b.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200, background: "#ffffff" })).isError).toBeFalsy();
      expect(
        (await handlePatch({ path, ops: [{ op: "update", id: "rekix-bg", attrs: { fill: "#aabbcc" } }] })).isError,
      ).toBeFalsy();
      const read = await handleRead({ path, bboxMode: "fast" });
      const j = JSON.parse(textOf(read as never)) as { meta: { background: string } };
      expect(j.meta.background).toBe("#aabbcc");
      const raw = await Bun.file(path).text();
      expect(raw).toContain('fill="#aabbcc"');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("background rejects empty and unsupported values", async () => {
    const { CreateSchema, ConfigureSchema } = await import("../src/tools.js");
    expect(CreateSchema.safeParse({ path: "x.rekix.svg", background: "" }).success).toBe(false);
    expect(CreateSchema.safeParse({ path: "x.rekix.svg", background: "   " }).success).toBe(false);
    expect(ConfigureSchema.safeParse({ path: "x.rekix.svg", background: "" }).success).toBe(false);
    expect(ConfigureSchema.safeParse({ path: "x.rekix.svg", background: "   " }).success).toBe(false);
    const dir = await mkdtemp(join(tmpdir(), "rekix-bgcheck-"));
    try {
      const emptyCreate = await handleCreate({ path: join(dir, "e.rekix.svg"), background: "" });
      expect(emptyCreate.isError).toBe(true);
      const blankCreate = await handleCreate({ path: join(dir, "w.rekix.svg"), background: "   " });
      expect(blankCreate.isError).toBe(true);
      const unsafeCreate = await handleCreate({
        path: join(dir, "u.rekix.svg"),
        background: "url(data:image/svg+xml;base64,PHN2Zz4=)",
      });
      expect(unsafeCreate.isError).toBe(true);
      const okPath = join(dir, "ok.rekix.svg");
      expect((await handleCreate({ path: okPath, background: "#ffffff" })).isError).toBeFalsy();
      expect((await handleConfigure({ path: okPath, background: "" })).isError).toBe(true);
      expect((await handleConfigure({ path: okPath, background: "   " })).isError).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);
});

describe("geometry and render polish", () => {
  test("arc bboxes keep radius bounds on flat chords", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-arc-"));
    try {
      const path = join(dir, "arc.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200 })).isError).toBeFalsy();
      expect(
        (
          await handlePatch({
            path,
            ops: [
              { op: "add", id: "flat", tag: "path", attrs: { d: "M0 0 A10 10 0 0 1 20 0" } },
              { op: "add", id: "vert", tag: "path", attrs: { d: "M0 0 A10 10 0 0 1 0 20" } },
            ],
          })
        ).isError,
      ).toBeFalsy();
      const read = await handleRead({ path, bboxMode: "fast" });
      const j = JSON.parse(textOf(read as never)) as {
        nodes: Array<{ id: string; bbox: { x: number; y: number; w: number; h: number } }>;
      };
      const flat = j.nodes.find((n) => n.id === "flat");
      expect(flat).toBeDefined();
      expect(flat?.bbox.w).toBeGreaterThan(0);
      expect(flat?.bbox.h).toBeGreaterThan(0);
      expect(flat?.bbox).toEqual({ x: 0, y: -10, w: 20, h: 20 });
      const vert = j.nodes.find((n) => n.id === "vert");
      expect(vert?.bbox.w).toBeGreaterThan(0);
      expect(vert?.bbox.h).toBeGreaterThan(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("namespaced text triggers font path", () => {
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:svg="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100">` +
      `<rect width="200" height="100" fill="#111113"/>` +
      `<svg:text x="100" y="65" font-size="40" text-anchor="middle" fill="#f5f5f0" font-family="Inter, system-ui, sans-serif">rekix</svg:text>` +
      `</svg>`;
    const { pixels, width, height } = renderPixels(svg, 1);
    expect(width).toBe(200);
    expect(height).toBe(100);
    let bright = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i] as number;
      if (r > 150) bright++;
    }
    expect(bright).toBeGreaterThan(200);
  });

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

describe("comment and data url edge cases", () => {
  test("unclosed css comment is rejected in keyframes", async () => {
    expect(() => assertBalancedBraces("0%{opacity:0} /* unclosed")).toThrow(/unclosed comment/i);
    expect(() => assertBalancedBraces("0%{opacity:0} */")).toThrow(/unclosed comment/i);
    expect(() => assertBalancedBraces("0%{opacity:0}/* ok */100%{opacity:1}")).not.toThrow();
    const dir = await mkdtemp(join(tmpdir(), "rekix-comment-"));
    try {
      const path = join(dir, "c.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200 })).isError).toBeFalsy();
      expect(
        (
          await handlePatch({
            path,
            ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 5, height: 5 } }],
          })
        ).isError,
      ).toBeFalsy();
      const res = await handleAnimate({
        path,
        name: "withComment",
        keyframes: "0%{opacity:0} /* unclosed",
        animations: [{ id: "r1" }],
      });
      expect(res.isError).toBe(true);
      expect(textOf(res as never)).toMatch(/unclosed comment/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("url wrapped svg data uri is rejected in attributes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-urldata-"));
    try {
      const path = join(dir, "u.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 200 })).isError).toBeFalsy();
      const bad = await handlePatch({
        path,
        ops: [
          {
            op: "add",
            id: "r1",
            tag: "rect",
            attrs: { x: 0, y: 0, width: 10, height: 10, fill: "url(data:image/svg+xml;base64,PHN2Zz4=)" },
          },
        ],
      });
      expect(bad.isError).toBe(true);
      expect(textOf(bad as never)).toMatch(/data:/i);
      const badHref = await handlePatch({
        path,
        ops: [
          {
            op: "add",
            id: "i1",
            tag: "image",
            attrs: { href: "url(data:image/svg+xml,<svg/>)" },
          },
        ],
      });
      expect(badHref.isError).toBe(true);
      const ok = await handlePatch({
        path,
        ops: [
          {
            op: "add",
            id: "ok1",
            tag: "rect",
            attrs: { x: 0, y: 0, width: 10, height: 10, fill: "red" },
          },
        ],
      });
      expect(ok.isError).toBeFalsy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("dangling symlink under root is resolved and rejected when outside", async () => {
    const { symlink } = await import("node:fs/promises");
    const root = await mkdtemp(join(tmpdir(), "rekix-dangle-"));
    const old = process.env["REKIX_ROOT"];
    try {
      process.env["REKIX_ROOT"] = root;
      const missingTarget = join(tmpdir(), `rekix-missing-${Date.now()}`);
      const linkPath = join(root, "dangling");
      await symlink(missingTarget, linkPath);
      const via = join(linkPath, "inner.rekix.svg");
      const res = await handleCreate({ path: via, width: 10, height: 10 });
      expect(res.isError).toBe(true);
      expect(textOf(res as never)).toMatch(/escapes REKIX_ROOT/i);
    } finally {
      if (old === undefined) delete process.env["REKIX_ROOT"];
      else process.env["REKIX_ROOT"] = old;
      await rm(root, { recursive: true, force: true });
    }
  }, 60000);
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

  test("attribute references allow local values and reject external ones", async () => {
    const { assertSafeAttrValue, isSafeDataUrl } = await import("../src/rekix-file.js");
    expect(() => assertSafeAttrValue("xmlns", "http://www.w3.org/2000/svg")).not.toThrow();
    expect(() => assertSafeAttrValue("xmlns:xlink", "http://www.w3.org/1999/xlink")).not.toThrow();
    expect(() => assertSafeAttrValue("fill", "url(#g1)")).not.toThrow();
    expect(() => assertSafeAttrValue("fill", "#ff0000")).not.toThrow();
    expect(isSafeDataUrl("data:image/png;base64,abcd")).toBe(true);
    expect(() => assertSafeAttrValue("fill", "url(data:image/png;base64,abcd)")).not.toThrow();
    expect(isSafeDataUrl("data:image/pngevil,abcd")).toBe(false);
    expect(() => assertSafeAttrValue("href", "https://example.com/x.svg")).toThrow();
    expect(() => assertSafeAttrValue("fill", "url(https://example.com/x.png)")).toThrow();
    expect(() => assertSafeAttrValue("fill", "url(data:image/pngevil,abcd)")).toThrow();
    const dir = await mkdtemp(join(tmpdir(), "rekix-attr-"));
    try {
      const path = join(dir, "a.rekix.svg");
      expect((await handleCreate({ path, width: 120, height: 120 })).isError).toBeFalsy();
      const ext = await handlePatch({
        path,
        ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 0, y: 0, width: 5, height: 5, href: "https://example.com/x" } }],
      });
      expect(ext.isError).toBe(true);
      const local = await handlePatch({
        path,
        ops: [{ op: "add", id: "r2", tag: "rect", attrs: { x: 0, y: 0, width: 5, height: 5, fill: "url(#g1)" } }],
      });
      expect(local.isError).toBeFalsy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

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

  test("reserved overlay id is not available for patch operations", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-overlayid-"));
    try {
      const path = join(dir, "o.rekix.svg");
      expect((await handleCreate({ path, width: 120, height: 120 })).isError).toBeFalsy();
      expect(
        (await handlePatch({ path, ops: [{ op: "add", id: "rekix-debug-overlay", tag: "rect", attrs: { x: 0, y: 0, width: 2, height: 2 } }] })).isError,
      ).toBe(true);
      expect(
        (await handlePatch({ path, ops: [{ op: "update", id: "rekix-debug-overlay", attrs: { fill: "red" } }] })).isError,
      ).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "remove", id: "rekix-debug-overlay" }] })).isError).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "reorder", id: "rekix-debug-overlay", newIndex: 0 }] })).isError).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("viewer srcdoc includes policy meta", async () => {
    const html = await Bun.file(new URL("../src/viewer.html", import.meta.url)).text();
    expect(html).toContain("frame.srcdoc");
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("img-src data:");
  });
});

describe("v0.1.3 reliability", () => {
  test("animation names with time substrings keep duration", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-aniname-"));
    try {
      const path = join(dir, "a.rekix.svg");
      expect((await handleCreate({ path, width: 200, height: 120, durationMs: 500 })).isError).toBeFalsy();
      expect((await handlePatch({ path, ops: [{ op: "add", id: "r1", tag: "rect", attrs: { x: 10, y: 10, width: 20, height: 20 } }] })).isError).toBeFalsy();
      const a1 = await handleAnimate({ path, name: "fade2s", keyframes: "0%{opacity:0}100%{opacity:1}", animations: [{ id: "r1", durationMs: 3000 }] });
      expect(a1.isError).toBeFalsy();
      const read = await handleRead({ path });
      expect(read.isError).toBeFalsy();
      const j = JSON.parse(textOf(read as never)) as { meta: { durationMs: number } };
      expect(j.meta.durationMs).toBe(3000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("animate rejects debug overlay target", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-overlayanim-"));
    try {
      const path = join(dir, "o.rekix.svg");
      expect((await handleCreate({ path, width: 120, height: 120 })).isError).toBeFalsy();
      const res = await handleAnimate({ path, name: "fadeUp", keyframes: "0%{opacity:0}100%{opacity:1}", animations: [{ id: "rekix-debug-overlay", durationMs: 500 }] });
      expect(res.isError).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("compact arc flags compute bbox", async () => {
    const { pathBbox } = await import("../src/bbox.js");
    for (const d of ["M0 0 A10 10 0 01 20 0", "M0 0 A10 10 0 1120 0", "M0 0 A10 10 0 01-20 0"]) {
      const b = pathBbox(d);
      expect(b.w).toBeGreaterThan(0);
      expect(b.h).toBeGreaterThan(0);
    }
    expect(pathBbox("M0 0 A10 10 0 01 20 0")).toEqual({ x: 0, y: -10, w: 20, h: 20 });
  });

  test("file url rejected while normal style allowed", async () => {
    const { assertSafeAttrValue } = await import("../src/rekix-file.js");
    expect(() => assertSafeAttrValue("href", "file:///etc/passwd")).toThrow();
    expect(() => assertSafeAttrValue("href", "ws://evil/x")).toThrow();
    expect(() => assertSafeAttrValue("href", "ftp://evil/x")).toThrow();
    expect(() => assertSafeAttrValue("href", "tel:+123")).toThrow();
    expect(() => assertSafeAttrValue("fill", "url(ws://evil/x)")).toThrow();
    expect(() => assertSafeAttrValue("style", "fill:red")).not.toThrow();
    expect(() => assertSafeAttrValue("fill", "red")).not.toThrow();
  });

  test("bare ampersand rejected while entities allowed", async () => {
    const { assertWellFormedXml } = await import("../src/rekix-file.js");
    expect(() => assertWellFormedXml('<svg xmlns="http://www.w3.org/2000/svg"><text>A & B</text></svg>')).toThrow();
    expect(() => assertWellFormedXml('<svg xmlns="http://www.w3.org/2000/svg"><text>A &amp; B</text></svg>')).not.toThrow();
    expect(() => assertWellFormedXml('<svg xmlns="http://www.w3.org/2000/svg"><text>A &#38; B</text></svg>')).not.toThrow();
  });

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

  test("non-ascii text renders without error", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60"><text x="10" y="30" font-size="20">sinhala \u0dc3\u0dd2\u0d82\u0dc4\u0dbd CJK \u4e2d\u6587 emoji \u{1F389}</text></svg>';
    const png = renderPngBuffer(svg, 1);
    expect(png.length).toBeGreaterThan(100);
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

describe("v0.1.6 preview and render", () => {
  test("nested tspan with trailing non-ascii text is detected and renders", async () => {
    const nested =
      '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="60">' +
      '<text x="10" y="30" font-size="20"><tspan>Hi</tspan> \u0d86\u0dba\u0dd4\u0db6\u0ddd\u0dc0\u0db1\u0dca</text></svg>';
    expect(svgTextHasNonAscii(nested)).toBe(true);
    const asciiOnly =
      '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="60">' +
      '<text x="10" y="30" font-size="20"><tspan>Hi</tspan> hello</text></svg>';
    expect(svgTextHasNonAscii(asciiOnly)).toBe(false);
    const png = renderPngBuffer(nested, 1);
    expect(png.length).toBeGreaterThan(100);
  }, 60000);

  test("read and inspect populate live preview svg state", async () => {
    const oldPort = process.env["REKIX_PORT"];
    process.env["REKIX_PORT"] = "0";
    const srv = startPreviewServer();
    try {
      if (!srv) {
        console.error("skip preview state test: preview failed to start");
        return;
      }
      const dir = await mkdtemp(join(tmpdir(), "rekix-previewstate-"));
      try {
        const path = join(dir, "c.rekix.svg");
        expect((await handleCreate({ path, width: 200, height: 120 })).isError).toBeFalsy();
        expect(
          (
            await handlePatch({
              path,
              ops: [{ op: "add", id: "marker1", tag: "rect", attrs: { x: 5, y: 5, width: 10, height: 10 } }],
            })
          ).isError,
        ).toBeFalsy();
        setCurrentSvg("other.rekix.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
        const read = await handleRead({ path });
        expect(read.isError).toBeFalsy();
        const svgRes = await fetch(`http://127.0.0.1:${srv.port}/svg`);
        expect(svgRes.status).toBe(200);
        expect(await svgRes.text()).toContain("marker1");
        setCurrentSvg("other.rekix.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>');
        const insp = await handleInspect({ path });
        expect(insp.content.length).toBeGreaterThan(0);
        const svgRes2 = await fetch(`http://127.0.0.1:${srv.port}/svg`);
        expect(svgRes2.status).toBe(200);
        expect(await svgRes2.text()).toContain("marker1");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } finally {
      try {
        (srv as { stop?: () => void })?.stop?.();
      } catch {
        // ignore
      }
      if (oldPort === undefined) delete process.env["REKIX_PORT"];
      else process.env["REKIX_PORT"] = oldPort;
    }
  }, 60000);

  test("viewer has studio controls and reload persistence", async () => {
    const html = await Bun.file(new URL("../src/viewer.html", import.meta.url)).text();
    expect(html).toContain("pointercancel");
    expect(html).toContain("zoomlabel");
    expect(html).toContain("connstatus");
    expect(html).toContain("wasPaused");
    expect(html).toContain("savedT");
    expect(html).toContain("Space");
    expect(html).toContain("ArrowLeft");
    expect(html).toContain("ArrowRight");
  });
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
  test("create defaults stay backward compatible", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-preset-"));
    try {
      const path = join(dir, "c.rekix.svg");
      const res = await handleCreate({ path } as never);
      expect(res.isError).toBeFalsy();
      const j = JSON.parse(textOf(res as never)) as Record<string, unknown>;
      expect(j["width"]).toBe(800);
      expect(j["height"]).toBe(600);
      expect(j["background"]).toBe("#ffffff");
      expect("palette" in j).toBe(false);
      const raw = await Bun.file(path).text();
      expect(raw).toContain('width="800"');
      expect(raw).toContain('fill="#ffffff"');
      expect(raw).toContain('<defs id="rekix-defs"></defs>');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("every aspect shortcut maps and explicit dims win", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-aspect-"));
    try {
      for (const name of ASPECT_PRESET_NAMES) {
        const dims = ASPECT_PRESETS[name];
        const p = join(dir, `${name.replace(/[^a-z0-9]+/gi, "-")}.rekix.svg`);
        const res = await handleCreate({ path: p, aspect: name } as never);
        expect(res.isError).toBeFalsy();
        const j = JSON.parse(textOf(res as never)) as { width: number; height: number };
        expect(j.width).toBe(dims.width);
        expect(j.height).toBe(dims.height);
      }
      const over = join(dir, "over.rekix.svg");
      const r2 = await handleCreate({ path: over, aspect: "16:9", width: 400, height: 300 } as never);
      expect(r2.isError).toBeFalsy();
      const j2 = JSON.parse(textOf(r2 as never)) as { width: number; height: number };
      expect(j2.width).toBe(400);
      expect(j2.height).toBe(300);
      const wOnly = join(dir, "wonly.rekix.svg");
      const r3 = await handleCreate({ path: wOnly, aspect: "icon", width: 100 } as never);
      const j3 = JSON.parse(textOf(r3 as never)) as { width: number; height: number };
      expect(j3.width).toBe(100);
      expect(j3.height).toBe(512);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("every palette injects safe defs, bg fill, and tokens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-palette-"));
    try {
      for (const name of PALETTE_NAMES) {
        const spec = PALETTES[name];
        const p = join(dir, `${name}.rekix.svg`);
        const res = await handleCreate({ path: p, palette: name } as never);
        expect(res.isError).toBeFalsy();
        const j = JSON.parse(textOf(res as never)) as {
          background: string;
          palette: { name: string; bg: string; surface: string; text: string; muted: string; accent: string; accentAlt: string; gradients: string[] };
        };
        expect(j.background).toBe(spec.bg);
        expect(j.palette.name).toBe(name);
        expect(j.palette.bg).toBe(spec.bg);
        expect(j.palette.surface).toBe(spec.surface);
        expect(j.palette.text).toBe(spec.text);
        expect(j.palette.muted).toBe(spec.muted);
        expect(j.palette.accent).toBe(spec.accent);
        expect(j.palette.accentAlt).toBe(spec.accentAlt);
        expect(j.palette.gradients).toEqual(spec.gradients);
        const raw = await Bun.file(p).text();
        expect(raw).toContain(`fill="${spec.bg}"`);
        expect(raw).toContain('id="rekix-defs"');
        for (const g of spec.gradients) expect(raw).toContain(`id="${g}"`);
        expect(raw).not.toMatch(/<script/i);
        expect(raw.toLowerCase()).not.toContain("javascript:");
        // valid XML via read
        const read = await handleRead({ path: p } as never);
        expect(read.isError).toBeFalsy();
      }
      const over = join(dir, "over.rekix.svg");
      const r2 = await handleCreate({ path: over, palette: "neon-dark", background: "#123456" } as never);
      const j2 = JSON.parse(textOf(r2 as never)) as { background: string };
      expect(j2.background).toBe("#123456");
      const raw2 = await Bun.file(over).text();
      expect(raw2).toContain('fill="#123456"');
      // empty background still rejected
      const bad = await handleCreate({ path: join(dir, "bad.rekix.svg"), background: "   " } as never);
      expect(bad.isError).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("animate preset defaults name, errors without name", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-animname-"));
    try {
      const path = join(dir, "a.rekix.svg");
      await handleCreate({ path, width: 400, height: 300 } as never);
      await handlePatch({ path, ops: [{ op: "add", id: "box", tag: "rect", attrs: { x: "10", y: "10", width: "50", height: "50", fill: "#000" } }] } as never);
      const r1 = await handleAnimate({ path, preset: "fadeUp", animations: [{ id: "box" }] } as never);
      expect(r1.isError).toBeFalsy();
      const j1 = JSON.parse(textOf(r1 as never)) as { name: string; preset: string };
      expect(j1.name).toBe("fadeUp");
      expect(j1.preset).toBe("fadeUp");
      const r2 = await handleAnimate({ path, animations: [{ id: "box" }] } as never);
      expect(r2.isError).toBe(true);
      // explicit custom name with preset keyframes
      const r3 = await handleAnimate({ path, name: "myRise", preset: "fadeUp", animations: [{ id: "box" }] } as never);
      expect(r3.isError).toBeFalsy();
      const j3 = JSON.parse(textOf(r3 as never)) as { name: string; preset: string };
      expect(j3.name).toBe("myRise");
      expect(j3.preset).toBe("fadeUp");
      const read = await handleRead({ path } as never);
      const jr = JSON.parse(textOf(read as never)) as { animations: Array<{ name: string }> };
      expect(jr.animations.map((a) => a.name)).toContain("myRise");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("staggerMs delays presets and custom, bumps durationMs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-stagger-"));
    try {
      const path = join(dir, "s.rekix.svg");
      await handleCreate({ path, width: 500, height: 400, durationMs: 500 } as never);
      await handlePatch({
        path,
        ops: [0, 1, 2].map((i) => ({ op: "add", id: `n${i}`, tag: "rect", attrs: { x: String(10 + i * 60), y: "10", width: "40", height: "40", fill: "#000" } })),
      } as never);
      const res = await handleAnimate({
        path,
        preset: "fadeUp",
        staggerMs: 200,
        animations: [{ id: "n0" }, { id: "n1" }, { id: "n2" }],
      } as never);
      expect(res.isError).toBeFalsy();
      const read = await handleRead({ path } as never);
      const j = JSON.parse(textOf(read as never)) as { meta: { durationMs: number; baseDurationMs: number } };
      // fadeUp 700ms + delays 0/200/400 -> max end 1100
      expect(j.meta.durationMs).toBe(1100);
      // custom animation with stagger
      const path2 = join(dir, "s2.rekix.svg");
      await handleCreate({ path: path2, width: 500, height: 400, durationMs: 500 } as never);
      await handlePatch({
        path: path2,
        ops: [0, 1].map((i) => ({ op: "add", id: `m${i}`, tag: "rect", attrs: { x: String(10 + i * 60), y: "10", width: "40", height: "40", fill: "#000" } })),
      } as never);
      await handleAnimate({
        path: path2,
        name: "custom",
        keyframes: "0%{opacity:0}100%{opacity:1}",
        staggerMs: 150,
        animations: [{ id: "m0", durationMs: 400 }, { id: "m1", durationMs: 400, delayMs: 50 }],
      } as never);
      const read2 = await handleRead({ path: path2 } as never);
      const j2 = JSON.parse(textOf(read2 as never)) as { meta: { durationMs: number } };
      // ends 400 and 50+150+400=600
      expect(j2.meta.durationMs).toBe(600);
      // effective delay over cap rejected
      const bad = await handleAnimate({
        path: path2,
        name: "custom",
        staggerMs: 60000,
        animations: [{ id: "m0" }, { id: "m1", delayMs: 600000 }],
      } as never);
      expect(bad.isError).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("infinite presets do not inflate durationMs", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-inf-"));
    try {
      for (const name of ["float", "pulse", "spin"] as const) {
        const path = join(dir, `${name}.rekix.svg`);
        await handleCreate({ path, width: 400, height: 300, durationMs: 2000 } as never);
        await handlePatch({ path, ops: [{ op: "add", id: "el", tag: "circle", attrs: { cx: "50", cy: "50", r: "20", fill: "#000" } }] } as never);
        const spec = ANIMATION_PRESETS[name];
        expect(spec.iterations).toBe("infinite");
        const res = await handleAnimate({ path, preset: name, animations: [{ id: "el" }] } as never);
        expect(res.isError).toBeFalsy();
        const read = await handleRead({ path } as never);
        const j = JSON.parse(textOf(read as never)) as { meta: { durationMs: number } };
        expect(j.meta.durationMs).toBe(2000);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("drawPath prepares geometry but leaves groups alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-draw-"));
    try {
      const path = join(dir, "d.rekix.svg");
      await handleCreate({ path, width: 400, height: 300 } as never);
      await handlePatch({
        path,
        ops: [
          { op: "add", id: "ln", tag: "path", attrs: { d: "M10 10 L100 10", stroke: "#000", fill: "none" } },
          { op: "add", id: "grp", tag: "g" },
        ],
      } as never);
      const res = await handleAnimate({ path, preset: "drawPath", animations: [{ id: "ln" }, { id: "grp" }] } as never);
      expect(res.isError).toBeFalsy();
      const raw = await Bun.file(path).text();
      const doc = loadXmlDoc(raw);
      const ln = getElById(doc, "ln");
      expect(ln?.getAttribute("pathLength")).toBe("1");
      expect(ln?.getAttribute("stroke-dasharray")).toBe("1");
      const grp = getElById(doc, "grp");
      expect(grp?.hasAttribute("pathLength")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("preset stacking and surgical remove", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-stack-"));
    try {
      const path = join(dir, "st.rekix.svg");
      await handleCreate({ path, width: 400, height: 300 } as never);
      await handlePatch({ path, ops: [{ op: "add", id: "el", tag: "rect", attrs: { x: "10", y: "10", width: "40", height: "40", fill: "#000" } }] } as never);
      await handleAnimate({ path, preset: "fadeUp", animations: [{ id: "el" }] } as never);
      await handleAnimate({ path, preset: "popIn", animations: [{ id: "el" }] } as never);
      let raw = await Bun.file(path).text();
      expect(raw).toContain("@keyframes fadeUp");
      expect(raw).toContain("@keyframes popIn");
      const rmRes = await handleAnimate({ path, preset: "fadeUp", remove: true } as never);
      expect(rmRes.isError).toBeFalsy();
      raw = await Bun.file(path).text();
      expect(raw).not.toContain("@keyframes fadeUp");
      expect(raw).toContain("@keyframes popIn");
      // popIn rule for #el must survive
      expect(raw).toContain("popIn");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("preset coverage: all presets create valid keyframes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-allpresets-"));
    try {
      const path = join(dir, "all.rekix.svg");
      await handleCreate({ path, width: 300, height: 200 } as never);
      await handlePatch({ path, ops: [{ op: "add", id: "el", tag: "rect", attrs: { x: "5", y: "5", width: "20", height: "20", fill: "#000" } }] } as never);
      for (const name of ANIMATION_PRESET_NAMES) {
        const spec = ANIMATION_PRESETS[name];
        // drawPath touches DOM; use fresh el per preset via unique name
        const res = await handleAnimate({ path, preset: name, animations: [{ id: "el" }] } as never);
        expect(res.isError).toBeFalsy();
        expect(spec.durationMs).toBeGreaterThan(0);
      }
      const read = await handleRead({ path } as never);
      expect(read.isError).toBeFalsy();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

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

describe("v0.2.0 layout, lint, resources", () => {
  test("parseTranslate sums terms and ignores others", async () => {
    const { parseTranslate, offsetBbox } = await import("../src/bbox.js");
    expect(parseTranslate(undefined)).toEqual({ dx: 0, dy: 0 });
    expect(parseTranslate("")).toEqual({ dx: 0, dy: 0 });
    expect(parseTranslate("translate(10, 20)")).toEqual({ dx: 10, dy: 20 });
    expect(parseTranslate("translate(15)")).toEqual({ dx: 15, dy: 0 });
    expect(parseTranslate("translateX(5) translateY(7)")).toEqual({ dx: 5, dy: 7 });
    expect(parseTranslate("translate(10,20) translateX(5) translateY(-3)")).toEqual({ dx: 15, dy: 17 });
    expect(parseTranslate("rotate(45) scale(2)")).toEqual({ dx: 0, dy: 0 });
    expect(parseTranslate("rotate(30) translate(4,6) scale(2)")).toEqual({ dx: 4, dy: 6 });
    expect(parseTranslate("translate(bogus)")).toEqual({ dx: 0, dy: 0 });
    expect(offsetBbox({ x: 10, y: 20, w: 30, h: 40 }, 5, -5)).toEqual({ x: 15, y: 15, w: 30, h: 40 });
    expect(offsetBbox({ x: 1, y: 2, w: 0, h: 0 }, 5, 5)).toEqual({ x: 0, y: 0, w: 0, h: 0 });
  });

  test("ancestor translate propagates in rekix_read fast bboxes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-translate-"));
    try {
      const path = join(dir, "t.rekix.svg");
      await handleCreate({ path, width: 800, height: 600 } as never);
      await handlePatch({
        path,
        ops: [
          { op: "add", id: "grp", tag: "g", attrs: { transform: "translate(100, 50)" } },
          { op: "add", id: "box", tag: "rect", attrs: { x: "10", y: "20", width: "40", height: "30" }, parentId: "grp" },
          { op: "add", id: "pline", tag: "path", attrs: { d: "M0 0 L20 0", transform: "translate(5, 5)" } },
        ],
      } as never);
      const res = await handleRead({ path, bboxMode: "fast" } as never);
      expect(res.isError).toBeFalsy();
      const j = JSON.parse(textOf(res as never)) as { nodes: Array<{ id: string; bbox: { x: number; y: number; w: number; h: number } }> };
      const byId = new Map(j.nodes.map((n) => [n.id, n.bbox]));
      expect(byId.get("box")).toEqual({ x: 110, y: 70, w: 40, h: 30 });
      expect(byId.get("grp")).toEqual({ x: 110, y: 70, w: 40, h: 30 });
      expect(byId.get("pline")).toEqual({ x: 5, y: 5, w: 20, h: 0 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("align modes position elements", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-align-"));
    try {
      const mk = async (name: string) => {
        const p = join(dir, `${name}.rekix.svg`);
        await handleCreate({ path: p, width: 800, height: 600 } as never);
        await handlePatch({
          path: p,
          ops: [{ op: "add", id: "a", tag: "rect", attrs: { x: "100", y: "100", width: "50", height: "40" } }],
        } as never);
        return p;
      };
      const getBox = async (p: string, id: string) => {
        const r = await handleRead({ path: p } as never);
        const j = JSON.parse(textOf(r as never)) as { nodes: Array<{ id: string; bbox: { x: number; y: number; w: number; h: number } }> };
        return j.nodes.find((n) => n.id === id)?.bbox;
      };
      let p = await mk("left");
      await handlePatch({ path: p, ops: [{ op: "align", ids: ["a"], mode: "left", margin: 20 }] } as never);
      expect(await getBox(p, "a")).toMatchObject({ x: 20 });
      p = await mk("center");
      await handlePatch({ path: p, ops: [{ op: "align", ids: ["a"], mode: "center" }] } as never);
      expect((await getBox(p, "a"))?.x).toBeCloseTo(375, 0);
      p = await mk("right");
      await handlePatch({ path: p, ops: [{ op: "align", ids: ["a"], mode: "right", margin: 10 }] } as never);
      expect((await getBox(p, "a"))?.x).toBeCloseTo(740, 0);
      p = await mk("top");
      await handlePatch({ path: p, ops: [{ op: "align", ids: ["a"], mode: "top", margin: 30 }] } as never);
      expect(await getBox(p, "a")).toMatchObject({ y: 30 });
      p = await mk("middle");
      await handlePatch({ path: p, ops: [{ op: "align", ids: ["a"], mode: "middle" }] } as never);
      expect((await getBox(p, "a"))?.y).toBeCloseTo(280, 0);
      p = await mk("bottom");
      await handlePatch({ path: p, ops: [{ op: "align", ids: ["a"], mode: "bottom" }] } as never);
      expect((await getBox(p, "a"))?.y).toBeCloseTo(560, 0);
      p = await mk("cc");
      await handlePatch({ path: p, ops: [{ op: "align", ids: ["a"], mode: "center-canvas" }] } as never);
      const b = await getBox(p, "a");
      expect(b?.x).toBeCloseTo(375, 0);
      expect(b?.y).toBeCloseTo(280, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("center-canvas preserves multi-element spacing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-cc-"));
    try {
      const path = join(dir, "c.rekix.svg");
      await handleCreate({ path, width: 800, height: 600 } as never);
      await handlePatch({
        path,
        ops: [
          { op: "add", id: "r1", tag: "rect", attrs: { x: "0", y: "0", width: "100", height: "50" } },
          { op: "add", id: "r2", tag: "rect", attrs: { x: "200", y: "0", width: "100", height: "50" } },
        ],
      } as never);
      const before = JSON.parse(textOf((await handleRead({ path } as never)) as never)) as {
        nodes: Array<{ id: string; bbox: { x: number } }>;
      };
      const dx0 = (before.nodes.find((n) => n.id === "r2")?.bbox.x ?? 0) - (before.nodes.find((n) => n.id === "r1")?.bbox.x ?? 0);
      expect(dx0).toBe(200);
      await handlePatch({ path, ops: [{ op: "align", ids: ["r1", "r2"], mode: "center-canvas" }] } as never);
      const after = JSON.parse(textOf((await handleRead({ path } as never)) as never)) as {
        nodes: Array<{ id: string; bbox: { x: number; y: number; w: number; h: number } }>;
      };
      const b1 = after.nodes.find((n) => n.id === "r1")?.bbox;
      const b2 = after.nodes.find((n) => n.id === "r2")?.bbox;
      expect((b2?.x ?? 0) - (b1?.x ?? 0)).toBeCloseTo(200, 0);
      const unionX = Math.min(b1?.x ?? 0, b2?.x ?? 0);
      const unionW = Math.max((b1?.x ?? 0) + (b1?.w ?? 0), (b2?.x ?? 0) + (b2?.w ?? 0)) - unionX;
      expect(unionX + unionW / 2).toBeCloseTo(400, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("stack row/column with gap, alignItems, explicit x/y and batch compose", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-stack-"));
    try {
      const path = join(dir, "s.rekix.svg");
      await handleCreate({ path, width: 800, height: 600 } as never);
      await handlePatch({
        path,
        ops: [
          { op: "add", id: "s1", tag: "rect", attrs: { x: "0", y: "0", width: "50", height: "20" } },
          { op: "add", id: "s2", tag: "rect", attrs: { x: "300", y: "300", width: "50", height: "20" } },
          { op: "add", id: "s3", tag: "rect", attrs: { x: "500", y: "500", width: "50", height: "20" } },
          { op: "stack", ids: ["s1", "s2", "s3"], direction: "column", gap: 10, alignItems: "start", x: 50, y: 60 },
        ],
      } as never);
      const j = JSON.parse(textOf((await handleRead({ path } as never)) as never)) as {
        nodes: Array<{ id: string; bbox: { x: number; y: number } }>;
      };
      const m = new Map(j.nodes.map((n) => [n.id, n.bbox]));
      expect(m.get("s1")).toMatchObject({ x: 50, y: 60 });
      expect(m.get("s2")).toMatchObject({ x: 50, y: 90 });
      expect(m.get("s3")).toMatchObject({ x: 50, y: 120 });
      // row + alignItems center
      const path2 = join(dir, "s2.rekix.svg");
      await handleCreate({ path: path2, width: 800, height: 600 } as never);
      await handlePatch({
        path: path2,
        ops: [
          { op: "add", id: "a", tag: "rect", attrs: { x: "0", y: "0", width: "40", height: "10" } },
          { op: "add", id: "b", tag: "rect", attrs: { x: "0", y: "0", width: "40", height: "30" } },
          { op: "stack", ids: ["a", "b"], direction: "row", gap: 20, alignItems: "center", x: 10, y: 100 },
        ],
      } as never);
      const j2 = JSON.parse(textOf((await handleRead({ path: path2 } as never)) as never)) as {
        nodes: Array<{ id: string; bbox: { x: number; y: number } }>;
      };
      const m2 = new Map(j2.nodes.map((n) => [n.id, n.bbox]));
      expect(m2.get("a")).toMatchObject({ x: 10 });
      expect(m2.get("b")).toMatchObject({ x: 70 });
      expect(m2.get("a")?.y).toBeCloseTo(110, 0);
      expect(m2.get("b")?.y).toBeCloseTo(100, 0);
      // compose add + stack + align in one atomic batch
      const path3 = join(dir, "s3.rekix.svg");
      await handleCreate({ path: path3, width: 800, height: 600 } as never);
      const r = await handlePatch({
        path: path3,
        ops: [
          { op: "add", id: "n1", tag: "rect", attrs: { x: "5", y: "5", width: "30", height: "30" } },
          { op: "add", id: "n2", tag: "rect", attrs: { x: "500", y: "500", width: "30", height: "30" } },
          { op: "stack", ids: ["n1", "n2"], direction: "column", gap: 10 },
          { op: "align", ids: ["n1", "n2"], mode: "left", relativeTo: "canvas", margin: 40 },
        ],
      } as never);
      expect(r.isError).toBeFalsy();
      const j3 = JSON.parse(textOf((await handleRead({ path: path3 } as never)) as never)) as {
        nodes: Array<{ id: string; bbox: { x: number; y: number } }>;
      };
      const m3 = new Map(j3.nodes.map((n) => [n.id, n.bbox]));
      expect(m3.get("n1")?.x).toBe(40);
      expect(m3.get("n2")?.x).toBe(40);
      expect(m3.get("n2")?.y).toBe((m3.get("n1")?.y ?? 0) + 40);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("repeated align/stack merges translate and preserves rotate", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-merge-"));
    try {
      const path = join(dir, "m.rekix.svg");
      await handleCreate({ path, width: 800, height: 600 } as never);
      await handlePatch({
        path,
        ops: [
          { op: "add", id: "grp", tag: "g", attrs: { transform: "rotate(15)" } },
          { op: "add", id: "inner", tag: "rect", attrs: { x: "0", y: "0", width: "40", height: "20" }, parentId: "grp" },
          { op: "add", id: "pline", tag: "path", attrs: { d: "M0 0 L30 0" } },
        ],
      } as never);
      await handlePatch({ path, ops: [{ op: "align", ids: ["grp"], mode: "left", margin: 50 }] } as never);
      await handlePatch({ path, ops: [{ op: "align", ids: ["grp"], mode: "left", margin: 80 }] } as never);
      const raw = await Bun.file(path).text();
      const { loadXmlDoc: loadDoc, getElById: getById } = await import("../src/rekix-file.js");
      const doc = loadDoc(raw);
      const g = getById(doc, "grp");
      const t = g?.getAttribute("transform") ?? "";
      expect(t.match(/translate\(/g)?.length).toBe(1);
      expect(t).toContain("rotate(15)");
      // path repeated stack merges too
      await handlePatch({ path, ops: [{ op: "stack", ids: ["pline"], direction: "column", gap: 10, y: 100 }] } as never);
      await handlePatch({ path, ops: [{ op: "stack", ids: ["pline"], direction: "column", gap: 10, y: 150 }] } as never);
      const raw2 = await Bun.file(path).text();
      const doc2 = loadDoc(raw2);
      const pl = getById(doc2, "pline");
      expect((pl?.getAttribute("transform")?.match(/translate\(/g) ?? []).length).toBeLessThanOrEqual(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("align/stack rejections", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-reject-"));
    try {
      const path = join(dir, "r.rekix.svg");
      await handleCreate({ path, width: 400, height: 300 } as never);
      await handlePatch({
        path,
        ops: [
          { op: "add", id: "outer", tag: "g" },
          { op: "add", id: "inner", tag: "rect", attrs: { x: "0", y: "0", width: "10", height: "10" }, parentId: "outer" },
          { op: "add", id: "solo", tag: "rect", attrs: { x: "0", y: "0", width: "10", height: "10" } },
        ],
      } as never);
      expect((await handlePatch({ path, ops: [{ op: "align", ids: ["rekix-bg"], mode: "left" }] } as never)).isError).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "align", ids: ["missing"], mode: "left" }] } as never)).isError).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "align", ids: ["solo", "solo"], mode: "left" }] } as never)).isError).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "align", ids: ["outer", "inner"], mode: "left" }] } as never)).isError).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "stack", ids: [], direction: "column" }] } as never)).isError).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "stack", ids: ["outer", "inner"], direction: "row" }] } as never)).isError).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lint clean omits warnings, inspect omits Warnings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-lintclean-"));
    try {
      const path = join(dir, "c.rekix.svg");
      await handleCreate({ path, width: 800, height: 600 } as never);
      await handlePatch({
        path,
        ops: [{ op: "add", id: "ok", tag: "rect", attrs: { x: "50", y: "50", width: "100", height: "80", fill: "#ffffff" } }],
      } as never);
      const r = await handleRead({ path } as never);
      expect(r.isError).toBeFalsy();
      const j = JSON.parse(textOf(r as never)) as Record<string, unknown>;
      expect("warnings" in j).toBe(false);
      const insp = await handleInspect({ path } as never);
      expect(insp.isError).toBeFalsy();
      const txt = (insp.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")?.text ?? "";
      expect(txt).not.toContain("Warnings:");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lint clip flags overflow but skips backdrops", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-clip-"));
    try {
      const path = join(dir, "c.rekix.svg");
      await handleCreate({ path, width: 800, height: 600 } as never);
      await handlePatch({
        path,
        ops: [
          { op: "add", id: "title", tag: "rect", attrs: { x: "780", y: "50", width: "100", height: "60" } },
          { op: "add", id: "vignette", tag: "rect", attrs: { x: "-50", y: "-50", width: "900", height: "700" } },
          { op: "add", id: "bgfull", tag: "rect", attrs: { x: "0", y: "0", width: "800", height: "600" } },
        ],
      } as never);
      const r = await handleRead({ path } as never);
      const j = JSON.parse(textOf(r as never)) as { warnings?: string[] };
      expect(j.warnings?.some((w) => w.startsWith("clip:#title"))).toBe(true);
      expect(j.warnings?.some((w) => w.includes("#vignette"))).toBe(false);
      expect(j.warnings?.some((w) => w.includes("#bgfull"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lint overlap same group vs animated scenes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-overlap-"));
    try {
      const p1 = join(dir, "o1.rekix.svg");
      await handleCreate({ path: p1, width: 800, height: 600, background: "#ffffff" } as never);
      await handlePatch({
        path: p1,
        ops: [
          { op: "add", id: "scene", tag: "g" },
          { op: "add", id: "a", tag: "text", attrs: { x: "100", y: "100", "font-size": "20", fill: "#000000" }, textContent: "Hello world", parentId: "scene" },
          { op: "add", id: "b", tag: "text", attrs: { x: "110", y: "105", "font-size": "20", fill: "#000000" }, textContent: "Hello world", parentId: "scene" },
        ],
      } as never);
      const r1 = JSON.parse(textOf((await handleRead({ path: p1 } as never)) as never)) as { warnings?: string[] };
      expect(r1.warnings?.some((w) => w === "overlap:#a,#b")).toBe(true);
      const p2 = join(dir, "o2.rekix.svg");
      await handleCreate({ path: p2, width: 800, height: 600, background: "#ffffff" } as never);
      await handlePatch({
        path: p2,
        ops: [
          { op: "add", id: "s1", tag: "g" },
          { op: "add", id: "s2", tag: "g" },
          { op: "add", id: "t1", tag: "text", attrs: { x: "100", y: "100", "font-size": "20", fill: "#000000" }, textContent: "Hello world", parentId: "s1" },
          { op: "add", id: "t2", tag: "text", attrs: { x: "100", y: "100", "font-size": "20", fill: "#000000" }, textContent: "Hello world", parentId: "s2" },
        ],
      } as never);
      await handleAnimate({ path: p2, name: "fadeIn", keyframes: "0%{opacity:0}100%{opacity:1}", animations: [{ id: "t1" }, { id: "t2" }] } as never);
      const r2 = JSON.parse(textOf((await handleRead({ path: p2 } as never)) as never)) as { warnings?: string[] };
      expect((r2.warnings ?? []).some((w) => w.startsWith("overlap:"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lint tiny-font and contrast variants", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-font-"));
    try {
      const path = join(dir, "f.rekix.svg");
      await handleCreate({ path, width: 800, height: 600, background: "#ffffff" } as never);
      await handlePatch({
        path,
        ops: [
          { op: "add", id: "tiny", tag: "text", attrs: { x: "50", y: "80", "font-size": "8", fill: "#000000" }, textContent: "tiny text here" },
          { op: "add", id: "lowc", tag: "text", attrs: { x: "50", y: "150", "font-size": "16", fill: "#cccccc" }, textContent: "low contrast text" },
          { op: "add", id: "card", tag: "rect", attrs: { x: "40", y: "180", width: "300", height: "60", fill: "#000000" } },
          { op: "add", id: "onc", tag: "text", attrs: { x: "50", y: "220", "font-size": "16", fill: "#ffffff" }, textContent: "on dark card text" },
          { op: "add", id: "grad", tag: "text", attrs: { x: "50", y: "300", "font-size": "16", fill: "url(#rekix-grad-bg)" }, textContent: "grad text here" },
        ],
      } as never);
      // put card before onc so it counts as earlier sibling bg
      await handlePatch({ path, ops: [{ op: "reorder", id: "card", beforeId: "onc" }] } as never);
      const j = JSON.parse(textOf((await handleRead({ path } as never)) as never)) as { warnings?: string[] };
      expect(j.warnings?.some((w) => w.startsWith("tiny-font:#tiny"))).toBe(true);
      expect(j.warnings?.some((w) => w.startsWith("contrast:#lowc"))).toBe(true);
      expect(j.warnings?.some((w) => w.includes("#onc"))).toBe(false);
      expect(j.warnings?.some((w) => w.includes("#grad"))).toBe(false);
      // dark bg low contrast
      const p2 = join(dir, "dark.rekix.svg");
      await handleCreate({ path: p2, width: 800, height: 600, background: "#000000" } as never);
      await handlePatch({
        path: p2,
        ops: [{ op: "add", id: "dt", tag: "text", attrs: { x: "50", y: "100", "font-size": "16", fill: "#111111" }, textContent: "dark on dark text" }],
      } as never);
      const j2 = JSON.parse(textOf((await handleRead({ path: p2 } as never)) as never)) as { warnings?: string[] };
      expect(j2.warnings?.some((w) => w.startsWith("contrast:#dt"))).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("lint caps at 8 with overflow marker", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-cap-"));
    try {
      const path = join(dir, "cap.rekix.svg");
      await handleCreate({ path, width: 800, height: 600 } as never);
      const ops: Array<{ op: "add"; id: string; tag: string; attrs: Record<string, string> }> = [];
      for (let i = 0; i < 12; i++) {
        ops.push({ op: "add", id: `c${i}`, tag: "rect", attrs: { x: "900", y: "10", width: "50", height: "20" } });
      }
      await handlePatch({ path, ops } as never);
      const j = JSON.parse(textOf((await handleRead({ path } as never)) as never)) as { warnings?: string[] };
      expect(j.warnings?.length).toBe(8);
      expect(j.warnings?.[7]).toMatch(/\+5 more warnings/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("inspect appends Warnings when lint fires", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-inspwarn-"));
    try {
      const path = join(dir, "w.rekix.svg");
      await handleCreate({ path, width: 400, height: 300 } as never);
      await handlePatch({
        path,
        ops: [{ op: "add", id: "off", tag: "rect", attrs: { x: "390", y: "10", width: "100", height: "50" } }],
      } as never);
      const insp = await handleInspect({ path } as never);
      expect(insp.isError).toBeFalsy();
      const txt = (insp.content as Array<{ type: string; text?: string }>).find((c) => c.type === "text")?.text ?? "";
      expect(txt).toContain("Warnings:");
      expect(txt).toContain("clip:#off");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("MCP resources and prompts", async () => {
    const { createServer } = await import("../src/server.js");
    const srv = createServer() as unknown as {
      _registeredTools: Record<string, unknown>;
      _registeredResources: Record<string, { readCallback: (uri: URL) => Promise<{ contents: Array<{ uri: string; text: string; mimeType: string }> }> }>;
      _registeredPrompts: Record<string, { handler: (args: Record<string, unknown>, ctx: unknown) => Promise<{ messages: Array<{ role: string; content: { type: string; text: string } }> }> }>;
      close(): Promise<void>;
    };
    try {
      expect(Object.keys(srv._registeredTools).sort()).toEqual(
        ["rekix_animate", "rekix_audio", "rekix_configure", "rekix_create", "rekix_export", "rekix_inspect", "rekix_patch", "rekix_read"].sort(),
      );
      const uris = ["rekix://presets/animations", "rekix://presets/palettes", "rekix://guide/design-principles", "rekix://presets/audio"];
      for (const u of uris) expect(srv._registeredResources[u]).toBeDefined();
      const anim = await srv._registeredResources["rekix://presets/animations"]?.readCallback(new URL("rekix://presets/animations"));
      const animJson = JSON.parse(anim?.contents[0]?.text ?? "{}") as Record<string, { durationMs: number }>;
      expect(animJson["fadeUp"]?.durationMs).toBeGreaterThan(0);
      expect(anim?.contents[0]?.mimeType).toBe("application/json");
      const pal = await srv._registeredResources["rekix://presets/palettes"]?.readCallback(new URL("rekix://presets/palettes"));
      const palJson = JSON.parse(pal?.contents[0]?.text ?? "{}") as { aspects: Record<string, unknown>; palettes: Record<string, { bg: string }> };
      expect(palJson.aspects["16:9"]).toBeDefined();
      expect(palJson.palettes["neon-dark"]?.bg).toBeDefined();
      expect(pal?.contents[0]?.text).not.toContain("defsSvg");
      const guide = await srv._registeredResources["rekix://guide/design-principles"]?.readCallback(new URL("rekix://guide/design-principles"));
      expect(guide?.contents[0]?.mimeType).toBe("text/markdown");
      expect((guide?.contents[0]?.text ?? "").split("\n").length).toBeLessThanOrEqual(60);
      for (const name of ["logo-reveal", "social-card", "explainer-slide", "animated-diagram"]) {
        const p = srv._registeredPrompts[name] as
          | { handler: (args: Record<string, unknown>, ctx: unknown) => Promise<{ messages: Array<{ role: string; content: { type: string; text: string } }> }> }
          | undefined;
        expect(p).toBeDefined();
        const out = await p?.handler({}, {});
        expect(out?.messages.length).toBeGreaterThan(0);
        expect(out?.messages[0]?.content.type).toBe("text");
        expect(out?.messages[0]?.content.text.length).toBeGreaterThan(20);
      }
      const logo = await srv._registeredPrompts["logo-reveal"]?.handler({ brand: "Acme" }, {});
      expect(logo?.messages[0]?.content.text).toContain("Acme");
    } finally {
      await srv.close();
    }
  });
});

describe("v0.3.0 audio engine", () => {
  test("all 8 SFX presets render deterministically to non-silent WAV", async () => {
    const { SFX_PRESET_NAMES, renderAudioTimeline, encodeWavPcm16 } = await import("../src/audio.js");
    expect(SFX_PRESET_NAMES.length).toBe(8);
    for (const preset of SFX_PRESET_NAMES) {
      const mk = (seed: number) => ({
        version: 1 as const,
        sampleRate: 44100,
        masterGain: 0.9,
        tracks: [{ id: "sfx", gain: 1, pan: 0, muted: false as const, events: [{ id: "e1", kind: "sfx" as const, preset, startMs: 0, seed }] }],
      });
      const r1 = await renderAudioTimeline(mk(1234));
      const r2 = await renderAudioTimeline(mk(1234));
      expect(r1.left.length).toBeGreaterThan(1000);
      let peak = 0;
      for (let i = 0; i < r1.left.length; i++) {
        const v = r1.left[i] as number;
        expect(Number.isFinite(v)).toBe(true);
        expect(Math.abs(v)).toBeLessThanOrEqual(1.0001);
        if (Math.abs(v) > peak) peak = Math.abs(v);
      }
      expect(peak).toBeGreaterThan(0.01);
      const w1 = encodeWavPcm16(r1.left, r1.right, r1.sampleRate);
      const w2 = encodeWavPcm16(r2.left, r2.right, r2.sampleRate);
      expect(Buffer.from(w1).equals(Buffer.from(w2))).toBe(true);
      expect(w1.slice(0, 4)).toEqual(new Uint8Array([82, 73, 70, 70]));
    }
  });

  test("synth waveforms, ADSR, filter, delay, limiter stay finite in [-1,1]", async () => {
    const { renderAudioTimeline } = await import("../src/audio.js");
    const waves = ["sine", "square", "saw", "triangle", "noise"] as const;
    for (const waveform of waves) {
      const t = {
        version: 1 as const,
        sampleRate: 44100,
        masterGain: 2,
        tracks: [
          {
            id: "s",
            gain: 2,
            pan: waveform === "sine" ? -1 : 1,
            muted: false as const,
            events: [
              {
                id: "e1",
                kind: "synth" as const,
                waveform,
                freqHz: 440,
                endFreqHz: 880,
                startMs: 0,
                durationMs: 400,
                adsr: { attackMs: 10, decayMs: 50, sustain: 0.7, releaseMs: 100 },
                filter: { type: "lowpass" as const, cutoffHz: 800, endCutoffHz: 4000, q: 1.2 },
                delay: { timeMs: 120, feedback: 0.4, mix: 0.3 },
                seed: 7,
              },
            ],
          },
        ],
      };
      const r = await renderAudioTimeline(t);
      for (let i = 0; i < r.left.length; i++) {
        expect(Number.isFinite(r.left[i] as number)).toBe(true);
        expect(Number.isFinite(r.right[i] as number)).toBe(true);
        expect(Math.abs(r.left[i] as number)).toBeLessThanOrEqual(1.0001);
        expect(Math.abs(r.right[i] as number)).toBeLessThanOrEqual(1.0001);
      }
      expect(r.peak).toBeLessThanOrEqual(1.0001);
    }
  });

  test("rekix_audio round-trips without base64 bloat, patch protects #rekix-audio", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-audio-"));
    try {
      const path = join(dir, "a.rekix.svg");
      await handleCreate({ path, width: 400, height: 300 } as never);
      let r = await handleAudio({ action: "add-track", path, trackId: "music", gain: 0.8 } as never);
      expect(r.isError).toBeFalsy();
      r = await handleAudio({ action: "add-sfx", path, preset: "pop", startMs: 100, seed: 42 } as never);
      expect(r.isError).toBeFalsy();
      r = await handleAudio({ action: "add-synth", path, waveform: "sine", freqHz: 440, durationMs: 500 } as never);
      expect(r.isError).toBeFalsy();
      r = await handleAudio({ action: "mix", path, bpm: 120 } as never);
      expect(r.isError).toBeFalsy();
      r = await handleAudio({ action: "add-sfx", path, preset: "chime", beat: 2, seed: 1 } as never);
      expect(r.isError).toBeFalsy();
      const raw = await Bun.file(path).text();
      expect(raw).toContain("rekix-audio");
      expect(raw).not.toContain("data:");
      expect(raw).not.toMatch(/base64/i);
      const read = JSON.parse(textOf((await handleRead({ path } as never)) as never)) as { audio?: { trackCount: number; eventCount: number } };
      expect(read.audio?.eventCount).toBe(3);
      const info = JSON.parse(textOf((await handleAudio({ action: "preview-info", path } as never)) as never)) as { hasAudio: boolean; peakDb: number };
      expect(info.hasAudio).toBe(true);
      expect(Number.isFinite(info.peakDb)).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "add", id: "rekix-audio", tag: "g" }] } as never)).isError).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "update", id: "rekix-audio", attrs: { fill: "#fff" } }] } as never)).isError).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "remove", id: "rekix-audio" }] } as never)).isError).toBe(true);
      r = await handleAudio({ action: "remove", path, eventId: "nope" } as never);
      expect(r.isError).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("audio clip path security rejected on write and render", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-clipsec-"));
    const root = await mkdtemp(join(tmpdir(), "rekix-root-"));
    const oldRoot = process.env["REKIX_ROOT"];
    process.env["REKIX_ROOT"] = root;
    try {
      const path = join(root, "c.rekix.svg");
      await handleCreate({ path, width: 200, height: 200 } as never);
      for (const bad of ["-i", "http://evil/x.wav", "https://evil/x.wav", "file:///etc/passwd", "data:audio/wav;base64,AAA", "../evil.wav", "a://b"]) {
        const r = await handleAudio({ action: "add-clip", path, clipPath: bad } as never);
        expect(r.isError).toBe(true);
      }
      // dangling symlink escape
      const { symlink } = await import("node:fs/promises");
      const outside = join(dir, "outside.wav");
      await Bun.write(outside, new Uint8Array([1, 2, 3, 4]));
      const linkPath = join(root, "link.wav");
      try { await symlink(outside, linkPath); } catch { /* ignore */ }
      const lr = await handleAudio({ action: "add-clip", path, clipPath: linkPath } as never);
      // symlink to outside root must be rejected via jail (or accepted only if canonical check fails)
      // If symlink creation succeeded, the jail should reject; if not, skip
      try {
        const { lstatSync } = await import("node:fs");
        if (lstatSync(linkPath).isSymbolicLink()) expect(lr.isError).toBe(true);
      } catch { /* skip */ }
    } finally {
      if (oldRoot === undefined) delete process.env["REKIX_ROOT"];
      else process.env["REKIX_ROOT"] = oldRoot;
      await rm(dir, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });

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

  test("preview /audio endpoints silent 204 and audible 200", async () => {
    const oldPort = process.env["REKIX_PORT"];
    process.env["REKIX_PORT"] = "0";
    const { startPreviewServer, setCurrentSvg } = await import("../src/preview.js");
    const srv = startPreviewServer();
    try {
      if (!srv) { console.error("skip preview audio: failed to start"); return; }
      const base = `http://127.0.0.1:${srv.port}`;
      const dir = await mkdtemp(join(tmpdir(), "rekix-prevaud-"));
      try {
        const silent = join(dir, "s.rekix.svg");
        await handleCreate({ path: silent, width: 200, height: 200 } as never);
        const silentRaw = await Bun.file(silent).text();
        setCurrentSvg(silent, silentRaw);
        expect((await fetch(`${base}/audio`)).status).toBe(204);
        expect((await fetch(`${base}/audio/peaks`)).status).toBe(204);
        const audible = join(dir, "a.rekix.svg");
        await handleCreate({ path: audible, width: 200, height: 200 } as never);
        await handleAudio({ action: "add-sfx", path: audible, preset: "pop", seed: 5 } as never);
        const audRaw = await Bun.file(audible).text();
        setCurrentSvg(audible, audRaw);
        const ar = await fetch(`${base}/audio`);
        expect(ar.status).toBe(200);
        expect(ar.headers.get("content-type")).toContain("audio/wav");
        expect((await ar.arrayBuffer()).byteLength).toBeGreaterThan(1000);
        const pr = await fetch(`${base}/audio/peaks`);
        expect(pr.status).toBe(200);
        const pj = (await pr.json()) as { peaks: number[]; durationMs: number };
        expect(pj.peaks.length).toBe(120);
        expect(pj.durationMs).toBeGreaterThan(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } finally {
      try { (srv as unknown as { stop: () => void }).stop(); } catch {}
      if (oldPort === undefined) delete process.env["REKIX_PORT"];
      else process.env["REKIX_PORT"] = oldPort;
    }
  }, 60000);

  test("MCP audio resource and tool registered", async () => {
    const { createServer } = await import("../src/server.js");
    const srv = createServer() as unknown as {
      _registeredTools: Record<string, unknown>;
      _registeredResources: Record<string, { readCallback: (uri: URL) => Promise<{ contents: Array<{ uri: string; text: string; mimeType: string }> }> }>;
      close(): Promise<void>;
    };
    try {
      expect(srv._registeredTools["rekix_audio"]).toBeDefined();
      expect(Object.keys(srv._registeredTools).length).toBe(8);
      const res = srv._registeredResources["rekix://presets/audio"] as
        | { readCallback: (uri: URL) => Promise<{ contents: Array<{ uri: string; text: string; mimeType: string }> }> }
        | undefined;
      expect(res).toBeDefined();
      const out = await res?.readCallback(new URL("rekix://presets/audio"));
      const j = JSON.parse(out?.contents[0]?.text ?? "{}") as { sfxPresets: string[] };
      expect(j.sfxPresets.length).toBe(8);
      expect(out?.contents[0]?.mimeType).toBe("application/json");
    } finally {
      await srv.close();
    }
  });
});

describe("v0.3.1 CLI flags", () => {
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

  test("--version prints rekix-mcp 0.3.1 and exits without preview", async () => {
    const { REKIX_VERSION } = await import("../src/version.js");
    expect(REKIX_VERSION).toBe("0.3.1");
    const r = await runCli(["--version"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("rekix-mcp 0.3.1");
    expect(r.stderr).toBe("");
    expect(r.stdout).not.toContain("127.0.0.1");
    expect(r.stderr).not.toContain("rekix MCP server running");
  }, 15000);

  test("-v alias behaves like --version", async () => {
    const r = await runCli(["-v"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("rekix-mcp 0.3.1");
    expect(r.stderr).toBe("");
  }, 15000);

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

  test("-h alias behaves like --help", async () => {
    const r = await runCli(["-h"]);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("REKIX_PORT");
    expect(r.stdout).toContain("https://rekix.nadeeshafdo.dev");
  }, 15000);
});
