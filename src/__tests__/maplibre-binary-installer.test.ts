import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { gzipSync, gunzipSync } from 'node:zlib';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
const script = resolve(__dirname, '../../vendor/maplibre-binary-installer/install.cjs');
const { install, download, DIGESTS } = require(script);
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});
function fixture(files = ['nested/mbgl.node'], format = 'ustar') {
  const root = mkdtempSync(join(tmpdir(), 'maplibre-installer-test-'));
  roots.push(root);
  const cwd = join(root, 'package');
  const source = join(root, 'source');
  mkdirSync(cwd);
  mkdirSync(source);
  const metadata = {
    version: '6.4.1',
    binary: {
      host: 'https://github.com/maplibre/maplibre-native/releases/download/',
      remote_path: 'node-v{version}',
      package_name: '{node_abi}-{platform}-{arch}-{configuration}.tar.gz',
      module_path: './lib/{node_abi}',
    },
  };
  writeFileSync(join(cwd, 'package.json'), JSON.stringify(metadata));
  for (const file of files) {
    mkdirSync(resolve(source, file, '..'), { recursive: true });
    writeFileSync(join(source, file), 'fake native binary');
  }
  const archive = join(root, 'fixture.tar.gz');
  execFileSync('tar', ['--format=' + format, '-czf', 'fixture.tar.gz', '-C', 'source', '.'], { cwd: root });
  const bytes = readFileSync(archive);
  const asset = `node-v${process.versions.modules}-${process.platform}-${process.arch}-Release.tar.gz`;
  const key = `6.4.1/${asset}`;
  const target = join(cwd, 'lib', `node-v${process.versions.modules}`, 'mbgl.node');
  const downloadAsset = vi.fn(async () => bytes);
  const options = { cwd, downloadAsset, digests: { [key]: hash(bytes) }, log: vi.fn() };
  return { root, cwd, bytes, key, asset, target, metadata, options };
}
// Fake transport exercises production redirect/stream handling with no sockets.
function transport(statusCode: number, headers: object = {}, chunks: Buffer[] = []) {
  return vi.fn((_url: URL, _options: object, callback: (res: any) => void) => {
    const req = new EventEmitter() as any;
    req.destroy = vi.fn();
    queueMicrotask(() => {
      const res = new PassThrough() as any;
      res.statusCode = statusCode;
      res.headers = headers;
      callback(res);
      if (!res.destroyed) {
        for (const chunk of chunks) res.write(chunk);
        res.end();
      }
    });
    return req;
  });
}

