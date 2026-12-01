import { z } from "zod";
import { ANIMATION_PRESET_NAMES, ASPECT_PRESET_NAMES, PALETTE_NAMES } from "../presets.js";
import { SFX_PRESET_NAMES } from "../audio.js";

export const CreateSchema = z.object({
  path: z.string().min(1).describe("Output .rekix.svg file path"),
  width: z.number().int().positive().max(8192).optional().describe("Canvas width in px (default 800)"),
  height: z.number().int().positive().max(8192).optional().describe("Canvas height in px (default 600)"),
  background: z.string().trim().min(1).optional().describe("Canvas background CSS color"),
  fps: z.number().positive().max(120).default(30).describe("Frames per second for animation export"),
  durationMs: z.number().int().positive().max(600000).default(2000).describe("Timeline duration in ms"),
  aspect: z.enum(ASPECT_PRESET_NAMES).optional().describe("Size shortcut: 16:9, 9:16, 1:1, og, slide, icon"),
  palette: z.enum(PALETTE_NAMES).optional().describe("Color theme: fluent-dark, brutalist-mono, editorial-light, neon-dark, warm-paper"),
});
export type CreateInput = z.infer<typeof CreateSchema>;

export const ReadSchema = z.object({
  path: z.string().min(1).describe("Input .rekix.svg file path"),
  includeRaw: z.boolean().default(false).describe("Include raw SVG text in the response"),
  bboxMode: z.enum(["fast", "exact"]).default("fast").describe("fast = geometry math, exact = headless Chromium getBBox()"),
  tree: z.boolean().default(false).describe("Include nested tree in addition to flat node list"),
});
export type ReadInput = z.infer<typeof ReadSchema>;

const AttrsRecord = z.record(z.string(), z.union([z.string(), z.number(), z.null()]));

export const PatchOpSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("add"),
    id: z.string().min(1).describe("New element id (must be unique)"),
    tag: z.string().min(1).describe("SVG tag name, e.g. rect, circle, path, text, g"),
    attrs: AttrsRecord.optional().describe("Attributes to set on the new element"),
    textContent: z.string().optional().describe("Text content (for text/tspan)"),
    parentId: z.string().default("rekix-root").describe("Parent element id"),
    position: z.number().int().min(0).optional().describe("Child index within parent (append if omitted)"),
  }),
  z.object({
    op: z.literal("update"),
    id: z.string().min(1).describe("Target element id"),
    attrs: AttrsRecord.optional().describe("Attributes to set/overwrite"),
    textContent: z.string().optional().describe("Replace text content"),
  }),
  z.object({
    op: z.literal("remove"),
    id: z.string().min(1).describe("Element id to remove"),
  }),
  z.object({
    op: z.literal("reorder"),
    id: z.string().min(1).describe("Element id to move"),
    parentId: z.string().optional().describe("New parent id (same parent if omitted)"),
    newIndex: z.number().int().min(0).optional().describe("New child index"),
    beforeId: z.string().optional().describe("Insert before this sibling id"),
  }),
  z.object({
    op: z.literal("setDefs"),
    defsSvg: z.string().describe("Raw SVG markup to place inside <defs id='rekix-defs'>"),
  }),
  z.object({
    op: z.literal("align"),
    ids: z.array(z.string().min(1)).min(1).describe("Ids to align"),
    mode: z.enum(["left", "center", "right", "top", "middle", "bottom", "center-canvas"]).describe("Align mode"),
    relativeTo: z.enum(["canvas", "selection"]).default("selection").describe("Reference box"),
    margin: z.number().min(0).max(2048).default(0).describe("Canvas margin px"),
  }),
  z.object({
    op: z.literal("stack"),
    ids: z.array(z.string().min(1)).min(1).describe("Ids to stack in order"),
    direction: z.enum(["row", "column"]).default("column").describe("Stack axis"),
    gap: z.number().min(-1000).max(2048).default(16).describe("Gap px between boxes"),
    alignItems: z.enum(["start", "center", "end", "none"]).default("none").describe("Cross-axis align"),
    x: z.number().optional().describe("Start x anchor"),
    y: z.number().optional().describe("Start y anchor"),
  }),
]);
export type PatchOp = z.infer<typeof PatchOpSchema>;

export const PatchSchema = z.object({
  path: z.string().min(1).describe("Target .rekix.svg file path"),
  ops: z.array(PatchOpSchema).min(1).describe("Batch DOM mutations applied atomically by #id"),
});
export type PatchInput = z.infer<typeof PatchSchema>;

