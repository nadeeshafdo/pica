import { McpServer } from "@modelcontextprotocol/server";
import {
  AnimateSchema,
  ConfigureSchema,
  CreateSchema,
  ExportSchema,
  InspectSchema,
  PatchSchema,
  ReadSchema,
  handleAnimate,
  handleConfigure,
  handleCreate,
  handleExport,
  handleInspect,
  handlePatch,
  handleRead,
} from "./tools.js";

export function createServer(): McpServer {
  const server = new McpServer({ name: "rekix", version: "0.1.4" });

  server.registerTool(
    "rekix_create",
    {
      title: "Create canvas",
      description: "Initialize a .rekix.svg canvas with metadata, defs, style, background, and root. Notifies live preview.",
      inputSchema: CreateSchema,
    },
    async (args) => handleCreate(args),
  );

  server.registerTool(
    "rekix_read",
    {
      title: "Read canvas",
      description: "Parse .rekix.svg and return canvas dims, metadata, animations, and node list with bboxes. Set bboxMode exact for Chromium getBBox().",
      inputSchema: ReadSchema,
    },
    async (args) => handleRead(args),
  );

  server.registerTool(
    "rekix_patch",
    {
      title: "Patch canvas",
      description: "Apply batch DOM mutations (add, update, remove, reorder, setDefs) atomically by #id. DOM-based SVG sanitization rejects <script> and other unsafe markup; rekix-meta, rekix-defs, rekix-anim, and rekix-root are blocked from mutation, while rekix-bg allows safe styling attributes (fill, opacity, fill-opacity).",
      inputSchema: PatchSchema,
    },
    async (args) => handlePatch(args),
  );

  server.registerTool(
    "rekix_animate",
    {
      title: "Animate canvas",
      description: "Add, update, or remove @keyframes and #id animation rules in <style id='rekix-anim'>. Multiple animations stack as comma-separated entries per #id; durationMs is recalculated automatically.",
      inputSchema: AnimateSchema,
    },
    async (args) => handleAnimate(args),
  );

  server.registerTool(
    "rekix_configure",
    {
      title: "Configure canvas",
      description: "Update canvas-level properties (width, height, background, fps, durationMs) on an existing .rekix.svg. Updates svg dimensions, background fill, and metadata atomically.",
      inputSchema: ConfigureSchema,
    },
    async (args) => handleConfigure(args),
  );

  server.registerTool(
    "rekix_inspect",
    {
      title: "Inspect preview",
      description: "Render a preview PNG. Static designs at timeMs=0 use resvg; animated designs (and any timeMs>0) capture via headless Chromium CDP when available, else static resvg fallback at timeMs=0. Optional grid/id overlays.",
      inputSchema: InspectSchema,
    },
    async (args) => handleInspect(args),
  );

  server.registerTool(
    "rekix_export",
    {
      title: "Export asset",
      description: "Export svg, png, jpg/jpeg, static webp, mp4, or animated webp. Static frames use resvg or timeMs capture via Chromium; animated exports use Chromium frames piped to ffmpeg.",
      inputSchema: ExportSchema,
    },
    async (args) => handleExport(args),
  );

  return server;
}
