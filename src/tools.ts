export type { McpContent, ToolResult } from "./tools/shared.js";
export {
  AnimateSchema,
  AnimateTargetSchema,
  AudioSchema,
  ConfigureSchema,
  CreateSchema,
  ExportSchema,
  InspectSchema,
  PatchOpSchema,
  PatchSchema,
  ReadSchema,
  type AnimateInput,
  type AnimateTarget,
  type AudioInput,
  type ConfigureInput,
  type CreateInput,
  type ExportInput,
  type InspectInput,
  type PatchInput,
  type PatchOp,
  type ReadInput,
} from "./tools/schemas.js";
export { handleConfigure, handleCreate, handleRead } from "./tools/canvas.js";
export { handlePatch } from "./tools/patch.js";
export { handleAnimate } from "./tools/animate.js";
export { handleAudio } from "./tools/audio.js";
export { handleInspect } from "./tools/inspect.js";
export { handleExport } from "./tools/export.js";
export { captureFrames } from "./chromium.js";
