/**
 * Compares base and head proofs of the same case: per-channel mean and max
 * difference, share of pixels that differ by more than 8 levels, and a
 * side-by-side sheet (base | head | difference x4) for each case.
 *
 *   node scripts/proof-linux/compare.mjs proof-out
 */
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';

const out = process.argv[2];
const rows = [];
for (const file of readdirSync(join(out, 'head')).filter(f => f.endsWith('.png'))) {
  const headPath = join(out, 'head', file);
  const basePath = join(out, 'base', file);
  if (!existsSync(basePath)) { rows.push({ case: file, note: 'head only (icons)' }); continue; }
  const [a, b] = await Promise.all([basePath, headPath].map(p => sharp(p).removeAlpha().raw().toBuffer({ resolveWithObject: true })));
  if (a.info.width !== b.info.width || a.info.height !== b.info.height) {
    rows.push({ case: file, note: `size differs: base ${a.info.width}x${a.info.height}, head ${b.info.width}x${b.info.height}` });
    continue;
  }
  const { width, height } = a.info;
  const diff = Buffer.alloc(a.data.length);
  let sum = 0, max = 0, over = 0;
  for (let i = 0; i < a.data.length; i += 3) {
    let px = 0;
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a.data[i + c] - b.data[i + c]);
      sum += d; px = Math.max(px, d); diff[i + c] = Math.min(255, d * 4);
    }
    max = Math.max(max, px);
    if (px > 8) over++;
  }
  rows.push({ case: file, width, height, meanDiff: +(sum / a.data.length).toFixed(3), maxDiff: max, pctOver8: +(100 * over / (width * height)).toFixed(3) });
  const h = 1200, w = Math.round(width * h / height);
  const tiles = await Promise.all([
    sharp(basePath).resize({ height: h }).png().toBuffer(),
    sharp(headPath).resize({ height: h }).png().toBuffer(),
    sharp(diff, { raw: { width, height, channels: 3 } }).resize({ height: h }).png().toBuffer(),
  ]);
  await sharp({ create: { width: w * 3 + 40, height: h, channels: 3, background: '#ffffff' } })
    .composite(tiles.map((input, i) => ({ input, left: i * (w + 20), top: 0 })))
    .png().toFile(join(out, `compare-${file}`));
}
writeFileSync(join(out, 'compare.json'), JSON.stringify(rows, null, 2));
console.log(JSON.stringify(rows, null, 2));
