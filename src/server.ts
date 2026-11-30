import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  AnimateSchema,
  AudioSchema,
  ConfigureSchema,
  CreateSchema,
  ExportSchema,
  InspectSchema,
  PatchSchema,
  ReadSchema,
  handleAnimate,
  handleAudio,
  handleConfigure,
  handleCreate,
  handleExport,
  handleInspect,
  handlePatch,
  handleRead,
} from "./tools.js";
import {
  buildAnimatedDiagramPrompt,
  buildAnimationPresetsResource,
  buildAudioPresetsResource,
  buildDesignPrinciplesGuide,
  buildExplainerSlidePrompt,
  buildLogoRevealPrompt,
  buildPalettePresetsResource,
  buildSocialCardPrompt,
} from "./guidance.js";
import { REKIX_VERSION } from "./version.js";

export function createServer(): McpServer {
  const server = new McpServer({ name: "rekix", version: REKIX_VERSION });

  server.registerTool(
    "rekix_create",
    {
      title: "Create canvas",
      description: "Initialize a .rekix.svg canvas. Optional aspect shortcut and palette theme. Notifies live preview.",
      inputSchema: CreateSchema,
    },
    async (args) => handleCreate(args),
  );

  server.registerTool(
    "rekix_read",
    {
      title: "Read canvas",
      description: "Parse .rekix.svg and return dims, animations, and bboxes. Includes advisory warnings[] when layout issues are found.",
      inputSchema: ReadSchema,
    },
    async (args) => handleRead(args),
  );

  server.registerTool(
    "rekix_patch",
    {
      title: "Patch canvas",
      description: "Apply batch DOM mutations (add, update, remove, reorder, setDefs, align, stack) atomically by #id. DOM sanitization rejects <script> and unsafe markup.",
      inputSchema: PatchSchema,
    },
    async (args) => handlePatch(args),
  );

  server.registerTool(
    "rekix_animate",
    {
      title: "Animate canvas",
      description: "Add/update/remove @keyframes and #id rules. Supports preset library and staggerMs per-target delays.",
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
      description: "Render a preview PNG at timeMs. Appends advisory Warnings when layout lint finds issues. Optional grid/id overlays.",
      inputSchema: InspectSchema,
    },
    async (args) => handleInspect(args),
  );

  server.registerTool(
    "rekix_export",
    {
      title: "Export asset",
      description: "Export svg, png, jpg/jpeg, static webp, mp4, animated webp, wav, or mp3. Muxes audio into mp4 when present.",
      inputSchema: ExportSchema,
    },
    async (args) => handleExport(args),
  );

  server.registerTool(
    "rekix_audio",
    {
      title: "Audio engine",
      description: "Manage timeline audio: add-track/sfx/synth/clip, mix, remove, preview-info. Renders deterministic WAV stems.",
      inputSchema: AudioSchema,
    },
    async (args) => handleAudio(args),
  );

  server.registerResource(
    "animation-presets",
    "rekix://presets/animations",
    { title: "Animation presets", description: "Built-in animation presets", mimeType: "application/json" },
    async (uri) => ({
      contents: [{ uri: uri.href, text: buildAnimationPresetsResource(), mimeType: "application/json" }],
    }),
  );

  server.registerResource(
    "palette-presets",
    "rekix://presets/palettes",
    { title: "Palette presets", description: "Aspect and palette presets", mimeType: "application/json" },
    async (uri) => ({
      contents: [{ uri: uri.href, text: buildPalettePresetsResource(), mimeType: "application/json" }],
    }),
  );

  server.registerResource(
    "design-principles",
    "rekix://guide/design-principles",
    { title: "Design principles", description: "Concise layout and contrast guide", mimeType: "text/markdown" },
    async (uri) => ({
      contents: [{ uri: uri.href, text: buildDesignPrinciplesGuide(), mimeType: "text/markdown" }],
    }),
  );

  server.registerResource(
    "audio-presets",
    "rekix://presets/audio",
    { title: "Audio presets", description: "SFX presets and synth usage", mimeType: "application/json" },
    async (uri) => ({
      contents: [{ uri: uri.href, text: buildAudioPresetsResource(), mimeType: "application/json" }],
    }),
  );

  server.registerPrompt(
    "logo-reveal",
    {
      title: "Logo reveal",
      description: "Scaffold an animated logo reveal",
      argsSchema: z.object({
        brand: z.string().optional().describe("Brand name"),
        tagline: z.string().optional().describe("Tagline"),
        palette: z.string().optional().describe("Palette name"),
        aspect: z.string().optional().describe("Aspect shortcut"),
      }),
    },
    ({ brand, tagline, palette, aspect }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: buildLogoRevealPrompt({ brand, tagline, palette, aspect }),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "social-card",
    {
      title: "Social card",
      description: "Scaffold an OG social card",
      argsSchema: z.object({
        title: z.string().optional().describe("Card title"),
        subtitle: z.string().optional().describe("Card subtitle"),
        badge: z.string().optional().describe("Badge label"),
        palette: z.string().optional().describe("Palette name"),
      }),
    },
    ({ title, subtitle, badge, palette }) => ({
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: buildSocialCardPrompt({ title, subtitle, badge, palette }) },
        },
      ],
    }),
  );

  server.registerPrompt(
    "explainer-slide",
    {
      title: "Explainer slide",
      description: "Scaffold a stacked explainer slide",
      argsSchema: z.object({
        heading: z.string().optional().describe("Slide heading"),
        points: z.string().optional().describe("Point list"),
        palette: z.string().optional().describe("Palette name"),
      }),
    },
    ({ heading, points, palette }) => ({
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: buildExplainerSlidePrompt({ heading, points, palette }) },
        },
      ],
    }),
  );

  server.registerPrompt(
    "animated-diagram",
    {
      title: "Animated diagram",
      description: "Scaffold an animated node diagram",
      argsSchema: z.object({
        topic: z.string().optional().describe("Diagram topic"),
        nodes: z.string().optional().describe("Node labels"),
        palette: z.string().optional().describe("Palette name"),
      }),
    },
    ({ topic, nodes, palette }) => ({
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: buildAnimatedDiagramPrompt({ topic, nodes, palette }) },
        },
      ],
    }),
  );

  return server;
}
