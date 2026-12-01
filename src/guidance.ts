import { ANIMATION_PRESETS, ASPECT_PRESETS, PALETTES } from "./presets.js";
import { SFX_PRESET_NAMES } from "./audio.js";
import { REKIX_VERSION } from "./version.js";

export function buildAnimationPresetsResource(): string {
  const out: Record<string, { durationMs: number; easing: string; iterations: number | "infinite"; fill: string; transformOrigin: string; prepareDrawPath?: boolean }> = {};
  for (const [name, spec] of Object.entries(ANIMATION_PRESETS)) {
    out[name] = {
      durationMs: spec.durationMs,
      easing: spec.easing,
      iterations: spec.iterations,
      fill: spec.fill,
      transformOrigin: spec.transformOrigin,
      ...(spec.prepareDrawPath ? { prepareDrawPath: true } : {}),
    };
  }
  return JSON.stringify(out, null, 2);
}

export function buildPalettePresetsResource(): string {
  return JSON.stringify(
    {
      aspects: ASPECT_PRESETS,
      palettes: Object.fromEntries(
        Object.entries(PALETTES).map(([name, p]) => [
          name,
          {
            bg: p.bg,
            surface: p.surface,
            text: p.text,
            muted: p.muted,
            accent: p.accent,
            accentAlt: p.accentAlt,
            gradients: p.gradients,
          },
        ]),
      ),
    },
    null,
    2,
  );
}

export function buildDesignPrinciplesGuide(): string {
  return [
    "# rekix design principles",
    "",
    "Keep canvases clean, legible, and cheap to verify.",
    "",
    "## Hierarchy",
    "- One hero element per scene. Title 48-72px, body 20-28px.",
    "- Group related nodes under `<g>` ids for scene isolation.",
    "",
    "## Margins and canvas",
    "- Keep 48px safe margins on 1280px-wide canvases.",
    "- Use `aspect` shortcuts (`16:9`, `og`, `slide`, `icon`).",
    "- Use `palette` themes instead of hand-picked hex spam.",
    "",
    "## Layout",
    "- Use `rekix_patch` `align` for edges/center, `center-canvas` for groups.",
    "- Use `stack` (`row`/`column`, `gap`, `alignItems`) for lists.",
    "- Verify with `rekix_read` bboxes before animating.",
    "",
    "## Type and contrast",
    "- Body text minimum 12px, prefer 16px+. Tiny text triggers warnings.",
    "- Aim WCAG contrast 4.5:1 (3.0:1 for large 24px+ text).",
    "- Put text over solid cards, not busy gradients.",
    "",
    "## Motion",
    "- Prefer `preset` (`fadeUp`, `popIn`, `drawPath`) over raw CSS.",
    "- Use `staggerMs` for sequential entrances.",
    "- Infinite loops (`float`, `pulse`, `spin`) never stretch duration.",
    "",
    "## Audio",
    "- Use `rekix_audio` presets (`whoosh`, `pop`, `riser`, `impact`, `chime`).",
    "- Keep stems under timeline duration, verify `/audio` preview.",
    "",
    "## Verification",
    "- Run `rekix_inspect` at t=0 and mid/end timestamps.",
    "- Fix `warnings[]` (`clip`, `overlap`, `tiny-font`, `contrast`).",
    "- Export PNG/WebP first, MP4 last.",
    "",
  ].join("\n");
}

export function buildAudioPresetsResource(): string {
  return JSON.stringify(
    {
      sfxPresets: [...SFX_PRESET_NAMES],
      waveforms: ["sine", "square", "saw", "triangle", "noise"],
      usage: {
        addSfx: "rekix_audio action add-sfx {preset, startMs|beat, durationMs?, gain?, pitch?, seed?}",
        addSynth: "rekix_audio action add-synth {waveform, freqHz, endFreqHz?, durationMs, adsr?, filter?, delay?}",
        addClip: "rekix_audio action add-clip {clipPath, startMs|beat, trimStartMs?, durationMs?, fadeInMs?, fadeOutMs?}",
      },
    },
    null,
    2,
  );
}

export interface LogoRevealArgs {
  brand?: string;
  tagline?: string;
  palette?: string;
  aspect?: string;
}

export function buildLogoRevealPrompt(args: LogoRevealArgs = {}): string {
  const brand = args.brand ?? "Acme";
  const tagline = args.tagline ?? "Design in motion";
  const palette = args.palette ?? "fluent-dark";
  const aspect = args.aspect ?? "16:9";
  return [
    `Create a logo reveal for "${brand}" (${tagline}) with palette ${palette}, aspect ${aspect}.`,
    "1. rekix_create with aspect + palette.",
    "2. rekix_patch add logo mark + brand text, then align center-canvas and stack tagline.",
    "3. rekix_animate drawPath for the mark, scaleIn for the logo, fadeUp tagline with staggerMs 120.",
    "4. rekix_inspect at t=0, t=600, t=1400. Fix warnings[].",
    "5. rekix_export PNG poster, then MP4 if motion is clean.",
  ].join("\n");
}

export interface SocialCardArgs {
  title?: string;
  subtitle?: string;
  badge?: string;
  palette?: string;
}

export function buildSocialCardPrompt(args: SocialCardArgs = {}): string {
  const title = args.title ?? "Launch day";
  const subtitle = args.subtitle ?? "Ship local-first visuals";
  const badge = args.badge ?? `v${REKIX_VERSION}`;
  const palette = args.palette ?? "editorial-light";
  return [
    `Create an OG social card "${title}" / "${subtitle}" badge "${badge}" with palette ${palette}.`,
    '1. rekix_create aspect "og" (1200x630) + palette.',
    "2. rekix_patch add badge, title, subtitle. stack column gap 16, align left.",
    "3. Keep typography hierarchy: title 64px, subtitle 28px.",
    "4. rekix_inspect and verify zero lint warnings.",
    "5. rekix_export PNG and WebP.",
  ].join("\n");
}

export interface ExplainerSlideArgs {
  heading?: string;
  points?: string;
  palette?: string;
}

export function buildExplainerSlidePrompt(args: ExplainerSlideArgs = {}): string {
  const heading = args.heading ?? "How rekix works";
  const points = args.points ?? "Create, Patch, Animate, Inspect, Export";
  const palette = args.palette ?? "warm-paper";
  return [
    `Create an explainer slide "${heading}" with points: ${points} (${palette}).`,
    '1. rekix_create aspect "16:9" or "slide" + palette.',
    "2. rekix_patch add heading + point rows. stack column, align left.",
    "3. rekix_animate fadeUp with staggerMs 100 across points.",
    "4. rekix_inspect at t=0 and t=1200. Fix warnings[].",
    "5. rekix_export PNG.",
  ].join("\n");
}

export interface AnimatedDiagramArgs {
  topic?: string;
  nodes?: string;
  palette?: string;
}

export function buildAnimatedDiagramPrompt(args: AnimatedDiagramArgs = {}): string {
  const topic = args.topic ?? "Pipeline";
  const nodes = args.nodes ?? "A, B, C";
  const palette = args.palette ?? "neon-dark";
  return [
    `Create an animated diagram about "${topic}" with nodes ${nodes} (${palette}).`,
    '1. rekix_create aspect "16:9" + palette.',
    "2. rekix_patch add node blocks, then stack row gap 48 alignItems center.",
    "3. rekix_animate drawPath connectors, popIn blocks staggered 150ms.",
    "4. rekix_inspect at start, mid, end timestamps.",
    "5. rekix_export MP4 if clean, else PNG.",
  ].join("\n");
}
