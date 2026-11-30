import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { lstatSync, rmSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { assertSafeSvgTree, isSafeDataUrl, loadXmlDoc, type Bbox } from "./rekix-file.js";

const CHROME_CANDIDATES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];

export function findChromeBinary(): string | null {
  const env = process.env["CHROME_PATH"] ?? process.env["CHROMIUM_PATH"];
  if (env) {
    // Trusted-operator override only; NUL bytes are never valid in paths.
    if (env.includes(String.fromCharCode(0))) return null;
    return env;
  }
  const w = (Bun as unknown as { which?: (bin: string) => string | null }).which;
  if (typeof w === "function") {
    for (const c of CHROME_CANDIDATES) {
      try {
        const p = w(c);
        if (p) return p;
      } catch {
        continue;
      }
    }
    return null;
  }
  return null;
}

export function chromeMissingMessage(): string {
  return (
    `Chromium not found in PATH (looked for ${CHROME_CANDIDATES.join(", ")}). ` +
    `Install chromium (e.g. apt install chromium) or set CHROME_PATH to use exact bboxes, timed inspection, and animated export.`
  );
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class CdpConn {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, Array<(params: unknown) => void>>();
  closed = false;

  constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.onmessage = (ev: MessageEvent) => {
      let msg: {
        id?: number;
        result?: unknown;
        error?: { message?: string };
        method?: string;
        params?: unknown;
      };
      try {
        msg = JSON.parse(String(ev.data)) as typeof msg;
      } catch {
        return;
      }
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) {
          p.reject(new Error(`CDP error: ${msg.error.message ?? "unknown"}`));
        } else {
          p.resolve(msg.result);
        }
        return;
      }
      if (msg.method) {
        const arr = this.listeners.get(msg.method);
        if (arr) {
          for (const fn of [...arr]) {
            try {
              fn(msg.params);
            } catch {
              // ignore listener errors
            }
          }
        }
      }
    };
    this.ws.onclose = () => {
      this.closed = true;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error("CDP connection closed."));
      }
      this.pending.clear();
    };
    this.ws.onerror = () => {
      // errors surface via close/reject paths
    };
  }

  static async connect(url: string): Promise<CdpConn> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out connecting to Chromium DevTools.")), 10000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("Failed to connect to Chromium DevTools WebSocket."));
      };
    });
    return new CdpConn(ws);
  }

  on(method: string, fn: (params: unknown) => void): void {
    const arr = this.listeners.get(method) ?? [];
    arr.push(fn);
    this.listeners.set(method, arr);
  }

  off(method: string, fn: (params: unknown) => void): void {
    const arr = this.listeners.get(method);
    if (!arr) return;
    const i = arr.indexOf(fn);
    if (i >= 0) arr.splice(i, 1);
    if (arr.length === 0) this.listeners.delete(method);
  }

  once(method: string, fn: (params: unknown) => void): void {
    const wrap = (p: unknown) => {
      this.off(method, wrap);
      fn(p);
    };
    this.on(method, wrap);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<unknown> {
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) payload["sessionId"] = sessionId;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout waiting for ${method}.`));
        }
      }, 20000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (e) {
        const p = this.pending.get(id);
        if (p) {
          this.pending.delete(id);
          clearTimeout(p.timer);
        }
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

let browserProc: ChildProcess | null = null;
let browserPid: number | null = null;
let browserConn: CdpConn | null = null;
let pageSessionId: string | null = null;
let pageTargetId: string | null = null;
let browserUserDir: string | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let lastTouchMs = 0;
const IDLE_MS = 30000;
let starting: Promise<void> | null = null;
let sigHooked = false;
const activeStderrDrains = new Set<() => void>();

// Serialize all CDP page work so concurrent tool calls (e.g.
// Promise.all([inspect(t=100), inspect(t=400)])) never race on the
// shared pageSessionId.
let cdpQueue: Promise<void> = Promise.resolve();

function withCdpLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = cdpQueue.then(fn, fn);
  // Keep the chain alive even if this unit rejects.
  cdpQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function removeUserDirSync(dir: string | null): void {
  if (!dir || !isExpectedChromeTempDir(dir)) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

/**
 * Gate temp-dir removal to the expected mkdtemp prefix and to real
 * directories (never a symlink). Narrow the rm -rf blast radius so a
 * swapped path can never widen deletion.
 */
function isExpectedChromeTempDir(dir: string): boolean {
  if (basename(dir).startsWith("rekix-chrome-") !== true) return false;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch {
    return false;
  }
  return true;
}

function hookSignals(): void {
  if (sigHooked) return;
  sigHooked = true;
  // Synchronous-only exit cleanup. SIGINT/SIGTERM handling lives in the
  // stdio entrypoint (src/index.ts); this module must not swallow signals
  // or keep the process alive for library and test callers.
  process.on("exit", () => {
    const pid = browserPid;
    const dir = browserUserDir;
    const proc = browserProc;
    browserPid = null;
    browserUserDir = null;
    browserProc = null;
    if (pid !== null && !isPidGroupGone(pid, proc)) {
      killProcessTree(pid, "SIGKILL", proc);
    }
    removeUserDirSync(dir);
  });
}

function touchIdle(): void {
  hookSignals();
  lastTouchMs = Date.now();
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    void withCdpLock(async () => {
      if (lastTouchMs === 0) return;
      if (Date.now() - lastTouchMs < IDLE_MS - 250) return;
      await closeBrowser().catch((e) => console.error(`[rekix] browser idle cleanup failed: ${String(e)}`));
    }).catch((e) => console.error(`[rekix] browser idle cleanup failed: ${String(e)}`));
  }, IDLE_MS);
  if (typeof (idleTimer as unknown as { unref?: () => void }).unref === "function") {
    (idleTimer as unknown as { unref: () => void }).unref();
  }
}

type SpawnProc = ChildProcess;

type KillableProc = Pick<ChildProcess, "kill">;

/**
 * Kill an entire Chromium process group. On POSIX the browser is spawned
 * detached (pgid === pid), so signaling the negative pid reaches the
 * browser, zygotes, renderers, GPU process, and crashpad together.
 * Falls back to the single pid, then proc.kill(); ignores ESRCH.
 */
function killProcessTree(pid: number | undefined, signal: NodeJS.Signals | number, proc?: KillableProc | null): void {
  if (typeof pid === "number" && Number.isInteger(pid) && pid > 1 && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch (e) {
      const code = (e as { code?: string } | null)?.code;
      if (code === "ESRCH") {
        // Entire group already reaped.
        return;
      }
      // Group signal unsupported here: fall back to the single pid.
      try {
        process.kill(pid, signal);
        return;
      } catch {
        // fall through to proc.kill() below
      }
    }
  }
  try {
    proc?.kill(signal);
  } catch {
    // ignore
  }
}

/** True when no process group (POSIX) or browser child (Windows) remains. */
function isPidGroupGone(pid: number | undefined, proc: SpawnProc | null): boolean {
  if (pid === undefined) return true;
  if (process.platform === "win32") {
    return proc === null || proc.exitCode !== null || proc.signalCode !== null;
  }
  try {
    process.kill(-pid, 0);
    return false;
  } catch (e) {
    return (e as { code?: string } | null)?.code === "ESRCH";
  }
}

async function waitForProcExit(proc: SpawnProc, timeoutMs: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return true;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        proc.off("exit", onExit);
      } catch {
        // ignore
      }
      resolve(false);
    }, timeoutMs);
    const onExit = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    try {
      proc.once("exit", onExit);
    } catch {
      clearTimeout(timer);
      resolve(proc.exitCode !== null || proc.signalCode !== null);
    }
  });
}

async function terminateProc(proc: SpawnProc | null): Promise<void> {
  for (const cleanup of [...activeStderrDrains]) {
    activeStderrDrains.delete(cleanup);
    try {
      cleanup();
    } catch {
      // ignore
    }
  }
  if (!proc) return;
  killProcessTree(proc.pid, "SIGTERM", proc);
  const exited = await waitForProcExit(proc, 2000);
  // Final sweep only when something may still be alive: skip the SIGKILL
  // when our direct child reaped AND no group remains, so a reused
  // pid/pgid can never be signaled.
  const childReaped = proc.exitCode !== null || proc.signalCode !== null;
  if (!childReaped || !isPidGroupGone(proc.pid, proc)) {
    killProcessTree(proc.pid, "SIGKILL", proc);
  }
  if (!exited) {
    await waitForProcExit(proc, 1000);
  }
}

async function removeDirWithRetry(dir: string | null): Promise<void> {
  if (!dir || !isExpectedChromeTempDir(dir)) return;
  for (let attempt = 0; attempt < 5; attempt++) {
    // Re-gate every iteration so a swapped path can never enter rm -rf.
    if (!isExpectedChromeTempDir(dir)) return;
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      // fall through to existence check and retry
    }
    if (!dirStillPresent(dir)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  // Re-gate the final sweep as well.
  if (!isExpectedChromeTempDir(dir)) return;
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // best effort; locked files already had 5 retries with backoff
  }
}

/** Presence probe that never follows symlinks. */
function dirStillPresent(dir: string): boolean {
  try {
    lstatSync(dir);
    return true;
  } catch {
    return false;
  }
}

export async function closeBrowser(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  lastTouchMs = 0;
  const conn = browserConn;
  browserConn = null;
  pageSessionId = null;
  pageTargetId = null;
  if (conn && !conn.closed) {
    try {
      await Promise.race([
        conn.send("Browser.close", {}).catch(() => undefined),
        new Promise((r) => setTimeout(r, 500)),
      ]);
    } catch {
      // ignore
    }
  }
  try {
    conn?.close();
  } catch {
    // ignore
  }
  const proc = browserProc;
  browserProc = null;
  browserPid = null;
  const dir = browserUserDir;
  browserUserDir = null;
  if (proc) {
    await terminateProc(proc).catch(() => undefined);
  }
  if (dir) {
    await removeDirWithRetry(dir).catch(() => undefined);
  }
}

async function readBrowserEndpoint(proc: SpawnProc): Promise<string> {
  const stderr = proc.stderr;
  if (!stderr) {
    throw new Error("Failed to read Chromium stderr for DevTools endpoint.");
  }
  const errStream: NodeJS.ReadableStream = stderr;
  return await new Promise<string>((resolve, reject) => {
    const dec = new TextDecoder();
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      try {
        errStream.off("data", onData);
      } catch {
        // ignore
      }
      reject(
        new Error(
          "Timed out waiting for Chromium DevTools endpoint. Is chromium installed and runnable? If the sandbox is restricted, set REKIX_CHROME_NO_SANDBOX=1.",
        ),
      );
    }, 30000);
    const cleanupListeners = (): void => {
      clearTimeout(timer);
      try {
        proc.off("exit", onEarlyExit);
      } catch {
        // ignore
      }
      try {
        proc.off("error", onSpawnError);
      } catch {
        // ignore
      }
    };
    const onEarlyExit = (code: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      try {
        errStream.off("data", onData);
      } catch {
        // ignore
      }
      reject(new Error(`Chromium exited before publishing a DevTools endpoint (code ${String(code)}, signal ${String(signal)}).`));
    };
    const onSpawnError = (e: Error): void => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      try {
        errStream.off("data", onData);
      } catch {
        // ignore
      }
      reject(new Error(`Failed to spawn Chromium: ${e instanceof Error ? e.message : String(e)}`));
    };
    const onData = (chunk: unknown): void => {
      if (settled) return;
      try {
        buf += typeof chunk === "string" ? chunk : dec.decode(chunk as Uint8Array, { stream: true });
      } catch {
        // ignore undecodable chunk
      }
      if (buf.length > 65536) buf = buf.slice(-65536);
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m?.[1]) {
        const endpoint = m[1];
        settled = true;
        cleanupListeners();
        // Keep draining stderr in the background so a full pipe never
        // blocks Chromium; torn down by terminateProc or process exit.
        function onProcExit(): void {
          drainCleanup();
          activeStderrDrains.delete(drainCleanup);
        }
        function drainCleanup(): void {
          try {
            errStream.off("data", onData);
          } catch {
            // ignore
          }
          try {
            proc.off("exit", onProcExit);
          } catch {
            // ignore
          }
        }
        activeStderrDrains.add(drainCleanup);
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.once("exit", onProcExit);
        } else {
          onProcExit();
        }
        resolve(endpoint);
      }
    };
    errStream.on("data", onData);
    proc.once("exit", onEarlyExit);
    proc.once("error", onSpawnError);
  });
}

export function isAllowedRequestUrl(url: string): boolean {
  if (url === "about:blank") return true;
  const lower = url.toLowerCase().replace(/[\x00-\x20\x7F]+/g, "");
  if (lower.startsWith("data:")) {
    return isSafeDataUrl(lower);
  }
  return false;
}

async function enableFetchBlocking(): Promise<void> {
  if (!browserConn || !pageSessionId) return;
  const conn = browserConn;
  const session = pageSessionId;
  try {
    await conn.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, session);
  } catch {
    return;
  }
  conn.on("Fetch.requestPaused", (params: unknown) => {
    void (async () => {
      try {
        const p = params as { requestId?: string; request?: { url?: string } };
        const requestId = p.requestId;
        const url = p.request?.url ?? "";
        if (!requestId) return;
        if (isAllowedRequestUrl(url)) {
          await conn.send("Fetch.continueRequest", { requestId }, session).catch(() => undefined);
        } else {
          await conn
            .send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, session)
            .catch(() => undefined);
        }
      } catch {
        // ignore
      }
    })();
  });
}

async function startBrowser(): Promise<void> {
  if (browserConn && !browserConn.closed && pageSessionId) {
    touchIdle();
    return;
  }
  // Stale connection (crashed socket): clean up before relaunch.
  if (browserConn?.closed) {
    await closeBrowser().catch(() => undefined);
  }
  if (starting) {
    await starting;
    return;
  }
  starting = (async () => {
    const bin = findChromeBinary();
    if (!bin) throw new Error(chromeMissingMessage());
    const userDir = await mkdtemp(join(tmpdir(), "rekix-chrome-"));
    browserUserDir = userDir;
    const baseArgs = [
      "--headless",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--mute-audio",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDir}`,
      "about:blank",
    ];
    const envNoSandbox = process.env["REKIX_CHROME_NO_SANDBOX"] === "1";
    const withSandboxArgs = baseArgs;
    const noSandboxArgs = ["--headless", "--no-sandbox", ...baseArgs.slice(1)];
    const attempts = envNoSandbox ? [noSandboxArgs] : [withSandboxArgs, noSandboxArgs];
    let lastError: unknown = null;
    for (let attempt = 0; attempt < attempts.length; attempt++) {
      const args = attempts[attempt] as string[];
      browserProc = spawn(bin, args, {
        stdio: ["ignore", "ignore", "pipe"],
        detached: process.platform !== "win32",
      });
      browserPid = browserProc.pid ?? null;
      try {
        const endpoint = await readBrowserEndpoint(browserProc);
        browserConn = await CdpConn.connect(endpoint);
        const created = (await browserConn.send("Target.createTarget", { url: "about:blank" })) as {
          targetId?: string;
        };
        if (!created?.targetId) throw new Error("Chromium Target.createTarget did not return a targetId.");
        pageTargetId = created.targetId;
        const attached = (await browserConn.send("Target.attachToTarget", {
          targetId: pageTargetId,
          flatten: true,
        })) as { sessionId?: string };
        if (!attached?.sessionId) throw new Error("Chromium Target.attachToTarget did not return a sessionId.");
        pageSessionId = attached.sessionId;
        await browserConn.send("Page.enable", {}, pageSessionId);
        await browserConn.send("Runtime.enable", {}, pageSessionId);
        await enableFetchBlocking();
        touchIdle();
        return;
      } catch (e) {
        lastError = e;
        // Clean up this attempt before retrying.
        try {
          browserConn?.close();
        } catch {
          // ignore
        }
        browserConn = null;
        pageSessionId = null;
        pageTargetId = null;
        const attemptProc = browserProc;
        browserProc = null;
        browserPid = null;
        if (attemptProc) {
          await terminateProc(attemptProc).catch(() => undefined);
        }
        if (attempt === 0 && !envNoSandbox) {
          console.error(`[rekix] Chromium launch failed, retrying with --no-sandbox: ${String(e)}`);
          continue;
        }
        const failedDir = browserUserDir;
        browserUserDir = null;
        if (failedDir) {
          await removeDirWithRetry(failedDir).catch(() => undefined);
        }
        throw e;
      }
    }
    await closeBrowser().catch(() => undefined);
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  })();
  try {
    await starting;
  } finally {
    starting = null;
  }
}

