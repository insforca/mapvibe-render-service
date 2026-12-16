import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import Module from 'node:module';
import express from 'express';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { stillExtent } from '../print-parity.js';
import { marginViewport } from '../print-window.js';
import * as renderDims from '../render-dims.js';
import { createCanvas } from 'canvas';
import { LOCKUP_METRICS, compositePosterOverlay } from '../poster-text.js';
import { fontOutline } from '../font-outline.js';
import { planFulfillment } from '../fulfill-plan.js';
import { put } from '@vercel/blob';
import { fulfillGelato } from '../gelato.js';
import { fulfillPrintful } from '../printful.js';
import { fulfillProdigi } from '../prodigi.js';
import { notifyFulfillFail } from '../alerting.js';

vi.mock('../fulfill-plan.js', () => ({ planFulfillment: vi.fn() }));
vi.mock('../alerting.js', () => ({ notifyFulfillFail: vi.fn(), notifyFulfillHeld: vi.fn() }));
vi.mock('../gelato.js', () => ({ fulfillGelato: vi.fn() }));
vi.mock('../printful.js', () => ({ fulfillPrintful: vi.fn() }));
vi.mock('../prodigi.js', () => ({ fulfillProdigi: vi.fn() }));
vi.mock('@vercel/blob', () => ({ put: vi.fn() }));

const margin = { fraction: .08, color: '#FFFFFF' };
it.each([
  ['18x24', 7200, 9600, 576], ['24x36', 9600, 14400, 768],
  ['28x40 (70x100 cm)', 10059, 14370, 805], ['A0', 10165, 14371, 813],
] as const)('%s uses the short sheet edge in either orientation', (_, w, h, m) => {
  for (const [W, H] of [[w, h], [h, w]]) {
    expect(marginViewport(W, H, .08)).toEqual({ m, width: W - 2*m, height: H - 2*m });
  }
});
it('rounds once at the half pixel', () => {
  expect(marginViewport(104, 200, .1)).toEqual({ m: 10, width: 84, height: 180 });
  expect(marginViewport(105, 200, .1)).toEqual({ m: 11, width: 83, height: 178 });
});

// In-memory handlers with a textured GL stand-in. Canvas, fonts and PNG encoding are real.
const key = randomUUID();
const frames = vi.fn();
let app: any;
const snapshot = {
  center: [0, 0], zoom: 2, width: 400, height: 500, widthCm: 2.54, heightCm: 3.175,
  styleJson: { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background' }] },
  showPosterText: false, includeCredits: false, fadeStyle: 'none',
};
beforeAll(async () => {
  vi.stubEnv('RENDER_API_SECRET', key);
  vi.stubEnv('GELATO_API_KEY', randomUUID());
  const original = Module.prototype.require;
  const native = vi.spyOn(Module.prototype, 'require').mockImplementation(function (id) {
    if (id !== '@maplibre/maplibre-gl-native') return original.call(this, id);
    return { Map: class {
      constructor(private options: { ratio: number }) {}
      load() {} release() {}
      render({ width, height }: any, done: any) {
        const { ratio } = this.options;
        frames(width, height, ratio);
        const data = Buffer.alloc(stillExtent(width, ratio) * stillExtent(height, ratio) * 4);
        for (let i = 0; i < data.length; i += 4) {
          data[i] = 102; data[i+1] = 131; data[i+2] = i % 8 ? 155 : 156; data[i+3] = 255;
        }
        done(null, data);
      }
    } };
  });
  const listen = vi.spyOn(express.application, 'listen').mockImplementationOnce(function () { app = this; return {} as any; });
  try { await import('../server.js'); } finally { native.mockRestore(); listen.mockRestore(); }
}, 60000);
beforeEach(() => { vi.clearAllMocks(); });
afterAll(() => vi.restoreAllMocks());

async function invoke(path: string, body: unknown, destroyed = false) {
  const route = app._router.stack.find((layer: any) => layer.route?.path === path).route;
  const res: any = new EventEmitter();
  res.destroyed = destroyed;
  res.statusCode = 200;
  res.status = (code: number) => { res.statusCode = code; return res; };
  res.json = res.end = vi.fn((value: unknown) => { res.body = value; res.writableEnded = true; return res; });
  res.set = res.setHeader = () => res;
  await route.stack.at(-1).handle({ body, headers: { 'x-api-key': key } }, res);
  return res;
}

it('keeps the legacy render hash and zero-margin PNG bytes', async () => {
  const legacy = await invoke('/render', snapshot);
  expect(legacy.statusCode).toBe(200);
  const pixels = await sharp(legacy.body).raw().toBuffer();
  const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  // Decoded RGB at 0937edf, independent of zlib and platform font hinting.
  expect(hash(pixels)).toBe('0c88c8bf4851d28a249785daf38070779feaf266631e8ee118c68ac0941ecafc');
  const text = { ...snapshot, showPosterText: true, displayCity: 'Lisbon', displayCountry: 'Portugal', fadeStyle: 'fullbleed' };
  const print = await invoke('/proof', { snapshot: text });
  expect(print.statusCode).toBe(200);
  const zero = await invoke('/proof', { snapshot: { ...text, margin: { fraction: 0, color: '#ff00ff' } } });
  expect(hash(zero.body)).toBe(hash(print.body));
});

it('publishes the capability on health', async () => {
  expect((await invoke('/health', {})).body.editorial).toBe(1);
});

function expectNoDispatch() {
  for (const effect of [frames, put, fulfillGelato, fulfillPrintful, fulfillProdigi]) expect(effect).not.toHaveBeenCalled();
}

const canvasSku = 'MVS-C-1824-W';
const canvasBody = { externalId: 'fixture', recipient: {}, label: 'fixture', quantity: 1,
  sku: canvasSku, dimensionsArePrintArea: true, configUrl: 'https://blob.invalid/config.json' };

async function canvasOrder(dryRun: boolean, fraction = margin.fraction, destroyed = false) {
  const planner = await vi.importActual<typeof import('../fulfill-plan.js')>('../fulfill-plan.js');
  vi.mocked(planFulfillment).mockImplementationOnce(planner.planFulfillment);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ snapshot: { ...snapshot, margin: { ...margin, fraction } } }));
  return invoke('/fulfill', { ...canvasBody, dryRun }, destroyed);
}

