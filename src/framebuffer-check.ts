/**
 * Refuse a GL framebuffer that came back empty.
 *
 * maplibre-gl-native can return a buffer of the right length that holds only
 * transparent pixels, without an error, when the GL driver cannot allocate the
 * framebuffer (seen 2026-12-06 on Windows GL at 7200x9600, ratio 12). The
 * compositor paints the theme background under the map, so such a buffer
 * becomes a plain sheet that would be uploaded and sent to the vendor. Every
 * style has a background or water layer, so a real map always has opaque
 * pixels. Refuse both nearly transparent and nearly uniform sheets before
 * compositing text or fades, which could otherwise disguise a failed map.
 */

/** Require 0.1% visible pixels and 0.1% differing from the dominant RGBA colour.
 * Reuse the original visibility floor so sparse roads remain acceptable.
 */
export const MIN_DRAWN_FRACTION = 0.001;
const MAX_SAMPLES = 100_000;

export interface FramebufferStats {
  samples: number;
  drawn: number;
  differing: number;
  colours: Map<number, number>;
}

/** Inspect tightly packed RGBA8 only: row stride must be width * 4 bytes.
 * One deterministically jittered pixel per stratum avoids a fixed stride
 * repeatedly inspecting the same columns. Invisible RGB values are ignored.
 */
export function framebufferStats(rgba: Buffer, width: number, height: number): FramebufferStats {
  const pixels = width * height;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
      || width <= 0 || height <= 0 || !Number.isSafeInteger(pixels * 4)
      || rgba.length !== pixels * 4) {
    throw new EmptyFramebufferError(`[render] invalid framebuffer: ${rgba.length} bytes at ${width}x${height}; expected packed RGBA8`);
  }
  const samples = Math.min(pixels, MAX_SAMPLES);
  let drawn = 0;
  let dominant = 0;
  const colours = new Map<number, number>();
  for (let s = 0; s < samples; s++) {
    const start = Math.floor(s * pixels / samples);
    const end = Math.floor((s + 1) * pixels / samples);
    // Integer hash, independent of image width and bounded to this stratum.
    let hash = Math.imul(s ^ 0x9e3779b9, 0x85ebca6b);
    hash = Math.imul(hash ^ (hash >>> 16), 0xc2b2ae35);
    const p = start + ((hash ^ (hash >>> 16)) >>> 0) % (end - start);
    const offset = p * 4;
    const alpha = rgba[offset + 3];
    if (alpha !== 0) drawn++;
    const colour = alpha === 0 ? 0 : rgba.readUInt32LE(offset);
    const count = (colours.get(colour) ?? 0) + 1;
    colours.set(colour, count);
    dominant = Math.max(dominant, count);
  }
  return { samples, drawn, differing: samples - dominant, colours };
}

/** Merge colours, not per-strip differing counts: a uniform water strip and a
 * uniform land strip together form a non-uniform map. */
export function mergeFramebufferStats(strips: readonly FramebufferStats[]): FramebufferStats {
  const colours = new Map<number, number>();
  let samples = 0, drawn = 0, dominant = 0;
  for (const strip of strips) {
    samples += strip.samples;
    drawn += strip.drawn;
    for (const [colour, count] of strip.colours) {
      const total = (colours.get(colour) ?? 0) + count;
      colours.set(colour, total);
      dominant = Math.max(dominant, total);
    }
  }
  return { samples, drawn, differing: samples - dominant, colours };
}

/** Thrown for an empty framebuffer. Its message holds only counts and sizes, never snapshot text. */
export class EmptyFramebufferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmptyFramebufferError';
  }
}

/** Every native call must produce visible, packed RGBA8; a uniform strip is valid. */
export function assertFramebufferVisible(rgba: Buffer, width: number, height: number, label: string): FramebufferStats {
  const stats = framebufferStats(rgba, width, height);
  const { samples, drawn, differing } = stats;
  if (drawn / samples < MIN_DRAWN_FRACTION) {
    throw new EmptyFramebufferError(`[render] empty framebuffer (${label}): ${drawn}/${samples} sampled pixels drawn, ${differing} differ from dominant colour at ${width}x${height}`);
  }
  return stats;
}

/** Evaluate once for the whole map, before overlays or stitching. */
export function assertMapNonUniform(stats: FramebufferStats, width: number, height: number, label: string, rawBuffers: readonly Buffer[]): void {
  let dominantColour = 0;
  let dominantCount = 0;
  for (const [colour, count] of stats.colours) {
    if (count > dominantCount) {
      dominantColour = colour;
      dominantCount = count;
    }
  }
  // Use native buffer sizes: strips can be resized before the output is stitched.
  let pixels = 0;
  for (let b = 0; b < rawBuffers.length; b++) pixels += rawBuffers[b].length / 4;
  const required = Math.ceil(MIN_DRAWN_FRACTION * pixels);
  let differing = 0;
  for (let b = 0; b < rawBuffers.length; b++) {
    const rgba = rawBuffers[b];
    for (let offset = 0; offset < rgba.length; offset += 4) {
      // Invisible RGB is irrelevant; read words directly without allocating a copy or view.
      const colour = rgba[offset + 3] === 0 ? 0 : rgba.readUInt32LE(offset);
      if (colour !== dominantColour && ++differing >= required) return;
    }
  }
  const { samples, drawn } = stats;
  throw new EmptyFramebufferError(`[render] empty framebuffer (${label}): ${drawn}/${samples} sampled pixels drawn, ${differing}/${pixels} pixels differ from dominant colour at ${width}x${height}`);
}

/** Whole-map convenience check, including the per-call visibility validation. */
export function assertFramebufferDrawn(rgba: Buffer, width: number, height: number, label: string): void {
  assertMapNonUniform(assertFramebufferVisible(rgba, width, height, label), width, height, label, [rgba]);
}
