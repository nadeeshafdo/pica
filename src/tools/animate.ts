import { z } from "zod";
import {
  assertBalancedBraces,
  assertNoScript,
  assertSafeSvgTree,
  assertWellFormedXml,
  atomicWriteFile,
  ensureRekixSkeleton,
  getElById,
  loadXmlDoc,
  normalizeCssForCheck,
  parseAnimationsList,
  parseMeta,
  resolveSafePath,
  serializeDoc,
} from "../rekix-file.js";
import { ANIMATION_PRESETS, type AnimationPresetName } from "../presets.js";



import { setCurrentSvg } from "../preview.js";



import { ID_RE, PROTECTED_IDS, errText, okText, previewField, type ToolResult } from "./shared.js";
import { type AnimateSchema } from "./schemas.js";

function removeKeyframesBlock(css: string, name: string): string {
  const re = new RegExp(`@keyframes\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{`, "g");
  let out = css;
  let m: RegExpExecArray | null;
  while ((m = re.exec(out)) !== null) {
    const start = m.index;
    const brace = out.indexOf("{", start);
    if (brace < 0) break;
    let depth = 0;
    let end = -1;
    for (let i = brace; i < out.length; i++) {
      const ch = out[i];
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    out = out.slice(0, start) + out.slice(end + 1);
    re.lastIndex = 0;
  }
  return out;
}

function animationTokenRe(name: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_-])`);
}

function splitAnimationList(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string;
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      const t = cur.trim();
      if (t.length > 0) out.push(t);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const tail = cur.trim();
  if (tail.length > 0) out.push(tail);
  return out;
}

function animationEntryName(entry: string): string {
  const first = entry.trim().split(/\s+/)[0] ?? "";
  return first;
}

function timingPortion(entry: string): string {
  const trimmed = entry.trim();
  const idx = trimmed.search(/\s/);
  return idx < 0 ? "" : trimmed.slice(idx + 1);
}

function parseEntryTiming(entry: string): { durationMs: number; delayMs: number; iterations: number } {
  const timing = timingPortion(entry);
  const timeRe = /(\d+(?:\.\d+)?)(ms|s)\b/gi;
  const times: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = timeRe.exec(timing)) !== null) {
    const num = Number.parseFloat(m[1] as string);
    const unit = (m[2] as string).toLowerCase();
    if (!Number.isFinite(num)) continue;
    times.push(unit === "s" ? num * 1000 : num);
  }
  const durationMs = times[0] ?? 1000;
  const delayMs = times[1] ?? 0;
  let iterations = 1;
  if (/\binfinite\b/i.test(timing)) {
    iterations = Number.POSITIVE_INFINITY;
  } else {
    const withoutTimes = timing.replace(/(\d+(?:\.\d+)?)(ms|s)\b/gi, " ");
    const withoutFuncs = withoutTimes.replace(/\([^)]*\)/g, " ");
    const withoutName = withoutFuncs.replace(/^\s*[A-Za-z_][A-Za-z0-9_-]*\s+/, " ");
    const numRe = /(^|\s)(\d+(?:\.\d+)?)(\s|,|$)/;
    const nm = numRe.exec(` ${withoutName} `);
    if (nm?.[2]) {
      const n = Number.parseFloat(nm[2]);
      if (Number.isFinite(n) && n > 0) iterations = n;
    }
  }
  return { durationMs, delayMs, iterations };
}

function extractAnimationDecl(body: string): string | null {
  const m = /animation\s*:\s*([^;]+);?/i.exec(body);
  return m?.[1]?.trim() ?? null;
}

export function recalcDurationMs(css: string, baseDurationMs: number): number {
  let maxEnd = 0;
  const ruleRe = /#([A-Za-z0-9_-]+)\s*\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = ruleRe.exec(css)) !== null) {
    const body = m[2] as string;
    const decl = extractAnimationDecl(body);
    if (!decl) continue;
    for (const entry of splitAnimationList(decl)) {
      if (!entry.trim()) continue;
      if (/\binfinite\b/i.test(timingPortion(entry))) continue;
      const { durationMs, delayMs, iterations } = parseEntryTiming(entry);
      if (!Number.isFinite(iterations)) continue;
      const end = delayMs + durationMs * iterations;
      if (end > maxEnd) maxEnd = end;
    }
  }
  return Math.max(baseDurationMs, Math.ceil(maxEnd));
}

function removeRulesReferencing(css: string, name: string): string {
  const tokenRe = animationTokenRe(name);
  return css.replace(/#([A-Za-z0-9_-]+)\s*\{([^}]*)\}/g, (full: string, _id: string, body: string) => {
    if (!tokenRe.test(body)) return full;
    const animMatch = /animation\s*:\s*([^;]+);?/i.exec(body);
    if (!animMatch?.[1]) {
      return "";
    }
    const entries = splitAnimationList(animMatch[1] as string).filter(
      (e) => animationEntryName(e) !== name,
    );
    if (entries.length === 0) {
      return "";
    }
    const filteredDecl = `animation: ${entries.join(", ")};`;
    const updated = body.replace(/animation\s*:\s*[^;]+;?/i, filteredDecl);
    return `#${_id} { ${updated} }`;
  });
}

