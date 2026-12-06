/**
 * Refuse a GL framebuffer that came back empty.
 *
 * maplibre-gl-native can return a buffer of the right length that holds only
 * transparent pixels, without an error, when the GL driver cannot allocate the
 * framebuffer (seen 2026-12-06 on Windows GL at 7200x9600, ratio 12). The
 * compositor paints the theme background under the map, so such a buffer
 * becomes a plain sheet that would be uploaded and sent to the vendor. Every
 * style has a background or water layer, so a real map always has opaque
 * pixels; a buffer where almost none are drawn is a failed render.
 */

/** Fewer drawn samples than this fraction means nothing was rendered. */
export const MIN_DRAWN_FRACTION = 0.001;
const MAX_SAMPLES = 100_000;

export interface FramebufferStats {
  samples: number;
  drawn: number;
}

/** Sample up to 100k evenly spaced pixels and count those with alpha > 0. */
export function framebufferStats(rgba: Buffer, width: number, height: number): FramebufferStats {
  const pixels = width * height;
  if (pixels <= 0) return { samples: 0, drawn: 0 };
  const step = Math.max(1, Math.floor(pixels / MAX_SAMPLES));
  let samples = 0;
  let drawn = 0;
  for (let p = 0; p < pixels; p += step) {
    samples++;
    if (rgba[p * 4 + 3] !== 0) drawn++;
  }
  return { samples, drawn };
}

/** Thrown for an empty framebuffer. Its message holds only counts and sizes, never snapshot text. */
export class EmptyFramebufferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EmptyFramebufferError';
  }
}

/** Throws when the framebuffer is empty, so the caller's failure path (alert, hold) runs. */
export function assertFramebufferDrawn(rgba: Buffer, width: number, height: number, label: string): void {
  const { samples, drawn } = framebufferStats(rgba, width, height);
  if (samples === 0 || drawn / samples < MIN_DRAWN_FRACTION) {
    throw new EmptyFramebufferError(`[render] empty framebuffer (${label}): ${drawn}/${samples} sampled pixels drawn at ${width}x${height}`);
  }
}