export async function ensureBrowser(): Promise<void> {
  await startBrowser();
  touchIdle();
}

/** Current Chromium root PID, or null when no browser is running. */
export function getBrowserPid(): number | null {
  return browserPid;
}

/** Current Chromium user-data dir, or null when no browser is running. */
export function getBrowserUserDir(): string | null {
  return browserUserDir;
}

function htmlWrapper(svgText: string, w: number, h: number): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8"><style>` +
    `html,body{margin:0;padding:0;background:transparent}svg{display:block;width:${w}px;height:${h}px}` +
    `</style></head><body>${svgText}</body></html>`
  );
}

function assertSvgForPage(svgText: string): void {
  assertSafeSvgTree(loadXmlDoc(svgText));
}

async function applyViewport(w: number, h: number, session: string): Promise<void> {
  if (!browserConn) throw new Error("Browser not started.");
  await browserConn.send(
    "Emulation.setDeviceMetricsOverride",
    { width: w, height: h, deviceScaleFactor: 1, mobile: false },
    session,
  );
  // Transparent default so SVGs without an opaque background keep alpha.
  try {
    await browserConn.send(
      "Emulation.setDefaultBackgroundColorOverride",
      { color: { r: 0, g: 0, b: 0, a: 0 } },
      session,
    );
  } catch {
    // Older builds may not support this; capture proceeds with default.
  }
}

