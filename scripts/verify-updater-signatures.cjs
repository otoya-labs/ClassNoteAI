// Offline: node scripts/verify-updater-signatures.cjs 0.7.2 all ./release-assets
// Public:  node scripts/verify-updater-signatures.cjs 0.7.2 [all|windows-x86_64|windows-x86_64-cuda|darwin-aarch64]
// Node 20+. Does not write or execute artifacts. Pin the v0.7.1 public key, never trust one from a manifest.
'use strict';
const assert = require('node:assert/strict');
const { createHash, createPublicKey, verify } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const publicKey = 'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IEUwNzVEQUZFQUIzRTJCMUQKUldRZEt6NnIvdHAxNEY1dVlqN3BobkhoSmpDMHRnK3pMZFhmZmRCRlBWZXdRSkZXL3RyY1pGRHUK';
const suffixes = {
  'darwin-aarch64': '_aarch64.app.tar.gz',
  'windows-x86_64': '_x64-setup.exe',
  'windows-x86_64-cuda': '_x64-cuda-setup.exe'
};
const version = (process.argv[2] || '').replace(/^v/, '');
const target = process.argv[3] || 'all';
const folder = process.argv[4];
const base = 'https://github.com/otoya-labs/ClassNoteAI/releases/download/v' + version + '/';

function from64(value, size) {
  assert.equal(typeof value, 'string', 'Missing signature or public key');
  const buf = Buffer.from(value, 'base64');
  assert.equal(buf.toString('base64'), value, 'Invalid Base64');
  if (size) assert.equal(buf.length, size, 'Incorrect Minisign field length');
  return buf;
}
const raw = from64(from64(publicKey).toString('utf8').split('\n')[1], 42);
assert.equal(raw.toString('ascii', 0, 2), 'Ed');
const key = createPublicKey({
  key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw.subarray(10)]),
  format: 'der', type: 'spki'
});

async function get(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(600000) });
  assert.equal(response.status, 200, 'HTTP ' + response.status + ' for ' + url);
  return response;
}

async function check(platform, entry) {
  const file = 'ClassNoteAI_' + version + suffixes[platform];
  const allowed = [base + file];
  if (version === '0.7.1') allowed.push(base.replace('otoya-labs', 'sklonely') + file);
  assert(allowed.includes(entry.url), 'Unexpected URL for ' + platform + ': ' + entry.url);
  const lines = from64(entry.signature).toString('utf8').trimEnd().split(/\r?\n/);
  assert.equal(lines.length, 4, 'Invalid Minisign signature envelope');
  const packet = from64(lines[1], 74);
  assert.equal(packet.toString('ascii', 0, 2), 'ED', 'Expected prehashed Minisign signature');
  assert.deepEqual(packet.subarray(2, 10), raw.subarray(2, 10), 'Signing key ID differs from v0.7.1');
  const signature = packet.subarray(10);
  assert(lines[2].startsWith('trusted comment: '));
  const comment = Buffer.from(lines[2].slice('trusted comment: '.length), 'utf8');
  assert(verify(null, Buffer.concat([signature, comment]), key, from64(lines[3], 64)), 'Invalid signed comment');
  const source = folder ? fs.createReadStream(path.join(folder, file)) : (await get(entry.url)).body;
  const b2 = createHash('blake2b512');
  const sha = createHash('sha256');
  let size = 0;
  for await (const chunk of source) {
    size += chunk.length;
    b2.update(chunk);
    sha.update(chunk);
  }
  assert(size > 0);
  const digest = b2.digest();
  assert(verify(null, digest, key, signature), 'Bad artifact signature: ' + file);
  digest[0] ^= 1;
  assert(!verify(null, digest, key, signature), 'Negative control unexpectedly passed');
  console.log('OK', platform, file, size, 'bytes', 'sha256:' + sha.digest('hex'));
}

async function main() {
  assert(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version), 'Use version e.g. 0.7.1');
  assert(target === 'all' || Object.hasOwn(suffixes, target), 'Unknown target');
  const manifest = folder
    ? JSON.parse(fs.readFileSync(path.join(folder, 'latest.json'), 'utf8').replace(/^\uFEFF/, ''))
    : await (await get(base + 'latest.json')).json();
  assert.equal(manifest.version, version);
  assert(!manifest.pub_date || Number.isFinite(Date.parse(manifest.pub_date)));
  console.log('Manifest', version, 'key ID', Buffer.from(raw.subarray(2, 10)).reverse().toString('hex').toUpperCase());
  for (const name of target === 'all' ? Object.keys(suffixes) : [target]) {
    assert(manifest.platforms?.[name], 'Missing platform ' + name);
    await check(name, manifest.platforms[name]);
  }
}
main().catch(e => { console.error('FAILED', e.message); process.exitCode = 1; });
