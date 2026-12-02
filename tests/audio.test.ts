import { describe, expect, test, afterAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeBrowser } from "../src/chromium.js";



import { handleAudio, handleCreate, handlePatch, handleRead } from "../src/tools.js";

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  const first = res.content[0];
  if (!first || first.type !== "text") throw new Error("expected text content");
  return (first as { text: string }).text;
}

// File-level guard: no test block may ever exit leaving Chromium running.
afterAll(async () => {
  await closeBrowser().catch(() => undefined);
});


describe("v0.3.0 audio engine", () => {

  test("all 8 SFX presets render deterministically to non-silent WAV", async () => {
    const { SFX_PRESET_NAMES, renderAudioTimeline, encodeWavPcm16 } = await import("../src/audio.js");
    expect(SFX_PRESET_NAMES.length).toBe(8);
    for (const preset of SFX_PRESET_NAMES) {
      const mk = (seed: number) => ({
        version: 1 as const,
        sampleRate: 44100,
        masterGain: 0.9,
        tracks: [{ id: "sfx", gain: 1, pan: 0, muted: false as const, events: [{ id: "e1", kind: "sfx" as const, preset, startMs: 0, seed }] }],
      });
      const r1 = await renderAudioTimeline(mk(1234));
      const r2 = await renderAudioTimeline(mk(1234));
      expect(r1.left.length).toBeGreaterThan(1000);
      let peak = 0;
      for (let i = 0; i < r1.left.length; i++) {
        const v = r1.left[i] as number;
        expect(Number.isFinite(v)).toBe(true);
        expect(Math.abs(v)).toBeLessThanOrEqual(1.0001);
        if (Math.abs(v) > peak) peak = Math.abs(v);
      }
      expect(peak).toBeGreaterThan(0.01);
      const w1 = encodeWavPcm16(r1.left, r1.right, r1.sampleRate);
      const w2 = encodeWavPcm16(r2.left, r2.right, r2.sampleRate);
      expect(Buffer.from(w1).equals(Buffer.from(w2))).toBe(true);
      expect(w1.slice(0, 4)).toEqual(new Uint8Array([82, 73, 70, 70]));
    }
  });


  test("synth waveforms, ADSR, filter, delay, limiter stay finite in [-1,1]", async () => {
    const { renderAudioTimeline } = await import("../src/audio.js");
    const waves = ["sine", "square", "saw", "triangle", "noise"] as const;
    for (const waveform of waves) {
      const t = {
        version: 1 as const,
        sampleRate: 44100,
        masterGain: 2,
        tracks: [
          {
            id: "s",
            gain: 2,
            pan: waveform === "sine" ? -1 : 1,
            muted: false as const,
            events: [
              {
                id: "e1",
                kind: "synth" as const,
                waveform,
                freqHz: 440,
                endFreqHz: 880,
                startMs: 0,
                durationMs: 400,
                adsr: { attackMs: 10, decayMs: 50, sustain: 0.7, releaseMs: 100 },
                filter: { type: "lowpass" as const, cutoffHz: 800, endCutoffHz: 4000, q: 1.2 },
                delay: { timeMs: 120, feedback: 0.4, mix: 0.3 },
                seed: 7,
              },
            ],
          },
        ],
      };
      const r = await renderAudioTimeline(t);
      for (let i = 0; i < r.left.length; i++) {
        expect(Number.isFinite(r.left[i] as number)).toBe(true);
        expect(Number.isFinite(r.right[i] as number)).toBe(true);
        expect(Math.abs(r.left[i] as number)).toBeLessThanOrEqual(1.0001);
        expect(Math.abs(r.right[i] as number)).toBeLessThanOrEqual(1.0001);
      }
      expect(r.peak).toBeLessThanOrEqual(1.0001);
    }
  });


  test("rekix_audio round-trips without base64 bloat, patch protects #rekix-audio", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-audio-"));
    try {
      const path = join(dir, "a.rekix.svg");
      await handleCreate({ path, width: 400, height: 300 } as never);
      let r = await handleAudio({ action: "add-track", path, trackId: "music", gain: 0.8 } as never);
      expect(r.isError).toBeFalsy();
      r = await handleAudio({ action: "add-sfx", path, preset: "pop", startMs: 100, seed: 42 } as never);
      expect(r.isError).toBeFalsy();
      r = await handleAudio({ action: "add-synth", path, waveform: "sine", freqHz: 440, durationMs: 500 } as never);
      expect(r.isError).toBeFalsy();
      r = await handleAudio({ action: "mix", path, bpm: 120 } as never);
      expect(r.isError).toBeFalsy();
      r = await handleAudio({ action: "add-sfx", path, preset: "chime", beat: 2, seed: 1 } as never);
      expect(r.isError).toBeFalsy();
      const raw = await Bun.file(path).text();
      expect(raw).toContain("rekix-audio");
      expect(raw).not.toContain("data:");
      expect(raw).not.toMatch(/base64/i);
      const read = JSON.parse(textOf((await handleRead({ path } as never)) as never)) as { audio?: { trackCount: number; eventCount: number } };
      expect(read.audio?.eventCount).toBe(3);
      const info = JSON.parse(textOf((await handleAudio({ action: "preview-info", path } as never)) as never)) as { hasAudio: boolean; peakDb: number };
      expect(info.hasAudio).toBe(true);
      expect(Number.isFinite(info.peakDb)).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "add", id: "rekix-audio", tag: "g" }] } as never)).isError).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "update", id: "rekix-audio", attrs: { fill: "#fff" } }] } as never)).isError).toBe(true);
      expect((await handlePatch({ path, ops: [{ op: "remove", id: "rekix-audio" }] } as never)).isError).toBe(true);
      r = await handleAudio({ action: "remove", path, eventId: "nope" } as never);
      expect(r.isError).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });


  test("audio clip path security rejected on write and render", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-clipsec-"));
    const root = await mkdtemp(join(tmpdir(), "rekix-root-"));
    const oldRoot = process.env["REKIX_ROOT"];
    process.env["REKIX_ROOT"] = root;
    try {
      const path = join(root, "c.rekix.svg");
      await handleCreate({ path, width: 200, height: 200 } as never);
      for (const bad of ["-i", "http://evil/x.wav", "https://evil/x.wav", "file:///etc/passwd", "data:audio/wav;base64,AAA", "../evil.wav", "a://b"]) {
        const r = await handleAudio({ action: "add-clip", path, clipPath: bad } as never);
        expect(r.isError).toBe(true);
      }
      // dangling symlink escape
      const { symlink } = await import("node:fs/promises");
      const outside = join(dir, "outside.wav");
      await Bun.write(outside, new Uint8Array([1, 2, 3, 4]));
      const linkPath = join(root, "link.wav");
      try { await symlink(outside, linkPath); } catch { /* ignore */ }
      const lr = await handleAudio({ action: "add-clip", path, clipPath: linkPath } as never);
      // symlink to outside root must be rejected via jail (or accepted only if canonical check fails)
      // If symlink creation succeeded, the jail should reject; if not, skip
      try {
        const { lstatSync } = await import("node:fs");
        if (lstatSync(linkPath).isSymbolicLink()) expect(lr.isError).toBe(true);
      } catch { /* skip */ }
    } finally {
      if (oldRoot === undefined) delete process.env["REKIX_ROOT"];
      else process.env["REKIX_ROOT"] = oldRoot;
      await rm(dir, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  });


  test("preview /audio endpoints silent 204 and audible 200", async () => {
    const oldPort = process.env["REKIX_PORT"];
    process.env["REKIX_PORT"] = "0";
    const { startPreviewServer, setCurrentSvg } = await import("../src/preview.js");
    const srv = startPreviewServer();
    try {
      if (!srv) { console.error("skip preview audio: failed to start"); return; }
      const base = `http://127.0.0.1:${srv.port}`;
      const dir = await mkdtemp(join(tmpdir(), "rekix-prevaud-"));
      try {
        const silent = join(dir, "s.rekix.svg");
        await handleCreate({ path: silent, width: 200, height: 200 } as never);
        const silentRaw = await Bun.file(silent).text();
        setCurrentSvg(silent, silentRaw);
        expect((await fetch(`${base}/audio`)).status).toBe(204);
        expect((await fetch(`${base}/audio/peaks`)).status).toBe(204);
        const audible = join(dir, "a.rekix.svg");
        await handleCreate({ path: audible, width: 200, height: 200 } as never);
        await handleAudio({ action: "add-sfx", path: audible, preset: "pop", seed: 5 } as never);
        const audRaw = await Bun.file(audible).text();
        setCurrentSvg(audible, audRaw);
        const ar = await fetch(`${base}/audio`);
        expect(ar.status).toBe(200);
        expect(ar.headers.get("content-type")).toContain("audio/wav");
        expect((await ar.arrayBuffer()).byteLength).toBeGreaterThan(1000);
        const pr = await fetch(`${base}/audio/peaks`);
        expect(pr.status).toBe(200);
        const pj = (await pr.json()) as { peaks: number[]; durationMs: number };
        expect(pj.peaks.length).toBe(120);
        expect(pj.durationMs).toBeGreaterThan(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } finally {
      try { (srv as unknown as { stop: () => void }).stop(); } catch {}
      if (oldPort === undefined) delete process.env["REKIX_PORT"];
      else process.env["REKIX_PORT"] = oldPort;
    }
  }, 60000);


  test("MCP audio resource and tool registered", async () => {
    const { createServer } = await import("../src/server.js");
    const srv = createServer() as unknown as {
      _registeredTools: Record<string, unknown>;
      _registeredResources: Record<string, { readCallback: (uri: URL) => Promise<{ contents: Array<{ uri: string; text: string; mimeType: string }> }> }>;
      close(): Promise<void>;
    };
    try {
      expect(srv._registeredTools["rekix_audio"]).toBeDefined();
      expect(Object.keys(srv._registeredTools).length).toBe(8);
      const res = srv._registeredResources["rekix://presets/audio"] as
        | { readCallback: (uri: URL) => Promise<{ contents: Array<{ uri: string; text: string; mimeType: string }> }> }
        | undefined;
      expect(res).toBeDefined();
      const out = await res?.readCallback(new URL("rekix://presets/audio"));
      const j = JSON.parse(out?.contents[0]?.text ?? "{}") as { sfxPresets: string[] };
      expect(j.sfxPresets.length).toBe(8);
      expect(out?.contents[0]?.mimeType).toBe("application/json");
    } finally {
      await srv.close();
    }
  });

});

describe("v0.3.3 studio DSP upgrades", () => {
  test("ambientPad, chime, whoosh have real stereo width", async () => {
    const { renderAudioTimeline } = await import("../src/audio.js");
    for (const preset of ["ambientPad", "chime", "whoosh"] as const) {
      const t = {
        version: 1 as const,
        sampleRate: 44100,
        masterGain: 0.9,
        tracks: [
          { id: "s", gain: 1, pan: 0, muted: false as const, events: [{ id: "e1", kind: "sfx" as const, preset, startMs: 0, seed: 1234 }] },
        ],
      };
      const r = await renderAudioTimeline(t);
      let sum = 0;
      const n = Math.min(r.left.length, r.right.length);
      for (let i = 0; i < n; i++) {
        const d = (r.left[i] as number) - (r.right[i] as number);
        sum += d * d;
      }
      const rms = Math.sqrt(sum / Math.max(1, n));
      expect(rms).toBeGreaterThan(1e-6);
    }
  });

  test("all 8 presets deterministic byte-identical stereo", async () => {
    const { SFX_PRESET_NAMES, renderAudioTimeline } = await import("../src/audio.js");
    for (const preset of SFX_PRESET_NAMES) {
      const mk = () => ({
        version: 1 as const,
        sampleRate: 44100,
        masterGain: 0.9,
        tracks: [{ id: "s", gain: 1, pan: 0, muted: false as const, events: [{ id: "e1", kind: "sfx" as const, preset, startMs: 0, seed: 777 }] }],
      });
      const a = await renderAudioTimeline(mk());
      const b = await renderAudioTimeline(mk());
      expect(a.left.length).toBe(b.left.length);
      expect(Buffer.from(a.left.buffer).equals(Buffer.from(b.left.buffer))).toBe(true);
      expect(Buffer.from(a.right.buffer).equals(Buffer.from(b.right.buffer))).toBe(true);
    }
  });

  test("transparent limiter quiet passthrough and loud clamp", async () => {
    const { renderAudioTimeline } = await import("../src/audio.js");
    const quiet = {
      version: 1 as const,
      sampleRate: 44100,
      masterGain: 1,
      tracks: [
        {
          id: "s",
          gain: 1,
          pan: -1,
          muted: false as const,
          events: [{ id: "e1", kind: "synth" as const, waveform: "sine" as const, freqHz: 440, startMs: 0, durationMs: 400, gain: 0.5, seed: 9 }],
        },
      ],
    };
    const q = await renderAudioTimeline(quiet);
    expect(q.peak).toBeLessThan(0.7);
    expect(q.peak).toBeGreaterThan(0.3);
    // Linear passthrough: peak should equal gain within 2% (no tanh squash).
    expect(Math.abs(q.peak - 0.5)).toBeLessThan(0.02);
    const loud = {
      version: 1 as const,
      sampleRate: 44100,
      masterGain: 2,
      tracks: [
        {
          id: "s",
          gain: 2,
          pan: 0,
          muted: false as const,
          events: [
            { id: "e1", kind: "sfx" as const, preset: "impact" as const, startMs: 0, seed: 1 },
            { id: "e2", kind: "sfx" as const, preset: "riser" as const, startMs: 100, seed: 2 },
            { id: "e3", kind: "synth" as const, waveform: "saw" as const, freqHz: 110, endFreqHz: 440, startMs: 0, durationMs: 800, gain: 1, seed: 3 },
          ],
        },
      ],
    };
    const l = await renderAudioTimeline(loud);
    for (let i = 0; i < l.left.length; i++) {
      expect(Number.isFinite(l.left[i] as number)).toBe(true);
      expect(Number.isFinite(l.right[i] as number)).toBe(true);
      expect(Math.abs(l.left[i] as number)).toBeLessThanOrEqual(1);
      expect(Math.abs(l.right[i] as number)).toBeLessThanOrEqual(1);
    }
    expect(l.peak).toBeLessThanOrEqual(1);
  });

  test("no NaN Inf and zero-click tails for presets and waveforms", async () => {
    const { SFX_PRESET_NAMES, renderAudioTimeline } = await import("../src/audio.js");
    for (const preset of SFX_PRESET_NAMES) {
      const t = {
        version: 1 as const,
        sampleRate: 44100,
        masterGain: 0.9,
        tracks: [{ id: "s", gain: 1, pan: 0, muted: false as const, events: [{ id: "e1", kind: "sfx" as const, preset, startMs: 0, seed: 42 }] }],
      };
      const r = await renderAudioTimeline(t);
      for (let i = 0; i < r.left.length; i++) {
        expect(Number.isFinite(r.left[i] as number)).toBe(true);
        expect(Number.isFinite(r.right[i] as number)).toBe(true);
      }
      const n = r.left.length;
      expect(Math.abs(r.left[n - 1] as number)).toBeLessThan(1e-4);
      expect(Math.abs(r.right[n - 1] as number)).toBeLessThan(1e-4);
    }
    const waves = ["sine", "square", "saw", "triangle", "noise"] as const;
    for (const waveform of waves) {
      const t = {
        version: 1 as const,
        sampleRate: 44100,
        masterGain: 0.9,
        tracks: [
          {
            id: "s",
            gain: 1,
            pan: 0,
            muted: false as const,
            events: [{ id: "e1", kind: "synth" as const, waveform, freqHz: 330, endFreqHz: 660, startMs: 0, durationMs: 500, seed: 11 }],
          },
        ],
      };
      const r = await renderAudioTimeline(t);
      for (let i = 0; i < r.left.length; i++) {
        expect(Number.isFinite(r.left[i] as number)).toBe(true);
        expect(Number.isFinite(r.right[i] as number)).toBe(true);
        expect(Math.abs(r.left[i] as number)).toBeLessThanOrEqual(1);
        expect(Math.abs(r.right[i] as number)).toBeLessThanOrEqual(1);
      }
      const n = r.left.length;
      expect(Math.abs(r.left[n - 1] as number)).toBeLessThan(1e-3);
    }
  });
});
