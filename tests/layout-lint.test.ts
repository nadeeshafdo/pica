import { describe, expect, test, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeBrowser, isAllowedRequestUrl } from "../src/chromium.js";

import { assertBalancedBraces, isSafeDataUrl, normalizeCssForCheck } from "../src/rekix-file.js";
import { renderPixels } from "../src/render.js";
import { handleAnimate, handleCreate, handleInspect, handlePatch, handleRead } from "../src/tools.js";


function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  const first = res.content[0];
  if (!first || first.type !== "text") throw new Error("expected text content");
  return (first as { text: string }).text;
}

// File-level guard: no test block may ever exit leaving Chromium running.
afterAll(async () => {
  await closeBrowser().catch(() => undefined);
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
