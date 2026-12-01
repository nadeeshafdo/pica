import { lstatSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { getElById, resolveSafePath } from "./rekix-file.js";

export const SFX_PRESET_NAMES = [
  "whoosh",
  "pop",
  "click",
  "riser",
  "impact",
  "chime",
  "subDrop",
  "ambientPad",
] as const;
export type SfxPresetName = (typeof SFX_PRESET_NAMES)[number];

export type SynthWaveform = "sine" | "square" | "saw" | "triangle" | "noise";
export type FilterType = "lowpass" | "highpass" | "bandpass";

export interface Adsr {
  attackMs: number;
  decayMs: number;
  sustain: number;
  releaseMs: number;
}

export interface SynthFilter {
  type: FilterType;
  cutoffHz: number;
  endCutoffHz?: number;
  q?: number;
}

export interface SynthDelay {
  timeMs: number;
  feedback: number;
  mix: number;
}

interface BaseEvent {
  id: string;
  startMs: number;
  gain?: number;
  seed?: number;
}

export interface SfxEvent extends BaseEvent {
  kind: "sfx";
  preset: SfxPresetName;
  durationMs?: number;
  pitch?: number;
}

export interface SynthEvent extends BaseEvent {
  kind: "synth";
  waveform: SynthWaveform;
  freqHz: number;
  endFreqHz?: number;
  durationMs: number;
  adsr?: Adsr;
  filter?: SynthFilter;
  delay?: SynthDelay;
}

export interface ClipEvent extends BaseEvent {
  kind: "clip";
  path: string;
  trimStartMs?: number;
  durationMs?: number;
  fadeInMs?: number;
  fadeOutMs?: number;
}

export type AudioEvent = SfxEvent | SynthEvent | ClipEvent;

export interface AudioTrack {
  id: string;
  name?: string;
  gain: number;
  pan: number;
  muted: boolean;
  events: AudioEvent[];
}

export interface AudioTimeline {
  version: 1;
  sampleRate: number;
  bpm?: number;
  masterGain: number;
  tracks: AudioTrack[];
}

const MAX_MS = 600000;
const ID_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function assertFiniteIn(v: number, min: number, max: number, label: string): void {
  if (!isFiniteNum(v) || v < min || v > max) {
    throw new Error(`Invalid audio ${label}: ${String(v)}. Expected [${min}, ${max}].`);
  }
}

function assertEventTime(v: number, label: string): void {
  if (!isFiniteNum(v) || v < 0 || v > MAX_MS) {
    throw new Error(`Invalid audio ${label}: ${String(v)}. Expected [0, ${MAX_MS}].`);
  }
}

export function assertSafeAudioClipPath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new Error("Rejected: audio clip path must not be empty.");
  }
  if (rawPath.includes("\0")) throw new Error("Rejected: path contains null bytes.");
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) throw new Error("Rejected: audio clip path must not be empty.");
  if (trimmed.startsWith("-")) throw new Error("Rejected: audio clip path must not look like a flag.");
  const lowered = trimmed.replace(/[\x00-\x20\x7F]+/g, "").toLowerCase();
  if (lowered.includes("data:")) throw new Error("Rejected: data: audio blobs are not allowed.");
  if (lowered.includes("http:") || lowered.includes("https:") || lowered.includes("file:")) {
    throw new Error("Rejected: external URL in audio clip path.");
  }
  if (lowered.includes("://")) throw new Error("Rejected: URL protocol in audio clip path.");
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(lowered)) {
    throw new Error("Rejected: URL protocol in audio clip path.");
  }
  const resolved = resolveSafePath(trimmed);
  if (resolved.trim().startsWith("-")) throw new Error("Rejected: audio clip path must not look like a flag.");
  return resolved;
}

function isExpectedAudioTempDir(dir: string): boolean {
  if (basename(dir).startsWith("rekix-audio-") !== true) return false;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch {
    return false;
  }
  return true;
}

