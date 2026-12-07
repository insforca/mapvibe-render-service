import { unsampledRoads } from './unsampled-roads.js';
import { describe, expect, it } from 'vitest';
import { assertFramebufferDrawn, assertFramebufferVisible, assertMapNonUniform, mergeFramebufferStats, EmptyFramebufferError, framebufferStats, MIN_DRAWN_FRACTION } from '../framebuffer-check.js';

const W = 600;
const H = 800;
const opaque = () => Buffer.alloc(W * H * 4, 255);

describe('empty framebuffer guard', () => {
  it('refuses an all-transparent buffer of the right length (the 2026-12-06 Windows GL failure)', () => {
    const empty = Buffer.alloc(W * H * 4, 0);
    expect(() => assertFramebufferDrawn(empty, W, H, 'ratio 12')).toThrow(/empty framebuffer \(ratio 12\): 0\//);
    expect(() => assertFramebufferDrawn(empty, W, H, 'x')).toThrow(EmptyFramebufferError);
  });

  it('accepts a mostly background poster with a sparse one-pixel road grid', () => {
    const buf = opaque();
    let roadPixels = 0;
    // Fixture-like pale land with a sparse grid of one-pixel roads (under 1% ink).
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (x % 200 === 101 || y % 200 === 101) {
        buf.set([170, 170, 170, 255], (y * W + x) * 4);
        roadPixels++;
      }
    }
    expect(roadPixels / (W * H)).toBeGreaterThan(MIN_DRAWN_FRACTION);
    expect(roadPixels / (W * H)).toBeLessThan(0.01);
    expect(() => assertFramebufferDrawn(buf, W, H, 'ratio 1')).not.toThrow();
  });

  it('accepts a map that is mostly transparent but has drawn pixels above the floor', () => {
    const buf = Buffer.alloc(W * H * 4, 0);
    // 1 % of rows drawn: well above the 0.1 % floor.
    for (let y = 0; y < H / 100; y++) buf.fill(255, y * W * 4, (y + 1) * W * 4);
    expect(() => assertFramebufferDrawn(buf, W, H, 'x')).not.toThrow();
  });

  it('refuses a buffer where fewer than 0.1 % of samples are drawn', () => {
    const buf = Buffer.alloc(W * H * 4, 0);
    buf[3] = 255; // one drawn pixel
    const { samples, drawn } = framebufferStats(buf, W, H);
    expect(drawn / samples).toBeLessThan(MIN_DRAWN_FRACTION);
    expect(() => assertFramebufferDrawn(buf, W, H, 'x')).toThrow(/empty framebuffer/);
  });

  it('refuses opaque black as well as white and theme-background sheets', () => {
    const buf = Buffer.alloc(W * H * 4, 0);
    for (let p = 0; p < W * H; p++) buf[p * 4 + 3] = 255;
    expect(() => assertFramebufferDrawn(buf, W, H, 'x')).toThrow(EmptyFramebufferError);
    expect(() => assertFramebufferDrawn(opaque(), W, H, 'x')).toThrow(EmptyFramebufferError);
    for (let p = 0; p < W * H; p++) buf.set([23, 36, 52, 255], p * 4);
    expect(() => assertFramebufferDrawn(buf, W, H, 'x')).toThrow(EmptyFramebufferError);
  });

  it.each([4, W * H * 3, W * H * 4 - 1, W * H * 4 + 1, (W * 4 + 8) * H])(
    'refuses a short, wrong-channel, extra-byte or padded-stride buffer (%i bytes)', length => {
      expect(() => framebufferStats(Buffer.alloc(length, 255), W, H)).toThrow(/invalid framebuffer/);
      expect(() => assertFramebufferDrawn(Buffer.alloc(length, 255), W, H, 'x')).toThrow(EmptyFramebufferError);
    });

  it.each([[-2, -2], [-1, 4], [1.5, 2], [NaN, 2], [Infinity, 2], [Number.MAX_SAFE_INTEGER, 2]])(
    'refuses invalid dimensions %s x %s', (w, h) => {
      expect(() => framebufferStats(Buffer.alloc(16, 255), w, h)).toThrow(/invalid framebuffer/);
    });

  it('refuses opaque sheets with less than 0.1% differing pixels', () => {
    const buf = opaque();
    for (let p = 0; p < 100; p++) buf[p * 4] = 0;
    expect(() => assertFramebufferDrawn(buf, W, H, 'x')).toThrow(EmptyFramebufferError);
  });

  it('accepts exactly 0.1% differing pixels but refuses one fewer', () => {
    const buf = Buffer.alloc(100 * 100 * 4, 255);
    for (let p = 0; p < 10; p++) buf[p * 4] = 0;
    expect(() => assertFramebufferDrawn(buf, 100, 100, 'floor')).not.toThrow();
    buf[0] = 255;
    expect(() => assertFramebufferDrawn(buf, 100, 100, 'below floor')).toThrow(EmptyFramebufferError);
  });

  it('accepts 1,000 unsampled differing pixels in a million-pixel map', () => {
    const raw = unsampledRoads(1000, 1000, 1000);
    expect(framebufferStats(raw, 1000, 1000).differing).toBe(0);
    expect(() => assertFramebufferDrawn(raw, 1000, 1000, 'sparse')).not.toThrow();
  });

  it('refuses 999 unsampled differing pixels in a million-pixel map', () => {
    expect(() => assertFramebufferDrawn(unsampledRoads(1000, 1000, 999), 1000, 1000, 'sparse')).toThrow(EmptyFramebufferError);
  });

  it('does not alias thin vertical roads with the old sampling stride', () => {
    // Old stride is 4, so column 101 was never inspected on this 800px sheet.
    const w = 800, h = 500;
    const buf = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) for (const x of [101, 301, 501]) {
      buf.set([0, 0, 0, 255], (y * w + x) * 4);
    }
    expect(() => assertFramebufferDrawn(buf, w, h, 'thin roads')).not.toThrow();
  });

  it('samples at most about 100k pixels on a full print sheet', () => {
    const w = 7200;
    const h = 9600;
    const { samples } = framebufferStats(Buffer.alloc(w * h * 4, 255), w, h);
    expect(samples).toBeGreaterThan(90_000);
    expect(samples).toBeLessThanOrEqual(100_100);
  });

  it('refuses a zero-size buffer', () => {
    expect(() => assertFramebufferDrawn(Buffer.alloc(0), 0, 0, 'x')).toThrow(EmptyFramebufferError);
  });

  it('accepts a uniform visible strip while the whole-map check refuses it', () => {
    const raw = opaque();
    const stats = assertFramebufferVisible(raw, W, H, 'strip');
    expect(stats.drawn).toBe(stats.samples);
    expect(() => assertMapNonUniform(stats, W, H, 'sheet', [raw])).toThrow(EmptyFramebufferError);
  });

  it('finds the dominant colour across strips rather than summing local differing counts', () => {
    const strips = [10, 20, 30].map(colour => {
      const pixels = Buffer.alloc(100 * 4, 255);
      for (let p = 0; p < 100; p++) pixels[p * 4] = p < 60 ? colour : 40;
      return framebufferStats(pixels, 10, 10);
    });
    const stats = mergeFramebufferStats(strips);
    expect(stats.samples).toBe(300);
    expect(stats.drawn).toBe(300);
    // Colour 40 is only second in each strip but dominates the whole sheet.
    expect(stats.colours.get(0xffffff28)).toBe(120);
    expect(stats.differing).toBe(180);
  });

  it('applies the 0.1% differing floor once to merged raw strips', () => {
    const strip = (different: number) => {
      const pixels = Buffer.alloc(100 * 100 * 4, 255);
      for (let p = 0; p < different; p++) pixels[p * 4] = 0;
      return pixels;
    };
    const check = (different: number) => {
      const raw = [strip(0), strip(different)];
      const stats = raw.map(pixels => assertFramebufferVisible(pixels, 100, 100, 'strip'));
      assertMapNonUniform(mergeFramebufferStats(stats), 100, 200, 'floor', raw);
    };
    expect(() => check(20)).not.toThrow();
    expect(() => check(19)).toThrow(EmptyFramebufferError);
  });
});
