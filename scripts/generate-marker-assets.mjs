// Run by hand after predefined editor assets change. No dependency installation or network.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

if (!process.argv[2]) throw new Error('Usage: node scripts/generate-marker-assets.mjs <studio-root>');
const studio = resolve(process.argv[2]);
const requireStudio = createRequire(resolve(studio, 'package.json'));
const registry = resolve(studio, 'src/features/markers/infrastructure/iconRegistry.ts');
const source = readFileSync(registry, 'utf8');
const code = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
} }).outputText;
const exports = {};
vm.runInNewContext(code, { exports, require: id => {
  // Only used to slice featured icons; it does not affect asset markup.
  if (id === '@/features/markers/infrastructure/constants') return { MARKER_FEATURED_ICON_COUNT: 18 };
  if (!['react', 'react-dom/server', 'react-icons/fa6', 'react-icons/io', 'react-icons/sl'].includes(id)) {
    throw new Error(`Unexpected registry dependency: ${id}`);
  }
  return requireStudio(id);
} }, { filename: registry });
const icons = {};
for (const icon of exports.predefinedMarkerIcons) {
  if (Object.hasOwn(icons, icon.id)) throw new Error('Duplicate predefined icon');
  if (icon.kind === 'svg' && icon.svgMarkup) icons[icon.id] = { kind: 'svg', svgMarkup: icon.svgMarkup };
  else if (icon.kind === 'image' && /^data:image\//.test(icon.dataUrl)) {
    icons[icon.id] = { kind: 'image', dataUrl: icon.dataUrl, tintWithMarkerColor: icon.tintWithMarkerColor === true };
  } else throw new Error(`Unsupported asset: ${icon.id}`);
}
if (Object.keys(icons).length !== 18) throw new Error('Expected exactly 18 predefined icons; review the schema before changing this count');
const output = resolve(dirname(fileURLToPath(import.meta.url)), '../src/marker-assets.json');
writeFileSync(output, JSON.stringify({ markerSchema: 1, icons }, null, 2) + '\n');
console.log('Generated 18 predefined marker assets (schema 1)');