async function cleanupTempDir(dir: string | null): Promise<void> {
  if (!dir || !isExpectedAudioTempDir(dir)) return;
  try {
    await rm(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

// ---------- Deterministic PRNG ----------

export function mulberry32(seed: number): () => number {
  let a = (seed >>> 0) || 0x9e3779b9;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// ---------- Validation ----------

function validateAdsr(a: Adsr): void {
  if (typeof a !== "object" || a === null) throw new Error("Invalid audio adsr.");
  assertEventTime(a.attackMs, "adsr.attackMs");
  assertEventTime(a.decayMs, "adsr.decayMs");
  assertFiniteIn(a.sustain, 0, 1, "adsr.sustain");
  assertEventTime(a.releaseMs, "adsr.releaseMs");
}

function validateFilter(f: SynthFilter): void {
  if (typeof f !== "object" || f === null) throw new Error("Invalid audio filter.");
  if (f.type !== "lowpass" && f.type !== "highpass" && f.type !== "bandpass") {
    throw new Error(`Invalid audio filter.type: ${String(f.type)}.`);
  }
  assertFiniteIn(f.cutoffHz, 20, 20000, "filter.cutoffHz");
  if (f.endCutoffHz !== undefined) assertFiniteIn(f.endCutoffHz, 20, 20000, "filter.endCutoffHz");
  if (f.q !== undefined) assertFiniteIn(f.q, 0.5, 12, "filter.q");
}

function validateDelay(d: SynthDelay): void {
  if (typeof d !== "object" || d === null) throw new Error("Invalid audio delay.");
  assertEventTime(d.timeMs, "delay.timeMs");
  assertFiniteIn(d.feedback, 0, 0.85, "delay.feedback");
  assertFiniteIn(d.mix, 0, 1, "delay.mix");
}

function validateEvent(ev: AudioEvent): void {
  if (typeof ev !== "object" || ev === null) throw new Error("Invalid audio event.");
  if (typeof ev.id !== "string" || !ID_RE.test(ev.id)) {
    throw new Error(`Invalid audio event id: ${String((ev as { id?: unknown }).id)}.`);
  }
  assertEventTime(ev.startMs, "event.startMs");
  if (ev.gain !== undefined) assertFiniteIn(ev.gain, 0, 2, "event.gain");
  if (ev.seed !== undefined) {
    if (!isFiniteNum(ev.seed)) throw new Error("Invalid audio event.seed.");
  }
  if (ev.kind === "sfx") {
    if (!(SFX_PRESET_NAMES as readonly string[]).includes(ev.preset)) {
      throw new Error(`Invalid audio sfx preset: ${String(ev.preset)}.`);
    }
    if (ev.durationMs !== undefined) assertEventTime(ev.durationMs, "sfx.durationMs");
    if (ev.pitch !== undefined) assertFiniteIn(ev.pitch, 0.25, 4, "sfx.pitch");
  } else if (ev.kind === "synth") {
    if (!["sine", "square", "saw", "triangle", "noise"].includes(ev.waveform)) {
      throw new Error(`Invalid audio waveform: ${String(ev.waveform)}.`);
    }
    assertFiniteIn(ev.freqHz, 20, 20000, "synth.freqHz");
    if (ev.endFreqHz !== undefined) assertFiniteIn(ev.endFreqHz, 20, 20000, "synth.endFreqHz");
    assertEventTime(ev.durationMs, "synth.durationMs");
    if (ev.adsr !== undefined) validateAdsr(ev.adsr);
    if (ev.filter !== undefined) validateFilter(ev.filter);
    if (ev.delay !== undefined) validateDelay(ev.delay);
  } else if (ev.kind === "clip") {
    if (typeof ev.path !== "string" || ev.path.length === 0) throw new Error("Invalid audio clip path.");
    assertSafeAudioClipPath(ev.path);
    if (ev.trimStartMs !== undefined) assertEventTime(ev.trimStartMs, "clip.trimStartMs");
    if (ev.durationMs !== undefined) assertEventTime(ev.durationMs, "clip.durationMs");
    if (ev.fadeInMs !== undefined) assertEventTime(ev.fadeInMs, "clip.fadeInMs");
    if (ev.fadeOutMs !== undefined) assertEventTime(ev.fadeOutMs, "clip.fadeOutMs");
  } else {
    throw new Error(`Invalid audio event kind: ${String((ev as { kind?: unknown }).kind)}.`);
  }
}

function validateTrack(t: AudioTrack): void {
  if (typeof t !== "object" || t === null) throw new Error("Invalid audio track.");
  if (typeof t.id !== "string" || !ID_RE.test(t.id)) throw new Error(`Invalid audio track id: ${String(t.id)}.`);
  assertFiniteIn(t.gain, 0, 2, "track.gain");
  assertFiniteIn(t.pan, -1, 1, "track.pan");
  if (typeof t.muted !== "boolean") throw new Error("Invalid audio track.muted.");
  if (!Array.isArray(t.events)) throw new Error("Invalid audio track.events.");
  const seen = new Set<string>();
  for (const ev of t.events) {
    validateEvent(ev);
    if (seen.has(ev.id)) throw new Error(`Duplicate audio event id: ${ev.id}.`);
    seen.add(ev.id);
  }
}

export function validateTimeline(t: AudioTimeline): void {
  if (typeof t !== "object" || t === null) throw new Error("Invalid audio timeline.");
  if (t.version !== 1) throw new Error("Invalid audio timeline version.");
  assertFiniteIn(t.sampleRate, 8000, 48000, "sampleRate");
  if (!Number.isInteger(t.sampleRate)) throw new Error("Invalid audio sampleRate: must be integer.");
  if (t.bpm !== undefined) assertFiniteIn(t.bpm, 20, 300, "bpm");
  assertFiniteIn(t.masterGain, 0, 2, "masterGain");
  if (!Array.isArray(t.tracks)) throw new Error("Invalid audio tracks.");
  const seen = new Set<string>();
  for (const tr of t.tracks) {
    validateTrack(tr);
    if (seen.has(tr.id)) throw new Error(`Duplicate audio track id: ${tr.id}.`);
    seen.add(tr.id);
  }
}

export function parseAudioTimeline(doc: Document): AudioTimeline | null {
  const el = getElById(doc, "rekix-audio");
  if (!el) return null;
  const raw = (el.textContent ?? "").trim();
  if (!raw) return null;
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    throw new Error("Invalid audio timeline JSON.");
  }
  const t = j as AudioTimeline;
  validateTimeline(t);
  return t;
}

export function writeAudioTimeline(doc: Document, timeline: AudioTimeline): void {
  validateTimeline(timeline);
  const raw = JSON.stringify(timeline);
  let el = getElById(doc, "rekix-audio");
  if (!el) {
    const svg = doc.documentElement;
    if (!svg) throw new Error("Missing <svg> root.");
    el = doc.createElementNS("http://www.w3.org/2000/svg", "metadata");
    el.setAttribute("id", "rekix-audio");
    const root = getElById(doc, "rekix-root");
    if (root && root.parentElement) root.parentElement.insertBefore(el, root);
    else svg.appendChild(el);
  }
  el.textContent = raw;
}

export function eventEndMs(ev: AudioEvent, defaultDur = 0): number {
  if (ev.kind === "synth") return ev.startMs + ev.durationMs;
  if (ev.kind === "clip") return ev.startMs + (ev.durationMs ?? defaultDur);
  return ev.startMs + (ev.durationMs ?? defaultDur);
}

export function timelineDurationMs(t: AudioTimeline): number {
  let max = 0;
  for (const tr of t.tracks) {
    for (const ev of tr.events) {
      let dur = 0;
      if (ev.kind === "synth") dur = ev.durationMs;
      else if (ev.durationMs !== undefined) dur = ev.durationMs;
      else if (ev.kind === "sfx") dur = defaultSfxDurationMs(ev.preset);
      else dur = 0;
      const end = ev.startMs + dur;
      if (end > max) max = end;
    }
  }
  return Math.min(MAX_MS, Math.max(0, Math.ceil(max)));
}

function defaultSfxDurationMs(preset: SfxPresetName): number {
  switch (preset) {
    case "whoosh": return 900;
    case "pop": return 320;
    case "click": return 160;
    case "riser": return 1400;
    case "impact": return 1000;
    case "chime": return 1800;
    case "subDrop": return 1100;
    case "ambientPad": return 2400;
    default: return 600;
  }
}

export function getWavDurationMs(buf: Uint8Array): number | null {
  try {
    if (buf.length < 44) return null;
    const riff = String.fromCharCode(buf[0] as number, buf[1] as number, buf[2] as number, buf[3] as number);
    const wave = String.fromCharCode(buf[8] as number, buf[9] as number, buf[10] as number, buf[11] as number);
    if (riff !== "RIFF" || wave !== "WAVE") return null;
    let pos = 12;
    let sampleRate = 0;
    let channels = 0;
    let bits = 0;
    let dataLen = 0;
    let foundFmt = false;
    let foundData = false;
    while (pos + 8 <= buf.length) {
      const id = String.fromCharCode(buf[pos] as number, buf[pos + 1] as number, buf[pos + 2] as number, buf[pos + 3] as number);
      const size = readU32LE(buf, pos + 4);
      if (!Number.isFinite(size) || size < 0 || size > 50 * 1024 * 1024) return null;
      if (id === "fmt ") {
        if (pos + 24 > buf.length) return null;
        channels = readU16LE(buf, pos + 10);
        sampleRate = readU32LE(buf, pos + 12);
        bits = readU16LE(buf, pos + 22);
        foundFmt = true;
      } else if (id === "data") {
        dataLen = size;
        foundData = true;
        break;
      }
      pos += 8 + size + (size % 2);
      if (pos > buf.length) break;
    }
    if (!foundFmt || !foundData) return null;
    if (!(sampleRate >= 8000 && sampleRate <= 192000)) return null;
    if (channels !== 1 && channels !== 2) return null;
    const bytesPerSample = bits / 8;
    if (![1, 2, 3, 4].includes(bytesPerSample)) return null;
    const frames = Math.floor(dataLen / (bytesPerSample * channels));
    if (frames <= 0 || frames > 48000 * 610) return null;
    return (frames / sampleRate) * 1000;
  } catch {
    return null;
  }
}

export async function probeClipDurationMs(clipPath: string): Promise<number | null> {
  let safe: string;
  try {
    safe = assertSafeAudioClipPath(clipPath);
  } catch {
    return null;
  }
  const lower = safe.toLowerCase();
  try {
    if (lower.endsWith(".wav")) {
      try {
        const head = new Uint8Array(await Bun.file(safe).slice(0, 65536).arrayBuffer());
        const msHead = getWavDurationMs(head);
        if (msHead !== null) return Math.max(1, Math.ceil(msHead));
      } catch {
        // fall through to full read
      }
      const buf = new Uint8Array(await Bun.file(safe).arrayBuffer());
      // If the header slice already covered the file, avoid parsing twice.
      if (buf.length <= 65536) return null;
      const ms = getWavDurationMs(buf);
      return ms === null ? null : Math.max(1, Math.ceil(ms));
    }
    const which = (Bun as unknown as { which?: (b: string) => string | null }).which;
    let ffprobe: string | null = null;
    try {
      ffprobe = typeof which === "function" ? (which("ffprobe") as string | null) : "ffprobe";
    } catch {
      ffprobe = null;
    }
    if (!ffprobe) {
      try {
        const proc = Bun.spawn(["ffprobe", "-version"], { stdout: "ignore", stderr: "ignore" });
        const exit = await proc.exited;
        if (exit === 0) ffprobe = "ffprobe";
      } catch {
        ffprobe = null;
      }
    }
    if (ffprobe) {
      try {
        const proc = Bun.spawn([ffprobe, "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", safe], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
        });
        const out = await new Response(proc.stdout as unknown as ReadableStream).text();
        const exit = await proc.exited;
        if (exit === 0) {
          const secs = Number.parseFloat(out.trim());
          if (Number.isFinite(secs) && secs > 0 && secs * 1000 <= MAX_MS + 1000) {
            return Math.max(1, Math.ceil(secs * 1000));
          }
        }
      } catch {
        // fall through to decode fallback
      }
    }
    return null;
  } catch {
    return null;
  }
}

// ---------- DSP primitives ----------

function adsrEnvelope(totalSamples: number, sampleRate: number, adsr?: Adsr): Float32Array {
  const env = new Float32Array(totalSamples);
  if (totalSamples === 0) return env;
  const a = adsr ?? { attackMs: 8, decayMs: 60, sustain: 0.8, releaseMs: 120 };
  const aS = Math.min(totalSamples, Math.floor((a.attackMs / 1000) * sampleRate));
  const dS = Math.min(totalSamples - aS, Math.floor((a.decayMs / 1000) * sampleRate));
  const rS = Math.min(totalSamples - aS - dS, Math.floor((a.releaseMs / 1000) * sampleRate));
  const sS = Math.max(0, totalSamples - aS - dS - rS);
  let i = 0;
  for (let k = 0; k < aS; k++, i++) env[i] = aS <= 1 ? 1 : k / (aS - 1);
  for (let k = 0; k < dS; k++, i++) {
    const t = dS <= 1 ? 1 : k / (dS - 1);
    env[i] = 1 + (a.sustain - 1) * t;
  }
  for (let k = 0; k < sS; k++, i++) env[i] = a.sustain;
  for (let k = 0; k < rS; k++, i++) {
    const t = rS <= 1 ? 0 : k / (rS - 1);
    env[i] = a.sustain * (1 - t);
  }
  while (i < totalSamples) env[i++] = 0;
  return env;
}

function oscSample(wave: SynthWaveform, phase: number, rand: () => number): number {
  switch (wave) {
    case "sine": return Math.sin(phase);
    case "square": return Math.sin(phase) >= 0 ? 0.8 : -0.8;
    case "saw": {
      const p = (phase / (Math.PI * 2)) % 1;
      const u = p < 0 ? p + 1 : p;
      return 2 * u - 1;
    }
    case "triangle": {
      const p = (phase / (Math.PI * 2)) % 1;
      const u = p < 0 ? p + 1 : p;
      return 4 * Math.abs(u - 0.5) - 1;
    }
    case "noise": return rand() * 2 - 1;
    default: return 0;
  }
}

function renderOscMono(
  wave: SynthWaveform,
  freqHz: number,
  endFreqHz: number | undefined,
  durationMs: number,
  sampleRate: number,
  seed: number,
  adsr?: Adsr,
): Float32Array {
  const n = Math.max(0, Math.floor((durationMs / 1000) * sampleRate));
  const out = new Float32Array(n);
  if (n === 0) return out;
  const env = adsrEnvelope(n, sampleRate, adsr);
  const rand = mulberry32(seed >>> 0);
  let phase = 0;
  const f0 = Math.min(20000, Math.max(20, freqHz));
  const f1 = Math.min(20000, Math.max(20, endFreqHz ?? freqHz));
  for (let i = 0; i < n; i++) {
    const t = n <= 1 ? 1 : i / (n - 1);
    const f = f0 + (f1 - f0) * t;
    phase += (2 * Math.PI * f) / sampleRate;
    if (phase > Math.PI * 2 * 1024) phase %= Math.PI * 2;
    const s = oscSample(wave, phase, rand);
    out[i] = s * (env[i] as number);
  }
  return out;
}

function biquadCoeffs(type: FilterType, cutoffHz: number, sampleRate: number, q: number): { b0: number; b1: number; b2: number; a1: number; a2: number } {
  const fc = Math.min(sampleRate * 0.45, Math.max(20, cutoffHz));
  const qq = Math.min(12, Math.max(0.5, q));
  const w0 = (2 * Math.PI * fc) / sampleRate;
  const cosW = Math.cos(w0);
  const sinW = Math.sin(w0);
  const alpha = sinW / (2 * qq);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let a0 = 1;
  let a1 = 0;
  let a2 = 0;
  if (type === "lowpass") {
    b0 = (1 - cosW) / 2;
    b1 = 1 - cosW;
    b2 = (1 - cosW) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW;
    a2 = 1 - alpha;
  } else if (type === "highpass") {
    b0 = (1 + cosW) / 2;
    b1 = -(1 + cosW);
    b2 = (1 + cosW) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW;
    a2 = 1 - alpha;
  } else {
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
    a0 = 1 + alpha;
    a1 = -2 * cosW;
    a2 = 1 - alpha;
  }
  if (!Number.isFinite(a0) || Math.abs(a0) < 1e-9) a0 = 1;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

export function applyBiquadFilter(mono: Float32Array, type: FilterType, cutoffHz: number, endCutoffHz: number | undefined, sampleRate: number, qRaw?: number): Float32Array {
  const out = new Float32Array(mono.length);
  const q = Math.min(12, Math.max(0.5, qRaw ?? 0.9));
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  const n = mono.length;
  const c0 = cutoffHz;
  const c1 = endCutoffHz ?? cutoffHz;
  if (c0 === c1) {
    const c = biquadCoeffs(type, c0, sampleRate, q);
    const b0 = c.b0;
    const b1 = c.b1;
    const b2 = c.b2;
    const a1 = c.a1;
    const a2 = c.a2;
    for (let i = 0; i < n; i++) {
      const x = mono[i] as number;
      let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      if (!Number.isFinite(y)) y = 0;
      if (y > 4) y = 4;
      else if (y < -4) y = -4;
      if (Math.abs(y) < 1e-12) y = 0;
      x2 = x1;
      x1 = x;
      y2 = y1;
      y1 = y;
      out[i] = y;
    }
    return out;
  }
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let a1 = 0;
  let a2 = 0;
  const updateCoeffs = (fcRaw: number): void => {
    const fc = Math.min(sampleRate * 0.45, Math.max(20, fcRaw));
    const w0 = (2 * Math.PI * fc) / sampleRate;
    const cosW = Math.cos(w0);
    const sinW = Math.sin(w0);
    const alpha = sinW / (2 * q);
    let tb0 = 0;
    let tb1 = 0;
    let tb2 = 0;
    let ta0 = 1;
    let ta1 = 0;
    let ta2 = 0;
    if (type === "lowpass") {
      tb0 = (1 - cosW) / 2;
      tb1 = 1 - cosW;
      tb2 = (1 - cosW) / 2;
      ta0 = 1 + alpha;
      ta1 = -2 * cosW;
      ta2 = 1 - alpha;
    } else if (type === "highpass") {
      tb0 = (1 + cosW) / 2;
      tb1 = -(1 + cosW);
      tb2 = (1 + cosW) / 2;
      ta0 = 1 + alpha;
      ta1 = -2 * cosW;
      ta2 = 1 - alpha;
    } else {
      tb0 = alpha;
      tb1 = 0;
      tb2 = -alpha;
      ta0 = 1 + alpha;
      ta1 = -2 * cosW;
      ta2 = 1 - alpha;
    }
    if (!Number.isFinite(ta0) || Math.abs(ta0) < 1e-9) ta0 = 1;
    b0 = tb0 / ta0;
    b1 = tb1 / ta0;
    b2 = tb2 / ta0;
    a1 = ta1 / ta0;
    a2 = ta2 / ta0;
  };
  updateCoeffs(c0);
  for (let i = 0; i < n; i++) {
    if (i !== 0 && (i % 32) === 0) {
      const t = n <= 1 ? 1 : i / (n - 1);
      updateCoeffs(c0 + (c1 - c0) * t);
    }
    const x = mono[i] as number;
    let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    if (!Number.isFinite(y)) y = 0;
    if (y > 4) y = 4;
    else if (y < -4) y = -4;
    if (Math.abs(y) < 1e-12) y = 0;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    out[i] = y;
  }
  return out;
}

export function applyDelay(mono: Float32Array, sampleRate: number, delay?: SynthDelay): Float32Array {
  if (!delay) return mono;
  const dSamples = Math.max(1, Math.min(mono.length, Math.floor((delay.timeMs / 1000) * sampleRate)));
  const fb = Math.min(0.85, Math.max(0, delay.feedback));
  const mix = Math.min(1, Math.max(0, delay.mix));
  const out = new Float32Array(mono.length);
  const line = new Float32Array(dSamples);
  let pos = 0;
  for (let i = 0; i < mono.length; i++) {
    const x = mono[i] as number;
    const d = line[pos] as number;
    const y = x + d * fb;
    line[pos] = y;
    pos = (pos + 1) % dSamples;
    const v = x * (1 - mix) + d * mix;
    out[i] = Number.isFinite(v) ? v : 0;
  }
  return out;
}

function panGains(pan: number): { l: number; r: number } {
  const p = Math.min(1, Math.max(-1, pan));
  const a = ((p + 1) * Math.PI) / 4;
  return { l: Math.cos(a), r: Math.sin(a) };
}

// ---------- SFX recipes ----------

function bellEnv(n: number): Float32Array {
  const env = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = n <= 1 ? 0 : i / (n - 1);
    env[i] = Math.sin(Math.PI * Math.min(1, t * 1.02)) * Math.exp(-3.2 * t) + 0.25 * Math.exp(-9 * t);
  }
  return env;
}

function renderSfxPreset(preset: SfxPresetName, durationMs: number, sampleRate: number, seed: number, pitch: number): Float32Array {
  const n = Math.max(1, Math.floor((durationMs / 1000) * sampleRate));
  const rand = mulberry32((seed >>> 0) ^ hashSeed(preset));
  const out = new Float32Array(n);
  const p = Math.min(4, Math.max(0.25, pitch));
  if (preset === "whoosh") {
    let noise: Float32Array = new Float32Array(n);
    for (let i = 0; i < n; i++) noise[i] = rand() * 2 - 1;
    noise = applyBiquadFilter(noise, "bandpass", 400 * p, 4200 * p, sampleRate, 1.4);
    const env = bellEnv(n);
    for (let i = 0; i < n; i++) out[i] = (noise[i] as number) * (env[i] as number) * 0.9;
    return out;
  }
  if (preset === "pop") {
    const body = renderOscMono("sine", 520 * p, 140 * p, durationMs, sampleRate, seed, {
      attackMs: 4,
      decayMs: 90,
      sustain: 0.25,
      releaseMs: 140,
    });
    const tr = Math.min(n, Math.floor(0.012 * sampleRate));
    for (let i = 0; i < n; i++) {
      let v = body[i] as number;
      if (i < tr) v += (rand() * 2 - 1) * 0.35 * (1 - i / Math.max(1, tr));
      out[i] = v * 0.95;
    }
    return out;
  }
  if (preset === "click") {
    let noise: Float32Array = new Float32Array(n);
    for (let i = 0; i < n; i++) noise[i] = rand() * 2 - 1;
    noise = applyBiquadFilter(noise, "highpass", 3200, 5200, sampleRate, 0.9);
    const ping = renderOscMono("sine", 2200 * p, 2100 * p, Math.min(durationMs, 70), sampleRate, seed, {
      attackMs: 1,
      decayMs: 18,
      sustain: 0.2,
      releaseMs: 40,
    });
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      const g = Math.exp(-t * 55);
      let v = (noise[i] as number) * g * 0.7;
      if (i < ping.length) v += (ping[i] as number) * 0.5;
      out[i] = v;
    }
    return out;
  }
  if (preset === "riser") {
    const saw = renderOscMono("saw", 160 * p, 880 * p, durationMs, sampleRate, seed, {
      attackMs: Math.min(1200, durationMs * 0.7),
      decayMs: 80,
      sustain: 0.9,
      releaseMs: Math.min(220, durationMs * 0.2),
    });
    let noise: Float32Array = new Float32Array(n);
    for (let i = 0; i < n; i++) noise[i] = rand() * 2 - 1;
    noise = applyBiquadFilter(noise, "bandpass", 500, 6000 * Math.min(2, p), sampleRate, 1.1);
    for (let i = 0; i < n; i++) {
      const t = n <= 1 ? 1 : i / (n - 1);
      const cresc = t * t;
      out[i] = ((saw[i] as number) * 0.45 + (noise[i] as number) * 0.4) * cresc;
    }
    return out;
  }
  if (preset === "impact") {
    const sub = renderOscMono("sine", 120, 38, durationMs, sampleRate, seed, {
      attackMs: 3,
      decayMs: 220,
      sustain: 0.4,
      releaseMs: 480,
    });
    let noise: Float32Array = new Float32Array(n);
    for (let i = 0; i < n; i++) noise[i] = rand() * 2 - 1;
    noise = applyBiquadFilter(noise, "lowpass", 900, 160, sampleRate, 0.8);
    const tr = Math.min(n, Math.floor(0.01 * sampleRate));
    for (let i = 0; i < n; i++) {
      const t = i / sampleRate;
      const g = Math.exp(-t * 4.2);
      let v = (sub[i] as number) * 0.85 + (noise[i] as number) * g * 0.65;
      if (i < tr) v += (rand() * 2 - 1) * 0.4 * (1 - i / Math.max(1, tr));
      out[i] = v;
    }
    return out;
  }
  if (preset === "chime") {
    const partials: Array<[number, number]> = [
      [1, 0.55],
      [1.5, 0.28],
      [2, 0.32],
      [3, 0.14],
    ];
    const base = 660 * p;
    for (const [mult, amp] of partials) {
      const tone = renderOscMono("sine", base * mult, base * mult * 0.998, durationMs, sampleRate, seed + Math.floor(mult * 77), {
        attackMs: 4,
        decayMs: 320,
        sustain: 0.35,
        releaseMs: 900,
      });
      for (let i = 0; i < n; i++) out[i] = ((out[i] ?? 0) + ((tone[i] ?? 0) as number) * amp);
    }
    const wet = applyDelay(out.slice(), sampleRate, { timeMs: 270, feedback: 0.32, mix: 0.22 });
    for (let i = 0; i < n; i++) out[i] = ((out[i] as number) * 0.78 + (wet[i] as number) * 0.35) * 0.8;
    return out;
  }
  if (preset === "subDrop") {
    const body = renderOscMono("sine", 110 * p, 28, durationMs, sampleRate, seed, {
      attackMs: 10,
      decayMs: 160,
      sustain: 0.75,
      releaseMs: 420,
    });
    for (let i = 0; i < n; i++) {
      const v = body[i] as number;
      out[i] = v * 0.9 + Math.tanh(v * 1.6) * 0.12;
    }
    return out;
  }
  // ambientPad: detuned warm chord
  const freqs = [220 * p, 277.18 * p, 329.63 * p];
  for (let vi = 0; vi < freqs.length; vi++) {
    const f = freqs[vi] as number;
    for (const det of [0.998, 1.002]) {
      const tone = renderOscMono("saw", f * det, f * det, durationMs, sampleRate, seed + vi * 131 + Math.floor(det * 50), {
        attackMs: Math.min(900, durationMs * 0.35),
        decayMs: 300,
        sustain: 0.8,
        releaseMs: Math.min(900, durationMs * 0.35),
      });
      const soft = applyBiquadFilter(tone, "lowpass", 1400, 1100, sampleRate, 0.7);
      for (let i = 0; i < n; i++) out[i] = ((out[i] ?? 0) + ((soft[i] ?? 0) as number) * 0.16);
    }
  }
  return out;
}

// ---------- WAV decode ----------

interface DecodedWav {
  sampleRate: number;
  channels: 1 | 2;
  data: Float32Array[];
}

function readU16LE(b: Uint8Array, o: number): number {
  return (b[o] as number) | ((b[o + 1] as number) << 8);
}
export function readU32LE(b: Uint8Array, o: number): number {
  return (((b[o] as number) | ((b[o + 1] as number) << 8) | ((b[o + 2] as number) << 16) | ((b[o + 3] as number) << 24)) >>> 0);
}
function readI16LE(b: Uint8Array, o: number): number {
  const u = readU16LE(b, o);
  return u >= 32768 ? u - 65536 : u;
}
function readI24LE(b: Uint8Array, o: number): number {
  const u = (b[o] as number) | ((b[o + 1] as number) << 8) | ((b[o + 2] as number) << 16);
  return u >= 8388608 ? u - 16777216 : u;
}
function readF32LE(b: Uint8Array, o: number): number {
  const dv = new DataView(b.buffer, b.byteOffset + o, 4);
  return dv.getFloat32(0, true);
}

export function decodeWavBuffer(buf: Uint8Array): DecodedWav {
  if (buf.length < 44) throw new Error("Invalid WAV: too short.");
  if (buf.length > 50 * 1024 * 1024) throw new Error("Rejected: WAV clip exceeds 50MB cap.");
  const riff = String.fromCharCode(buf[0] as number, buf[1] as number, buf[2] as number, buf[3] as number);
  const wave = String.fromCharCode(buf[8] as number, buf[9] as number, buf[10] as number, buf[11] as number);
  if (riff !== "RIFF" || wave !== "WAVE") throw new Error("Invalid WAV header.");
  let pos = 12;
  let fmt = 1;
  let channels = 1;
  let sampleRate = 44100;
  let bits = 16;
  let dataStart = -1;
  let dataLen = 0;
  while (pos + 8 <= buf.length) {
    const id = String.fromCharCode(buf[pos] as number, buf[pos + 1] as number, buf[pos + 2] as number, buf[pos + 3] as number);
    const size = readU32LE(buf, pos + 4);
    if (id === "fmt ") {
      fmt = readU16LE(buf, pos + 8);
      channels = readU16LE(buf, pos + 10);
      sampleRate = readU32LE(buf, pos + 12);
      bits = readU16LE(buf, pos + 22);
    } else if (id === "data") {
      dataStart = pos + 8;
      dataLen = size;
      break;
    }
    pos += 8 + size + (size % 2);
  }
  if (dataStart < 0) throw new Error("Invalid WAV: missing data chunk.");
  if (channels !== 1 && channels !== 2) throw new Error("Unsupported WAV channels (only mono/stereo).");
  if (!(sampleRate >= 8000 && sampleRate <= 192000)) throw new Error("Unsupported WAV sample rate.");
  const bytesPerSample = bits / 8;
  if (![1, 2, 3, 4].includes(bytesPerSample)) throw new Error("Unsupported WAV bit depth.");
  if (fmt !== 1 && fmt !== 3) throw new Error("Unsupported WAV format (only PCM/float).");
  if (fmt === 3 && bits !== 32) throw new Error("Unsupported WAV float depth.");
  const frames = Math.floor(dataLen / (bytesPerSample * channels));
  if (frames <= 0 || frames > 48000 * 610) throw new Error("Invalid WAV data length.");
  const ch0 = new Float32Array(frames);
  const ch1 = channels === 2 ? new Float32Array(frames) : null;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const o = dataStart + (i * channels + c) * bytesPerSample;
      let v = 0;
      if (fmt === 1 && bits === 8) v = (((buf[o] as number) - 128) / 128);
      else if (fmt === 1 && bits === 16) v = readI16LE(buf, o) / 32768;
      else if (fmt === 1 && bits === 24) v = readI24LE(buf, o) / 8388608;
      else if (fmt === 1 && bits === 32) {
        const u = readU32LE(buf, o);
        const s = u >= 2147483648 ? u - 4294967296 : u;
        v = s / 2147483648;
      } else if (fmt === 3) v = readF32LE(buf, o);
      if (!Number.isFinite(v)) v = 0;
      v = Math.max(-1, Math.min(1, v));
      if (c === 0) ch0[i] = v;
      else if (ch1) ch1[i] = v;
    }
  }
  return { sampleRate, channels: channels as 1 | 2, data: ch1 ? [ch0, ch1] : [ch0] };
}