function upsertIdRule(css: string, id: string, animationValue: string, origin: string): string {
  const entryName = animationEntryName(animationValue);
  const re = new RegExp(`#${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`, "g");
  const boxDecl = "transform-box: fill-box;";
  const originDecl = `transform-origin: ${origin};`;
  let found = false;
  const next = css.replace(re, (full: string, body: string) => {
    found = true;
    let updated = body;
    const existingDecl = extractAnimationDecl(updated);
    if (existingDecl) {
      const entries = splitAnimationList(existingDecl);
      let replaced = false;
      const nextEntries = entries.map((e) => {
        if (animationEntryName(e) === entryName) {
          replaced = true;
          return animationValue;
        }
        return e;
      });
      if (!replaced) nextEntries.push(animationValue);
      const newDecl = `animation: ${nextEntries.join(", ")};`;
      updated = updated.replace(/animation\s*:\s*[^;]+;?/i, newDecl);
    } else {
      const t = updated.trim();
      updated = `${updated}${t.length > 0 && !t.endsWith(";") ? ";" : ""} animation: ${animationValue};`;
    }
    // Ensure transform-box: fill-box.
    if (/transform-box\s*:/.test(updated)) {
      updated = updated.replace(/transform-box\s*:[^;]+;?/, boxDecl);
    } else {
      updated = `${updated} ${boxDecl}`;
    }
    // Ensure transform-origin matches requested origin.
    if (/transform-origin\s*:/.test(updated)) {
      updated = updated.replace(/transform-origin\s*:[^;]+;?/, originDecl);
    } else {
      updated = `${updated} ${originDecl}`;
    }
    return `#${id} { ${updated} }`;
  });
  if (found) return next;
  return `${next}\n#${id} { ${boxDecl} ${originDecl} animation: ${animationValue}; }`;
}

function assertSafeCssValue(field: string, value: string): void {
  if (/[{};<>]/.test(value)) {
    throw new Error(`Rejected: unsupported CSS in '${field}'.`);
  }
  const lowered = normalizeCssForCheck(value).toLowerCase();
  if (
    lowered.includes("@import") ||
    lowered.includes("javascript:") ||
    lowered.includes("expression(") ||
    lowered.includes("url(")
  ) {
    throw new Error(`Rejected: unsupported CSS in '${field}'.`);
  }
}