async function setDocumentHtml(html: string): Promise<void> {
  if (!browserConn || !pageSessionId) throw new Error("Browser not started.");
  const conn = browserConn;
  const session = pageSessionId;
  const tree = (await conn.send("Page.getFrameTree", {}, session)) as {
    frameTree?: { frame?: { id?: string } };
  };
  const frameId = tree?.frameTree?.frame?.id;
  if (!frameId) throw new Error("Chromium Page.getFrameTree did not return a frame id.");
  await conn.send("Page.setDocumentContent", { frameId, html }, session);
}

async function runtimeEval<T>(expression: string, awaitPromise = false): Promise<T> {
  if (!browserConn || !pageSessionId) throw new Error("Browser not started.");
  const res = (await browserConn.send(
    "Runtime.evaluate",
    { expression, awaitPromise, returnByValue: true },
    pageSessionId,
  )) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
  if (res?.exceptionDetails) {
    throw new Error(`Page evaluation failed: ${res.exceptionDetails.text ?? "unknown"}`);
  }
  return res?.result?.value as T;
}

function scaledSize(width: number, height: number, scale: number): { w: number; h: number } {
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  if (w > 16384 || h > 16384) {
    throw new Error("Rejected: render dimensions exceed 16384 px per side.");
  }
  return { w, h };
}