function resampleLinear(src: Float32Array, srcRate: number, dstRate: number, dstLen: number): Float32Array {
  const out = new Float32Array(dstLen);
  if (dstLen === 0) return out;
  if (srcRate === dstRate) {
    const n = Math.min(src.length, dstLen);
    for (let i = 0; i < n; i++) out[i] = src[i] as number;
    return out;
  }
  const ratio = srcRate / dstRate;
  for (let i = 0; i < dstLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(src.length - 1, i0 + 1);
    const frac = pos - i0;
    const a = src[Math.max(0, Math.min(src.length - 1, i0))] as number;
    const b = src[Math.max(0, Math.min(src.length - 1, i1))] as number;
    const v = a + (b - a) * frac;
    out[i] = Number.isFinite(v) ? v : 0;
  }
  return out;
}

async function decodeClipToStereo(clipPath: string, targetRate: number): Promise<{ left: Float32Array; right: Float32Array; srcRate: number }> {
  const safe = assertSafeAudioClipPath(clipPath);
  const lower = safe.toLowerCase();
  const isWav = lower.endsWith(".wav");
  if (isWav) {
    const buf = new Uint8Array(await Bun.file(safe).arrayBuffer());
    const dec = decodeWavBuffer(buf);
    const frames = dec.data[0]?.length ?? 0;
    const dstLen = Math.max(1, Math.floor((frames / dec.sampleRate) * targetRate));
    const l = resampleLinear(dec.data[0] as Float32Array, dec.sampleRate, targetRate, dstLen);
    const r = dec.channels === 2 ? resampleLinear(dec.data[1] as Float32Array, dec.sampleRate, targetRate, dstLen) : l.slice();
    return { left: l, right: r, srcRate: dec.sampleRate };
  }
  // Compressed: ffmpeg decode to temp wav
  const extOk = [".mp3", ".ogg", ".m4a", ".flac", ".oga", ".opus", ".aac"].some((e) => lower.endsWith(e));
  if (!extOk) throw new Error(`Unsupported audio clip format: ${clipPath}. Use .wav, .mp3, .ogg, .m4a, or .flac.`);
  let tmpDir: string | null = null;
  try {
    tmpDir = await mkdtemp(join(tmpdir(), "rekix-audio-"));
    const tmpWav = join(tmpDir, "clip.wav");
    const proc = Bun.spawn(
      ["ffmpeg", "-y", "-nostdin", "-loglevel", "error", "-protocol_whitelist", "file", "-i", safe, "-ar", String(targetRate), "-ac", "2", "-c:a", "pcm_s16le", tmpWav],
      { stdout: "ignore", stderr: "pipe" },
    );
    const exit = await proc.exited;
    if (exit !== 0) {
      let err = "";
      try {
        const s = proc.stderr;
        if (s && typeof s !== "number") err = await new Response(s as ReadableStream).text();
      } catch {
        // ignore
      }
      throw new Error(`ffmpeg decode failed for clip: ${err.slice(0, 300)}`);
    }
    const buf = new Uint8Array(await Bun.file(tmpWav).arrayBuffer());
    const dec = decodeWavBuffer(buf);
    const l = dec.data[0] as Float32Array;
    const r = (dec.data[1] as Float32Array) ?? l.slice();
    return { left: l.slice(), right: r.slice(), srcRate: dec.sampleRate };
  } finally {
    await cleanupTempDir(tmpDir);
  }
}

