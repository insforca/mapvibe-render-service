import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import Module from 'node:module';
import { EventEmitter } from 'node:events';
import sharp from 'sharp';
import * as renderDims from '../render-dims.js';
import { stillExtent } from '../print-parity.js';
import { planFulfillment } from '../fulfill-plan.js';
import { notifyFulfillFail } from '../alerting.js';
import { fulfillGelato } from '../gelato.js';
import { fulfillPrintful } from '../printful.js';
import { fulfillProdigi } from '../prodigi.js';
import { put } from '@vercel/blob';
import { createCanvas, registerFont } from 'canvas';
import { BUNDLED_FONTS } from '../bundled-fonts.js';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { InvalidMarkersError, validateMarkers, drawMarkers, projectMarker, type MarkerCamera } from '../markers.js';
import assets from '../marker-assets.json';
import { compositePosterOverlay } from '../poster-text.js';
import { resolvePrintCamera } from '../print-parity.js';

vi.mock('../fulfill-plan.js', () => ({ planFulfillment: vi.fn() }));
vi.mock('../alerting.js', () => ({ notifyFulfillFail: vi.fn(), notifyFulfillHeld: vi.fn() }));
vi.mock('../gelato.js', () => ({ fulfillGelato: vi.fn() }));
vi.mock('../printful.js', () => ({ fulfillPrintful: vi.fn() }));
vi.mock('../prodigi.js', () => ({ fulfillProdigi: vi.fn() }));
vi.mock('@vercel/blob', () => ({ put: vi.fn() }));

const marker = { id: 'one', lat: 0, lon: 0, worldCopy: 0, iconId: 'square', color: '#ff0000', sizeFraction: .1, tier: 'primary' };
const config = (changes = {}) => ({ markerSchema: 1, markers: [marker], ...changes });
const camera = (bearing = 0): MarkerCamera => ({ ...resolvePrintCamera({ zoom: 2, outputWidth: 400, outputHeight: 400 }), center: [0, 0], bearing });
const displayCamera = (): MarkerCamera => ({ ...camera(), cssWidth: 2200, cssHeight: 2200, bufferWidth: 2200, bufferHeight: 2200 });
const overlay = { showPosterText: false, includeCredits: false, fadeStyle: 'none' };
const pixel = (ctx: any, x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data];
const redInkExtent = (data: ArrayLike<number>, width: number, height: number, channels = 4) => {
  const xs: number[] = [], ys: number[] = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * channels;
    if (data[i] > 240 && data[i + 1] < 12 && data[i + 2] < 12) { xs.push(x); ys.push(y); }
  }
  expect(xs.length).toBeGreaterThan(0);
  return { w: Math.max(...xs) - Math.min(...xs) + 1, h: Math.max(...ys) - Math.min(...ys) + 1 };
};