export async function getExactBboxes(
  svgText: string,
  width: number,
  height: number,
): Promise<Array<{ id: string; bbox: Bbox }>> {
  return withCdpLock(async () => {
    const { w, h } = scaledSize(width, height, 1);
    assertSvgForPage(svgText);
    await ensureBrowser();
    if (!browserConn || !pageSessionId) throw new Error("Browser not started.");
    await applyViewport(w, h, pageSessionId);
    await setDocumentHtml(htmlWrapper(svgText, w, h));
  const out = await runtimeEval<Array<{ id: string; bbox: Bbox }>>(
    `(() => {
      const els = Array.from(document.querySelectorAll('[id]'));
      return els.map((el) => {
        try {
          if (typeof el.getBBox === 'function') {
            const b = el.getBBox();
            return { id: el.id, bbox: { x: b.x, y: b.y, w: b.width, h: b.height } };
          }
        } catch (e) {}
        return { id: el.id, bbox: { x: 0, y: 0, w: 0, h: 0 } };
      });
    })()`,
  );
    touchIdle();
    return Array.isArray(out) ? out : [];
  });
}

export async function getRenderedBboxesAtTime(
  svgText: string,
  width: number,
  height: number,
  timeMs: number,
): Promise<Array<{ id: string; bbox: Bbox }>> {
  return withCdpLock(async () => {
    const { w, h } = scaledSize(width, height, 1);
    assertSvgForPage(svgText);
    await ensureBrowser();
    if (!browserConn || !pageSessionId) throw new Error("Browser not started.");
    await applyViewport(w, h, pageSessionId);
    await setDocumentHtml(htmlWrapper(svgText, w, h));
    await runtimeEval(
      `(async () => {
        document.getAnimations().forEach((a) => { try { a.pause(); a.currentTime = ${Math.max(0, timeMs)}; } catch (e) {} });
        try {
          const svg = document.querySelector('svg');
          if (svg && typeof svg.pauseAnimations === 'function' && typeof svg.setCurrentTime === 'function') {
            svg.pauseAnimations();
            svg.setCurrentTime(${Math.max(0, timeMs)} / 1000);
          }
        } catch (e) {}
        await new Promise((r) => requestAnimationFrame(() => r(1)));
        document.getAnimations().forEach((a) => { try { a.pause(); a.currentTime = ${Math.max(0, timeMs)}; } catch (e) {} });
        try {
          const svg = document.querySelector('svg');
          if (svg && typeof svg.pauseAnimations === 'function' && typeof svg.setCurrentTime === 'function') {
            svg.pauseAnimations();
            svg.setCurrentTime(${Math.max(0, timeMs)} / 1000);
          }
        } catch (e) {}
        return 'ok';
      })()`,
      true,
    );
    const out = await runtimeEval<Array<{ id: string; bbox: Bbox }>>(
      `(() => {
        const svg = document.querySelector('svg');
        if (!svg) return [];
        const svgRect = svg.getBoundingClientRect();
        const root = document.querySelector('#rekix-root');
        if (!root) return [];
        const els = Array.from(root.querySelectorAll('[id]'));
        return els.map((el) => {
          try {
            const r = el.getBoundingClientRect();
            return { id: el.id, bbox: { x: r.left - svgRect.left, y: r.top - svgRect.top, w: r.width, h: r.height } };
          } catch (e) {
            return { id: el.id, bbox: { x: 0, y: 0, w: 0, h: 0 } };
          }
        });
      })()`,
    );
    touchIdle();
    return Array.isArray(out) ? out : [];
  });
}