// ---------- Renderer ----------

export interface RenderedAudio {
  left: Float32Array;
  right: Float32Array;
  sampleRate: number;
  durationMs: number;
  peak: number;
  peakDb: number;
}

export async function renderAudioTimeline(timeline: AudioTimeline, durationMs?: number): Promise<RenderedAudio> {
  validateTimeline(timeline);
  const sr = timeline.sampleRate;
  let baseMs: number;
  if (durationMs !== undefined) {
    baseMs = durationMs;
  } else {
    baseMs = timelineDurationMs(timeline);
    for (const track of timeline.tracks) {
      if (track.muted) continue;
      for (const ev of track.events) {
        if (ev.kind !== "clip" || ev.durationMs !== undefined) continue;
        try {
          const probed = await probeClipDurationMs(ev.path);
          if (probed !== null && Number.isFinite(probed) && probed > 0) {
            const trim = ev.trimStartMs ?? 0;
            const effective = Math.max(1, probed - trim);
            const end = ev.startMs + effective;
            if (end > baseMs) baseMs = end;
          }
        } catch {
          // ignore probe failures, fall back to timeline duration
        }
      }
    }
  }
  const totalMs = Math.min(MAX_MS, Math.max(1, Math.ceil(baseMs)));
  const total = Math.max(1, Math.floor((totalMs / 1000) * sr));
  if (total > 48000 * 600) throw new Error("Rejected: audio render exceeds 600s cap.");
  const left = new Float32Array(total);
  const right = new Float32Array(total);
  for (const track of timeline.tracks) {
    if (track.muted) continue;
    const tg = Math.min(2, Math.max(0, track.gain));
    const { l: pl, r: pr } = panGains(track.pan);
    for (const ev of track.events) {
      const eg = Math.min(2, Math.max(0, ev.gain ?? 1));
      const start = Math.floor((ev.startMs / 1000) * sr);
      if (start >= total) continue;
      if (ev.kind === "sfx") {
        const dur = ev.durationMs ?? defaultSfxDurationMs(ev.preset);
        const mono = renderSfxPreset(ev.preset, dur, sr, ev.seed ?? hashSeed(ev.id), ev.pitch ?? 1);
        const n = Math.min(mono.length, total - start);
        for (let i = 0; i < n; i++) {
          const v = (mono[i] as number) * eg * tg;
          left[start + i] = (left[start + i] as number) + v * pl;
          right[start + i] = (right[start + i] as number) + v * pr;
        }
      } else if (ev.kind === "synth") {
        let mono = renderOscMono(ev.waveform, ev.freqHz, ev.endFreqHz, ev.durationMs, sr, ev.seed ?? hashSeed(ev.id), ev.adsr);
        if (ev.filter) mono = applyBiquadFilter(mono, ev.filter.type, ev.filter.cutoffHz, ev.filter.endCutoffHz, sr, ev.filter.q);
        if (ev.delay) mono = applyDelay(mono, sr, ev.delay);
        const n = Math.min(mono.length, total - start);
        for (let i = 0; i < n; i++) {
          const v = (mono[i] as number) * eg * tg;
          left[start + i] = (left[start + i] as number) + v * pl;
          right[start + i] = (right[start + i] as number) + v * pr;
        }
      } else {
        const decoded = await decodeClipToStereo(ev.path, sr);
        const trim = Math.floor(((ev.trimStartMs ?? 0) / 1000) * sr);
        let take = decoded.left.length - trim;
        if (ev.durationMs !== undefined) take = Math.min(take, Math.floor((ev.durationMs / 1000) * sr));
        take = Math.min(take, total - start);
        if (take <= 0) continue;
        const fadeIn = Math.floor(((ev.fadeInMs ?? 0) / 1000) * sr);
        const fadeOut = Math.floor(((ev.fadeOutMs ?? 0) / 1000) * sr);
        for (let i = 0; i < take; i++) {
          let g = 1;
          if (fadeIn > 1 && i < fadeIn) g *= i / (fadeIn - 1);
          if (fadeOut > 1 && i >= take - fadeOut) g *= Math.max(0, (take - 1 - i) / (fadeOut - 1));
          const v = eg * tg * g;
          left[start + i] = (left[start + i] as number) + ((decoded.left[trim + i] as number) * v * pl);
          right[start + i] = (right[start + i] as number) + ((decoded.right[trim + i] as number) * v * pr);
        }
      }
    }
  }
  const mg = Math.min(2, Math.max(0, timeline.masterGain));
  let peak = 0;
  for (let i = 0; i < total; i++) {
    let l = (left[i] as number) * mg;
    let r = (right[i] as number) * mg;
    l = Math.tanh(l);
    r = Math.tanh(r);
    if (!Number.isFinite(l)) l = 0;
    if (!Number.isFinite(r)) r = 0;
    left[i] = l;
    right[i] = r;
    const a = Math.max(Math.abs(l), Math.abs(r));
    if (a > peak) peak = a;
  }
  const peakDb = peak <= 0 ? -96 : 20 * Math.log10(Math.max(1e-6, peak));
  return { left, right, sampleRate: sr, durationMs: totalMs, peak, peakDb };
}