it.each([false, true])('rejects a canvas margin before acknowledgement (dryRun=%s)', async dryRun => {
  const res = await canvasOrder(dryRun);
  expect(res.statusCode).toBe(400);
  expect(res.json).toHaveBeenCalledTimes(1);
  expect(res.body.error).toMatch(/margin.*wrap/i);
  if (dryRun) expect(notifyFulfillFail).not.toHaveBeenCalled();
  else {
    expect(notifyFulfillFail).toHaveBeenCalledExactlyOnceWith('fixture', 'config-render', res.body.error);
    expect(notifyFulfillFail).toHaveBeenCalledBefore(res.json);
  }
  expectNoDispatch();
});

it('allows zero margin on a canvas dry run without exposing the internal window', async () => {
  const res = await canvasOrder(true, 0);
  expect(res.statusCode).toBe(200);
  expect(res.body).toMatchObject({ sku: canvasSku, wrapApplied: false });
  expect(res.body).not.toHaveProperty('printWindow');
  expect(notifyFulfillFail).not.toHaveBeenCalled();
  expectNoDispatch();
});

it('warns and stops if the caller disconnected during the catalogue download', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const res = await canvasOrder(false, 0, true);
    expect(fetch).toHaveBeenCalledBefore(warn);
    expect(warn).toHaveBeenCalledWith('[fulfill] caller aborted before ack; nothing dispatched', 'fixture');
    expect(res.json).not.toHaveBeenCalled();
    expect(notifyFulfillFail).not.toHaveBeenCalled();
    expectNoDispatch();
  } finally { warn.mockRestore(); }
});

it.each([false, true])('refuses canvas proof margins (dimensionsArePrintArea=%s)', async dimensionsArePrintArea => {
  const res = await invoke('/proof', { sku: canvasSku, snapshot: { ...snapshot, margin, dimensionsArePrintArea } });
  expect(res.statusCode).toBe(400);
  expect(res.body.error).toMatch(/margin.*wrap/i);
  expectNoDispatch();
});

