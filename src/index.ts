#!/usr/bin/env bun
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "./server.js";
import { startPreviewServer } from "./preview.js";
import { closeBrowser } from "./chromium.js";

// Optional local human preview. Must never crash stdio MCP (fail to stderr only).
let preview: ReturnType<typeof startPreviewServer> = null;
try {
  preview = startPreviewServer();
} catch (e) {
  console.error(`[rekix] preview failed to start: ${String(e)}`);
}

let shuttingDown = false;

function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    preview?.stop();
  } catch {
    // ignore
  }
  preview = null;
  void closeBrowser().catch(() => undefined);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);

void serveStdio(() => {
  // Each stdio session gets its own McpServer instance. The MCP discovery
  // probe may connect and disconnect before the main session, so per-session
  // close must not stop the shared preview HTTP server. Preview and browser
  // lifetime is tied to the stdio process via the handlers above.
  return createServer();
});
console.error("rekix MCP server running on stdio");
