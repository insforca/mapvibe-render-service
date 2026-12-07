/**
 * Linux print proof (CI only): posts the same proof cases to one render
 * server and saves each PNG. /proof runs the order render path (catalogue
 * size or cm size, tiling, poster overlay) with no upload, alert or vendor.
 *
 *   node scripts/proof-linux/run.mjs --url http://127.0.0.1:9001 --label base --out proof-out
 *
 * PROOF_KEY is a per-run random value that the workflow also gives the server.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = name => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1]; };
const url = arg('url');
const label = arg('label');
const outRoot = arg('out');
const key = process.env.PROOF_KEY;
if (!url || !label || !outRoot || !key) throw new Error('--url, --label, --out and PROOF_KEY are required');
const out = join(outRoot, label);
mkdirSync(out, { recursive: true });

const here = dirname(fileURLToPath(import.meta.url));
const fixture = name => JSON.parse(readFileSync(join(here, 'fixtures', `${name}.json`), 'utf8'));

// Three icons around the centre, for the marker look (head only: base has no icons).
function withMarkers(snapshot) {
  const [lon, lat] = snapshot.center;
  const d = 0.004;
  return {
    ...snapshot,
    markerSchema: 1,
    showMarkers: true,
    markers: [
      { id: 'm1', lat, lon, worldCopy: 0, iconId: 'heart', color: '#d1495b', sizeFraction: 0.06, tier: 'primary' },
      { id: 'm2', lat: lat + d, lon: lon - d, worldCopy: 0, iconId: 'home', color: '#1d3557', sizeFraction: 0.05, tier: 'primary' },
      { id: 'm3', lat: lat - d, lon: lon + d, worldCopy: 0, iconId: 'pin', color: '#2a9d8f', sizeFraction: 0.05, tier: 'primary' },
    ],
  };
}

// A size outside the catalogue needs a snapshot of the same shape: keep the
// west-east extent and the zoom, set the north-south extent (Mercator) and the
// editor viewport to the poster's aspect, as the editor does for that size.
const mercY = lat => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
const mercLat = v => (2 * Math.atan(Math.exp(v)) - Math.PI / 2) * 180 / Math.PI;
function reshape(snapshot, widthCm, heightCm) {
  const { west, east, north, south } = snapshot.bounds;
  const height = (east - west) * Math.PI / 180 * heightCm / widthCm;
  const mid = (mercY(north) + mercY(south)) / 2;
  return {
    ...snapshot, widthCm, heightCm,
    bounds: { west, east, north: mercLat(mid + height / 2), south: mercLat(mid - height / 2) },
    mapHeight: Math.round(snapshot.mapWidth * heightCm / widthCm),
  };
}

export const CASES = [
  // Catalogue size, single pass: every live order takes this path.
  { name: 'sku-2436-new-york-b0', body: { snapshot: fixture('new-york'), sku: 'MVS-P-2436', maxHeight: 3600 } },
  { name: 'sku-2436-lisbon-b30', body: { snapshot: fixture('lisbon-rotated-30'), sku: 'MVS-P-2436', maxHeight: 3600 } },
  // 61 x 152 cm: two tiles (legacy size path), at bearing 0 and 30.
  { name: 'tiled-61x152-new-york-b0', body: { snapshot: reshape(fixture('new-york'), 61, 152), widthCm: 61, heightCm: 152, maxHeight: 6000 } },
  { name: 'tiled-61x152-lisbon-b30', body: { snapshot: reshape(fixture('lisbon-rotated-30'), 61, 152), widthCm: 61, heightCm: 152, maxHeight: 6000 } },
  // Icons, head only.
  { name: 'markers-sku-2436-lisbon-b30', headOnly: true, body: { snapshot: withMarkers(fixture('lisbon-rotated-30')), sku: 'MVS-P-2436', maxHeight: 3600 } },
  { name: 'markers-sku-2436-new-york-b0', headOnly: true, body: { snapshot: withMarkers(fixture('new-york')), sku: 'MVS-P-2436', maxHeight: 3600 } },
];

const results = [];
for (const c of CASES) {
  if (c.headOnly && label !== 'head') continue;
  const started = Date.now();
  let status = 0;
  let error = '';
  let headers = {};
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(`${url}/proof`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key },
      body: JSON.stringify(c.body),
      signal: AbortSignal.timeout(20 * 60_000),
    });
    status = res.status;
    headers = Object.fromEntries([...res.headers].filter(([k]) => k.startsWith('x-proof')));
    if (res.ok) {
      writeFileSync(join(out, `${c.name}.png`), Buffer.from(await res.arrayBuffer()));
      error = '';
      break;
    }
    error = (await res.text()).slice(0, 300);
    if (status !== 503 && status !== 429) break;
    await new Promise(r => setTimeout(r, 15_000));
  }
  const row = { case: c.name, status, ms: Date.now() - started, headers, error };
  results.push(row);
  console.log(JSON.stringify(row));
}
writeFileSync(join(out, 'results.json'), JSON.stringify(results, null, 2));
if (results.some(r => r.status !== 200)) process.exitCode = 1;