export async function screenshotAtTime(
  svgText: string,
  width: number,
  height: number,
  timeMs: number,
  scale: number,
): Promise<Buffer> {
  return withCdpLock(async () => {
    const { w, h } = scaledSize(width, height, scale);
    assertSvgForPage(svgText);
    await ensureBrowser();
    if (!browserConn || !pageSessionId) throw new Error("Browser not started.");
    await applyViewport(w, h, pageSessionId);
    await setDocumentHtml(htmlWrapper(svgText, w, h));
    await runtimeEval(
      `(async () => {
        document.getAnimations().forEach((a) => { try { a.pause(); a.currentTime = ${Math.max(0, timeMs)}; } catch (e) {} });
        try {
          const svg = document.querySelector('svg');
          if (svg && typeof svg.pauseAnimations === 'function' && typeof svg.setCurrentTime === 'function') {
            svg.pauseAnimations();
            svg.setCurrentTime(${Math.max(0, timeMs)} / 1000);
          }
        } catch (e) {}
        await new Promise((r) => requestAnimationFrame(() => r(1)));
        document.getAnimations().forEach((a) => { try { a.pause(); a.currentTime = ${Math.max(0, timeMs)}; } catch (e) {} });
        try {
          const svg = document.querySelector('svg');
          if (svg && typeof svg.pauseAnimations === 'function' && typeof svg.setCurrentTime === 'function') {
            svg.pauseAnimations();
            svg.setCurrentTime(${Math.max(0, timeMs)} / 1000);
          }
        } catch (e) {}
        return 'ok';
      })()`,
      true,
    );
    const res = (await browserConn.send("Page.captureScreenshot", { format: "png", fromSurface: true }, pageSessionId)) as {
      data?: string;
    };
    touchIdle();
    if (!res?.data) throw new Error("Chromium Page.captureScreenshot returned no data.");
    return Buffer.from(res.data, "base64");
  });
}

