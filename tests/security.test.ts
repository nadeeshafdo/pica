import { describe, expect, test, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeBrowser } from "../src/chromium.js";

import { handleAnimate, handleConfigure, handleCreate, handlePatch, handleRead } from "../src/tools.js";
import { getPreviewUrl, isAllowedOrigin, setCurrentSvg, startPreviewServer } from "../src/preview.js";

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  const first = res.content[0];
  if (!first || first.type !== "text") throw new Error("expected text content");
  return (first as { text: string }).text;
}

// File-level guard: no test block may ever exit leaving Chromium running.
afterAll(async () => {
  await closeBrowser().catch(() => undefined);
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
    const { mkdtemp: mkd, rm: rmf, symlink } = await import("node:fs/promises");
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

describe("input handling and bounds", () => {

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