it.each([false, true])('stops a legacy canvas margin after acknowledgement (png=%s)', async png => {
  // Legacy has no window today. Supply the actual canvas geometry to exercise the guard.
  const planner = await vi.importActual<typeof import('../fulfill-plan.js')>('../fulfill-plan.js');
  const canvas = await planner.planFulfillment({ sku: canvasSku, hasConfigUrl: true, hasPngUrl: png });
  if (canvas.kind !== 'accept' || canvas.mode !== 'catalogue') throw new Error('Expected canvas fixture');
  vi.mocked(planFulfillment).mockResolvedValueOnce({
    kind: 'accept', mode: 'legacy', sku: null, needsRender: !png, printWindow: canvas.printWindow,
    callerProvider: 'gelato', resolvedProvider: 'gelato', gelatoProductUid: 'fixture', printfulVariantId: 1,
  });
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ snapshot: { ...snapshot, margin } }));
  const res = await invoke('/fulfill', { ...canvasBody, sku: undefined, pngUrl: png ? 'https://blob.invalid/stale.png' : undefined });
  expect(res.statusCode).toBe(202);
  await vi.waitFor(() => expect(notifyFulfillFail).toHaveBeenCalledExactlyOnceWith(
    'fixture', 'config-render', expect.stringMatching(/margin.*wrap/i)));
  expect(res.json).toHaveBeenCalledBefore(vi.mocked(fetch));
  expectNoDispatch();
});

const textFields = { showPosterText: true, displayCity: 'Lisbon', displayCountry: 'Portugal', fadeStyle: 'fullbleed' };
const fontWarning = '[fonts] Unknown lockupFont; falling back to roboto';

for (const mode of ['catalogue', 'legacy'] as const) {
  const order = async (fields: object, dryRun = false, png = true, hold?: Promise<void>) => {
    vi.mocked(planFulfillment).mockResolvedValueOnce({
      kind: dryRun ? 'dry-run' : 'accept', mode, needsRender: !png, body: { dryRun: true },
      callerProvider: 'gelato', resolvedProvider: 'gelato', gelatoProductUid: 'fixture',
      gate: { sku: 'fixture', vendor: 'gelato', needsRender: !png, gelatoProductUid: 'fixture',
        widthCm: 2.54, heightCm: 3.175, dims: { width: 400, height: 500, actualDpi: 400 } },
      printWindow: { hasWrap: false, wrapApplied: false },
    } as any);
    vi.mocked(fetch).mockImplementationOnce(async () => {
      if (hold) await hold;
      return new Response(JSON.stringify({ snapshot: { ...snapshot, ...fields } }));
    });
    return invoke('/fulfill', { externalId: 'fixture', recipient: {}, label: 'fixture', quantity: 1, dryRun,
      configUrl: 'https://blob.invalid/config.json', pngUrl: png ? 'https://blob.invalid/stale.png' : undefined });
  };
  const invalidDesigns = [{ margin: { ...margin, fraction: -.1 } },
    { margin: { ...margin, color: '#fff' } }];
  if (mode === 'catalogue') {
    it.each(invalidDesigns)('catalogue rejects %j with 400 before acknowledgement', async fields => {
      for (const dryRun of [false, true]) for (const png of [false, true]) {
        const res = await order(fields, dryRun, png);
        expect(res.statusCode).toBe(400);
        expect(res.json).toHaveBeenCalledTimes(1);
        expect(res.body.error).toContain(Object.keys(fields)[0]);
      }
      expectNoDispatch();
    });
  } else {
    it.each(invalidDesigns)('legacy acknowledges before fetching %j and alerts without dispatch', async fields => {
      for (const png of [false, true]) {
        vi.clearAllMocks();
        const res = await order(fields, false, png);
        expect(res.statusCode).toBe(202);
        await vi.waitFor(() => expect(notifyFulfillFail).toHaveBeenCalledWith(
          'fixture', 'config-render', expect.stringContaining(Object.keys(fields)[0])));
        expect(res.json).toHaveBeenCalledBefore(vi.mocked(fetch));
        expect(notifyFulfillFail).toHaveBeenCalledTimes(1);
        expectNoDispatch();
      }
    });
    it('legacy dry run returns the plan without downloading the config', async () => {
      expect((await order({}, true)).statusCode).toBe(200);
      expect(fetch).not.toHaveBeenCalled();
      expect(notifyFulfillFail).not.toHaveBeenCalled();
      expectNoDispatch();
    });
  }
  it.each([{ margin: { ...margin, color: '#aB12cd' } }, { lockupFont: 'editorial' }])(
    `${mode} replaces stale PNG for %j`, async fields => {
      const url = 'https://blob.invalid/rendered.png';
      vi.mocked(put).mockResolvedValueOnce({ url } as any);
      let release!: () => void;
      const hold = mode === 'legacy' ? new Promise<void>(resolve => { release = resolve; }) : undefined;
      try {
        const res = await order(fields, false, true, hold);
        expect(res.statusCode).toBe(202);
        if (hold) {
          expect(res.json).toHaveBeenCalledBefore(vi.mocked(fetch));
          expectNoDispatch();
        }
      } finally {
        if (hold) release();
      }
      await vi.waitFor(() => expect(fulfillGelato).toHaveBeenCalledWith('fixture', {}, 'fixture', 1, 'fixture', url));
      expect(frames).toHaveBeenCalledTimes(1);
      expect(put).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fulfillGelato).toHaveBeenCalledTimes(1);
      if ('margin' in fields) {
        const data = await sharp(vi.mocked(put).mock.calls[0][1] as Buffer).raw().toBuffer();
        expect([...data.subarray(0, 3)]).toEqual([171, 18, 205]);
      }
    });
  it(`${mode} renders unknown lockup fonts as Roboto`, async () => {
    const expected = await invoke('/proof', { snapshot: { ...snapshot, ...textFields, lockupFont: 'roboto' } });
    expect(expected.statusCode).toBe(200);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      vi.mocked(put).mockResolvedValueOnce({ url: 'https://blob.invalid/rendered.png' } as any);
      const res = await order({ ...textFields, lockupFont: 'unknown' }, false, false);
      expect(res.statusCode).toBe(202);
      await vi.waitFor(() => expect(fulfillGelato).toHaveBeenCalledTimes(1));
      expect(warn).toHaveBeenCalledWith(fontWarning);
      expect((vi.mocked(put).mock.calls[0][1] as Buffer).equals(expected.body)).toBe(true);
      expect(notifyFulfillFail).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });
  it(`${mode} keeps the PNG shortcut for zero margin`, async () => {
    expect((await order({ margin: { ...margin, fraction: 0 } })).statusCode).toBe(202);
    await vi.waitFor(() => expect(fulfillGelato).toHaveBeenCalledWith(
      'fixture', {}, 'fixture', 1, 'fixture', 'https://blob.invalid/stale.png'));
    expect(frames).not.toHaveBeenCalled();
  });
}