export const AnimateTargetSchema = z.object({
  id: z.string().min(1).describe("Target element id"),
  durationMs: z.number().positive().max(600000).optional().describe("One iteration duration in ms"),
  delayMs: z.number().min(0).max(600000).optional().describe("Start delay in ms"),
  easing: z.string().optional().describe("CSS easing, e.g. linear, ease, ease-in-out"),
  iterations: z.union([z.number().positive(), z.string()]).optional().describe("Count or 'infinite'"),
  direction: z.string().optional().describe("normal, reverse, alternate, alternate-reverse"),
  fill: z.string().optional().describe("none, forwards, backwards, both"),
  transformOrigin: z.string().optional().describe('CSS transform-origin, e.g. "center", "50% 50%", "left top"'),
});
export type AnimateTarget = z.infer<typeof AnimateTargetSchema>;

export const AnimateSchema = z.object({
  path: z.string().min(1).describe("Target .rekix.svg file path"),
  name: z.string().min(1).optional().describe("Keyframes name (defaults to preset)"),
  keyframes: z.string().optional().describe("Keyframe body, e.g. '0%{opacity:0}100%{opacity:1}'"),
  animations: z.array(AnimateTargetSchema).optional().describe("Target animation rules to add/update"),
  remove: z.boolean().default(false).describe("Remove the keyframes and referencing rules"),
  preset: z.enum(ANIMATION_PRESET_NAMES).optional().describe("Preset: fadeIn, fadeUp, popIn, spin, drawPath, etc."),
  staggerMs: z.number().min(0).max(60000).optional().describe("Added per-target delay (idx * staggerMs)"),
});
export type AnimateInput = z.infer<typeof AnimateSchema>;

export const ConfigureSchema = z.object({
  path: z.string().min(1).describe("Target .rekix.svg file path"),
  width: z.number().int().positive().max(8192).optional().describe("Canvas width in px"),
  height: z.number().int().positive().max(8192).optional().describe("Canvas height in px"),
  background: z.string().trim().min(1).optional().describe("Canvas background CSS color"),
  fps: z.number().positive().max(120).optional().describe("Frames per second for animated exports"),
  durationMs: z.number().int().positive().max(600000).optional().describe("Timeline duration in ms"),
});
export type ConfigureInput = z.infer<typeof ConfigureSchema>;

export const InspectSchema = z.object({
  path: z.string().min(1).describe("Input .rekix.svg file path"),
  timeMs: z.number().min(0).default(0).describe("Animation timestamp in ms. Static designs render via resvg; animated designs (and any timeMs>0) capture via headless Chromium CDP when available, else static resvg fallback at timeMs=0"),
  showGrid: z.boolean().default(false).describe("Overlay subtle 100px grid (non-persisted)"),
  showIds: z.boolean().default(false).describe("Overlay #id bounding-box badges (non-persisted)"),
  scale: z.number().positive().max(4).default(1).describe("Render scale factor"),
  maxWidth: z.number().int().positive().max(8192).default(1024).describe("Cap preview width in px (effective scale is reduced to fit)"),
});
export type InspectInput = z.infer<typeof InspectSchema>;

export const ExportSchema = z.object({
  path: z.string().min(1).describe("Input .rekix.svg file path"),
  format: z.enum(["svg", "png", "jpg", "jpeg", "webp", "mp4", "wav", "mp3"]).describe("Output format"),
  outPath: z.string().min(1).describe("Output file path"),
  scale: z.number().positive().max(4).default(1).describe("Render scale factor"),
  quality: z.number().min(0).max(100).default(90).describe("Quality for jpg/webp/mp4/mp3 (0-100)"),
  fps: z.number().positive().max(120).optional().describe("FPS for animated export (defaults to file meta)"),
  animated: z.boolean().default(false).describe("For webp: true = animated via Chromium, false = static frame"),
  timeMs: z.number().min(0).default(0).describe("Static frame timestamp in ms. When > 0 requires Chromium; animated docs use Chromium at timeMs for accurate state."),
  includeAudio: z.boolean().default(true).describe("Mux audio stem into mp4 when present"),
});
export type ExportInput = z.infer<typeof ExportSchema>;

