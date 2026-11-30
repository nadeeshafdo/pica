import { Resvg } from "@resvg/resvg-js";
import { existsSync } from "node:fs";

let resolvedFonts: { sans: string; serif: string; mono: string; files: string[] } | null = null;
const customFontFiles = new Map<string, string | null>();

function probeFont(request: string): string | null {
  try {
    const proc = Bun.spawnSync(["fc-match", request, "--format", "%{family}"]);
    if (proc.exitCode !== 0) return null;
    const out = Buffer.from(proc.stdout).toString().trim();
    const first = out.split(",")[0]?.trim();
    return first && first.length > 0 ? first : null;
  } catch {
    return null;
  }
}

function probeFontFile(request: string): string | null {
  try {
    const proc = Bun.spawnSync(["fc-match", request, "--format", "%{file}"]);
    if (proc.exitCode !== 0) return null;
    const out = Buffer.from(proc.stdout).toString().trim().split("\n")[0]?.trim();
    return out && out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

function resolveFontFamilies(): { sans: string; serif: string; mono: string; files: string[] } {
  if (resolvedFonts) return resolvedFonts;
  // Prefer DejaVu (metric-stable, widely present); otherwise use whatever
  // fontconfig resolves for the generic alias. Resolved once per process.
  const sans = probeFont("DejaVu Sans") ?? probeFont("sans-serif") ?? "DejaVu Sans";
  const serif = probeFont("DejaVu Serif") ?? probeFont("serif") ?? "DejaVu Serif";
  const mono = probeFont("DejaVu Sans Mono") ?? probeFont("monospace") ?? "DejaVu Sans Mono";
  const files: string[] = [];
  for (const req of [
    "DejaVu Sans",
    "DejaVu Serif",
    "DejaVu Sans Mono",
    sans,
    serif,
    mono,
    `${sans}:bold`,
    `${sans}:italic`,
    `${sans}:bold:italic`,
    `${serif}:bold`,
    `${mono}:bold`,
  ]) {
    const p = probeFontFile(req);
    if (p && !files.includes(p)) {
      try {
        if (existsSync(p)) files.push(p);
      } catch {
        // ignore missing paths
      }
    }
  }
  resolvedFonts = { sans, serif, mono, files };
  return resolvedFonts;
}

function probeAndCacheFontFile(request: string): string | null {
  const key = request.trim().toLowerCase();
  if (customFontFiles.has(key)) return customFontFiles.get(key) ?? null;
  let resolved: string | null = null;
  try {
    const p = probeFontFile(request.trim());
    if (p) {
      try {
        if (existsSync(p)) resolved = p;
      } catch {
        resolved = null;
      }
    }
  } catch {
    resolved = null;
  }
  customFontFiles.set(key, resolved);
  return resolved;
}

function getCustomFontFile(family: string): string | null {
  return probeAndCacheFontFile(family);
}

function getCustomFontFiles(family: string): string[] {
  const base = family.trim();
  const out: string[] = [];
  for (const req of [base, `${base}:bold`, `${base}:italic`]) {
    const p = probeAndCacheFontFile(req);
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

function extractRequestedFamilies(svgText: string): string[] {
  const out = new Set<string>();
  const attrRe = /font-family\s*=\s*("[^"]*"|'[^']*'|[^\s>"']+)/gi;
  const cssRe = /font-family\s*:\s*([^;}"']+)/gi;
  const collect = (raw: string) => {
    for (const part of raw.split(",")) {
      const name = part.trim().replace(/^["']|["']$/g, "").trim();
      if (name.length > 0) out.add(name);
    }
  };
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(svgText)) !== null) {
    if (m[1]) collect(m[1]);
  }
  while ((m = cssRe.exec(svgText)) !== null) {
    if (m[1]) collect(m[1]);
  }
  return [...out];
}

export function svgTextHasNonAscii(svgText: string): boolean {
  // Strip non-rendered blocks first so CSS/JSON content never counts as text,
  // then scan whole <text>...</text> blocks (not bare <tspan>) so trailing
  // non-ASCII after a nested </tspan> is still detected.
  const stripped = svgText
    .replace(/<(?:[A-Za-z_][\w.-]*:)?style\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?style\s*>/gi, "")
    .replace(/<(?:[A-Za-z_][\w.-]*:)?metadata\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?metadata\s*>/gi, "")
    .replace(/<(?:[A-Za-z_][\w.-]*:)?defs\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?defs\s*>/gi, "");
  const re = /<(?:[A-Za-z_][\w.-]*:)?text\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?text\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    const inner = (m[1] ?? "").replace(/<[^>]*>/g, "");
    for (const ch of inner) {
      if ((ch.codePointAt(0) ?? 0) > 127) return true;
    }
  }
  return false;
}

/**
 * usvg drops <text> when font-family lists unknown names (Inter, system-ui,
 * ...) with no usable fallback. Normalize CSS generic aliases the renderer
 * may not know, scoped to font-family declarations only so <text> content
 * is never touched. Render-only: the saved file is untouched.
 */
function normalizeAliasList(value: string): string {
  return value
    .replace(/system-ui/gi, "sans-serif")
    .replace(/-apple-system/gi, "sans-serif")
    .replace(/BlinkMacSystemFont/gi, "sans-serif");
}

export function normalizeFontAliases(svgText: string): string {
  return svgText
    .replace(/font-family\s*=\s*("[^"]*"|'[^']*')/gi, (m) => normalizeAliasList(m))
    .replace(/font-family\s*:\s*[^;}"']+/gi, (m) => normalizeAliasList(m));
}

function buildResvg(svgText: string, scale: number): Resvg {
  const s = scale <= 0 || !Number.isFinite(scale) ? 1 : scale;
  const withText = /<(?:[A-Za-z_][\w.-]*:)?text\b/i.test(svgText);
  const input = withText ? normalizeFontAliases(svgText) : svgText;
  if (!withText) {
    return new Resvg(input, {
      fitTo: { mode: "zoom", value: s },
      font: { loadSystemFonts: false },
    });
  }
  const f = resolveFontFamilies();
  const hasNonAscii = svgTextHasNonAscii(svgText);
  const requested = extractRequestedFamilies(svgText);
  const known = new Set(
    [
      "sans-serif",
      "serif",
      "monospace",
      "sans",
      "mono",
      "cursive",
      "fantasy",
      "system-ui",
      "-apple-system",
      "blinkmacsystemfont",
      f.sans.toLowerCase(),
      f.serif.toLowerCase(),
      f.mono.toLowerCase(),
    ].map((v) => v.trim().toLowerCase()),
  );
  const custom = requested.filter((name) => !known.has(name.trim().toLowerCase()));
  if (custom.length === 0 && !hasNonAscii) {
    if (f.files.length > 0) {
      return new Resvg(input, {
        fitTo: { mode: "zoom", value: s },
        font: {
          loadSystemFonts: false,
          fontFiles: f.files,
          defaultFontFamily: f.sans,
          sansSerifFamily: f.sans,
          serifFamily: f.serif,
          monospaceFamily: f.mono,
        },
      });
    }
    return new Resvg(input, {
      fitTo: { mode: "zoom", value: s },
      font: {
        loadSystemFonts: true,
        defaultFontFamily: f.sans,
        sansSerifFamily: f.sans,
        serifFamily: f.serif,
        monospaceFamily: f.mono,
      },
    });
  }
  const extraFiles: string[] = [];
  let unresolvedCustom = false;
  for (const name of custom) {
    const primary = getCustomFontFile(name);
    if (!primary) unresolvedCustom = true;
    for (const p of getCustomFontFiles(name)) {
      if (!f.files.includes(p) && !extraFiles.includes(p)) {
        extraFiles.push(p);
      }
    }
  }
  const combined = [...f.files, ...extraFiles];
  if (hasNonAscii || unresolvedCustom || combined.length === 0) {
    return new Resvg(input, {
      fitTo: { mode: "zoom", value: s },
      font: {
        loadSystemFonts: true,
        ...(combined.length > 0 ? { fontFiles: combined } : {}),
        defaultFontFamily: f.sans,
        sansSerifFamily: f.sans,
        serifFamily: f.serif,
        monospaceFamily: f.mono,
      },
    });
  }
  return new Resvg(input, {
    fitTo: { mode: "zoom", value: s },
    font: {
      loadSystemFonts: false,
      fontFiles: combined,
      defaultFontFamily: f.sans,
      sansSerifFamily: f.sans,
      serifFamily: f.serif,
      monospaceFamily: f.mono,
    },
  });
}

export function renderPngBuffer(svgText: string, scale = 1): Buffer {
  const out = buildResvg(svgText, scale).render().asPng();
  return Buffer.from(out);
}

export function renderPixels(
  svgText: string,
  scale = 1,
): { pixels: Uint8Array; width: number; height: number } {
  const img = buildResvg(svgText, scale).render();
  return { pixels: img.pixels, width: img.width, height: img.height };
}