it.each(['/render', '/proof'])('%s warns and falls back to Roboto for unknown lockup fonts', async path => {
  const render = (lockupFont: unknown) => {
    const cfg = { ...snapshot, ...textFields, lockupFont };
    return invoke(path, path === '/proof' ? { snapshot: cfg } : cfg);
  };
  const expected = await render('roboto');
  expect(expected.statusCode).toBe(200);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    for (const value of ['unknown', null, '']) {
      warn.mockClear();
      const res = await render(value);
      expect(res.statusCode).toBe(200);
      expect(warn).toHaveBeenCalledWith(fontWarning);
      expect(res.body.equals(expected.body)).toBe(true);
    }
  } finally { warn.mockRestore(); }
});

it.each([
  { margin: null }, { margin: [] }, { margin: { fraction: 0 } },
  ...[-.01, .101, Infinity, NaN, '0.08'].map(fraction => ({ margin: { ...margin, fraction } })),
  ...['#fff', '123456', '#12345z', '#12345678', 123456].map(color => ({ margin: { ...margin, color } })),
])('rejects invalid design %# before rendering', async fields => {
  const bad = { ...snapshot, ...fields };
  for (const res of [await invoke('/render', bad), await invoke('/proof', { snapshot: bad })]) {
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toContain(Object.keys(fields)[0]);
  }
  expect(frames).not.toHaveBeenCalled();
});

it('renders a white border up to the exact map boundary, even without an overlay', async () => {
  const res = await invoke('/render', { ...snapshot, margin });
  expect(frames.mock.calls).toEqual([[336, 436, 1]]);
  const { data, info } = await sharp(res.body).raw().toBuffer({ resolveWithObject: true });
  expect(info).toMatchObject({ width: 400, height: 500, channels: 3 });
  expect([...data.subarray((32 * 400 + 32) * 3, (32 * 400 + 33) * 3)]).toEqual([102, 131, 156]);
  expect(data.every((v, i) => {
    const x = Math.floor(i / 3) % 400, y = Math.floor(i / 1200);
    return (x >= 32 && x < 368 && y >= 32 && y < 468) || v === 255;
  })).toBe(true);
});