export async function screenshotInspectSinglePass(
  svgText: string,
  width: number,
  height: number,
  timeMs: number,
  scale: number,
  showGrid: boolean,
  showIds: boolean,
): Promise<Buffer> {
  return withCdpLock(async () => {
    const { w, h } = scaledSize(width, height, scale);
    assertSvgForPage(svgText);
    await ensureBrowser();
    if (!browserConn || !pageSessionId) throw new Error("Browser not started.");
    await applyViewport(w, h, pageSessionId);
    await setDocumentHtml(htmlWrapper(svgText, w, h));
    const t = Math.max(0, timeMs);
    await runtimeEval(
      `(async () => {
        document.getAnimations().forEach((a) => { try { a.pause(); a.currentTime = ${t}; } catch (e) {} });
        try {
          const svg = document.querySelector('svg');
          if (svg && typeof svg.pauseAnimations === 'function' && typeof svg.setCurrentTime === 'function') {
            svg.pauseAnimations();
            svg.setCurrentTime(${t} / 1000);
          }
        } catch (e) {}
        await new Promise((r) => requestAnimationFrame(() => r(1)));
        document.getAnimations().forEach((a) => { try { a.pause(); a.currentTime = ${t}; } catch (e) {} });
        try {
          const svg = document.querySelector('svg');
          if (svg && typeof svg.pauseAnimations === 'function' && typeof svg.setCurrentTime === 'function') {
            svg.pauseAnimations();
            svg.setCurrentTime(${t} / 1000);
          }
        } catch (e) {}
        return 'ok';
      })()`,
      true,
    );
    await runtimeEval(
      `(() => {
        const svg = document.querySelector('svg');
        if (!svg) return 'no-svg';
        const W = ${width};
        const H = ${height};
        const showGrid = ${showGrid ? "true" : "false"};
        const showIds = ${showIds ? "true" : "false"};
        const NS = 'http://www.w3.org/2000/svg';
        let overlay = document.getElementById('rekix-debug-overlay');
        if (overlay) overlay.remove();
        overlay = document.createElementNS(NS, 'g');
        overlay.setAttribute('id', 'rekix-debug-overlay');
        overlay.setAttribute('pointer-events', 'none');
        if (showGrid) {
          for (let x = 100; x < W; x += 100) {
            const ln = document.createElementNS(NS, 'line');
            ln.setAttribute('x1', String(x));
            ln.setAttribute('y1', '0');
            ln.setAttribute('x2', String(x));
            ln.setAttribute('y2', String(H));
            ln.setAttribute('stroke', '#d4d4d8');
            ln.setAttribute('stroke-width', '1');
            ln.setAttribute('opacity', '0.7');
            overlay.appendChild(ln);
          }
          for (let y = 100; y < H; y += 100) {
            const ln = document.createElementNS(NS, 'line');
            ln.setAttribute('x1', '0');
            ln.setAttribute('y1', String(y));
            ln.setAttribute('x2', String(W));
            ln.setAttribute('y2', String(y));
            ln.setAttribute('stroke', '#d4d4d8');
            ln.setAttribute('stroke-width', '1');
            ln.setAttribute('opacity', '0.7');
            overlay.appendChild(ln);
          }
          const frame = document.createElementNS(NS, 'rect');
          frame.setAttribute('x', '0.5');
          frame.setAttribute('y', '0.5');
          frame.setAttribute('width', String(W - 1));
          frame.setAttribute('height', String(H - 1));
          frame.setAttribute('fill', 'none');
          frame.setAttribute('stroke', '#a1a1aa');
          frame.setAttribute('stroke-width', '1');
          overlay.appendChild(frame);
        }
        if (showIds) {
          const svgRect = svg.getBoundingClientRect();
          const root = document.querySelector('#rekix-root');
          const els = root ? Array.from(root.querySelectorAll('[id]')) : [];
          for (const el of els) {
            try {
              const r = el.getBoundingClientRect();
              const bx = r.left - svgRect.left;
              const by = r.top - svgRect.top;
              const bw = r.width;
              const bh = r.height;
              if (!(bw > 0 && bh > 0)) continue;
              const id = el.id || '';
              // Scale page px back to SVG units.
              const sx = svgRect.width > 0 ? W / svgRect.width : 1;
              const sy = svgRect.height > 0 ? H / svgRect.height : 1;
              const ux = bx * sx;
              const uy = by * sy;
              const uw = bw * sx;
              const uh = bh * sy;
              const box = document.createElementNS(NS, 'rect');
              box.setAttribute('x', String(ux));
              box.setAttribute('y', String(uy));
              box.setAttribute('width', String(uw));
              box.setAttribute('height', String(uh));
              box.setAttribute('fill', 'none');
              box.setAttribute('stroke', '#2563eb');
              box.setAttribute('stroke-width', '1.5');
              overlay.appendChild(box);
              const label = document.createElementNS(NS, 'text');
              label.setAttribute('x', String(ux + 2));
              label.setAttribute('y', String(Math.max(10, uy - 4)));
              label.setAttribute('font-size', '11');
              label.setAttribute('font-family', 'monospace');
              label.setAttribute('fill', '#1d4ed8');
              label.textContent = '#' + id;
              overlay.appendChild(label);
            } catch (e) {}
          }
        }
        svg.appendChild(overlay);
        return 'ok';
      })()`,
    );
    const res = (await browserConn.send("Page.captureScreenshot", { format: "png", fromSurface: true }, pageSessionId)) as {
      data?: string;
    };
    touchIdle();
    if (!res?.data) throw new Error("Chromium Page.captureScreenshot returned no data.");
    return Buffer.from(res.data, "base64");
  });
}

