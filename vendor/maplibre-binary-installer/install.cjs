#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const https = require('node:https');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { gunzipSync } = require('node:zlib');
const MAX_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 120_000;
const HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
const DIGESTS = Object.freeze({
  '6.4.1/node-v115-darwin-arm64-Release.tar.gz': '80064bde1e579672cc59a2a4046737840267248dcd10e0ee93ea1acc39e4b04b',
  '6.4.1/node-v115-darwin-x64-Release.tar.gz': '91cc10c93653c35a427c0e19077cc1cb7e795587933123e1f75ae2cde8d9501d',
  '6.4.1/node-v115-linux-arm64-Release.tar.gz': 'dad5ea7beeb269cae2bc84947fd85dbf36ddca4139ab0ca5b2ea88d420bc9270',
  '6.4.1/node-v115-linux-x64-Release.tar.gz': '391629705986da3f681163e446c5eb0aa358cc2a4ea015151f4ae7a99328c53c',
  '6.4.1/node-v115-win32-arm64-Release.tar.gz': 'f72e57c7477522ee252223efe9ea7ecf7120392669e90c8ff83519e38158eacc',
  '6.4.1/node-v115-win32-x64-Release.tar.gz': '0788aafbfbc11a34de4c98955dda79d920bb1b8e06b19584bca1f6268ad90844',
  '6.4.1/node-v127-darwin-arm64-Release.tar.gz': '35a921766e59d2e13e99a4b91b2833266f9583bb21b7d7586e4fdab6572796e0',
  '6.4.1/node-v127-darwin-x64-Release.tar.gz': '9af07080ef0646454a84075626a3a89cb0aabdf9f0e5c366049ee240b5852898',
  '6.4.1/node-v127-linux-arm64-Release.tar.gz': '82fdf555198711908fb3362316148f38b13f1df054fb381d4ee864c1a9762767',
  '6.4.1/node-v127-linux-x64-Release.tar.gz': 'd04c0ddf89387a20a9cff93b57443ce756d34529dd83dc434bde1031b128ee59',
  '6.4.1/node-v127-win32-arm64-Release.tar.gz': '7e8f13c68431a35e95923f0500bc9b0664565757800932359b0e6cf9a0e51f0d',
  '6.4.1/node-v127-win32-x64-Release.tar.gz': 'f111f6f1ee8f36078cb11d1fcc32621dba3792b05267f76fe15eac74018f1444',
  '6.4.1/node-v137-darwin-arm64-Release.tar.gz': '5f3cab32a37b846eea57b2d9aa28fb7761335d764c258cd0d745bbda1868958b',
  '6.4.1/node-v137-darwin-x64-Release.tar.gz': 'ab18fddbd3b206e414ab11670103605d853a760e6305fe6e457e087ede9ace0a',
  '6.4.1/node-v137-linux-arm64-Release.tar.gz': '80dbbe8f01956eb34cfa7fc7d0652c171b6aad5b0f75e115f3c72965c0cbaef7',
  '6.4.1/node-v137-linux-x64-Release.tar.gz': '85e84dd69c65036bfceb1e37521222b1b61c23a789ca42a2b9e6d327a2fdcb6d',
  '6.4.1/node-v137-win32-arm64-Release.tar.gz': '1269550a1638db348a02cba7b56eff3186317ecf1ceb05c8c3a0ae2a18463a60',
  '6.4.1/node-v137-win32-x64-Release.tar.gz': '8ca469e41d15075716c91cc2443aafcf88df1e7b2a8af69e533ba2ff0b28a770',
});
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function allowedUrl(value, initial = false) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')
    || !(initial ? url.hostname === 'github.com' : HOSTS.has(url.hostname))) {
    throw new Error(`Download URL not allowed: ${url.origin}`);
  }
  return url;
}
// Transport injection is for offline tests only. CLI always uses https.get.
async function download(value, request = https.get) {
  const deadline = Date.now() + TIMEOUT_MS;
  function get(url, redirects) {
    allowedUrl(url);
    return new Promise((resolve, reject) => {
      let req;
      const timer = setTimeout(() => {
        reject(new Error('Download timed out after 120 s'));
        req?.destroy();
      }, Math.max(1, deadline - Date.now()));
      const fail = error => { clearTimeout(timer); reject(error); };
      try {
        req = request(url, { headers: { 'User-Agent': 'mapvibe-maplibre-binary-installer' } }, res => {
          res.on('error', fail);
          if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
            res.destroy();
            clearTimeout(timer);
            try {
              if (redirects >= 5) throw new Error('Too many download redirects');
              if (!res.headers.location) throw new Error('Redirect missing Location');
              resolve(get(allowedUrl(new URL(res.headers.location, url)), redirects + 1));
            } catch (error) { reject(error); }
            return;
          }
          if (res.statusCode !== 200) {
            fail(new Error(`Download failed: HTTP ${res.statusCode}`));
            res.destroy();
            return;
          }
          let size = 0;
          const chunks = [];
          res.on('data', chunk => {
            size += chunk.length;
            if (size > MAX_BYTES) {
              fail(new Error('Download exceeds 64 MiB limit'));
              res.destroy();
              req.destroy();
            } else chunks.push(chunk);
          });
          res.on('aborted', () => fail(new Error('Download aborted')));
          res.on('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
        });
        req.on('error', fail);
      } catch (error) { fail(error); }
    });
  }
  return get(allowedUrl(value, true), 0);
}
// Validate headers, including PAX overrides, before system tar can write files.
function safePath(name) {
  if (!name || name.includes('\0') || name.includes('\\') || name.includes(':')
    || name.startsWith('/') || name.split('/').includes('..')) throw new Error('Unsafe archive entry path');
}
function paxFields(body) {
  const fields = Object.create(null);
  const allowed = new Set(['path', 'size', 'mtime', 'atime', 'ctime', 'uid', 'gid', 'uname', 'gname',
    'charset', 'comment', 'SCHILY.dev', 'SCHILY.ino', 'SCHILY.nlink']);
  for (let offset = 0; offset < body.length;) {
    const space = body.indexOf(32, offset);
    const lengthText = body.subarray(offset, space).toString('ascii');
    if (space < offset || !/^[1-9][0-9]*$/.test(lengthText)) throw new Error('Invalid PAX record');
    const length = Number(lengthText);
    const end = offset + length;
    if (!Number.isSafeInteger(length) || end > body.length || end <= space + 1 || body[end - 1] !== 10) throw new Error('Invalid PAX record');
    const record = body.subarray(space + 1, end - 1).toString('utf8');
    const equals = record.indexOf('=');
    const key = record.slice(0, equals);
    if (equals < 1 || !allowed.has(key)) throw new Error('Unsafe PAX field');
    const value = record.slice(equals + 1);
    if (key === 'path') safePath(value);
    if (key === 'size' && !/^[0-9]+$/.test(value)) throw new Error('Invalid PAX size');
    fields[key] = value;
    offset = end;
  }
  return fields;
}
function validateArchive(bytes) {
  const tar = gunzipSync(bytes, { maxOutputLength: 256 * 1024 * 1024 });
  const field = (h, start, end) => h.subarray(start, end).toString('utf8').split('\0')[0];
  let pending = Object.create(null);
  for (let offset = 0; offset + 512 <= tar.length;) {
    const h = tar.subarray(offset, offset + 512);
    if (h.every(byte => byte === 0)) {
      // Require both end blocks, then inspect every byte of trailing tar padding.
      if (offset + 1024 > tar.length
        || !tar.subarray(offset + 512, offset + 1024).every(byte => byte === 0)) {
        throw new Error('Invalid archive terminator');
      }
      if (!tar.subarray(offset + 1024).every(byte => byte === 0)) throw new Error('Invalid archive padding');
      return;
    }
    safePath([field(h, 345, 500), field(h, 0, 100)].filter(Boolean).join('/'));
    const type = field(h, 156, 157);
    if (!['', '0', '5', 'x'].includes(type)) throw new Error('Unsafe archive entry type (links not supported)');
    const sizeText = field(h, 124, 136).trim();
    if (!/^[0-7]+$/.test(sizeText)) throw new Error('Invalid archive entry size');
    const size = parseInt(sizeText, 8);
    const next = offset + 512 + Math.ceil(size / 512) * 512;
    if (next > tar.length) throw new Error('Truncated archive');
    if (type === 'x') {
      Object.assign(pending, paxFields(tar.subarray(offset + 512, offset + 512 + size)));
    } else {
      if (pending.path) safePath(pending.path);
      // Do not let an extension change where the next header begins.
      if (pending.size !== undefined && Number(pending.size) !== size) throw new Error('PAX size differs from archive header');
      if (type === '5' && size !== 0) throw new Error('Invalid directory entry size');
      pending = Object.create(null);
    }
    offset = next;
  }
  throw new Error('Invalid archive terminator');
}
function binaries(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Archive contains a symbolic link');
    return entry.isDirectory() ? binaries(file) : entry.isFile() && entry.name === 'mbgl.node' ? [file] : [];
  });
}
async function install({ cwd = process.cwd(), downloadAsset = download, digests = DIGESTS, log = console.log } = {}) {
  log('maplibre installer: reading package metadata');
  const { version, binary } = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
  const values = { version, node_abi: `node-v${process.versions.modules}`, platform: process.platform, arch: process.arch, configuration: 'Release' };
  const substitute = template => template.replace(/\{([^}]+)\}/g, (_, key) => {
    if (!(key in values)) throw new Error(`Unsupported binary template variable: ${key}`);
    return values[key];
  });
  const asset = substitute(binary.package_name);
  const url = allowedUrl(`${substitute(binary.host).replace(/\/$/, '')}/${substitute(binary.remote_path).replace(/^\/|\/$/g, '')}/${asset}`, true);
  const key = `${version}/${asset}`;
  const expected = Object.hasOwn(digests, key) ? digests[key] : undefined;
  if (!expected) throw new Error(`No pinned SHA-256 for ${key}; add a verified release digest`);
  const moduleDir = path.resolve(cwd, substitute(binary.module_path));
  const relative = path.relative(cwd, moduleDir);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('Module path must be inside package directory');
  const target = path.join(moduleDir, 'mbgl.node');
  const receipt = `${target}.sha256`;
  let installed;
  try {
    installed = JSON.parse(fs.readFileSync(receipt, 'utf8'));
  } catch {
    // Missing, legacy or malformed receipts require a fresh verified install.
  }
  if (installed?.assetKey === key && installed.assetSha256 === expected
    && fs.existsSync(target) && sha256(fs.readFileSync(target)) === installed.binarySha256) {
    log('maplibre installer: existing binary verified; no changes');
    return;
  }
  log(`maplibre installer: downloading ${url.href}`);
  const bytes = await downloadAsset(url.href);
  if (bytes.length > MAX_BYTES) throw new Error('Download exceeds 64 MiB limit');
  log('maplibre installer: checking pinned SHA-256');
  if (sha256(bytes) !== expected) throw new Error(`SHA-256 mismatch for ${key}`);
  validateArchive(bytes);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'maplibre-binary-'));
  try {
    const archive = path.join(temp, 'asset.tar.gz');
    const extracted = path.join(temp, 'extracted');
    fs.writeFileSync(archive, bytes);
    fs.mkdirSync(extracted);
    log('maplibre installer: extracting with system tar');
    execFileSync('tar', ['-xzf', 'asset.tar.gz', '-C', 'extracted'], { cwd: temp, stdio: 'pipe', timeout: TIMEOUT_MS });
    const found = binaries(extracted);
    if (found.length !== 1) throw new Error(`Expected exactly one mbgl.node; found ${found.length}`);
    log(`maplibre installer: installing ${path.relative(cwd, target)}`);
    const digest = sha256(fs.readFileSync(found[0]));
    fs.mkdirSync(moduleDir, { recursive: true });
    fs.copyFileSync(found[0], target);
    fs.writeFileSync(receipt, JSON.stringify({ assetKey: key, assetSha256: expected, binarySha256: digest }) + '\n');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
module.exports = { install, download, DIGESTS };
if (require.main === module) {
  const run = process.argv[2] === 'install'
    ? install()
    : Promise.reject(new Error(`Command ${process.argv[2] || '(missing)'} not supported`));
  run.catch(error => {
    console.error(`maplibre installer: ${error.message}`);
    process.exitCode = 1;
  });
}
