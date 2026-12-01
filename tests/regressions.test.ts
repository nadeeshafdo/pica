import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleAudio, handleCreate, handleExport } from "../src/tools.js";

function textOf(res: { content: Array<{ type: string; text?: string }> }): string {
  const first = res.content[0];
  if (!first || first.type !== "text") throw new Error("expected text content");
  return (first as { text: string }).text;
}

describe("phase1 regressions", () => {

  test("wav needs neither chromium nor ffmpeg, mp3 needs ffmpeg only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-wavguard-"));
    const oldChrome = process.env["CHROME_PATH"];
    const oldChromium = process.env["CHROMIUM_PATH"];
    process.env["CHROME_PATH"] = "\0";
    delete process.env["CHROMIUM_PATH"];
    try {
      const { findChromeBinary } = await import("../src/chromium.js");
      expect(findChromeBinary()).toBeNull();
      const path = join(dir, "g.rekix.svg");
      await handleCreate({ path, width: 200, height: 200 } as never);
      await handleAudio({ action: "add-sfx", path, preset: "pop", startMs: 0, seed: 3 } as never);
      const wav = await handleExport({ path, format: "wav", outPath: join(dir, "o.wav") } as never);
      expect(wav.isError).toBeFalsy();
      const w = (Bun as unknown as { which?: (b: string) => string | null }).which;
      let hasFfmpeg = false;
      try {
        hasFfmpeg = typeof w === "function" ? !!w("ffmpeg") : true;
      } catch {
        hasFfmpeg = true;
      }
      if (hasFfmpeg) {
        const mp3 = await handleExport({ path, format: "mp3", outPath: join(dir, "o.mp3") } as never);
        expect(mp3.isError).toBeFalsy();
      }
      // ffmpeg-missing path: mock Bun.which to hide ffmpeg
      const origWhich = (Bun as unknown as { which?: (b: string) => string | null }).which;
      try {
        (Bun as unknown as { which?: (b: string) => string | null }).which = ((b: string) => {
          if (b === "ffmpeg") return null;
          try {
            return origWhich ? (origWhich as (x: string) => string | null)(b) : null;
          } catch {
            return null;
          }
        }) as (b: string) => string | null;
        const miss = await handleExport({ path, format: "mp3", outPath: join(dir, "miss.mp3") } as never);
        expect(miss.isError).toBe(true);
        expect(textOf(miss as never).toLowerCase()).toContain("ffmpeg");
      } finally {
        (Bun as unknown as { which?: (b: string) => string | null }).which = origWhich;
      }
    } finally {
      if (oldChrome === undefined) delete process.env["CHROME_PATH"];
      else process.env["CHROME_PATH"] = oldChrome;
      if (oldChromium === undefined) delete process.env["CHROMIUM_PATH"];
      else process.env["CHROMIUM_PATH"] = oldChromium;
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("readU32LE unsigned and 32-bit PCM decode negative samples", async () => {
    const { readU32LE, decodeWavBuffer, encodeWavPcm16 } = await import("../src/audio.js");
    expect(readU32LE(new Uint8Array([0, 0, 0, 0x80]), 0)).toBe(2147483648);
    expect(readU32LE(new Uint8Array([255, 255, 255, 255]), 0)).toBe(4294967295);
    expect(readU32LE(new Uint8Array([1, 0, 0, 0x80]), 0)).toBe(2147483649);
    // Build 32-bit PCM WAV with min, -1, max.
    const mk32Wav = (samples: number[]): Uint8Array => {
      const dataBytes = samples.length * 4;
      const out = new Uint8Array(44 + dataBytes);
      const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const ws = (o: number, s: string) => {
        for (let i = 0; i < s.length; i++) out[o + i] = s.charCodeAt(i);
      };
      ws(0, "RIFF");
      dv.setUint32(4, 36 + dataBytes, true);
      ws(8, "WAVE");
      ws(12, "fmt ");
      dv.setUint32(16, 16, true);
      dv.setUint16(20, 1, true);
      dv.setUint16(22, 1, true);
      dv.setUint32(24, 44100, true);
      dv.setUint32(28, 44100 * 4, true);
      dv.setUint16(32, 4, true);
      dv.setUint16(34, 32, true);
      ws(36, "data");
      dv.setUint32(40, dataBytes, true);
      let o = 44;
      for (const s of samples) {
        dv.setInt32(o, s, true);
        o += 4;
      }
      return out;
    };
    const buf = mk32Wav([-2147483648, -1, 2147483647]);
    const dec = decodeWavBuffer(buf);
    expect(dec.sampleRate).toBe(44100);
    expect(dec.data[0]?.length).toBe(3);
    const v0 = dec.data[0]?.[0] as number;
    const v1 = dec.data[0]?.[1] as number;
    const v2 = dec.data[0]?.[2] as number;
    expect(v0).toBeCloseTo(-1, 6);
    expect(v1).toBeCloseTo(-1 / 2147483648, 9);
    expect(v2).toBeCloseTo(2147483647 / 2147483648, 6);
    for (const v of [v0, v1, v2]) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(-1);
      expect(v).toBeLessThanOrEqual(1);
    }
    // Round-trip via 16-bit encoder stays finite.
    const wav16 = encodeWavPcm16(dec.data[0] as Float32Array, dec.data[0] as Float32Array, 44100);
    expect(wav16.slice(0, 4)).toEqual(new Uint8Array([82, 73, 70, 70]));
  });

  test("clip without durationMs preserves full 1500ms wav", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-clipdur-"));
    try {
      const { encodeWavPcm16, timelineDurationMs, renderAudioTimeline, parseAudioTimeline } = await import("../src/audio.js");
      const { loadXmlDoc } = await import("../src/rekix-file.js");
      const sr = 44100;
      const n = Math.floor(sr * 1.5);
      const left = new Float32Array(n);
      const right = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const v = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.5;
        left[i] = v;
        right[i] = v;
      }
      const wav = encodeWavPcm16(left, right, sr);
      const clipPath = join(dir, "tone.wav");
      await Bun.write(clipPath, wav);
      const path = join(dir, "c.rekix.svg");
      await handleCreate({ path, width: 200, height: 200, durationMs: 2000 } as never);
      const add = await handleAudio({ action: "add-clip", path, clipPath, startMs: 0 } as never);
      expect(add.isError).toBeFalsy();
      const raw = await Bun.file(path).text();
      const tl = parseAudioTimeline(loadXmlDoc(raw));
      expect(tl).not.toBeNull();
      const dur = timelineDurationMs(tl!);
      expect(dur).toBeGreaterThanOrEqual(1490);
      expect(dur).toBeLessThanOrEqual(1510);
      const info = JSON.parse(textOf((await handleAudio({ action: "preview-info", path } as never)) as never)) as { durationMs: number };
      expect(info.durationMs).toBeGreaterThanOrEqual(1490);
      const rendered = await renderAudioTimeline(tl!);
      expect(rendered.durationMs).toBeGreaterThanOrEqual(1490);
      // trimStartMs accounting: 200ms trim -> ~1300ms
      const path2 = join(dir, "c2.rekix.svg");
      await handleCreate({ path: path2, width: 200, height: 200, durationMs: 2000 } as never);
      await handleAudio({ action: "add-clip", path: path2, clipPath, startMs: 0, trimStartMs: 200 } as never);
      const raw2 = await Bun.file(path2).text();
      const tl2 = parseAudioTimeline(loadXmlDoc(raw2));
      const dur2 = timelineDurationMs(tl2!);
      expect(dur2).toBeGreaterThanOrEqual(1290);
      expect(dur2).toBeLessThanOrEqual(1310);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60000);

  test("biquad filter static and swept stay finite bounded deterministic", async () => {
    const { applyBiquadFilter } = await import("../src/audio.js");
    const sr = 44100;
    const mkSine = (freq: number, ms = 500): Float32Array => {
      const nn = Math.floor((ms / 1000) * sr);
      const o = new Float32Array(nn);
      for (let i = 0; i < nn; i++) o[i] = Math.sin((2 * Math.PI * freq * i) / sr) * 0.8;
      return o;
    };
    const rms = (a: Float32Array): number => {
      let s = 0;
      for (let i = 0; i < a.length; i++) s += (a[i] as number) * (a[i] as number);
      return Math.sqrt(s / Math.max(1, a.length));
    };
    for (const type of ["lowpass", "highpass", "bandpass"] as const) {
      const src = mkSine(440);
      const y1 = applyBiquadFilter(src, type, 1000, undefined, sr, 0.9);
      const y2 = applyBiquadFilter(src, type, 1000, undefined, sr, 0.9);
      expect(y1.length).toBe(src.length);
      for (let i = 0; i < y1.length; i++) {
        expect(Number.isFinite(y1[i] as number)).toBe(true);
        expect(Math.abs(y1[i] as number)).toBeLessThanOrEqual(4.0001);
      }
      expect(Buffer.from(y1.buffer).equals(Buffer.from(y2.buffer))).toBe(true);
      const swept = applyBiquadFilter(src, type, 500, 4000, sr, 1.1);
      for (let i = 0; i < swept.length; i++) {
        expect(Number.isFinite(swept[i] as number)).toBe(true);
        expect(Math.abs(swept[i] as number)).toBeLessThanOrEqual(4.0001);
      }
      const swept2 = applyBiquadFilter(src, type, 500, 4000, sr, 1.1);
      expect(Buffer.from(swept.buffer).equals(Buffer.from(swept2.buffer))).toBe(true);
    }
    const low100 = mkSine(100, 800);
    const high5000 = mkSine(5000, 800);
    const lpLow = applyBiquadFilter(low100, "lowpass", 1000, undefined, sr, 0.9);
    const lpHigh = applyBiquadFilter(high5000, "lowpass", 1000, undefined, sr, 0.9);
    expect(rms(lpHigh)).toBeLessThan(rms(lpLow) * 0.5);
    const hpLow = applyBiquadFilter(low100, "highpass", 3000, undefined, sr, 0.9);
    const hpHigh = applyBiquadFilter(high5000, "highpass", 3000, undefined, sr, 0.9);
    expect(rms(hpLow)).toBeLessThan(rms(hpHigh) * 0.5);
  });

  test("meta data intro track name allowed, data clip rejected, inspect preview url", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rekix-meta-"));
    const oldPort = process.env["REKIX_PORT"];
    process.env["REKIX_PORT"] = "0";
    const { startPreviewServer } = await import("../src/preview.js");
    const srv = startPreviewServer();
    try {
      const path = join(dir, "m.rekix.svg");
      await handleCreate({ path, width: 200, height: 200 } as never);
      const ok = await handleAudio({ action: "add-track", path, trackId: "t1", name: "Meta data: intro" } as never);
      expect(ok.isError).toBeFalsy();
      const raw = await Bun.file(path).text();
      expect(raw).toContain("Meta data: intro");
      const bad = await handleAudio({ action: "add-clip", path, clipPath: "data:audio/wav;base64,AAA" } as never);
      expect(bad.isError).toBe(true);
      const { handleInspect } = await import("../src/tools.js");
      const { getPreviewUrl } = await import("../src/preview.js");
      const res = (await handleInspect({ path } as never)) as { content: Array<{ type: string; text?: string }> };
      const txt = res.content.find((c) => c.type === "text")?.text ?? "";
      const url = getPreviewUrl();
      expect(url).not.toBeNull();
      expect(txt).toContain("Live preview:");
      expect(txt).toContain(url as string);
    } finally {
      try {
        (srv as unknown as { stop?: () => void } | null)?.stop?.();
      } catch {}
      if (oldPort === undefined) delete process.env["REKIX_PORT"];
      else process.env["REKIX_PORT"] = oldPort;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
