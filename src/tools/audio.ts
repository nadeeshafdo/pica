import { z } from "zod";
import {
  assertNoScript,
  assertSafeSvgTree,
  assertWellFormedXml,
  atomicWriteFile,
  ensureRekixSkeleton,
  getElById,
  loadXmlDoc,
  resolveSafePath,
  serializeDoc,
} from "../rekix-file.js";




import { setCurrentSvg } from "../preview.js";


import {
  assertSafeAudioClipPath,
  hasAudibleAudio,
  parseAudioTimeline,
  probeClipDurationMs,
  renderAudioTimeline,
  summarizeAudioTimeline,
  timelineDurationMs,
  validateTimeline,
  writeAudioTimeline,
  type AudioTimeline,
} from "../audio.js";
import { ID_RE, MAX_AUDIO_MS, errText, okText, previewField, type ToolResult } from "./shared.js";
import { type AudioSchema } from "./schemas.js";


export async function handleAudio(input: z.input<typeof AudioSchema>): Promise<ToolResult> {
  let safePath: string;
  try {
    safePath = resolveSafePath((input as { path: string }).path);
  } catch (e) {
    return errText(`rekix_audio failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  let raw: string;
  try {
    raw = await Bun.file(safePath).text();
  } catch {
    return errText(`rekix_audio failed: file not found: ${safePath}. Create it first with rekix_create.`);
  }
  try {
    assertNoScript(raw);
    const doc = loadXmlDoc(raw);
    ensureRekixSkeleton(doc);
    const action = (input as { action: string }).action;

    const ensureTimeline = (): AudioTimeline => {
      const existing = parseAudioTimeline(doc);
      if (existing) return existing;
      return { version: 1, sampleRate: 44100, masterGain: 0.9, tracks: [] };
    };
    const ensureTrack = (t: AudioTimeline, id: string): { id: string; gain: number; pan: number; muted: boolean; events: never[] } & Record<string, unknown> => {
      let tr = t.tracks.find((x) => x.id === id);
      if (!tr) {
        tr = { id, gain: 1, pan: 0, muted: false, events: [] };
        t.tracks.push(tr);
      }
      return tr as unknown as { id: string; gain: number; pan: number; muted: boolean; events: never[] } & Record<string, unknown>;
    };
    const resolveStartMs = (t: AudioTimeline, startMs: number | undefined, beat: number | undefined): number => {
      if (beat !== undefined) {
        if (t.bpm === undefined) throw new Error("rekix_audio failed: beat requires bpm set via mix first.");
        if (!Number.isFinite(beat) || beat < 0 || beat > 4096) throw new Error("rekix_audio failed: beat out of range.");
        return Math.round((beat * 60000) / (t.bpm as number));
      }
      return startMs ?? 0;
    };
    const newEventId = (t: AudioTimeline, trackId: string, hint?: string): string => {
      if (hint) {
        if (!ID_RE.test(hint)) throw new Error(`rekix_audio failed: invalid event id '${hint}'.`);
        for (const tr of t.tracks) {
          if (tr.events.some((e) => e.id === hint)) throw new Error(`rekix_audio failed: event '${hint}' already exists.`);
        }
        return hint;
      }
      let n = 1;
      for (const tr of t.tracks) n += tr.events.length;
      let id = `ev-${trackId}-${n}`;
      while (t.tracks.some((tr) => tr.events.some((e) => e.id === id))) {
        n += 1;
        id = `ev-${trackId}-${n}`;
      }
      return id;
    };

    if (action === "add-track") {
      const a = input as Extract<z.input<typeof AudioSchema>, { action: "add-track" }>;
      if (!ID_RE.test(a.trackId)) throw new Error(`rekix_audio failed: invalid track id '${a.trackId}'.`);
      const t = ensureTimeline();
      let tr = t.tracks.find((x) => x.id === a.trackId);
      if (!tr) {
        tr = { id: a.trackId, name: a.name, gain: a.gain ?? 1, pan: a.pan ?? 0, muted: a.muted ?? false, events: [] };
        t.tracks.push(tr);
      } else {
        if (a.name !== undefined) tr.name = a.name;
        if (a.gain !== undefined) tr.gain = a.gain;
        if (a.pan !== undefined) tr.pan = a.pan;
        if (a.muted !== undefined) tr.muted = a.muted;
      }
      validateTimeline(t);
      writeAudioTimeline(doc, t);
    } else if (action === "add-sfx") {
      const a = input as Extract<z.input<typeof AudioSchema>, { action: "add-sfx" }>;
      const t = ensureTimeline();
      const trackId = a.trackId ?? "sfx";
      if (!ID_RE.test(trackId)) throw new Error(`rekix_audio failed: invalid track id '${trackId}'.`);
      ensureTrack(t, trackId);
      const startMs = resolveStartMs(t, a.startMs, a.beat);
      if (startMs < 0 || startMs > MAX_AUDIO_MS) throw new Error("rekix_audio failed: startMs out of range.");
      const eid = newEventId(t, trackId, a.eventId);
      const tr = t.tracks.find((x) => x.id === trackId) as AudioTimeline["tracks"][number];
      tr.events.push({
        id: eid,
        kind: "sfx",
        preset: a.preset,
        startMs,
        ...(a.durationMs !== undefined ? { durationMs: a.durationMs } : {}),
        ...(a.gain !== undefined ? { gain: a.gain } : {}),
        ...(a.pitch !== undefined ? { pitch: a.pitch } : {}),
        ...(a.seed !== undefined ? { seed: a.seed } : {}),
      });
      validateTimeline(t);
      writeAudioTimeline(doc, t);
    } else if (action === "add-synth") {
      const a = input as Extract<z.input<typeof AudioSchema>, { action: "add-synth" }>;
      const t = ensureTimeline();
      const trackId = a.trackId ?? "synth";
      if (!ID_RE.test(trackId)) throw new Error(`rekix_audio failed: invalid track id '${trackId}'.`);
      ensureTrack(t, trackId);
      const startMs = resolveStartMs(t, a.startMs, a.beat);
      const eid = newEventId(t, trackId, a.eventId);
      const tr = t.tracks.find((x) => x.id === trackId) as AudioTimeline["tracks"][number];
      tr.events.push({
        id: eid,
        kind: "synth",
        waveform: a.waveform,
        freqHz: a.freqHz,
        ...(a.endFreqHz !== undefined ? { endFreqHz: a.endFreqHz } : {}),
        startMs,
        durationMs: a.durationMs,
        ...(a.gain !== undefined ? { gain: a.gain } : {}),
        ...(a.adsr !== undefined ? { adsr: a.adsr } : {}),
        ...(a.filter !== undefined ? { filter: a.filter } : {}),
        ...(a.delay !== undefined ? { delay: a.delay } : {}),
        ...(a.seed !== undefined ? { seed: a.seed } : {}),
      });
      validateTimeline(t);
      writeAudioTimeline(doc, t);
    } else if (action === "add-clip") {
      const a = input as Extract<z.input<typeof AudioSchema>, { action: "add-clip" }>;
      assertSafeAudioClipPath(a.clipPath);
      const t = ensureTimeline();
      const trackId = a.trackId ?? "clips";
      if (!ID_RE.test(trackId)) throw new Error(`rekix_audio failed: invalid track id '${trackId}'.`);
      ensureTrack(t, trackId);
      const startMs = resolveStartMs(t, a.startMs, a.beat);
      const eid = newEventId(t, trackId, a.eventId);
      const tr = t.tracks.find((x) => x.id === trackId) as AudioTimeline["tracks"][number];
      let effectiveDurationMs = a.durationMs;
      if (effectiveDurationMs === undefined) {
        try {
          const probed = await probeClipDurationMs(a.clipPath);
          if (probed !== null && Number.isFinite(probed) && probed > 0) {
            const trim = a.trimStartMs ?? 0;
            const eff = Math.max(1, Math.ceil(probed - trim));
            effectiveDurationMs = Math.min(MAX_AUDIO_MS, Math.max(1, eff));
          }
        } catch {
          // ignore probe failures, leave duration undefined for lazy render probing
        }
      }
      tr.events.push({
        id: eid,
        kind: "clip",
        path: a.clipPath,
        startMs,
        ...(a.trimStartMs !== undefined ? { trimStartMs: a.trimStartMs } : {}),
        ...(effectiveDurationMs !== undefined ? { durationMs: effectiveDurationMs } : {}),
        ...(a.gain !== undefined ? { gain: a.gain } : {}),
        ...(a.fadeInMs !== undefined ? { fadeInMs: a.fadeInMs } : {}),
        ...(a.fadeOutMs !== undefined ? { fadeOutMs: a.fadeOutMs } : {}),
      });
      validateTimeline(t);
      writeAudioTimeline(doc, t);
    } else if (action === "remove") {
      const a = input as Extract<z.input<typeof AudioSchema>, { action: "remove" }>;
      if (a.clearAll) {
        const el = getElById(doc, "rekix-audio");
        el?.remove();
      } else if (a.eventId) {
        const t = parseAudioTimeline(doc);
        if (!t) throw new Error("rekix_audio failed: no audio to remove from.");
        let found = false;
        const scope = a.trackId ? t.tracks.filter((x) => x.id === a.trackId) : t.tracks;
        if (a.trackId && scope.length === 0) throw new Error(`rekix_audio failed: track '${a.trackId}' not found.`);
        for (const tr of scope) {
          const idx = tr.events.findIndex((e) => e.id === a.eventId);
          if (idx >= 0) {
            tr.events.splice(idx, 1);
            found = true;
          }
        }
        if (!found) throw new Error(`rekix_audio failed: event '${a.eventId}' not found.`);
        validateTimeline(t);
        writeAudioTimeline(doc, t);
      } else if (a.trackId) {
        const t = parseAudioTimeline(doc);
        if (!t) throw new Error("rekix_audio failed: no audio to remove from.");
        const idx = t.tracks.findIndex((x) => x.id === a.trackId);
        if (idx < 0) throw new Error(`rekix_audio failed: track '${a.trackId}' not found.`);
        t.tracks.splice(idx, 1);
        if (t.tracks.length === 0) {
          const el = getElById(doc, "rekix-audio");
          el?.remove();
        } else {
          validateTimeline(t);
          writeAudioTimeline(doc, t);
        }
      } else {
        throw new Error("rekix_audio failed: remove needs trackId, eventId, or clearAll.");
      }
    } else if (action === "mix") {
      const a = input as Extract<z.input<typeof AudioSchema>, { action: "mix" }>;
      const t = ensureTimeline();
      if (a.bpm !== undefined) t.bpm = a.bpm;
      if (a.masterGain !== undefined) t.masterGain = a.masterGain;
      if (a.sampleRate !== undefined) t.sampleRate = a.sampleRate;
      if (a.trackId) {
        const tr = t.tracks.find((x) => x.id === a.trackId);
        if (!tr) throw new Error(`rekix_audio failed: track '${a.trackId}' not found.`);
        if (a.gain !== undefined) tr.gain = a.gain;
        if (a.pan !== undefined) tr.pan = a.pan;
        if (a.muted !== undefined) tr.muted = a.muted;
      }
      validateTimeline(t);
      writeAudioTimeline(doc, t);
    } else if (action === "preview-info" || action === "info") {
      const t = parseAudioTimeline(doc);
      if (!t || !hasAudibleAudio(t)) {
        return okText({ ok: true, path: safePath, hasAudio: false, ...previewField() });
      }
      const summary = summarizeAudioTimeline(t);
      let peakDb = -96;
      try {
        const rendered = await renderAudioTimeline(t, timelineDurationMs(t));
        peakDb = rendered.peakDb;
      } catch {
        peakDb = -96;
      }
      return okText({ ok: true, path: safePath, hasAudio: true, peakDb, ...summary, ...previewField() });
    } else {
      throw new Error(`rekix_audio failed: unknown action '${action}'.`);
    }

    const out = serializeDoc(doc);
    assertNoScript(out);
    assertWellFormedXml(out);
    assertSafeSvgTree(loadXmlDoc(out));
    await atomicWriteFile(safePath, out);
    setCurrentSvg(safePath, out);
    const t = parseAudioTimeline(loadXmlDoc(out));
    const summary = t ? summarizeAudioTimeline(t) : null;
    return okText({ ok: true, path: safePath, action, ...(summary ? summary : { trackCount: 0, eventCount: 0 }), ...previewField() });
  } catch (e) {
    return errText(`rekix_audio failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