it('renders the same inner camera, markers, fade and editorial ink across two strips', async () => {
  const cfg = { ...snapshot, margin, mapWidth: 168, mapHeight: 218,
    bounds: { west: -10, east: 10, south: -12, north: 12 },
    lockupFont: 'editorial', lockupLayout: 'v2', showPosterText: true,
    displayCity: 'Lisbon', displayCountry: 'Portugal', fadeStyle: 'fullbleed',
    theme: { map: { overlayBg: '#111111' }, ui: { text: '#00ff00' } },
    markerSchema: 1, markers: [{ id: 'one', lat: 0, lon: 0, worldCopy: 0, iconId: 'square',
      color: '#ff0000', sizeFraction: .1, tier: 'primary' }] };
  const single = await invoke('/proof', { snapshot: cfg });
  expect(single.statusCode).toBe(200);
  expect(frames.mock.calls).toEqual([[168, 218, 2]]);
  frames.mockClear();
  const dims = vi.spyOn(renderDims, 'computeRenderDims').mockReturnValueOnce({
    width: 400, height: 500, actualDpi: 400, numTiles: 2, mode: 'tiled',
  });
  try {
    const tiled = await invoke('/proof', { snapshot: cfg });
    expect(tiled.statusCode).toBe(200);
    expect(frames.mock.calls).toEqual([[168, 109, 2], [168, 109, 2]]);
    expect(tiled.body.equals(single.body)).toBe(true);
  } finally { dims.mockRestore(); }
  const data = await sharp(single.body).raw().toBuffer();
  const pixel = (x: number, y: number) => [...data.subarray((y*400+x)*3, (y*400+x)*3+3)];
  expect(pixel(200, 250)).toEqual([255, 0, 0]);
  expect(pixel(200, 468)).toEqual([255, 255, 255]);
  let ink = 0;
  for (let i = 0; i < data.length; i += 3) {
    if (data[i+1] - Math.max(data[i], data[i+2]) < 100) continue;
    const x = (i / 3) % 400, y = Math.floor(i / 1200);
    expect(x >= 32 && x < 368 && y >= 400 && y < 468).toBe(true);
    ink++;
  }
  expect(ink).toBeGreaterThan(100);
  const bare = await invoke('/render', { ...cfg, width: 336, height: 436, margin: undefined });
  const crop = await sharp(single.body).extract({ left: 32, top: 32, width: 336, height: 436 }).raw().toBuffer();
  expect(crop.equals(await sharp(bare.body).raw().toBuffer())).toBe(true);
});

it.each([0, 4, 32])('counts %i px of margin towards the frame allowance', m => {
  const width = 400 - 2*m, height = 500 - 2*m;
  const ctx = createCanvas(width, height).getContext('2d');
  const draw = vi.spyOn(ctx, 'fillText');
  const window = { visibleWIn: 10, visibleHIn: 12.5, visibleFractionW: 1, visibleFractionH: 1,
    hasWrap: false, wrapApplied: false, safeInsetIn: 12 / 25.4 };
  compositePosterOverlay(ctx, width, height, { showPosterText: false }, 0, 0, '#fff', 'none', window, undefined, m);
  const [, rightX, y] = draw.mock.calls[0];
  const remaining = 40 * 12 / 25.4 - m;
  expect(width - rightX).toBeCloseTo(Math.max(width * .02, remaining));
  expect(height - y).toBeCloseTo(Math.max(height * .02, remaining));
});

it('uses the registered editorial faces for measurement and paint, retaining Roboto credits', () => {
  const ctx = createCanvas(900, 1200).getContext('2d');
  const fonts = new Set<string>();
  const draw = ctx.fillText.bind(ctx);
  ctx.fillText = (...args) => { fonts.add(ctx.font); draw(...args); };
  compositePosterOverlay(ctx, 900, 1200, { lockupFont: 'editorial', displayCity: 'Lisbon',
    displayCountry: 'Portugal' }, 0, 0, '#ffffff', 'none');
  expect([...fonts]).toEqual(expect.arrayContaining([
    '700 62.46px "MapVibe Picker PlayfairDisplay 700"', '400 22.95px "MapVibe Picker Montserrat 400"',
    '400 14.58px "MapVibe Picker Montserrat 400"', expect.stringMatching(/^300 .*Roboto Light/),
  ]));
  for (const role of ['city', 'country', 'coords'] as const) {
    const file = role === 'city' ? 'picker/PlayfairDisplay-Bold.ttf' : 'picker/Montserrat-Regular.ttf';
    expect(LOCKUP_METRICS.editorial[role].baselineEm).toBeCloseTo(fontOutline(file).baselineEm, 10);
  }
});
