#!/usr/bin/env bun
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./server.js";
import { startPreviewServer } from "./preview.js";
import { closeBrowser } from "./chromium.js";
import { REKIX_NAME, REKIX_VERSION } from "./version.js";

const cliArgs = process.argv.slice(2);
if (cliArgs.includes("--version") || cliArgs.includes("-v")) {
  process.stdout.write(`${REKIX_NAME} ${REKIX_VERSION}\n`);
  process.exit(0);
}
if (cliArgs.includes("--help") || cliArgs.includes("-h")) {
  process.stdout.write(
    [
      `${REKIX_NAME} ${REKIX_VERSION}`,
      "",
      "Local headless 2D vector, motion, and procedural audio MCP studio for coding agents.",
      "",
      "Usage:",
      "  rekix-mcp                 Run the MCP server over stdio",
      "  rekix-mcp --version       Print version and exit",
      "  rekix-mcp --help          Print this help and exit",
      "",
      "Transport: JSON-RPC over stdio (MCP SDK v2). All logs go to stderr.",
      "",
      "Environment:",
      "  REKIX_PORT                Preview port, default 4173 (falls back to ephemeral)",
      "  REKIX_ROOT                Sandbox all file access under this directory",
      "  CHROME_PATH               Explicit Chromium or Chrome binary path",
      "  CHROMIUM_PATH             Alias for CHROME_PATH",
      "  REKIX_CHROME_NO_SANDBOX   Set to 1 to launch Chromium with --no-sandbox",
      "",
      "Links:",
      "  Live showcase: https://rekix.nadeeshafdo.dev",
      "  Repo: https://github.com/nadeeshafdo/rekix",
      "  npm: https://www.npmjs.com/package/rekix-mcp",
      "",
    ].join("\n"),
  );
  process.exit(0);
}

// Optional local human preview. Must never crash stdio MCP (fail to stderr only).
let preview: ReturnType<typeof startPreviewServer> = null;
try {
  preview = startPreviewServer();
} catch (e) {
  console.error(`[rekix] preview failed to start: ${String(e)}`);
}

let shuttingDown = false;

async function shutdown(fromSignal?: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    preview?.stop();
  } catch {
    // ignore
  }
  preview = null;
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  try {
    await Promise.race([
      closeBrowser().catch(() => undefined),
      new Promise((r) => {
        timer = setTimeout(r, 3000);
      }),
    ]);
  } catch {
    // bounded cleanup: never hang shutdown
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (fromSignal === "SIGINT" || fromSignal === "SIGTERM") {
    process.exit(0);
  }
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.stdin.on("end", () => void shutdown());
process.stdin.on("close", () => void shutdown());

void serveStdio(() => {
  // Each stdio session gets its own McpServer instance. The MCP discovery
  // probe may connect and disconnect before the main session, so per-session
  // close must not stop the shared preview HTTP server. Preview and browser
  // lifetime is tied to the stdio process via the handlers above.
  return createServer();
});
console.error("rekix MCP server running on stdio");