export async function handleAnimate(input: z.input<typeof AnimateSchema>): Promise<ToolResult> {
  let safePath: string;
  try {
    safePath = resolveSafePath(input.path);
  } catch (e) {
    return errText(`rekix_animate failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  let raw: string;
  try {
    raw = await Bun.file(safePath).text();
  } catch {
    return errText(`rekix_animate failed: file not found: ${safePath}. Create it first with rekix_create.`);
  }
  try {
    assertNoScript(raw);
    const animName = input.name ?? input.preset;
    if (!animName) {
      return errText("rekix_animate failed: provide 'name' or 'preset' (e.g. name:'fadeUp' or preset:'fadeUp').");
    }
    if (!ID_RE.test(animName)) {
      throw new Error(`rekix_animate failed: invalid keyframes name '${animName}'. Use /^[a-zA-Z_][a-zA-Z0-9_-]*$/.`);
    }
    if (input.keyframes) assertNoScript(input.keyframes);
    const presetSpec = input.preset
      ? (ANIMATION_PRESETS[input.preset as AnimationPresetName] ?? undefined)
      : undefined;
    if (input.preset && !presetSpec) {
      return errText(`rekix_animate failed: unknown preset '${input.preset}'.`);
    }
    const staggerMs = input.staggerMs ?? 0;
    if (!Number.isFinite(staggerMs) || staggerMs < 0 || staggerMs > 60000) {
      return errText("rekix_animate failed: staggerMs must be in [0, 60000].");
    }
    const doc = loadXmlDoc(raw);
    ensureRekixSkeleton(doc);
    const styleEl = getElById(doc, "rekix-anim");
    if (!styleEl) throw new Error("rekix_animate failed: #rekix-anim not found.");
    let css = (styleEl.textContent ?? "").trim();

    const persist = async (nextCss: string): Promise<void> => {
      styleEl.textContent = nextCss;
      const metaEl = getElById(doc, "rekix-meta");
      if (metaEl) {
        try {
          const meta = parseMeta(doc);
          const base = meta.baseDurationMs ?? meta.durationMs;
          const recalc = recalcDurationMs(nextCss, base);
          metaEl.textContent = JSON.stringify({ ...meta, baseDurationMs: base, durationMs: recalc });
        } catch {
          // ignore meta update failure
        }
      }
      const out = serializeDoc(doc);
      assertNoScript(out);
      assertWellFormedXml(out);
      assertSafeSvgTree(loadXmlDoc(out));
      await atomicWriteFile(safePath, out);
      setCurrentSvg(safePath, out);
    };

    if (input.remove) {
      css = removeKeyframesBlock(css, animName);
      css = removeRulesReferencing(css, animName);
      await persist(css);
      return okText({ ok: true, path: safePath, removed: animName, ...previewField() });
    }

    const existing = parseAnimationsList(css).find((a) => a.name === animName);
    let body = (input.keyframes ?? "").trim();
    if (body.startsWith("@keyframes")) {
      const inner = body.indexOf("{");
      const last = body.lastIndexOf("}");
      if (inner >= 0 && last > inner) body = body.slice(inner + 1, last).trim();
    }
    if (!body && presetSpec) body = presetSpec.keyframes;
    if (!body && !existing) {
      return errText(
        `rekix_animate failed: keyframes body is required to create '@keyframes ${animName}'. Provide keyframes like '0%{opacity:0}100%{opacity:1}' or use preset.`,
      );
    }
    if (body) {
      assertNoScript(body);
      assertBalancedBraces(body);
      const lowered = normalizeCssForCheck(body).toLowerCase();
      if (
        lowered.includes("javascript:") ||
        lowered.includes("expression(") ||
        lowered.includes("@import") ||
        lowered.includes("url(")
      ) {
        throw new Error("Rejected: unsupported CSS in keyframes.");
      }
      // Only rewrite when creating or when an explicit body was supplied.
      // Preset default must not clobber an existing custom block on re-use.
      const explicitBody = (input.keyframes ?? "").trim().length > 0;
      if (!existing || explicitBody) {
        css = removeKeyframesBlock(css, animName);
        css = `${css}\n@keyframes ${animName} { ${body} }`.trim();
      }
    }

    const STROKEABLE = new Set(["path", "line", "polyline", "polygon", "circle", "ellipse", "rect"]);
    const targets = input.animations ?? [];
    for (let idx = 0; idx < targets.length; idx++) {
      const t = targets[idx] as (typeof targets)[number];
      if (!t) continue;
      const target = getElById(doc, t.id);
      if (!target) throw new Error(`rekix_animate failed: target '#${t.id}' not found.`);
      if (PROTECTED_IDS.has(t.id)) {
        throw new Error(`rekix_animate failed: target '#${t.id}' is protected.`);
      }
      if (t.easing !== undefined) assertSafeCssValue("easing", t.easing);
      if (t.transformOrigin !== undefined) assertSafeCssValue("transformOrigin", t.transformOrigin);
      if (t.direction !== undefined) assertSafeCssValue("direction", t.direction);
      if (t.fill !== undefined) assertSafeCssValue("fill", t.fill);
      if (typeof t.iterations === "string") assertSafeCssValue("iterations", t.iterations);
      const dur = t.durationMs ?? presetSpec?.durationMs ?? 1000;
      const baseDelay = t.delayMs ?? 0;
      const extra = staggerMs > 0 ? idx * staggerMs : 0;
      const delay = baseDelay + extra;
      if (!Number.isFinite(delay) || delay < 0 || delay > 600000) {
        return errText(`rekix_animate failed: effective delay ${delay}ms for '#${t.id}' exceeds [0, 600000].`);
      }
      const easing = t.easing ?? presetSpec?.easing ?? "ease";
      const iter = t.iterations ?? presetSpec?.iterations ?? 1;
      const iterStr = typeof iter === "number" ? String(iter) : iter;
      const dir = t.direction ?? presetSpec?.direction ?? "normal";
      const fill = t.fill ?? presetSpec?.fill ?? "both";
      const origin = t.transformOrigin ?? presetSpec?.transformOrigin ?? "center";
      if (presetSpec?.prepareDrawPath) {
        const tag = (target.tagName ?? "").toLowerCase();
        if (STROKEABLE.has(tag)) {
          if (!target.hasAttribute("pathLength")) target.setAttribute("pathLength", "1");
          if (!target.hasAttribute("stroke-dasharray")) target.setAttribute("stroke-dasharray", "1");
          else if ((target.getAttribute("stroke-dasharray") ?? "").trim().length === 0) {
            target.setAttribute("stroke-dasharray", "1");
          }
        }
      }
      const value = `${animName} ${dur}ms ${easing} ${delay}ms ${iterStr} ${dir} ${fill}`;
      css = upsertIdRule(css, t.id, value, origin);
    }

    await persist(css);

    return okText({
      ok: true,
      path: safePath,
      name: animName,
      targets: targets.map((t) => t.id),
      ...(input.preset ? { preset: input.preset } : {}),
      ...previewField(),
    });
  } catch (e) {
    return errText(`rekix_animate failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