describe('MapLibre binary installer (offline)', () => {
  it('uses a regular installer tarball whose every entry is byte-identical to source', () => {
    const repo = resolve(__dirname, '../..');
    const source = join(repo, 'vendor/maplibre-binary-installer');
    const archive = 'vendor/maplibre-binary-installer-2.0.4.tgz';
    const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
    expect(pkg.dependencies['@acalcutt/node-pre-gyp']).toBe('file:vendor/maplibre-binary-installer-2.0.4.tgz');
    expect(pkg.overrides['@acalcutt/node-pre-gyp']).toBe('$@acalcutt/node-pre-gyp');
    const files = (dir: string, prefix = ''): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const name = prefix + entry.name;
      if (entry.isDirectory()) return files(join(dir, entry.name), name + '/');
      expect(entry.isFile()).toBe(true);
      return [name];
    });
    const expected = files(source).map(name => 'package/' + name).sort();
    const entries = execFileSync('tar', ['-tzf', archive], { cwd: repo, encoding: 'utf8' }).trim().split(/\r?\n/).sort();
    expect(entries).toEqual(expected);
    for (const entry of entries) {
      expect(execFileSync('tar', ['-xOzf', archive, entry], { cwd: repo })).toEqual(readFileSync(join(source, entry.slice('package/'.length))));
    }
  });
  it('replaces an older pinned release at the same ABI when the package version changes', async () => {
    const f = fixture();
    await install(f.options);
    writeFileSync(join(f.cwd, 'package.json'), JSON.stringify({ ...f.metadata, version: '6.4.2' }));
    // A changed archive with different binary contents, at the same ABI.
    const raw = gunzipSync(f.bytes);
    const offset = raw.indexOf(Buffer.from('fake native binary'));
    expect(offset).toBeGreaterThan(-1);
    raw.write('next native binary', offset);
    const bytes = gzipSync(raw);
    const downloadAsset = vi.fn(async () => bytes);
    await install({ ...f.options, downloadAsset, digests: { ...f.options.digests, [`6.4.2/${f.asset}`]: hash(bytes) } });
    expect(downloadAsset).toHaveBeenCalledTimes(1);
    expect(readFileSync(f.target, 'utf8')).toBe('next native binary');
    expect(downloadAsset).toHaveBeenCalledWith(`https://github.com/maplibre/maplibre-native/releases/download/node-v6.4.2/${f.asset}`);
  });
  it('replaces an install when the pinned digest changes for the same asset key', async () => {
    const f = fixture();
    await install(f.options);
    const bytes = gzipSync(gunzipSync(f.bytes), { level: 0 });
    expect(hash(bytes)).not.toBe(hash(f.bytes));
    const downloadAsset = vi.fn(async () => bytes);
    await install({ ...f.options, downloadAsset, digests: { [f.key]: hash(bytes) } });
    expect(downloadAsset).toHaveBeenCalledTimes(1);
  });
  it('installs only mbgl.node at the ABI path after verifying a correct digest', async () => {
    const f = fixture(['nested/mbgl.node', 'other.txt']);
    await install(f.options);
    expect(readFileSync(f.target, 'utf8')).toBe('fake native binary');
    expect(JSON.parse(readFileSync(`${f.target}.sha256`, 'utf8'))).toEqual({
      assetKey: f.key, assetSha256: hash(f.bytes), binarySha256: hash(readFileSync(f.target)),
    });
    expect(existsSync(join(f.cwd, 'other.txt'))).toBe(false);
    expect(f.options.downloadAsset).toHaveBeenCalledWith(`https://github.com/maplibre/maplibre-native/releases/download/node-v6.4.1/${f.asset}`);
  });
  it('installs a system-tar PAX archive with extended path metadata', async () => {
    const f = fixture([`${'a'.repeat(120)}/mbgl.node`], 'pax');
    await install(f.options);
    expect(readFileSync(f.target, 'utf8')).toBe('fake native binary');
  });
  it.each(['symlink header', 'regular mbgl.node'])('rejects one zero block followed by a %s before extraction', async kind => {
    const f = fixture();
    const raw = gunzipSync(f.bytes);
    let offset = 0;
    while (!raw.subarray(offset, offset + 100).toString('utf8').split('\0')[0].endsWith('mbgl.node')) {
      const size = parseInt(raw.subarray(offset + 124, offset + 136).toString('ascii'), 8);
      offset += 512 + Math.ceil(size / 512) * 512;
      expect(offset).toBeLessThan(raw.length);
    }
    if (kind === 'symlink header') {
      raw.write('2', offset + 156);
      raw.write('00000000000\0', offset + 124, 'ascii');
      raw.write('other.node', offset + 157, 'ascii');
      raw.fill(32, offset + 148, offset + 156);
      const checksum = raw.subarray(offset, offset + 512).reduce((sum, byte) => sum + byte, 0);
      raw.write(checksum.toString(8).padStart(6, '0') + '\0 ', offset + 148, 'ascii');
    }
    const bytes = gzipSync(Buffer.concat([raw.subarray(0, offset), Buffer.alloc(512), raw.subarray(offset)]));
    const makeTemp = vi.spyOn(require('node:fs'), 'mkdtempSync');
    await expect(install({ ...f.options, downloadAsset: async () => bytes, digests: { [f.key]: hash(bytes) } })).rejects.toThrow('Invalid archive terminator');
    expect(makeTemp).not.toHaveBeenCalled();
    expect(f.options.log).not.toHaveBeenCalledWith('maplibre installer: extracting with system tar');
    expect(existsSync(join(f.cwd, 'lib'))).toBe(false);
  });
  it('rejects non-zero bytes after the two end blocks before extraction', async () => {
    const f = fixture();
    const bytes = gzipSync(Buffer.concat([gunzipSync(f.bytes), Buffer.alloc(1024), Buffer.from([1])]));
    const makeTemp = vi.spyOn(require('node:fs'), 'mkdtempSync');
    await expect(install({ ...f.options, downloadAsset: async () => bytes, digests: { [f.key]: hash(bytes) } })).rejects.toThrow('Invalid archive padding');
    expect(makeTemp).not.toHaveBeenCalled();
    expect(f.options.log).not.toHaveBeenCalledWith('maplibre installer: extracting with system tar');
    expect(existsSync(join(f.cwd, 'lib'))).toBe(false);
  });
  it('installs a normal system-tar archive with trailing zero padding', async () => {
    const f = fixture();
    const bytes = gzipSync(Buffer.concat([gunzipSync(f.bytes), Buffer.alloc(20 * 512)]));
    await install({ ...f.options, downloadAsset: async () => bytes, digests: { [f.key]: hash(bytes) } });
    expect(readFileSync(f.target, 'utf8')).toBe('fake native binary');
  });
  it('rejects traversal hidden in a PAX path override', async () => {
    const f = fixture();
    const raw = gunzipSync(f.bytes);
    const record = ' path=../escaped/mbgl.node\n';
    let length = record.length + 1;
    while (String(length).length + record.length !== length) length = String(length).length + record.length;
    const body = Buffer.from(`${length}${record}`);
    const header = Buffer.from(raw.subarray(0, 512));
    header.fill(0, 0, 100);
    header.write('PaxHeader/mbgl', 0);
    header.write('x', 156);
    header.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
    header.fill(32, 148, 156);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    const padding = Buffer.alloc(Math.ceil(body.length / 512) * 512 - body.length);
    const evil = gzipSync(Buffer.concat([header, body, padding, raw]));
    const makeTemp = vi.spyOn(require('node:fs'), 'mkdtempSync');
    await expect(install({ ...f.options, downloadAsset: async () => evil, digests: { [f.key]: hash(evil) } })).rejects.toThrow('Unsafe archive entry path');
    expect(makeTemp).not.toHaveBeenCalled();
    expect(existsSync(join(f.cwd, 'lib'))).toBe(false);
  });
  it('rejects a wrong digest and writes nothing to the module directory', async () => {
    const f = fixture();
    await expect(install({ ...f.options, digests: { [f.key]: '0'.repeat(64) } })).rejects.toThrow('SHA-256 mismatch');
    expect(existsSync(join(f.cwd, 'lib'))).toBe(false);
  });
  it('rejects an unpinned asset before downloading', async () => {
    const f = fixture();
    await expect(install({ ...f.options, digests: {} })).rejects.toThrow('No pinned SHA-256');
    expect(f.options.downloadAsset).not.toHaveBeenCalled();
    expect(existsSync(join(f.cwd, 'lib'))).toBe(false);
  });
  it('rejects an upgraded version without a production pin', async () => {
    const f = fixture();
    writeFileSync(join(f.cwd, 'package.json'), JSON.stringify({ ...f.metadata, version: '6.4.2' }));
    await expect(install({ ...f.options, digests: DIGESTS })).rejects.toThrow('6.4.2/');
    expect(f.options.downloadAsset).not.toHaveBeenCalled();
    expect(Object.keys(DIGESTS)).toHaveLength(18);
  });
  it.each([{ files: [] }, { files: ['a/mbgl.node', 'b/mbgl.node'] }])('rejects archives with an invalid binary count: %j', async ({ files }) => {
    const f = fixture(files);
    await expect(install(f.options)).rejects.toThrow('Expected exactly one mbgl.node');
    expect(existsSync(join(f.cwd, 'lib'))).toBe(false);
  });
  it('rejects a checksummed ../ entry before tar can write outside extraction', async () => {
    const f = fixture(['safe/mbgl.node']);
    const raw = gunzipSync(f.bytes);
    // Replace the first header with a traversal directory and recompute checksum.
    raw.fill(0, 0, 100);
    raw.write('../escaped/', 0, 'ascii');
    raw.fill(32, 148, 156);
    let checksum = 0;
    for (const byte of raw.subarray(0, 512)) checksum += byte;
    raw.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    const evil = gzipSync(raw);
    const makeTemp = vi.spyOn(require('node:fs'), 'mkdtempSync');
    await expect(install({ ...f.options, downloadAsset: async () => evil, digests: { [f.key]: hash(evil) } })).rejects.toThrow('Unsafe archive entry path');
    // No extraction directory is even created, so tar cannot escape it.
    expect(makeTemp).not.toHaveBeenCalled();
    expect(existsSync(join(f.root, 'escaped'))).toBe(false);
    expect(existsSync(join(f.cwd, 'lib'))).toBe(false);
  });
  it.each(['legacy', 'malformed', 'missing'])('reinstalls a binary with a %s receipt', async kind => {
    const f = fixture();
    await install(f.options);
    if (kind === 'missing') rmSync(f.target + '.sha256');
    else writeFileSync(f.target + '.sha256', kind === 'legacy' ? hash(readFileSync(f.target)) : '{broken json');
    await install(f.options);
    expect(f.options.downloadAsset).toHaveBeenCalledTimes(2);
  });
  it('is a no-op on rerun, but replaces a corrupted binary', async () => {
    const f = fixture();
    await install(f.options);
    const before = statSync(f.target).mtimeMs;
    await install(f.options);
    expect(f.options.downloadAsset).toHaveBeenCalledTimes(1);
    expect(statSync(f.target).mtimeMs).toBe(before);
    writeFileSync(f.target, 'corrupted');
    await install(f.options);
    expect(f.options.downloadAsset).toHaveBeenCalledTimes(2);
    expect(readFileSync(f.target, 'utf8')).toBe('fake native binary');
  });
  it.each(['rebuild', 'package', ''])('unsupported CLI command %s exits 1', command => {
    const result = spawnSync(process.execPath, [script, command], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('not supported');
  });
  it.each(['https://evil.example/asset', 'http://github.com/asset', 'https://github.com.evil.example/asset'])('rejects redirect to %s', async location => {
    const request = transport(302, { location });
    await expect(download('https://github.com/asset', request)).rejects.toThrow('not allowed');
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'])('follows HTTPS redirect to %s', async host => {
    const redirect = transport(302, { location: `https://${host}/asset` });
    const success = transport(200, {}, [Buffer.from('bytes')]);
    let calls = 0;
    const request = (...args: any[]) => (++calls === 1 ? redirect : success)(...args);
    expect(await download('https://github.com/asset', request)).toEqual(Buffer.from('bytes'));
    expect(calls).toBe(2);
  });
  it('rejects a non-GitHub initial URL without invoking transport', async () => {
    const request = transport(200);
    await expect(download('https://objects.githubusercontent.com/asset', request)).rejects.toThrow('not allowed');
    expect(request).not.toHaveBeenCalled();
  });
  it('rejects oversized streamed downloads', async () => {
    const request = transport(200, {}, [Buffer.alloc(64 * 1024 * 1024), Buffer.from('x')]);
    await expect(download('https://github.com/asset', request)).rejects.toThrow('64 MiB');
  });
  it('enforces the 120 second download deadline', async () => {
    vi.useFakeTimers();
    const req = new EventEmitter() as any;
    req.destroy = vi.fn();
    const pending = expect(download('https://github.com/asset', () => req)).rejects.toThrow('120 s');
    await vi.advanceTimersByTimeAsync(120_000);
    await pending;
    expect(req.destroy).toHaveBeenCalled();
  });
});

describe('MapLibre binary installer lockfile entry', () => {
  // npm keeps a file: tarball's old integrity when its version is unchanged, and
  // npm ci then fails on Railway. Rebuilding the tarball must update the lockfile.
  it('package-lock.json integrity matches the committed installer tarball', () => {
    const lock = JSON.parse(readFileSync(resolve('package-lock.json'), 'utf8'));
    const entry = lock.packages['node_modules/@acalcutt/node-pre-gyp'];
    expect(entry.resolved).toBe('file:vendor/maplibre-binary-installer-2.0.4.tgz');
    const actual = 'sha512-' + createHash('sha512').update(readFileSync(resolve('vendor/maplibre-binary-installer-2.0.4.tgz'))).digest('base64');
    expect(entry.integrity).toBe(actual);
  });
});
