import { Hono } from "hono";
import { computeWaveformPeaks, encodeWavPcm16, hasAudibleAudio, parseAudioTimeline, renderAudioTimeline, timelineDurationMs } from "./audio.js";
import { loadXmlDoc, parseMeta } from "./rekix-file.js";

let lastSvgPath: string | null = null;
let lastSvgText: string | null = null;
const clients = new Set<{ send: (data: string) => void }>();

let activePreviewUrl: string | null = null;
let activeServer: unknown | null = null;

export function getPreviewUrl(): string | null {
  return activePreviewUrl;
}

function trackServer<T extends { port?: number; stop: (...args: never[]) => unknown }>(server: T): T {
  activeServer = server;
  activePreviewUrl = `http://127.0.0.1:${server.port as number}/`;
  const originalStop = (server.stop as (...args: never[]) => unknown).bind(server);
  server.stop = ((...args: never[]) => {
    try {
      return originalStop(...args);
    } finally {
      if (activeServer === server) {
        activeServer = null;
        activePreviewUrl = null;
      }
    }
  }) as T["stop"];
  return server;
}

export function setCurrentSvg(path: string, text: string): void {
  lastSvgPath = path;
  lastSvgText = text;
  const msg = JSON.stringify({ type: "reload", path });
  for (const c of clients) {
    try {
      c.send(msg);
    } catch {
      // remove closed client lazily
    }
  }
}

export async function notifyPreview(path: string): Promise<void> {
  try {
    const text = await Bun.file(path).text();
    setCurrentSvg(path, stripOverlaySafe(text));
  } catch (e) {
    console.error(`[rekix] preview notify failed for ${path}: ${String(e)}`);
  }
}