describe('marker validation', () => {
  it('keeps absent and explicitly hidden markers a no-op', () => {
    expect(validateMarkers({})).toEqual([]);
    expect(validateMarkers(config({ showMarkers: false }))).toEqual([]);
  });
  for (const shape of [
    { markerSchema: 2, showMarkers: true, pins: [marker] },
    { markerSchema: 2, showMarkers: false }, { showMarkers: 'true' },
    { markerSchema: 1, pins: [marker] }, { markerSchema: 1 },
    { markerSchema: 1, markers: [{ ...marker, futureField: true }] },
  ]) it(`rejects unknown marker shape ${JSON.stringify(shape)}`, () => {
    expect(() => validateMarkers(shape)).toThrow(InvalidMarkersError);
  });
  it('rejects pitch when visible markers would be drawn', () => {
    expect(() => validateMarkers(config({ pitch: 45 }))).toThrow('pitch');
    expect(validateMarkers(config({ pitch: 45, showMarkers: false }))).toEqual([]);
    expect(validateMarkers(config({ pitch: 45, markers: [] }))).toEqual([]);
  });
  it('accepts all predefined assets and both size boundaries', () => {
    expect(assets.markerSchema).toBe(1);
    expect(Object.keys(assets.icons)).toHaveLength(18);
    expect(validateMarkers(config({ markers: Array.from({ length: 10 }, (_, i) => ({ ...marker, id: String(i) })) }))).toHaveLength(10);
    for (const iconId of Object.keys(assets.icons)) for (const sizeFraction of [.02, .15]) {
      expect(validateMarkers(config({ markers: [{ ...marker, iconId, sizeFraction }] }))).toHaveLength(1);
    }
    for (const color of ['rebeccapurple', 'rgb(12, 34, 56)', 'rgba(0,0,0,0.5)', 'hsl(120, 50%, 50%)', '#1234', '#11223344', 'transparent']) {
      expect(validateMarkers(config({ markers: [{ ...marker, color }] }))).toHaveLength(1);
    }
  });
  for (const changes of [{ markerSchema: 2 }, { markerSchema: undefined }, { markers: null }, { markers: {} },
    { markers: Array(11).fill(marker) }, { showMarkers: 'true' }]) {
    it(`rejects malformed configuration ${JSON.stringify(changes)}`, () => expect(() => validateMarkers(config(changes))).toThrow(InvalidMarkersError));
  }
  for (const changes of [{ iconId: 'upload' }, { iconId: '__proto__' }, { sizeFraction: .019 }, { sizeFraction: .151 },
    { sizeFraction: NaN }, { sizeFraction: '0.1' }, { color: 'garbage' }, { color: 'currentColor' }, { color: 'url(https://invalid)' },
    { color: '' }, { color: null }, { lat: NaN }, { lon: Infinity }, { lat: '0' }, { worldCopy: .5 },
    { worldCopy: undefined }, { tier: 'secondary' }, { tier: undefined }, { id: '' }]) {
    it(`rejects malformed marker ${JSON.stringify(changes)}`, () => expect(() => validateMarkers(config({ markers: [{ ...marker, ...changes }] }))).toThrow(InvalidMarkersError));
  }
  it('rejects nonobjects without echoing their contents', () => {
    for (const value of [null, 1, 'private-data']) expect(() => validateMarkers(config({ markers: [value] }))).toThrow(InvalidMarkersError);
    expect(() => validateMarkers(config({ markers: [{ ...marker, color: 'private-data' }] }))).toThrow('markers[0].color');
  });
});