export const AudioSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("add-track"),
    path: z.string().min(1).describe("Target .rekix.svg path"),
    trackId: z.string().min(1).describe("Track id"),
    name: z.string().optional().describe("Track label"),
    gain: z.number().min(0).max(2).optional().describe("Track gain"),
    pan: z.number().min(-1).max(1).optional().describe("Stereo pan"),
    muted: z.boolean().optional().describe("Mute flag"),
  }),
  z.object({
    action: z.literal("add-sfx"),
    path: z.string().min(1).describe("Target .rekix.svg path"),
    trackId: z.string().optional().describe("Track id (auto sfx)"),
    eventId: z.string().optional().describe("Event id (auto)"),
    preset: z.enum(SFX_PRESET_NAMES).describe("SFX preset"),
    startMs: z.number().min(0).max(600000).optional().describe("Start ms"),
    beat: z.number().min(0).max(4096).optional().describe("Beat position"),
    durationMs: z.number().min(1).max(600000).optional().describe("Duration ms"),
    gain: z.number().min(0).max(2).optional().describe("Event gain"),
    pitch: z.number().min(0.25).max(4).optional().describe("Pitch mult"),
    seed: z.number().int().optional().describe("Deterministic seed"),
  }),
  z.object({
    action: z.literal("add-synth"),
    path: z.string().min(1).describe("Target .rekix.svg path"),
    trackId: z.string().optional().describe("Track id (auto synth)"),
    eventId: z.string().optional().describe("Event id (auto)"),
    waveform: z.enum(["sine", "square", "saw", "triangle", "noise"]).describe("Oscillator"),
    freqHz: z.number().min(20).max(20000).describe("Start freq"),
    endFreqHz: z.number().min(20).max(20000).optional().describe("End freq glide"),
    startMs: z.number().min(0).max(600000).optional().describe("Start ms"),
    beat: z.number().min(0).max(4096).optional().describe("Beat position"),
    durationMs: z.number().min(1).max(600000).describe("Duration ms"),
    gain: z.number().min(0).max(2).optional().describe("Event gain"),
    adsr: z
      .object({
        attackMs: z.number().min(0).max(600000),
        decayMs: z.number().min(0).max(600000),
        sustain: z.number().min(0).max(1),
        releaseMs: z.number().min(0).max(600000),
      })
      .optional()
      .describe("ADSR envelope"),
    filter: z
      .object({
        type: z.enum(["lowpass", "highpass", "bandpass"]),
        cutoffHz: z.number().min(20).max(20000),
        endCutoffHz: z.number().min(20).max(20000).optional(),
        q: z.number().min(0.5).max(12).optional(),
      })
      .optional()
      .describe("Biquad filter sweep"),
    delay: z
      .object({
        timeMs: z.number().min(0).max(600000),
        feedback: z.number().min(0).max(0.85),
        mix: z.number().min(0).max(1),
      })
      .optional()
      .describe("Delay send"),
    seed: z.number().int().optional().describe("Deterministic seed"),
  }),
  z.object({
    action: z.literal("add-clip"),
    path: z.string().min(1).describe("Target .rekix.svg path"),
    trackId: z.string().optional().describe("Track id (auto clips)"),
    eventId: z.string().optional().describe("Event id (auto)"),
    clipPath: z.string().min(1).describe("Local audio clip path"),
    startMs: z.number().min(0).max(600000).optional().describe("Start ms"),
    beat: z.number().min(0).max(4096).optional().describe("Beat position"),
    trimStartMs: z.number().min(0).max(600000).optional().describe("Trim start ms"),
    durationMs: z.number().min(1).max(600000).optional().describe("Duration ms"),
    gain: z.number().min(0).max(2).optional().describe("Event gain"),
    fadeInMs: z.number().min(0).max(600000).optional().describe("Fade in ms"),
    fadeOutMs: z.number().min(0).max(600000).optional().describe("Fade out ms"),
  }),
  z.object({
    action: z.literal("remove"),
    path: z.string().min(1).describe("Target .rekix.svg path"),
    trackId: z.string().optional().describe("Track to remove"),
    eventId: z.string().optional().describe("Event to remove"),
    clearAll: z.boolean().optional().describe("Remove all audio"),
  }),
  z.object({
    action: z.literal("mix"),
    path: z.string().min(1).describe("Target .rekix.svg path"),
    bpm: z.number().min(20).max(300).optional().describe("Beats per minute"),
    masterGain: z.number().min(0).max(2).optional().describe("Master gain"),
    sampleRate: z.number().int().min(8000).max(48000).optional().describe("Sample rate"),
    trackId: z.string().optional().describe("Track to tweak"),
    gain: z.number().min(0).max(2).optional().describe("Track gain"),
    pan: z.number().min(-1).max(1).optional().describe("Track pan"),
    muted: z.boolean().optional().describe("Mute flag"),
  }),
  z.object({
    action: z.literal("preview-info"),
    path: z.string().min(1).describe("Target .rekix.svg path"),
  }),
  z.object({
    action: z.literal("info"),
    path: z.string().min(1).describe("Target .rekix.svg path"),
  }),
]);
export type AudioInput = z.infer<typeof AudioSchema>;
