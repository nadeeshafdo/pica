# rekix

Local, headless-first 2D vector, motion, and procedural audio MCP studio for coding agents.

`rekix` gives AI coding agents (OpenCode, Claude Code, Cursor, and any MCP client) a lightweight local studio to create 2D vectors, animate with presets, synthesize procedural audio, and export locally. 5 runtime deps, zero cloud, MIT licensed.

Live interactive showcase: [https://rekix.nadeeshafdo.dev](https://rekix.nadeeshafdo.dev) | npm: [rekix-mcp](https://www.npmjs.com/package/rekix-mcp)

Every canvas is a standard, standalone `.rekix.svg` file. Agents mutate it cleanly by element `#id`, verify layouts visually through PNG snapshots with optional coordinate grids and bounding-box labels, score it with pure-TS procedural audio, and export to static, audio, or animated formats locally with live preview sync.

## Demo

![rekix demo](https://raw.githubusercontent.com/nadeeshafdo/rekix/main/assets/demo.webp)

Opening hook from the rekix launch ad, a 64 second spot authored as `.rekix.svg` and exported with `rekix_export`.

Watch the full 64 second live `.rekix.svg` plus procedural soundtrack reveal at [https://rekix.nadeeshafdo.dev](https://rekix.nadeeshafdo.dev).

## Why rekix

| Capability | rekix | Cloud Design MCPs | Whiteboard MCPs | Video-in-React Frameworks |
| :--- | :--- | :--- | :--- | :--- |
| Cost and rate limits | Free, local, unlimited | Paid plans, rate limited | Free | Free |
| Runtime dependencies | 5 packages (Bun only) | Cloud account required | Moderate | Heavy (`node_modules` bloat) |
| Precision 2D vectors | Native SVG + `<defs>` | Yes | Rough diagrams only | DOM/Canvas |
| Keyframe animations | CSS `@keyframes` + WAAPI | Limited | No | Code-heavy |
| Agent UX and layout | 14 animation presets, `staggerMs`, `aspect`/`palette` themes, `align`/`stack` ops, lint `warnings[]`, MCP resources/prompts | Limited | No | Manual |
| Procedural audio and SFX | Pure-TS DSP: 8 SFX presets, 5 synth waveforms + ADSR/filter/delay, local clips, live preview sync | No | No | External assets |
| Vision feedback loop | Built-in `rekix_inspect` with grid and `#id` overlay | Limited | No | Manual |
| Exports | SVG, PNG, JPG, WebP, animated WebP, WAV, MP3, MP4 (with AAC audio) | Cloud exports | PNG/SVG | MP4/WebM |

## Architecture

```text
Coding Agent (OpenCode / Claude Code / MCP Client)
        │  JSON-RPC over stdio (MCP SDK v2)
        ▼
  rekix MCP Server (Bun + TypeScript)
        ├── File and Layout Engine (.rekix.svg atomic read/patch/align/stack, fast bbox, layout lint)
        ├── Motion and Presets Layer (CSS @keyframes + WAAPI, 14 presets, staggerMs, aspect/palette, rekix:// resources and prompts)
        ├── Audio DSP Engine (zero-dep pure-TS synth, 8 SFX presets, local clip mixer, WAV/MP3/AAC mux)
        ├── Static Renderer (@resvg/resvg-js for fast PNG snapshots and exports)
        ├── Media Engine (lazy Chromium CDP frame stepping + deadlock-safe ffmpeg export/mux)
        └── Live Preview (optional Hono HTTP + WebSocket viewer on :4173 with synced /audio playback)
```

- **Zero heavy JS media deps:** No Playwright, Puppeteer, Sharp, Canvas, React, or Vite.
- **Pure stdio protocol:** All logs route to `stderr` so `stdout` stays clean JSON-RPC.
- **Deterministic animation capture:** Headless Chromium pauses `document.getAnimations()`, steps exact frame timestamps, and pipes raw PNG frames straight into `ffmpeg` stdin.

## Prerequisites

- [Bun](https://bun.sh/) (v1.2+)
- Zero external binaries needed for SVG, PNG, and WAV. Static vectors, fast bboxes, layout lint, presets, and pure-TS audio synthesis work out of the box.
- **Optional:** System `chromium` (or `google-chrome`) in `PATH` for `bboxMode: "exact"`, animated `rekix_inspect`, and video frames.
- **Optional:** System `ffmpeg` in `PATH` for JPG, WebP, MP3, compressed local audio clips, and MP4 muxing.

If `chromium` or `ffmpeg` is missing, static SVG, PNG, and WAV workflows still work and media-dependent tools return actionable error messages.

## Quick Start

```bash
git clone https://github.com/nadeeshafdo/rekix.git
cd rekix
bun install
```

Or run without cloning:

```bash
bunx rekix-mcp@latest
```

### Add to OpenCode

OpenCode V2 CLI (global):

```bash
opencode mcp add rekix --global -- bunx rekix-mcp@latest
```

Or add `rekix` to `~/.config/opencode/opencode.json`. With a local clone:

```json
{
  "mcp": {
    "servers": {
      "rekix": {
        "type": "local",
        "command": ["bun", "/absolute/path/to/rekix/src/index.ts"],
        "environment": {}
      }
    }
  }
}
```

Or without cloning:

```json
{
  "mcp": {
    "servers": {
      "rekix": {
        "type": "local",
        "command": ["bunx", "rekix-mcp@latest"],
        "environment": {}
      }
    }
  }
}
```

### Add to Claude Code

With a local clone:

```bash
claude mcp add rekix -- bun /absolute/path/to/rekix/src/index.ts
```

Or without cloning:

```bash
claude mcp add rekix -- bunx rekix-mcp@latest
```

### Test with MCP Inspector

```bash
bunx @modelcontextprotocol/inspector bun src/index.ts
```

### Example Prompt

Open `http://127.0.0.1:4173` in your browser to watch live updates, then ask your agent:

> Create a canvas with `aspect: "16:9"` and `palette: "fluent-dark"`, add a headline plus three bullets with `stack` and center them with `align`, animate them with preset `fadeUp` and `staggerMs: 120`, add a `pop` SFX plus an `ambientPad` bed with `rekix_audio`, inspect at 0ms and 1200ms with the grid on, then export an audio-muxed `mp4`.

## MCP Tools

`rekix_create`, `rekix_read`, `rekix_patch`, `rekix_animate`, `rekix_audio`, `rekix_configure`, and `rekix_inspect` responses include `previewUrl` (for example `http://127.0.0.1:4173/`) whenever the local preview server is running, including ephemeral fallback ports. Open the URL in a browser for live reload.

### `rekix_create`
Initializes a `.rekix.svg` canvas and broadcasts it to live preview clients. Response includes `previewUrl` when preview is active.

- `path` (string, required): Output `.rekix.svg` file path.
- `width` (int, optional, default `800`, max `8192`): Canvas width in pixels. Overrides `aspect`.
- `height` (int, optional, default `600`, max `8192`): Canvas height in pixels. Overrides `aspect`.
- `background` (string, optional, default `"#ffffff"`): Canvas background CSS color. Empty values are rejected. Overrides `palette`.
- `fps` (number, default `30`, max `120`): Default frames per second for animated exports.
- `durationMs` (int, default `2000`, max `600000`): Timeline duration in milliseconds.
- `aspect` (optional): Size shortcut - `16:9` (1280x720), `9:16` (1080x1920), `1:1` (1080x1080), `og` (1200x630), `slide` (1920x1080), `icon` (512x512).
- `palette` (optional): Color theme - `fluent-dark`, `brutalist-mono`, `editorial-light`, `neon-dark`, `warm-paper`. Injects safe gradient `defs` and sets background.

### `rekix_read`
Parses a `.rekix.svg` file and returns canvas dimensions, metadata, animations, and element nodes with bounding boxes `{ x, y, w, h }`. Includes advisory `warnings[]` (max 8, omitted when clean) for clip/overlap/tiny-font/contrast. Response includes `previewUrl` when preview is active.

- `path` (string, required): Input `.rekix.svg` file path.
- `bboxMode` (`"fast" | "exact"`, default `"fast"`): `"fast"` computes geometry bboxes locally (shapes, full SVG path commands, group unions, `translate` offsets, `text-anchor` alignment); `"exact"` queries Chromium `getBBox()`.
- `tree` (boolean, default `false`): Include nested node hierarchy alongside the flat list.
- `includeRaw` (boolean, default `false`): Include raw SVG XML in the response.

### `rekix_patch`
Applies atomic batch DOM mutations by `#id`. Rejects `<script>` elements, `on*` event handlers, `javascript:` URLs, invalid XML, and cyclic group reorders. Supports `align`/`stack` layout ops with `translate` merging. Response includes `previewUrl` when preview is active.

- `path` (string, required): Target `.rekix.svg` file path.
- `ops` (array, min 1, required): Operations applied in order:
  - `add`: `{ op: "add", id, tag, attrs?, textContent?, parentId?, position? }`
  - `update`: `{ op: "update", id, attrs?, textContent? }` (pass `null` as an attribute value to remove it)
  - `remove`: `{ op: "remove", id }`
  - `reorder`: `{ op: "reorder", id, parentId?, newIndex?, beforeId? }`
  - `setDefs`: `{ op: "setDefs", defsSvg }`
  - `align`: `{ op: "align", ids, mode: "left"|"center"|"right"|"top"|"middle"|"bottom"|"center-canvas", relativeTo?, margin? }`
  - `stack`: `{ op: "stack", ids, direction?, gap?, alignItems?, x?, y? }`

### `rekix_animate`
Adds, updates, or removes `@keyframes` and `#id` animation rules inside `<style id="rekix-anim">`. Automatically emits `transform-box: fill-box` and `transform-origin` so rotations and scales anchor to the element instead of `(0, 0)`, and recalculates metadata `durationMs` from finite animations plus `baseDurationMs`. Animations with `iterations: "infinite"` do not stretch `durationMs`. Multiple animations stack as comma-separated `animation:` entries per `#id`; re-applying the same `@keyframes` name updates only that entry, and removing a name strips only its entry. Response includes `previewUrl` when preview is active.

- `path` (string, required): Target `.rekix.svg` file path.
- `name` (string, optional): Keyframes identifier (defaults to `preset`). Required unless `preset` is set.
- `preset` (optional): Animation preset - `fadeIn`, `fadeOut`, `fadeUp`, `fadeDown`, `scaleIn`, `popIn`, `slideLeft`, `slideRight`, `clipReveal`, `drawPath`, `float`, `pulse`, `spin`, `crossfade`. Supplies keyframes and defaults.
- `keyframes` (string, optional): CSS keyframe body (e.g. `"0%{opacity:0}100%{opacity:1}"`). Overrides preset body when set.
- `animations` (array, optional): Target bindings `{ id, durationMs?, delayMs?, easing?, iterations?, direction?, fill?, transformOrigin? }`. Missing fields fall back to preset defaults.
- `staggerMs` (number, optional, `0-60000`): Added per-target delay (`delayMs + idx * staggerMs`).
- `remove` (boolean, default `false`): Delete the `@keyframes` block and surgically remove only matching entries from comma-separated `animation:` declarations.

### `rekix_audio`
Deterministic pure-TS audio timeline stored in `<metadata id="rekix-audio">` (created lazily, never base64). External clips by local path only, confined by `REKIX_ROOT`. Response includes `previewUrl` when preview is active.

- `add-track`: `{ trackId, name?, gain?, pan?, muted? }`
- `add-sfx`: `{ trackId? (auto sfx), eventId?, preset: whoosh|pop|click|riser|impact|chime|subDrop|ambientPad, startMs?|beat?, durationMs?, gain?, pitch?, seed? }`
- `add-synth`: `{ trackId? (auto synth), waveform, freqHz, endFreqHz?, startMs?|beat?, durationMs, adsr?, filter?, delay? }`
- `add-clip`: `{ trackId? (auto clips), clipPath (.wav/.mp3/.ogg/.m4a/.flac), startMs?|beat?, trimStartMs?, durationMs?, fadeInMs?, fadeOutMs? }`
- `remove`: `{ trackId?, eventId?, clearAll? }`
- `mix`: `{ bpm?, masterGain?, sampleRate?, trackId?, gain?, pan?, muted? }`
- `preview-info`/`info`: summary + `peakDb`, `hasAudio`.

### `rekix_configure`
Updates canvas-level properties on an existing `.rekix.svg` file and notifies live preview clients. Response includes `previewUrl` when preview is active.

- `path` (string, required): Target `.rekix.svg` file path.
- `width` (int, optional): Canvas width in pixels.
- `height` (int, optional): Canvas height in pixels.
- `background` (string, optional): Canvas background CSS color (syncs `#rekix-bg` and `#rekix-meta`).
- `fps` (number, optional): Frames per second for animated exports.
- `durationMs` (int, optional): Timeline duration in milliseconds. Sets `baseDurationMs` and recalculates `durationMs`.

### `rekix_inspect`
Renders a PNG preview and returns an MCP image block plus a short text summary for visual verification. Appends `Warnings: ...` when layout lint finds issues (omitted when clean).

- `path` (string, required): Input `.rekix.svg` file path.
- `timeMs` (number, default `0`): Timestamp in milliseconds. Static designs at `timeMs = 0` render via `resvg`. Animated designs (and any `timeMs > 0`) render via headless Chromium CDP when available, falling back to static `resvg` at `timeMs = 0` if Chromium is absent.
- `showGrid` (boolean, default `false`): Overlay a temporary 100px coordinate grid (never saved to disk).
- `showIds` (boolean, default `false`): Overlay temporary `#id` bounding boxes and labels (never saved to disk).
- `scale` (number, default `1`, max `4`): Render scale factor.
- `maxWidth` (int, default `1024`, max `8192`): Caps output PNG width so large canvases do not flood agent context windows.

### `rekix_export`
Exports clean assets (debug overlays are always stripped). MP4 (`yuv420p`) does not support alpha transparency (transparent backgrounds flatten to black; use WebP or PNG for transparency). Dimensions are rounded up to even values for MP4 encoding. `wav` is pure TS; `mp3` needs `ffmpeg`; `mp4` muxes AAC audio when `#rekix-audio` is audible.

- `path` (string, required): Input `.rekix.svg` file path.
- `format` (`"svg" | "png" | "jpg" | "jpeg" | "webp" | "mp4" | "wav" | "mp3"`, required): Output format.
- `outPath` (string, required): Destination file path (parent directories are created automatically). Rejects `ffmpeg` flag-like (`-...`) and protocol (`://`) paths.
- `scale` (number, default `1`, max `4`): Output scale multiplier.
- `quality` (number, default `90`, `0-100`): Compression quality for JPG, WebP, MP4, MP3.
- `fps` (number, optional): Override document FPS for animated exports.
- `animated` (boolean, default `false`): Set `true` for animated WebP; MP4 is always animated.
- `timeMs` (number, default `0`): Static frame timestamp in ms. When `> 0` requires Chromium; animated docs use Chromium at `timeMs` for accurate state even at `0`. Falls back to `resvg` for static docs at `0`.
- `includeAudio` (boolean, default `true`): Mux audio stem into `mp4` when present.

## MCP Resources and Prompts

### MCP Resources (`rekix://...`)

- `rekix://presets/animations` (`application/json`): animation preset defaults.
- `rekix://presets/palettes` (`application/json`): aspect dims + palette tokens (no raw `defsSvg`).
- `rekix://presets/audio` (`application/json`): 8 SFX presets, synth waveforms, usage.
- `rekix://guide/design-principles` (`text/markdown`): hierarchy, margins, contrast, layout, motion, audio, verification.

### MCP Prompts

- `logo-reveal` (`brand?, tagline?, palette?, aspect?`): logo mark + staggered text reveal.
- `social-card` (`title?, subtitle?, badge?, palette?`): OG 1200x630 card, zero warnings.
- `explainer-slide` (`heading?, points?, palette?`): stacked points with staggered `fadeUp`.
- `animated-diagram` (`topic?, nodes?, palette?`): `drawPath` connectors + staggered `popIn`.

## File Format (`.rekix.svg`)

Every file is valid standalone SVG with five required skeleton elements, plus one optional lazily created audio timeline:

```xml
<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600">
  <metadata id="rekix-meta">{"version":1,"fps":30,"durationMs":2000,"background":"#ffffff"}</metadata>
  <defs id="rekix-defs"></defs>
  <style id="rekix-anim"></style>
  <rect id="rekix-bg" width="100%" height="100%" fill="#ffffff"/>
  <g id="rekix-root"></g>
  <!-- optional, created lazily by rekix_audio -->
  <metadata id="rekix-audio">{"version":1,"sampleRate":44100,"tracks":[]}</metadata>
</svg>
```

The optional `<metadata id="rekix-audio">` holds a declarative JSON timeline (tracks, SFX/synth/clip events, mix settings), never base64 audio. Clips reference local files by path only.

All disk writes are atomic (`.tmp` write followed by rename). Because the source of truth is plain SVG and CSS, any browser, vector editor, or git diff tool works with it natively. Set `REKIX_ROOT` to sandbox all file access to one directory tree.

## Live Preview

When the MCP server starts, it opens an optional local preview server at `http://127.0.0.1:4173` (port failures log to `stderr` and never crash the MCP transport). If `REKIX_PORT` is busy, it automatically falls back to an OS-assigned ephemeral port on `127.0.0.1` and logs the actual URL.

- Checkerboard artboard with wheel zoom, drag pan, and fit-to-screen.
- Live WebSocket reload on every `rekix_create`, `rekix_patch`, `rekix_animate`, and `rekix_configure` while preserving your current zoom and pan across patches. `/ws` upgrades require same-origin (`127.0.0.1` / `localhost`) or missing `Origin`.
- Bottom timeline scrubber (Play/Pause + time slider) synced with `document.getAnimations()`.
- Audio preview: `GET /audio` (WAV) + `GET /audio/peaks` (204 when silent). Viewer syncs play/pause, scrub, drift correction, loop, mute/volume, waveform overview.

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `REKIX_PORT` | `4173` | Port for the local Hono live preview server (`127.0.0.1`). Falls back to ephemeral `0` when busy. |
| `REKIX_ROOT` | Unset | When set, all `path` / `outPath` inputs must resolve inside this directory tree. |
| `CHROME_PATH` / `CHROMIUM_PATH` | Auto-detected | Explicit path to a Chromium or Google Chrome executable. |
| `REKIX_CHROME_NO_SANDBOX` | Unset | Set to `1` to launch Chromium with `--no-sandbox`. By default the sandbox is kept and only retried without it when the first launch does not start. |

## Development

```bash
bun run typecheck   # Strict TypeScript check (noEmit)
bun test            # Integration tests (skips Chromium/FFmpeg cases if absent)
bun run build       # Bundle CLI to ./dist
```
