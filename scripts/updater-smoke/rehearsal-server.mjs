#!/usr/bin/env node
// Local update feed for rehearsing an upgrade without publishing a release.
//
//   node scripts/updater-smoke/rehearsal-server.mjs \
//     --version 0.7.4 --platform darwin-aarch64 \
//     --artifact path/to/ClassNoteAI.app.tar.gz [--port 18473] [--kbps 2000]
//
// Serves /latest.json and the artifact on 127.0.0.1 only. The signature is read
// from "<artifact>.sig". Only a build whose tauri config points at this address
// and trusts the matching test key will accept it. See
// ClassNoteAI/docs/sop/update-verification.md.
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { basename } from 'node:path';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, value, index, all) => {
    if (value.startsWith('--')) pairs.push([value.slice(2), all[index + 1]]);
    return pairs;
  }, []),
);
const { version, platform, artifact } = args;
if (!version || !platform || !artifact) {
  console.error('Usage: rehearsal-server.mjs --version X --platform KEY --artifact FILE [--port N] [--kbps N]');
  process.exit(2);
}
const port = Number(args.port ?? 18473);
// 0 means unthrottled. A slow link makes the progress display observable.
const bytesPerTick = Math.floor((Number(args.kbps ?? 0) * 1000) / 8 / 10);
const name = basename(artifact);
const size = statSync(artifact).size;
const manifest = JSON.stringify({
  version,
  notes: `ClassNoteAI ${version} rehearsal`,
  pub_date: new Date().toISOString(),
  platforms: {
    [platform]: {
      signature: readFileSync(`${artifact}.sig`, 'utf8').trim(),
      url: `http://127.0.0.1:${port}/${name}`,
    },
  },
});

const log = (line) => console.log(`${new Date().toISOString()} ${line}`);

createServer((request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (path === '/latest.json') {
    log(`manifest requested by ${request.headers['user-agent'] ?? 'unknown'}`);
    response.writeHead(200, { 'content-type': 'application/json' }).end(manifest);
    return;
  }
  if (path !== `/${name}`) {
    log(`404 ${path}`);
    response.writeHead(404).end();
    return;
  }
  log(`download started (${size} bytes)`);
  response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': size });
  const finish = () => log(response.writableFinished ? 'download finished' : 'download aborted');
  response.on('close', finish);
  if (!bytesPerTick) {
    createReadStream(artifact).pipe(response);
    return;
  }
  const stream = createReadStream(artifact, { highWaterMark: bytesPerTick });
  stream.on('data', (chunk) => {
    stream.pause();
    response.write(chunk);
    setTimeout(() => stream.resume(), 100);
  });
  stream.on('end', () => response.end());
  response.on('close', () => stream.destroy());
}).listen(port, '127.0.0.1', () => log(`serving ${version} for ${platform} on http://127.0.0.1:${port}/latest.json`));
