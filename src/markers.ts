import { createCanvas, Image, type CanvasRenderingContext2D } from 'canvas';
import assets from './marker-assets.json';
import type { PrintCamera } from './print-parity.js';
import { innerViewportPx, type ResolvedPrintWindow } from './print-window.js';

export class InvalidMarkersError extends Error {
  readonly reason = 'invalid-markers';
  constructor(detail: string) { super(detail); this.name = 'InvalidMarkersError'; }
}

export interface Marker {
  id: string;
  lat: number;
  lon: number;
  /** Absolute world index of the normalized longitude, not an offset from the camera. */
  worldCopy: number;
  iconId: keyof typeof assets.icons;
  color: string;
  sizeFraction: number;
  tier: 'primary';
}

export interface MarkerConfig { markerSchema?: unknown; showMarkers?: unknown; markers?: unknown }
export interface MarkerCamera extends PrintCamera { center: [number, number]; bearing: number }

// Canvas uses the same CSS colour parser as the rasterizer. Two sentinels detect
// invalid colours (which silently retain fillStyle), including valid transparent.
function parseColor(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 128 || /currentcolor|inherit|initial|unset|var\(|url\(/i.test(value)) return;
  const ctx = createCanvas(1, 1).getContext('2d');
  ctx.fillStyle = '#010203'; ctx.fillStyle = value;
  const first = ctx.fillStyle;
  ctx.fillStyle = '#040506'; ctx.fillStyle = value;
  if (first === ctx.fillStyle) return String(first);
}

/** Absence and explicit hiding are deliberately checked before schema validation. */
export function validateMarkers(config: MarkerConfig): Marker[] {
  if (config.markers === undefined || config.showMarkers === false) return [];
  if (config.markerSchema !== assets.markerSchema) throw new InvalidMarkersError('Unsupported markerSchema; expected 1');
  if (config.showMarkers !== undefined && typeof config.showMarkers !== 'boolean') throw new InvalidMarkersError('showMarkers must be boolean');
  if (!Array.isArray(config.markers) || config.markers.length > 10) throw new InvalidMarkersError('markers must be an array of at most 10 items');
  return config.markers.map((value: unknown, i: number) => {
    const fail = (field: string): never => { throw new InvalidMarkersError(`Invalid markers[${i}].${field}`); };
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('item');
    const m = value as Record<string, unknown>;
    if (typeof m.id !== 'string' || !m.id.trim()) fail('id');
    if (typeof m.iconId !== 'string' || !Object.prototype.hasOwnProperty.call(assets.icons, m.iconId)) fail('iconId');
    if (typeof m.lat !== 'number' || !Number.isFinite(m.lat)) fail('lat');
    if (typeof m.lon !== 'number' || !Number.isFinite(m.lon)) fail('lon');
    if (typeof m.worldCopy !== 'number' || !Number.isSafeInteger(m.worldCopy)) fail('worldCopy');
    if (typeof m.sizeFraction !== 'number' || !Number.isFinite(m.sizeFraction) || m.sizeFraction < .02 || m.sizeFraction > .15) fail('sizeFraction');
    if (m.tier !== 'primary') fail('tier');
    const color = parseColor(m.color);
    if (!color) fail('color');
    return { ...m, color } as unknown as Marker;
  });
}

function world(lat: number, lon: number, size: number) {
  const sin = Math.sin(Math.max(-85.05112878, Math.min(85.05112878, lat)) * Math.PI / 180);
  return { x: (lon + 180) / 360 * size, y: (.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * size };
}

/** Studio projection.ts Mercator and bearing, then native pixel ratio and final resize.
 * Explicit worldCopy replaces the studio's implicit nearest-world selection.
 * A longitude may arrive normalized or unwrapped; worldCopy is authoritative.
 */
export function projectMarker(marker: Pick<Marker, 'lat' | 'lon' | 'worldCopy'>, W: number, H: number, camera: MarkerCamera) {
  const size = 512 * 2 ** camera.zoom;
  const center = world(camera.center[1], camera.center[0], size);
  const lon = ((marker.lon + 180) % 360 + 360) % 360 - 180 + marker.worldCopy * 360;
  const point = world(marker.lat, lon, size);
  const dx = point.x - center.x, dy = point.y - center.y;
  const angle = -camera.bearing * Math.PI / 180;
  const sx = camera.pixelRatio * W / camera.bufferWidth;
  const sy = camera.pixelRatio * H / camera.bufferHeight;
  return { x: W / 2 + (dx * Math.cos(angle) - dy * Math.sin(angle)) * sx,
    y: H / 2 + (dx * Math.sin(angle) + dy * Math.cos(angle)) * sy };
}

/** Draw once on the final sheet. No caches containing customer colours or positions. */
export function drawMarkers(ctx: CanvasRenderingContext2D, W: number, H: number, markers: readonly Marker[],
  camera: MarkerCamera, printWindow?: ResolvedPrintWindow): void {
  if (!markers.length) return;
  const face = printWindow?.hasWrap ? innerViewportPx(W, H, printWindow.visibleFractionW, printWindow.visibleFractionH) : { w: W, h: H };
  // MarkerOverlay divides the internal map by MAP_OVERZOOM_SCALE (5.5).
  // Primary border/shadow CSS pixels scale from that displayed map to print.
  const cssScale = W / camera.cssWidth * 5.5;
  ctx.save();
  try {
    ctx.beginPath(); ctx.rect((W - face.w) / 2, (H - face.h) / 2, face.w, face.h); ctx.clip();
    for (const marker of markers) {
      const { x, y } = projectMarker(marker, W, H, camera);
      const size = marker.sizeFraction * face.w;
      // Avoid allocating SVGs for copies entirely outside the visible face.
      const reach = size * .9 + cssScale * 16;
      if (x + reach < (W - face.w) / 2 || x - reach > (W + face.w) / 2 || y + reach < (H - face.h) / 2 || y - reach > (H + face.h) / 2) continue;
      ctx.save();
      try {
        ctx.globalAlpha = 1; // primary.opacity
        // Primary isolation disc (haloScale 1.8, haloOpacity .7).
        ctx.fillStyle = 'rgba(255,255,255,0.7)';
        ctx.beginPath(); ctx.arc(x, y, size * .9, 0, Math.PI * 2); ctx.fill();
        // Primary box shadow and 1px spread; border is inside the size box.
        ctx.shadowColor = 'rgba(0,0,0,0.35)'; ctx.shadowBlur = 8 * cssScale;
        ctx.shadowOffsetY = 2 * cssScale;
        ctx.strokeStyle = 'rgba(0,0,0,0.08)'; ctx.lineWidth = cssScale;
        ctx.beginPath(); ctx.arc(x, y, size / 2 + cssScale / 2, 0, Math.PI * 2); ctx.stroke();
        ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
        const asset = assets.icons[marker.iconId];
        // These are trusted, generated SVGs only. Rasterize at print resolution,
        // preserving the SVG's viewBox aspect ratio, as the browser does.
        const svg = asset.svgMarkup.replace(/currentColor/g, marker.color)
          .replace(/\swidth="[^"]*"/, ` width="${Math.max(1, Math.ceil(size))}"`)
          .replace(/\sheight="[^"]*"/, ` height="${Math.max(1, Math.ceil(size))}"`);
        const image = new Image(); image.src = Buffer.from(svg);
        ctx.drawImage(image, x - size / 2, y - size / 2, size, size);
        // Paint the border last so filled icons cannot cover their primary outline.
        ctx.strokeStyle = 'rgba(255,255,255,0.92)'; ctx.lineWidth = Math.min(2 * cssScale, size / 4);
        ctx.beginPath(); ctx.arc(x, y, size / 2 - ctx.lineWidth / 2, 0, Math.PI * 2); ctx.stroke();
      } finally { ctx.restore(); }
    }
  } finally { ctx.restore(); }
}
