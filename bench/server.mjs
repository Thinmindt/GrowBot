#!/usr/bin/env node
/**
 * GrowBot bench server (zero dependencies, Node 18+).
 *
 * Serves the bench pages in bench/pages and takes one kind of write: a run's
 * rows as JSON, POSTed to /results, saved as one new file in the results
 * folder. It listens on 127.0.0.1 only and sits behind `tailscale serve`,
 * which gives the phone HTTPS on the computer's tailnet name (never Funnel).
 * See bench/README.md.
 *
 * Usage:
 *   BENCH_ORIGIN=https://<machine>.<tailnet>.ts.net \
 *   BENCH_RESULTS_DIR=/path/to/results node bench/server.mjs
 *   Optional: BENCH_PORT (default 8790), BENCH_DIR (default bench/pages)
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const MAX_WRITE = 256 * 1024; // one run's rows
export const MAX_FOLDER = 50 * 1024 * 1024; // the whole results folder

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

// What to do with a request, decided from its line and headers alone.
// The Host check stops a DNS-rebinding page from reading the bench folder;
// the Origin and Content-Type checks stop any other site open on a tailnet
// device from writing (a text/plain POST needs no preflight, and OPTIONS is
// never answered with permission).
function route({ method, pathname, host, origin, contentType, contentLength }, opts) {
  if (host !== new URL(opts.origin).host) return { status: 403, text: 'Forbidden host' };
  if (pathname === '/results') {
    if (method !== 'POST') return { status: 405, text: 'Method not allowed' };
    if (origin !== opts.origin) return { status: 403, text: 'Forbidden origin' };
    if (contentType !== 'application/json') return { status: 415, text: 'Send application/json' };
    // Node reads exactly Content-Length bytes, so this bounds the body.
    if (!(Number(contentLength) <= opts.maxWrite)) return { status: 413, text: 'Over the write cap, or no Content-Length' };
    return { write: true };
  }
  if (method !== 'GET') return { status: 405, text: 'Method not allowed' };
  return { serve: true };
}

function send(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(text);
}

// The path guard from local-server.mjs: decode, refuse NUL, stay inside the folder.
function serveStatic(res, pathname, benchDir) {
  let reqPath;
  try {
    reqPath = decodeURIComponent(pathname);
  } catch {
    return send(res, 400, 'Bad Request');
  }
  if (reqPath.includes('\0')) return send(res, 400, 'Bad Request');
  if (reqPath === '/') reqPath = '/index.html';

  const resolved = path.resolve(benchDir, '.' + reqPath);
  if (resolved !== benchDir && !resolved.startsWith(benchDir + path.sep)) return send(res, 403, 'Forbidden');

  fs.stat(resolved, (err, stat) => {
    if (err || !stat.isFile()) return send(res, 404, 'Not found');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(resolved)] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
    });
    // pipeline closes the file and the answer together if either fails. A cut answer
    // writes no request line, so the failure is logged here.
    pipeline(fs.createReadStream(resolved), res, (err) => {
      if (err) console.error('read failed:', pathname, err.message);
    });
  });
}

async function writeResult(req, res, opts) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  try {
    JSON.parse(body.toString('utf8'));
  } catch {
    return send(res, 400, 'Not JSON');
  }

  let used = 0;
  for (const name of await fsp.readdir(opts.resultsDir)) {
    // A file another write renames, or the operator clears, mid-scan takes no room.
    const stat = await fsp.stat(path.join(opts.resultsDir, name)).catch((err) => {
      if (err.code !== 'ENOENT') throw err;
      return { size: 0 };
    });
    used += stat.size;
  }
  if (used + body.length > opts.maxFolder) return send(res, 507, 'Results folder is full');

  // The server names the file; a reader never sees it half written.
  const name = new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex') + '.json';
  const tmp = path.join(opts.resultsDir, '.' + name + '.tmp');
  await fsp.writeFile(tmp, body);
  await fsp.rename(tmp, path.join(opts.resultsDir, name));
  res.writeHead(201, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ file: name }));
}

export function createBenchServer({ benchDir, resultsDir, origin, maxWrite = MAX_WRITE, maxFolder = MAX_FOLDER }) {
  const opts = { benchDir: path.resolve(benchDir), resultsDir, origin: new URL(origin).origin, maxWrite, maxFolder };

  return http.createServer((req, res) => {
    const host = req.headers.host;
    const origin = req.headers.origin;
    // One line per request: what serve passed on, so the guard can be checked against real traffic.
    // Behind serve the socket is always 127.0.0.1. Serve is expected to put the caller's tailnet
    // address in X-Forwarded-For (unconfirmed until the first real request); a local process can set it too.
    res.on('finish', () => {
      const forwardedFor = req.headers['x-forwarded-for'];
      console.log(JSON.stringify({ method: req.method, url: req.url, status: res.statusCode, host, origin, forwardedFor }));
    });

    let pathname;
    try {
      pathname = new URL(req.url, 'http://bench').pathname;
    } catch {
      return send(res, 400, 'Bad Request');
    }
    const decision = route(
      { method: req.method, pathname, host, origin, contentType: req.headers['content-type'], contentLength: req.headers['content-length'] },
      opts,
    );
    if (decision.status) return send(res, decision.status, decision.text);
    if (decision.serve) return serveStatic(res, pathname, opts.benchDir);
    writeResult(req, res, opts).catch((err) => {
      console.error('write failed:', err.message);
      send(res, 500, 'Write failed');
    });
  });
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { BENCH_ORIGIN, BENCH_RESULTS_DIR } = process.env;
  fs.mkdirSync(BENCH_RESULTS_DIR, { recursive: true });
  const port = Number(process.env.BENCH_PORT || 8790);
  const server = createBenchServer({
    benchDir: process.env.BENCH_DIR || path.join(__dirname, 'pages'),
    resultsDir: BENCH_RESULTS_DIR,
    origin: BENCH_ORIGIN,
  });
  server.listen(port, '127.0.0.1', () => {
    const { address, port: bound } = server.address();
    console.log(`bench server on ${address}:${bound} for ${BENCH_ORIGIN}`);
  });
}