export function encodeWavPcm16(left: Float32Array, right: Float32Array, sampleRate: number): Uint8Array {
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 48000) {
    throw new Error("Invalid sampleRate for WAV encode.");
  }
  const n = Math.min(left.length, right.length);
  const dataBytes = n * 2 * 2;
  const out = new Uint8Array(44 + dataBytes);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const writeStr = (o: number, s: string): void => {
    for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i);
  };
  writeStr(0, "RIFF");
  dv.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, 2, true);
  dv.setUint32(24, sampleRate, true);
  dv.setUint32(28, sampleRate * 4, true);
  dv.setUint16(32, 4, true);
  dv.setUint16(34, 16, true);
  writeStr(36, "data");
  dv.setUint32(40, dataBytes, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    const l = Math.max(-1, Math.min(1, left[i] as number));
    const r = Math.max(-1, Math.min(1, right[i] as number));
    dv.setInt16(o, Math.round(l * 32767), true);
    o += 2;
    dv.setInt16(o, Math.round(r * 32767), true);
    o += 2;
  }
  return out;
}

export function computeWaveformPeaks(left: Float32Array, right: Float32Array, bins = 120): number[] {
  if (!Number.isInteger(bins) || bins < 8 || bins > 480) throw new Error("Invalid peaks bins.");
  const n = Math.min(left.length, right.length);
  if (n === 0) return new Array(bins).fill(0);
  const peaks: number[] = new Array(bins).fill(0);
  let global = 0;
  const per: number[] = new Array(bins).fill(0);
  for (let b = 0; b < bins; b++) {
    const s = Math.floor((b / bins) * n);
    const e = Math.floor(((b + 1) / bins) * n);
    let m = 0;
    for (let i = s; i < e; i++) {
      const a = Math.max(Math.abs(left[i] as number), Math.abs(right[i] as number));
      if (a > m) m = a;
    }
    per[b] = m;
    if (m > global) global = m;
  }
  if (global <= 0) return peaks;
  for (let b = 0; b < bins; b++) peaks[b] = Math.min(1, Math.max(0, (per[b] as number) / global));
  return peaks;
}

export function summarizeAudioTimeline(timeline: AudioTimeline): {
  version: 1;
  sampleRate: number;
  bpm?: number;
  masterGain: number;
  trackCount: number;
  eventCount: number;
  durationMs: number;
  tracks: Array<{ id: string; gain: number; pan: number; muted: boolean; eventCount: number }>;
} {
  validateTimeline(timeline);
  let events = 0;
  const tracks = timeline.tracks.map((t) => {
    events += t.events.length;
    return { id: t.id, gain: t.gain, pan: t.pan, muted: t.muted, eventCount: t.events.length };
  });
  return {
    version: 1,
    sampleRate: timeline.sampleRate,
    ...(timeline.bpm !== undefined ? { bpm: timeline.bpm } : {}),
    masterGain: timeline.masterGain,
    trackCount: timeline.tracks.length,
    eventCount: events,
    durationMs: timelineDurationMs(timeline),
    tracks,
  };
}

export function hasAudibleAudio(t: AudioTimeline): boolean {
  for (const tr of t.tracks) {
    if (tr.muted) continue;
    if (tr.events.length > 0) return true;
  }
  return false;
}

export { isExpectedAudioTempDir };
