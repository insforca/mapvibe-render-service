import { describe, expect, it } from 'vitest';
import { assertFramebufferDrawn, EmptyFramebufferError, framebufferStats, MIN_DRAWN_FRACTION } from '../framebuffer-check.js';

const W = 600;
const H = 800;
const opaque = () => Buffer.alloc(W * H * 4, 255);

describe('empty framebuffer guard', () => {
  it('refuses an all-transparent buffer of the right length (the 2026-12-06 Windows GL failure)', () => {
    const empty = Buffer.alloc(W * H * 4, 0);
    expect(() => assertFramebufferDrawn(empty, W, H, 'ratio 12')).toThrow(/empty framebuffer \(ratio 12\): 0\//);
    expect(() => assertFramebufferDrawn(empty, W, H, 'x')).toThrow(EmptyFramebufferError);
  });

  it('accepts a drawn map (opaque background layer)', () => {
    expect(() => assertFramebufferDrawn(opaque(), W, H, 'ratio 1')).not.toThrow();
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

  it('reads only the alpha channel: black opaque pixels count as drawn', () => {
    const buf = Buffer.alloc(W * H * 4, 0);
    for (let p = 0; p < W * H; p++) buf[p * 4 + 3] = 255;
    expect(() => assertFramebufferDrawn(buf, W, H, 'x')).not.toThrow();
  });

  it('samples at most about 100k pixels on a full print sheet', () => {
    const w = 7200;
    const h = 9600;
    const { samples } = framebufferStats(Buffer.alloc(w * h * 4, 255), w, h);
    expect(samples).toBeGreaterThan(90_000);
    expect(samples).toBeLessThanOrEqual(100_100);
  });

  it('refuses a zero-size buffer', () => {
    expect(() => assertFramebufferDrawn(Buffer.alloc(0), 0, 0, 'x')).toThrow(/empty framebuffer/);
  });
});