describe('print marker geometry and pixels', () => {
  for (const bearing of [0, 30]) it(`projects using studio Mercator rotation at ${bearing} degrees`, () => {
    const p = projectMarker({ ...marker, lon: 10 }, 400, 400, camera(bearing));
    const dx = 512 * 2 ** 2 * 10 / 360;
    expect(p.x).toBeCloseTo(200 + dx * Math.cos(bearing * Math.PI / 180), 8);
    expect(p.y).toBeCloseTo(200 - dx * Math.sin(bearing * Math.PI / 180), 8);
  });
  it('honours explicit world copies across the antimeridian', () => {
    const c = { ...camera(), center: [179, 0] as [number, number] };
    expect(projectMarker({ ...marker, lon: -179, worldCopy: 1 }, 400, 400, c).x).toBeCloseTo(200 + 2048 * 2 / 360);
    expect(projectMarker({ ...marker, lon: -179, worldCopy: 0 }, 400, 400, c).x).toBeLessThan(0);
    expect(projectMarker({ ...marker, lon: 181, worldCopy: 1 }, 400, 400, c)).toEqual(projectMarker({ ...marker, lon: -179, worldCopy: 1 }, 400, 400, c));
  });
  it('uses the framebuffer scale including final downscaling', () => {
    const c = { ...camera(), cssWidth: 800, cssHeight: 800, pixelRatio: 1.5, bufferWidth: 1200, bufferHeight: 1200 };
    expect(projectMarker({ ...marker, lon: 10 }, 400, 200, c).x).toBeCloseTo(200 + 2048 * 10 / 360 / 2);
    expect(projectMarker(marker, 400, 200, c).y).toBe(100);
  });
  it('sizes from the visible face and clips at its edge', () => {
    const cv = createCanvas(400, 400), ctx = cv.getContext('2d');
    const draw = vi.spyOn(ctx, 'drawImage');
    const pw = { hasWrap: true, wrapApplied: true, visibleFractionW: .5, visibleFractionH: .5, visibleWIn: 10, visibleHIn: 10, safeInsetIn: null };
    drawMarkers(ctx, 400, 400, [marker], camera(), pw);
    expect(draw.mock.calls[0].slice(1)).toEqual([190, 190, 20, 20]);
    expect((draw.mock.calls[0][0] as any).width).toBe(20);
    expect((draw.mock.calls[0][0] as any).height).toBe(20);
    expect(pixel(ctx, 200, 200)).toEqual([255, 0, 0, 255]);
    expect(pixel(ctx, 212, 200).slice(0, 3)).not.toEqual([255, 0, 0]);
    drawMarkers(ctx, 400, 400, [{ ...marker, lon: -17 }], camera(), pw);
    expect(pixel(ctx, 99, 200)[3]).toBe(0);
    draw.mockRestore();
  });
  it('draws all 18 SVGs with their supplied tint', () => {
    for (const iconId of Object.keys(assets.icons)) {
      const cv = createCanvas(400, 400), ctx = cv.getContext('2d');
      drawMarkers(ctx, 400, 400, [{ ...marker, iconId, color: '#12ab34' }], displayCamera());
      const pixels = ctx.getImageData(180, 180, 40, 40).data;
      expect(Array.from({ length: 1600 }, (_, i) => pixels[i * 4] === 18 && pixels[i * 4 + 1] === 171 && pixels[i * 4 + 2] === 52).some(Boolean)).toBe(true);
    }
  });
  it('keeps marker order and restores canvas state', () => {
    const cv = createCanvas(400, 400), ctx = cv.getContext('2d');
    ctx.fillStyle = 'blue';
    drawMarkers(ctx, 400, 400, [marker, { ...marker, id: 'two', color: '#00ff00' }], camera());
    expect(pixel(ctx, 200, 200)).toEqual([0, 255, 0, 255]);
    expect(ctx.fillStyle).toBe('#0000ff');
  });
  it('preserves the map just outside the icon square and in SVG gaps', () => {
    const cv = createCanvas(400, 400), ctx = cv.getContext('2d');
    ctx.fillStyle = '#345678'; ctx.fillRect(0, 0, 400, 400);
    drawMarkers(ctx, 400, 400, [{ ...marker, iconId: 'pin' }], displayCamera());
    // Outside each side of [180, 220), plus the pin's central hole and side padding.
    for (const [x, y] of [[179, 200], [220, 200], [200, 179], [200, 220], [200, 195], [181, 200]]) {
      expect(pixel(ctx, x, y), `map at ${x},${y}`).toEqual([52, 86, 120, 255]);
    }
  });
  it('composites before an opaque fade', () => {
    const cv = createCanvas(400, 400), ctx = cv.getContext('2d');
    const m = { ...marker, lat: -32.8 };
    compositePosterOverlay(ctx, 400, 400, { ...overlay, ...config({ markers: [m] }), fadeStyle: 'text' }, 0, 0, '#ffffff', 'default', undefined, camera());
    const p = projectMarker(m, 400, 400, camera());
    const [r, g, b] = pixel(ctx, Math.round(p.x), Math.round(p.y));
    expect(r).toBeGreaterThanOrEqual(251); expect(r).toBe(g); expect(g).toBe(b);
  });
  it('sizes icon ink to sizeFraction times face width within two pixels', () => {
    for (const w of [400, 800]) for (const wrapped of [false, true]) {
      const ctx = createCanvas(w, w).getContext('2d');
      const pw = { hasWrap: wrapped, wrapApplied: wrapped, visibleFractionW: .5, visibleFractionH: .5, visibleWIn: 10, visibleHIn: 10, safeInsetIn: null };
      drawMarkers(ctx, w, w, [{ ...marker, iconId: 'circle' }], camera(), pw);
      const extent = redInkExtent(ctx.getImageData(0, 0, w, w).data, w, w);
      const size = marker.sizeFraction * w * (wrapped ? .5 : 1);
      expect(Math.abs(extent.w - size)).toBeLessThanOrEqual(2);
      expect(Math.abs(extent.h - size)).toBeLessThanOrEqual(2);
    }
  });
  it('retains square SVG corner ink beyond a circular boundary', () => {
    const ctx = createCanvas(400, 400).getContext('2d');
    drawMarkers(ctx, 400, 400, [marker], displayCamera());
    for (const [x, y] of [[185, 185], [214, 185], [185, 214], [214, 214]]) {
      expect(pixel(ctx, x, y)).toEqual([255, 0, 0, 255]);
    }
  });
  it('paints edge ink in the marker colour at full opacity', () => {
    const ctx = createCanvas(400, 400).getContext('2d');
    ctx.globalAlpha = .25;
    drawMarkers(ctx, 400, 400, [{ ...marker, iconId: 'circle', color: '#12ab34' }], displayCamera());
    const ink = pixel(ctx, 218, 200);
    for (const [i, expected] of [18, 171, 52, 255].entries()) expect(Math.abs(ink[i] - expected)).toBeLessThanOrEqual(2);
    expect(ctx.globalAlpha).toBe(.25);
  });
  it('makes no canvas calls for an empty list', () => drawMarkers(new Proxy({}, { get: () => { throw new Error('Canvas touched'); } }) as any, 400, 400, [], camera()));
});

