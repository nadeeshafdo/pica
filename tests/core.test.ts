import { describe, expect, test, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeBrowser } from "../src/chromium.js";
import {
  ANIMATION_PRESET_NAMES,
  ANIMATION_PRESETS,
  ASPECT_PRESET_NAMES,
  ASPECT_PRESETS,
  PALETTE_NAMES,
  PALETTES,
} from "../src/presets.js";
import { loadXmlDoc, getElById } from "../src/rekix-file.js";
import { renderPngBuffer, svgTextHasNonAscii } from "../src/render.js";
import {
  handleAnimate,
  handleConfigure,
  handleCreate,
  handleInspect,
  handlePatch,
  handleRead,
} from "../src/tools.js";
import { setCurrentSvg, startPreviewServer } from "../src/preview.js";

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  const first = res.content[0];
  if (!first || first.type !== "text") throw new Error("expected text content");
  return (first as { text: string }).text;
}

// File-level guard: no test block may ever exit leaving Chromium running.
afterAll(async () => {
  await closeBrowser().catch(() => undefined);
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

  test("non-ascii text renders without error", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="60"><text x="10" y="30" font-size="20">sinhala \u0dc3\u0dd2\u0d82\u0dc4\u0dbd CJK \u4e2d\u6587 emoji \u{1F389}</text></svg>';
    const png = renderPngBuffer(svg, 1);
    expect(png.length).toBeGreaterThan(100);
  }, 60000);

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

});