export async function captureFrames(
  svgText: string,
  width: number,
  height: number,
  durationMs: number,
  fps: number,
  scale: number,
  onFrame: (png: Buffer) => Promise<void> | void,
): Promise<void> {
  return withCdpLock(async () => {
    const { w, h } = scaledSize(width, height, scale);
    assertSvgForPage(svgText);
    const safeFps = Math.max(1, fps);
    const totalFrames = Math.max(1, Math.round((durationMs / 1000) * safeFps));
    if (totalFrames > 18000) {
      throw new Error("Rejected: frame count exceeds 18000.");
    }
    await ensureBrowser();
    if (!browserConn || !pageSessionId) throw new Error("Browser not started.");
    await applyViewport(w, h, pageSessionId);
    await setDocumentHtml(htmlWrapper(svgText, w, h));
    for (let i = 0; i < totalFrames; i++) {
      const t = (i * 1000) / safeFps;
      await runtimeEval(
        `(async () => {
          document.getAnimations().forEach((a) => { try { a.pause(); a.currentTime = ${t}; } catch (e) {} });
          try {
            const svg = document.querySelector('svg');
            if (svg && typeof svg.pauseAnimations === 'function' && typeof svg.setCurrentTime === 'function') {
              svg.pauseAnimations();
              svg.setCurrentTime(${t} / 1000);
            }
          } catch (e) {}
          await new Promise((r) => requestAnimationFrame(() => r(1)));
          document.getAnimations().forEach((a) => { try { a.pause(); a.currentTime = ${t}; } catch (e) {} });
          try {
            const svg = document.querySelector('svg');
            if (svg && typeof svg.pauseAnimations === 'function' && typeof svg.setCurrentTime === 'function') {
              svg.pauseAnimations();
              svg.setCurrentTime(${t} / 1000);
            }
          } catch (e) {}
          return 'ok';
        })()`,
        true,
      );
      const res = (await browserConn.send(
        "Page.captureScreenshot",
        { format: "png", fromSurface: true },
        pageSessionId as string,
      )) as { data?: string };
      if (!res?.data) throw new Error("Chromium Page.captureScreenshot returned no data.");
      await onFrame(Buffer.from(res.data, "base64"));
      touchIdle();
    }
    touchIdle();
  });
}