describe('pipeline and legacy regressions', () => {
  it('loads the legacy compositor without a git-history dependency', () => {
    const source = readFileSync(resolve('src/__tests__/markers.test.ts'), 'utf8');
    expect(source).not.toContain(['execFileSync(', "'git'"].join(''));
    expect(readFileSync(resolve('src/__tests__/fixtures/poster-text-main.txt'), 'utf8')).toContain('compositePosterOverlay');
  });
  it('refuses non-SVG predefined assets before writing output', () => {
    const source = readFileSync(resolve('scripts/generate-marker-assets.mjs'), 'utf8');
    const loop = source.slice(source.indexOf('const icons = {}'), source.indexOf('if (Object.keys(icons).length'));
    expect(() => vm.runInNewContext(loop, { exports: { predefinedMarkerIcons: [{ id: 'bitmap', kind: 'image', dataUrl: 'data:image/png;base64,AA==' }] } })).toThrow(/Non-SVG predefined icon/);
  });
  it('declares invalid-markers as an alert reason without a cast', () => {
    expect(readFileSync(resolve('src/alerting.ts'), 'utf8')).toContain("| 'invalid-markers'");
    expect(readFileSync(resolve('src/server.ts'), 'utf8')).not.toContain('err.reason as Parameters');
  });
  it('preserves the main compositor bytes for the existing fixture without markers', async () => {
    for (const { family, weight, staticFile } of BUNDLED_FONTS) registerFont(resolve('assets/fonts', staticFile), { family, weight });
    const baseline = readFileSync(resolve('src/__tests__/fixtures/poster-text-main.txt'), 'utf8');
    // Load the checked-in main compositor with the same dependencies; no Git history needed.
    const code = ts.transpileModule(baseline, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
    const exports: any = {};
    const deps: Record<string, any> = {};
    for (const name of ['credit-halo', 'print-window', 'font-outline', 'picker-fonts', 'print-parity']) deps[`./${name}.js`] = await import(`../${name}.ts`);
    new Function('require', 'exports', code)((id: string) => deps[id], exports);
    const fixture = JSON.parse(readFileSync(resolve('src/__tests__/fixtures/space-plex-sheet.json'), 'utf8'));
    const render = (fn: typeof compositePosterOverlay) => {
      const { width, height } = fixture.dimensions;
      const cv = createCanvas(width, height), ctx = cv.getContext('2d');
      ctx.fillStyle = '#abcdef'; ctx.fillRect(0, 0, width, height);
      fn(ctx, width, height, { displayCity: 'SAINT PETERSBURG', displayCountry: 'RUSSIA', lockupFont: 'space-plex', includeCredits: false, fadeStyle: 'fullbleed' }, 0, 0, '#ffffff', 'fullbleed');
      return cv.toBuffer('image/png');
    };
    expect(render(compositePosterOverlay)).toEqual(render(exports.compositePosterOverlay));
  });
  it('wires both render paths after pixels are assembled, with a sheet camera', () => {
    const source = readFileSync(resolve('src/server.ts'), 'utf8');
    expect(source).toMatch(/compositePosterOverlay\(ctx, w, h,[^;]+markerCamera/);
    expect(source).toMatch(/compositePosterOverlay\(ctx, totalW, totalH,[^;]+markerCamera/);
    expect(source.indexOf('const stitchedRaw')).toBeLessThan(source.indexOf('compositePosterOverlay(ctx, totalW'));
  });
});

// Invoke registered handlers in memory: no listening socket, HTTP request,
// real native GL, blob upload, alert delivery or vendor request is possible.
describe('entry points and assembled-sheet rendering', () => {
  let app: any;
  const key = 'offline-marker-test';
  const frames = vi.fn();
  const snapshot = { center: [0, 0], zoom: 2, widthCm: 2.54, heightCm: 2.54,
    bounds: { west: -35.15625, east: 35.15625, north: 33.13755119234615, south: -33.13755119234615 },
    mapWidth: 400, mapHeight: 400, showPosterText: false, includeCredits: false, fadeStyle: 'none',
    styleJson: { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background' }] },
    ...config(), markers: [{ ...marker, lat: 10, lon: 10 }] };
  beforeAll(async () => {
    vi.stubEnv('RENDER_API_SECRET', key);
    vi.stubEnv('GELATO_API_KEY', 'offline');
    const original = Module.prototype.require;
    const native = vi.spyOn(Module.prototype, 'require').mockImplementation(function (id) {
      if (id !== '@maplibre/maplibre-gl-native') return original.call(this, id);
      return { Map: class {
        constructor(private options: { ratio: number }) {}
        load() {} release() {}
        render(options: any, done: any) {
          const { width, height } = options;
          frames(options, this.options.ratio);
          const pixels = Buffer.alloc(stillExtent(width, this.options.ratio) * stillExtent(height, this.options.ratio) * 4, 255);
          // Also renders whole single-pass sheets, which must be non-uniform.
          // Subtle texture preserves marker ink and stitched camera comparisons.
          for (let p = 0; p < pixels.length / 4; p += 2) pixels[p * 4 + 2] = 254;
          done(null, pixels);
        }
      } };
    });
    const listen = vi.spyOn(express.application, 'listen').mockImplementationOnce(function () { app = this; return {} as any; });
    try { await import('../server.js'); } finally { native.mockRestore(); listen.mockRestore(); }
  });
  beforeEach(() => { vi.clearAllMocks(); vi.mocked(planFulfillment).mockReset(); });
  afterAll(() => vi.restoreAllMocks());
  const invoke = async (path: string, body: unknown) => {
    const route = app._router.stack.find((layer: any) => layer.route?.path === path).route;
    const res: any = new EventEmitter();
    res.statusCode = 200; res.headers = {}; res.destroyed = false;
    res.status = (code: number) => { res.statusCode = code; return res; };
    res.json = (value: unknown) => { res.body = value; res.writableEnded = true; return res; };
    res.set = (value: object) => { Object.assign(res.headers, value); return res; };
    res.setHeader = (key: string, value: string) => { res.headers[key] = value; };
    res.end = (value: unknown) => { res.body = value; res.writableEnded = true; return res; };
    await route.stack.at(-1).handle({ body, headers: { 'x-api-key': key } }, res);
    return res;
  };
  for (const path of ['/render', '/proof']) it(`${path} rejects invalid markers before rendering`, async () => {
    const bad = { ...snapshot, markers: [{ ...marker, iconId: 'upload' }] };
    const res = await invoke(path, path === '/proof' ? { snapshot: bad } : bad);
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'invalid-markers', detail: 'Invalid markers[0].iconId' });
    expect(frames).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
  });
  for (const path of ['/render', '/proof']) it(`${path} rejects pitch before native rendering`, async () => {
    const bad = { ...snapshot, pitch: 45 };
    const res = await invoke(path, path === '/proof' ? { snapshot: bad } : bad);
    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'invalid-markers', detail: 'pitch' });
    expect(frames).not.toHaveBeenCalled();
  });
  for (const mode of ['catalogue', 'legacy'] as const) it(`holds invalid ${mode} snapshots and sends the existing alert`, async () => {
    vi.mocked(planFulfillment).mockResolvedValueOnce({ kind: 'accept', mode, needsRender: true, sku: null,
      callerProvider: 'gelato', resolvedProvider: 'gelato', gelatoProductUid: 'fixture', printfulVariantId: 1 } as any);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ...snapshot, markerSchema: 99 })));
    const res = await invoke('/fulfill', { externalId: 'fixture', recipient: {}, label: 'fixture', quantity: 1, configUrl: 'https://blob.invalid/config.json' });
    expect(res.statusCode).toBe(mode === 'catalogue' ? 422 : 202);
    await vi.waitFor(() => expect(notifyFulfillFail).toHaveBeenCalledWith('fixture', 'invalid-markers', 'Unsupported markerSchema; expected 1'));
    expect(frames).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
    for (const vendor of [fulfillGelato, fulfillPrintful, fulfillProdigi]) expect(vendor).not.toHaveBeenCalled();
  });
  it('catalogue dry run: invalid markers return 422 without an alert', async () => {
    vi.mocked(planFulfillment).mockResolvedValueOnce({ kind: 'dry-run', mode: 'catalogue', needsRender: true, sku: null, dryRun: true, body: { dryRun: true },
      callerProvider: 'gelato', resolvedProvider: 'gelato', gelatoProductUid: 'fixture', printfulVariantId: 1 } as any);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ...snapshot, markerSchema: 99 })));
    const res = await invoke('/fulfill', { externalId: 'fixture', recipient: {}, label: 'fixture', quantity: 1, configUrl: 'https://blob.invalid/config.json', dryRun: true });
    expect(res.statusCode).toBe(422);
    expect(res.body).toEqual({ error: 'invalid-markers', detail: 'Unsupported markerSchema; expected 1' });
    await new Promise(r => setTimeout(r, 50));
    expect(notifyFulfillFail).not.toHaveBeenCalled();
    for (const vendor of [fulfillGelato, fulfillPrintful, fulfillProdigi]) expect(vendor).not.toHaveBeenCalled();
  });
  it('legacy: configUrl-only unknown marker shape alerts and holds dispatch', async () => {
    vi.mocked(planFulfillment).mockResolvedValueOnce({ kind: 'accept', mode: 'legacy', needsRender: true,
      sku: null, callerProvider: 'gelato', resolvedProvider: 'gelato', gelatoProductUid: 'fixture', printfulVariantId: 1 } as any);
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ...snapshot, markers: undefined, markerSchema: 2, pins: [marker] })));
    expect((await invoke('/fulfill', { externalId: 'fixture', recipient: {}, label: 'fixture', quantity: 1,
      configUrl: 'https://blob.invalid/config.json' })).statusCode).toBe(202);
    await vi.waitFor(() => expect(notifyFulfillFail).toHaveBeenCalledWith('fixture', 'invalid-markers', 'Unsupported markerSchema; expected 1'));
    expect(frames).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
    for (const vendor of [fulfillGelato, fulfillPrintful, fulfillProdigi]) expect(vendor).not.toHaveBeenCalled();
  });
  for (const mode of ['catalogue', 'legacy'] as const) {
    const planWithPng = () => ({ kind: 'accept', mode, needsRender: false, sku: null,
      callerProvider: 'gelato', resolvedProvider: 'gelato', gelatoProductUid: 'fixture', printfulVariantId: 1,
      gate: { sku: 'fixture', vendor: 'gelato', needsRender: false, gelatoProductUid: 'fixture',
        widthCm: 2.54, heightCm: 2.54, dims: { width: 400, height: 400, actualDpi: 400 } },
      printWindow: { hasWrap: false, wrapApplied: false, visibleFractionW: 1, visibleFractionH: 1,
        visibleWIn: 1, visibleHIn: 1, safeInsetIn: null } });
    const fulfillWithPng = () => invoke('/fulfill', { externalId: 'fixture', recipient: {}, label: 'fixture', quantity: 1,
      pngUrl: 'https://blob.invalid/supplied.png', configUrl: 'https://blob.invalid/config.json' });
    for (const dryRun of [false, true]) it(`${mode}: failed config download holds PNG and preserves retry semantics dryRun=${dryRun}`, async () => {
      vi.mocked(planFulfillment).mockResolvedValueOnce({ ...planWithPng(), ...(dryRun ? { kind: 'dry-run', body: { dryRun: true } } : {}) } as any);
      vi.mocked(planFulfillment).mockResolvedValueOnce({ kind: 'reject', httpStatus: 502, reason: 'config-render', sku: 'fixture', message: 'Retry snapshot download', dryRun } as any);
      vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status: 503 }));
      const res = await invoke('/fulfill', { externalId: 'fixture', recipient: {}, label: 'fixture', quantity: 1,
        pngUrl: 'https://blob.invalid/supplied.png', configUrl: 'https://blob.invalid/config.json', dryRun });
      if (mode === 'catalogue') {
        expect(res.statusCode).toBe(502);
        expect(planFulfillment).toHaveBeenLastCalledWith(expect.objectContaining({ configDownloaded: false }));
      } else {
        expect(res.statusCode).toBe(dryRun ? 200 : 202);
        if (!dryRun) await vi.waitFor(() => expect(notifyFulfillFail).toHaveBeenCalled());
      }
      if (dryRun) expect(notifyFulfillFail).not.toHaveBeenCalled();
      expect(frames).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
      for (const vendor of [fulfillGelato, fulfillPrintful, fulfillProdigi]) expect(vendor).not.toHaveBeenCalled();
      vi.mocked(planFulfillment).mockReset();
    });
    it(`${mode}: unsupported schema with pins cannot pass through PNG`, async () => {
      vi.mocked(planFulfillment).mockResolvedValueOnce(planWithPng() as any);
      vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ...snapshot, markers: undefined, markerSchema: 2, pins: [marker] })));
      expect((await fulfillWithPng()).statusCode).toBe(mode === 'catalogue' ? 422 : 202);
      await vi.waitFor(() => expect(notifyFulfillFail).toHaveBeenCalledWith('fixture', 'invalid-markers', 'Unsupported markerSchema; expected 1'));
      for (const vendor of [fulfillGelato, fulfillPrintful, fulfillProdigi]) expect(vendor).not.toHaveBeenCalled();
    });
    if (mode === 'catalogue') it('wrapped print-area snapshot retains SVG corner ink and does not expand the camera again', async () => {
      const plan = planWithPng();
      plan.printWindow = { ...plan.printWindow, hasWrap: true, wrapApplied: false, visibleFractionW: .5, visibleFractionH: .5 };
      vi.mocked(planFulfillment).mockResolvedValue(plan as any);
      vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ...snapshot, dimensionsArePrintArea: true, markers: [marker] })));
      vi.mocked(put).mockResolvedValueOnce({ url: 'https://blob.invalid/rendered.png' } as any);
      expect((await fulfillWithPng()).statusCode).toBe(202);
      await vi.waitFor(() => expect(fulfillGelato).toHaveBeenCalledTimes(1));
      expect(planFulfillment).toHaveBeenLastCalledWith(expect.objectContaining({ dimensionsArePrintArea: true, configDownloaded: true }));
      expect(frames.mock.calls[0][0]).toMatchObject({ width: 400, height: 400 });
      const { data, info } = await sharp(vi.mocked(put).mock.calls[0][1] as Buffer).raw().toBuffer({ resolveWithObject: true });
      const offset = (206 * info.width + 206) * info.channels;
      expect([...data.subarray(offset, offset + 3)]).toEqual([255, 0, 0]);
      const outside = (200 * info.width + 211) * info.channels;
      expect([...data.subarray(outside, outside + 3)]).toEqual([255, 255, 255]);
    });
    it(`${mode}: pngUrl + configUrl with markers dispatches the rendered config URL`, async () => {
      vi.mocked(planFulfillment).mockResolvedValueOnce(planWithPng() as any);
      vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify(snapshot)));
      vi.mocked(put).mockResolvedValueOnce({ url: 'https://blob.invalid/rendered.png' } as any);
      expect((await fulfillWithPng()).statusCode).toBe(202);
      await vi.waitFor(() => expect(fulfillGelato).toHaveBeenCalledWith('fixture', {}, 'fixture', 1, 'fixture', 'https://blob.invalid/rendered.png'));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(frames).toHaveBeenCalled();
      const pixels = await sharp(vi.mocked(put).mock.calls[0][1] as Buffer).raw().toBuffer();
      expect(pixels.includes(Buffer.from([255, 0, 0]))).toBe(true);
      expect(fulfillGelato).toHaveBeenCalledTimes(1);
      expect(fulfillPrintful).not.toHaveBeenCalled(); expect(fulfillProdigi).not.toHaveBeenCalled();
    });
    for (const changes of [{ markers: [] }, { markers: undefined, markerSchema: undefined }, { showMarkers: false }]) {
      it(`${mode}: pngUrl + configUrl preserves the supplied PNG for ${JSON.stringify(changes)}`, async () => {
        vi.mocked(planFulfillment).mockResolvedValueOnce(planWithPng() as any);
        vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ...snapshot, ...changes })));
        expect((await fulfillWithPng()).statusCode).toBe(202);
        await vi.waitFor(() => expect(fulfillGelato).toHaveBeenCalledWith('fixture', {}, 'fixture', 1, 'fixture', 'https://blob.invalid/supplied.png'));
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(frames).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
      });
    }
    it(`${mode}: pngUrl + configUrl with invalid markers alerts and holds dispatch`, async () => {
      vi.mocked(planFulfillment).mockResolvedValueOnce(planWithPng() as any);
      vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ ...snapshot, markerSchema: 99 })));
      expect((await fulfillWithPng()).statusCode).toBe(mode === 'catalogue' ? 422 : 202);
      await vi.waitFor(() => expect(notifyFulfillFail).toHaveBeenCalledWith('fixture', 'invalid-markers', 'Unsupported markerSchema; expected 1'));
      expect(frames).not.toHaveBeenCalled(); expect(put).not.toHaveBeenCalled();
      for (const vendor of [fulfillGelato, fulfillPrintful, fulfillProdigi]) expect(vendor).not.toHaveBeenCalled();
    });
  }
  for (const bearing of [0, 30]) it(`places markers identically through single-pass and stitched paths at ${bearing} degrees`, async () => {
    const dims = vi.spyOn(renderDims, 'computeRenderDims');
    const render = async (numTiles: number) => {
      dims.mockReturnValue({ width: 400, height: 400, actualDpi: 400, numTiles, mode: numTiles === 1 ? 'single-pass' : 'tiled' });
      const res = await invoke('/proof', { snapshot: { ...snapshot, bearing } });
      expect(res.statusCode).toBe(200);
      return sharp(res.body).raw().toBuffer();
    };
    try {
      const single = await render(1);
      expect(frames).toHaveBeenCalledTimes(1); frames.mockClear();
      const tiled = await render(2);
      expect(frames).toHaveBeenCalledTimes(2);
      expect(tiled.equals(single)).toBe(true);
      expect(single.includes(Buffer.from([255, 0, 0]))).toBe(true);
    } finally { dims.mockRestore(); }
  });
  it('tiles reproduce the sheet camera at bearing 30 with explicit viewport dimensions', async () => {
    const dims = vi.spyOn(renderDims, 'computeRenderDims').mockReturnValue({ width: 400, height: 400, actualDpi: 400, numTiles: 2, mode: 'tiled' });
    const cfg = { ...snapshot, bearing: 30, mapWidth: 300, mapHeight: 450 };
    try {
      const res = await invoke('/proof', { snapshot: cfg });
      expect(res.statusCode).toBe(200);
      const sheet = { ...resolvePrintCamera({ zoom: cfg.zoom, bounds: cfg.bounds, outputWidth: 400, outputHeight: 400, mapWidth: cfg.mapWidth, mapHeight: cfg.mapHeight }), center: cfg.center as [number, number], bearing: 30 };
      const target = projectMarker(cfg.markers[0], 400, 400, sheet);
      for (const [i, call] of frames.mock.calls.entries()) {
        const [native, ratio] = call;
        const tileCamera = { ...sheet, cssWidth: native.width, cssHeight: native.height, pixelRatio: ratio,
          bufferWidth: stillExtent(native.width, ratio), bufferHeight: stillExtent(native.height, ratio), center: native.center, zoom: native.zoom };
        const p = projectMarker(cfg.markers[0], 400, 200, tileCamera);
        expect(p.x).toBeCloseTo(target.x, 0);
        expect(p.y + i * 200).toBeCloseTo(target.y, 0);
      }
      const { data, info } = await sharp(res.body).raw().toBuffer({ resolveWithObject: true });
      const offset = (Math.round(target.y) * info.width + Math.round(target.x)) * info.channels;
      expect([...data.subarray(offset, offset + 3)]).toEqual([255, 0, 0]);
    } finally { dims.mockRestore(); }
  });
  it('bounds-less /render scales the icon square with output size', async () => {
    const sample = async (width: number) => {
      const res = await invoke('/render', { ...snapshot, bounds: undefined, markers: [{ ...marker, iconId: 'circle' }], width, height: width });
      expect(res.statusCode).toBe(200);
      const { data, info } = await sharp(res.body).raw().toBuffer({ resolveWithObject: true });
      const extent = redInkExtent(data, info.width, info.height, info.channels);
      expect(Math.abs(extent.w - marker.sizeFraction * width)).toBeLessThanOrEqual(2);
      expect(Math.abs(extent.h - marker.sizeFraction * width)).toBeLessThanOrEqual(2);
      return extent.w;
    };
    expect(Math.abs(await sample(800) - 2 * await sample(400))).toBeLessThanOrEqual(2);
  });
  it('draws marker-only /render requests with text switched off', async () => {
    const res = await invoke('/render', { ...snapshot, width: 400, height: 400 });
    expect(res.statusCode).toBe(200);
    const data = await sharp(res.body).raw().toBuffer();
    expect(data.includes(Buffer.from([255, 0, 0]))).toBe(true);
  });
});
