export const ASPECT_PRESET_NAMES = ["16:9", "9:16", "1:1", "og", "slide", "icon"] as const;
export type AspectPresetName = (typeof ASPECT_PRESET_NAMES)[number];

export const ASPECT_PRESETS: Record<AspectPresetName, { width: number; height: number }> = {
  "16:9": { width: 1280, height: 720 },
  "9:16": { width: 1080, height: 1920 },
  "1:1": { width: 1080, height: 1080 },
  og: { width: 1200, height: 630 },
  slide: { width: 1920, height: 1080 },
  icon: { width: 512, height: 512 },
};

export const PALETTE_NAMES = [
  "fluent-dark",
  "brutalist-mono",
  "editorial-light",
  "neon-dark",
  "warm-paper",
] as const;
export type PaletteName = (typeof PALETTE_NAMES)[number];

export interface PaletteSpec {
  bg: string;
  surface: string;
  text: string;
  muted: string;
  accent: string;
  accentAlt: string;
  defsSvg: string;
  gradients: string[];
}

export const PALETTES: Record<PaletteName, PaletteSpec> = {
  "fluent-dark": {
    bg: "#040712",
    surface: "#0f172a",
    text: "#f8fafc",
    muted: "#94a3b8",
    accent: "#38bdf8",
    accentAlt: "#818cf8",
    defsSvg:
      `<linearGradient id="rekix-grad-bg" x1="0%" y1="0%" x2="100%" y2="100%">` +
      `<stop offset="0%" stop-color="#0d1b3e"/>` +
      `<stop offset="100%" stop-color="#040712"/>` +
      `</linearGradient>` +
      `<radialGradient id="rekix-grad-accent" cx="50%" cy="50%" r="50%">` +
      `<stop offset="0%" stop-color="#38bdf8" stop-opacity="0.8"/>` +
      `<stop offset="100%" stop-color="#818cf8" stop-opacity="0"/>` +
      `</radialGradient>` +
      `<linearGradient id="rekix-grad-surface" x1="0%" y1="0%" x2="100%" y2="100%">` +
      `<stop offset="0%" stop-color="#1e293b" stop-opacity="0.9"/>` +
      `<stop offset="100%" stop-color="#0f172a" stop-opacity="0.9"/>` +
      `</linearGradient>`,
    gradients: ["rekix-grad-bg", "rekix-grad-accent", "rekix-grad-surface"],
  },
  "brutalist-mono": {
    bg: "#ffffff",
    surface: "#f0f0f0",
    text: "#000000",
    muted: "#555555",
    accent: "#000000",
    accentAlt: "#333333",
    defsSvg:
      `<linearGradient id="rekix-grad-surface" x1="0%" y1="0%" x2="100%" y2="100%">` +
      `<stop offset="0%" stop-color="#ffffff"/>` +
      `<stop offset="100%" stop-color="#f0f0f0"/>` +
      `</linearGradient>`,
    gradients: ["rekix-grad-surface"],
  },
  "editorial-light": {
    bg: "#fafaf9",
    surface: "#f4f4f5",
    text: "#18181b",
    muted: "#71717a",
    accent: "#2563eb",
    accentAlt: "#0ea5e9",
    defsSvg:
      `<linearGradient id="rekix-grad-accent" x1="0%" y1="0%" x2="100%" y2="0%">` +
      `<stop offset="0%" stop-color="#2563eb"/>` +
      `<stop offset="100%" stop-color="#0ea5e9"/>` +
      `</linearGradient>` +
      `<linearGradient id="rekix-grad-surface" x1="0%" y1="0%" x2="100%" y2="100%">` +
      `<stop offset="0%" stop-color="#fafaf9"/>` +
      `<stop offset="100%" stop-color="#f4f4f5"/>` +
      `</linearGradient>`,
    gradients: ["rekix-grad-accent", "rekix-grad-surface"],
  },
  "neon-dark": {
    bg: "#0a0a0a",
    surface: "#16161a",
    text: "#f4f4f5",
    muted: "#8a8a93",
    accent: "#c6ff00",
    accentAlt: "#16a34a",
    defsSvg:
      `<radialGradient id="rekix-grad-bg" cx="50%" cy="50%" r="60%">` +
      `<stop offset="0%" stop-color="#1a2e05"/>` +
      `<stop offset="100%" stop-color="#0a0a0a"/>` +
      `</radialGradient>` +
      `<linearGradient id="rekix-grad-accent" x1="0%" y1="0%" x2="100%" y2="0%">` +
      `<stop offset="0%" stop-color="#c6ff00"/>` +
      `<stop offset="100%" stop-color="#16a34a"/>` +
      `</linearGradient>`,
    gradients: ["rekix-grad-bg", "rekix-grad-accent"],
  },
  "warm-paper": {
    bg: "#f8f4ec",
    surface: "#efe8da",
    text: "#1c1917",
    muted: "#78716c",
    accent: "#c2410c",
    accentAlt: "#d97706",
    defsSvg:
      `<linearGradient id="rekix-grad-bg" x1="0%" y1="0%" x2="100%" y2="100%">` +
      `<stop offset="0%" stop-color="#f8f4ec"/>` +
      `<stop offset="100%" stop-color="#efe8da"/>` +
      `</linearGradient>` +
      `<linearGradient id="rekix-grad-accent" x1="0%" y1="0%" x2="100%" y2="0%">` +
      `<stop offset="0%" stop-color="#c2410c"/>` +
      `<stop offset="100%" stop-color="#d97706"/>` +
      `</linearGradient>`,
    gradients: ["rekix-grad-bg", "rekix-grad-accent"],
  },
};