function stripOverlaySafe(svg: string): string {
  return svg.replace(/<g\s[^>]*id=["']rekix-debug-overlay["'][\s\S]*?<\/g\s*>/gi, "");
}

async function loadViewerHtml(): Promise<string> {
  const candidates = [
    new URL("./viewer.html", import.meta.url),
    new URL("../src/viewer.html", import.meta.url),
    new URL("../../src/viewer.html", import.meta.url),
  ];
  for (const u of candidates) {
    try {
      const f = Bun.file(u);
      if (await f.exists()) return await f.text();
    } catch {
      continue;
    }
  }
  return "<!doctype html><html><body><p>rekix preview: viewer.html missing</p></body></html>";
}

function isAllowedOrigin(origin: string | null, actualPort: number): boolean {
  if (!origin) return true;
  const allowed = new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);
  return allowed.has(origin);
}

let cachedAudioKey: string | null = null;
let cachedWav: Uint8Array | null = null;
let cachedPeaks: number[] = [];
let cachedAudioDurationMs = 0;

async function getCachedAudio(): Promise<{ wav: Uint8Array; peaks: number[]; durationMs: number } | null> {
  const text = lastSvgText;
  if (!text) return null;
  if (cachedAudioKey === text && cachedWav) {
    return { wav: cachedWav, peaks: cachedPeaks, durationMs: cachedAudioDurationMs };
  }
  let timeline = null;
  let doc = null;
  try {
    doc = loadXmlDoc(stripOverlaySafe(text));
    timeline = parseAudioTimeline(doc);
  } catch {
    return null;
  }
  if (!timeline || !hasAudibleAudio(timeline)) return null;
  let canvasMs = 0;
  try {
    canvasMs = parseMeta(doc).durationMs ?? 0;
  } catch {
    canvasMs = 0;
  }
  const durationMs = Math.min(600000, Math.max(timelineDurationMs(timeline), canvasMs));
  const rendered = await renderAudioTimeline(timeline, durationMs);
  const wav = encodeWavPcm16(rendered.left, rendered.right, rendered.sampleRate);
  const peaks = computeWaveformPeaks(rendered.left, rendered.right, 120);
  cachedAudioKey = text;
  cachedWav = wav;
  cachedPeaks = peaks;
  cachedAudioDurationMs = rendered.durationMs;
  return { wav, peaks, durationMs: rendered.durationMs };
}

export function startPreviewServer(): null | ReturnType<typeof Bun.serve> {
  const portRaw = process.env["REKIX_PORT"] ?? "4173";
  const port = Number.parseInt(portRaw, 10);
  const safePort = Number.isFinite(port) ? port : 4173;
  const app = new Hono();

  app.get("/", async (c) => {
    const html = await loadViewerHtml();
    c.header(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; media-src 'self' blob:; connect-src 'self' ws://127.0.0.1:* ws://localhost:*; object-src 'none'; frame-src 'self'; frame-ancestors 'none'",
    );
    return c.html(html);
  });
  app.get("/svg", (c) => {
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; sandbox",
    );
    if (!lastSvgText) {
      return c.text("No .rekix.svg written yet in this session.", 404);
    }
    c.header("X-Rekix-Path", lastSvgPath ?? "");
    c.header("Cache-Control", "no-store");
    return c.text(lastSvgText, 200, { "Content-Type": "image/svg+xml" });
  });
  app.get("/audio", async (c) => {
    if (!lastSvgText) return new Response(null, { status: 204 });
    try {
      const cached = await getCachedAudio();
      if (!cached) return new Response(null, { status: 204 });
      return new Response(cached.wav as unknown as BodyInit, {
        status: 200,
        headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store" },
      });
    } catch (e) {
      console.error(`[rekix] preview /audio failed: ${String(e)}`);
      return c.text("Audio render failed.", 500);
    }
  });
  app.get("/audio/peaks", async (c) => {
    if (!lastSvgText) return new Response(null, { status: 204 });
    try {
      const cached = await getCachedAudio();
      if (!cached) return new Response(null, { status: 204 });
      c.header("Cache-Control", "no-store");
      return c.json({ peaks: cached.peaks, durationMs: cached.durationMs });
    } catch (e) {
      console.error(`[rekix] preview /audio/peaks failed: ${String(e)}`);
      return c.text("Audio peaks failed.", 500);
    }
  });

  const serveWith = (listenPort: number) =>
    Bun.serve({
      port: listenPort,
      hostname: "127.0.0.1",
      fetch(req, srv) {
        const url = new URL(req.url);
        if (url.pathname === "/ws") {
          const origin = req.headers.get("origin");
          const actualPort = (srv as unknown as { port?: number }).port ?? listenPort;
          if (!isAllowedOrigin(origin, actualPort)) {
            return new Response("Forbidden.", { status: 403 });
          }
          const ok = srv.upgrade(req);
          if (!ok) return new Response("WebSocket upgrade failed.", { status: 426 });
          return undefined as unknown as Response;
        }
        return app.fetch(req);
      },
      websocket: {
        open(ws) {
          clients.add(ws as unknown as { send: (data: string) => void });
          try {
            (ws as unknown as { send: (d: string) => void }).send(
              JSON.stringify({ type: "hello", path: lastSvgPath }),
            );
          } catch {
            // ignore
          }
        },
        message(_ws, _msg) {
          // no-op: viewer is read-only
        },
        close(ws) {
          clients.delete(ws as unknown as { send: (data: string) => void });
        },
      },
    });

  try {
    const server = serveWith(safePort);
    console.error(`[rekix] preview at http://127.0.0.1:${server.port}/`);
    return trackServer(server);
  } catch (e) {
    console.error(`[rekix] preview port ${safePort} busy, trying ephemeral port: ${String(e)}`);
    try {
      const fallback = serveWith(0);
      console.error(`[rekix] preview at http://127.0.0.1:${fallback.port}/`);
      return trackServer(fallback);
    } catch (e2) {
      console.error(`[rekix] preview server failed to start: ${String(e2)}`);
      return null;
    }
  }
}

export { isAllowedOrigin };
