import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// node-canvas's prebuilt binary bundles an older libpng. If it is loaded before
// @maplibre/maplibre-gl-native, MapLibre aborts the process at startup with
// "libpng version mismatch" (Linux CI, PR #117). server.ts loads MapLibre first,
// so no other module may load canvas when it is imported.
const src = join(__dirname, '..');

describe('native module load order', () => {
  it('no module except server.ts loads canvas at import time', () => {
    const offenders: string[] = [];
    for (const file of readdirSync(src).filter(f => f.endsWith('.ts') && f !== 'server.ts')) {
      readFileSync(join(src, file), 'utf8').split(/\r?\n/).forEach((line, i) => {
        if (/^import\s+(?!type\b)[^;]*from\s+['"]canvas['"]/.test(line)
          || /^(?:const|let|var)\s+[\w{}\s,]+=\s*require\(['"]canvas['"]\)/.test(line)) {
          offenders.push(`${file}:${i + 1}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('server.ts requires MapLibre before canvas', () => {
    const server = readFileSync(join(src, 'server.ts'), 'utf8');
    const mbgl = server.indexOf("require('@maplibre/maplibre-gl-native')");
    const canvas = server.indexOf("require('canvas')");
    expect(mbgl).toBeGreaterThan(-1);
    expect(canvas).toBeGreaterThan(mbgl);
    expect(server).not.toMatch(/^import\s+(?!type\b)[^;]*from\s+['"]canvas['"]/m);
  });
});