export const ANIMATION_PRESET_NAMES = [
  "fadeIn",
  "fadeOut",
  "fadeUp",
  "fadeDown",
  "scaleIn",
  "popIn",
  "slideLeft",
  "slideRight",
  "clipReveal",
  "drawPath",
  "float",
  "pulse",
  "spin",
  "crossfade",
] as const;
export type AnimationPresetName = (typeof ANIMATION_PRESET_NAMES)[number];

export interface AnimationPresetSpec {
  keyframes: string;
  durationMs: number;
  easing: string;
  iterations: number | "infinite";
  direction: string;
  fill: string;
  transformOrigin: string;
  prepareDrawPath?: boolean;
}

export const ANIMATION_PRESETS: Record<AnimationPresetName, AnimationPresetSpec> = {
  fadeIn: {
    keyframes: "0%{opacity:0}100%{opacity:1}",
    durationMs: 600,
    easing: "cubic-bezier(0.16,1,0.3,1)",
    iterations: 1,
    direction: "normal",
    fill: "both",
    transformOrigin: "center",
  },
  fadeOut: {
    keyframes: "0%{opacity:1}100%{opacity:0}",
    durationMs: 500,
    easing: "ease-out",
    iterations: 1,
    direction: "normal",
    fill: "both",
    transformOrigin: "center",
  },
  fadeUp: {
    keyframes: "0%{opacity:0;transform:translateY(24px)}100%{opacity:1;transform:translateY(0px)}",
    durationMs: 700,
    easing: "cubic-bezier(0.16,1,0.3,1)",
    iterations: 1,
    direction: "normal",
    fill: "both",
    transformOrigin: "center",
  },
  fadeDown: {
    keyframes: "0%{opacity:0;transform:translateY(-24px)}100%{opacity:1;transform:translateY(0px)}",
    durationMs: 700,
    easing: "cubic-bezier(0.16,1,0.3,1)",
    iterations: 1,
    direction: "normal",
    fill: "both",
    transformOrigin: "center",
  },
  scaleIn: {
    keyframes: "0%{opacity:0;transform:scale(0.85)}100%{opacity:1;transform:scale(1)}",
    durationMs: 650,
    easing: "cubic-bezier(0.22,1,0.36,1)",
    iterations: 1,
    direction: "normal",
    fill: "both",
    transformOrigin: "50% 50%",
  },
  popIn: {
    keyframes:
      "0%{opacity:0;transform:scale(0.6)}65%{opacity:1;transform:scale(1.06)}100%{opacity:1;transform:scale(1)}",
    durationMs: 550,
    easing: "cubic-bezier(0.16,1,0.3,1)",
    iterations: 1,
    direction: "normal",
    fill: "both",
    transformOrigin: "50% 50%",
  },
  slideLeft: {
    keyframes: "0%{opacity:0;transform:translateX(32px)}100%{opacity:1;transform:translateX(0px)}",
    durationMs: 650,
    easing: "cubic-bezier(0.16,1,0.3,1)",
    iterations: 1,
    direction: "normal",
    fill: "both",
    transformOrigin: "center",
  },
  slideRight: {
    keyframes: "0%{opacity:0;transform:translateX(-32px)}100%{opacity:1;transform:translateX(0px)}",
    durationMs: 650,
    easing: "cubic-bezier(0.16,1,0.3,1)",
    iterations: 1,
    direction: "normal",
    fill: "both",
    transformOrigin: "center",
  },
  clipReveal: {
    keyframes: "0%{clip-path:inset(0 100% 0 0)}100%{clip-path:inset(0 0 0 0)}",
    durationMs: 750,
    easing: "cubic-bezier(0.22,1,0.36,1)",
    iterations: 1,
    direction: "normal",
    fill: "both",
    transformOrigin: "center",
  },
  drawPath: {
    keyframes: "0%{stroke-dashoffset:1}100%{stroke-dashoffset:0}",
    durationMs: 1200,
    easing: "cubic-bezier(0.22,1,0.36,1)",
    iterations: 1,
    direction: "normal",
    fill: "both",
    transformOrigin: "center",
    prepareDrawPath: true,
  },
  float: {
    keyframes: "0%{transform:translateY(0px)}50%{transform:translateY(-10px)}100%{transform:translateY(0px)}",
    durationMs: 3000,
    easing: "ease-in-out",
    iterations: "infinite",
    direction: "normal",
    fill: "both",
    transformOrigin: "center",
  },
  pulse: {
    keyframes: "0%{opacity:1;transform:scale(1)}50%{opacity:0.72;transform:scale(1.05)}100%{opacity:1;transform:scale(1)}",
    durationMs: 2000,
    easing: "ease-in-out",
    iterations: "infinite",
    direction: "normal",
    fill: "both",
    transformOrigin: "50% 50%",
  },
  spin: {
    keyframes: "0%{transform:rotate(0deg)}100%{transform:rotate(360deg)}",
    durationMs: 2000,
    easing: "linear",
    iterations: "infinite",
    direction: "normal",
    fill: "both",
    transformOrigin: "50% 50%",
  },
  crossfade: {
    keyframes: "0%{opacity:0}12%{opacity:1}88%{opacity:1}100%{opacity:0}",
    durationMs: 3000,
    easing: "linear",
    iterations: 1,
    direction: "normal",
    fill: "both",
    transformOrigin: "center",
  },
};
