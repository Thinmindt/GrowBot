// Run: node --test bench/server.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createBenchServer } from './server.mjs';

const ORIGIN = 'https://bench.example.ts.net';
const HOST = 'bench.example.ts.net';

async function start(t, { resultsDir, origin = ORIGIN, maxWrite = 100, maxFolder = 300 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const benchDir = path.join(root, 'pages');
  fs.mkdirSync(benchDir);
  fs.writeFileSync(path.join(benchDir, 'index.html'), '<h1>bench</h1>');
  fs.writeFileSync(path.join(benchDir, 'notes.txt'), 'notes');
  fs.writeFileSync(path.join(root, 'secret.txt'), 'outside');
  if (!resultsDir) {
    resultsDir = path.join(root, 'results');
    fs.mkdirSync(resultsDir);
  }

  const server = createBenchServer({ benchDir, resultsDir, origin, maxWrite, maxFolder });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  return { port: server.address().port, resultsDir, root };
}

// A raw request, so every header (Host and Origin included) is what the test says.
function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const sent = Object.fromEntries(Object.entries({ host: HOST, ...headers }).filter(([, v]) => v !== undefined));
    const req = http.request({ host: '127.0.0.1', port, agent: false, method, path: p, headers: sent }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

const json = (body) => ({
  method: 'POST',
  path: '/results',
  headers: { origin: ORIGIN, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
  body,
});

const files = (dir) => fs.readdirSync(dir);

test('serves the bench pages and nothing outside their folder', async (t) => {
  const { port } = await start(t);
  const page = await request(port);
  assert.equal(page.text, '<h1>bench</h1>');
  assert.equal(page.type, 'text/html; charset=utf-8'); // opened as a page, not downloaded
  assert.equal((await request(port, { path: '/notes.txt' })).type, 'application/octet-stream'); // a type not in the list
  assert.equal((await request(port, { path: '/%2e%2e%2fsecret.txt' })).status, 403);
  assert.equal((await request(port, { path: '/%2e%2f' })).status, 404); // the folder itself
  assert.equal((await request(port, { path: '/%00' })).status, 400);
  assert.equal((await request(port, { path: '/%E0%A4%A' })).status, 400);
  assert.equal((await request(port, { path: 'http://[' })).status, 400);
  assert.equal((await request(port, { headers: { host: '127.0.0.1:8790' } })).status, 403);
});

test("a run's rows land in the results folder as one file the server names", async (t) => {
  const { port, resultsDir } = await start(t, { origin: ORIGIN + '/' }); // as pasted from an address bar
  const rows = '[{"run":1,"ar":true}]';
  const res = await request(port, json(rows));
  assert.equal(res.status, 201);
  const { file } = JSON.parse(res.text);
  assert.deepEqual(files(resultsDir), [file]);
  assert.equal(fs.readFileSync(path.join(resultsDir, file), 'utf8'), rows);
});

test('every other write is refused and leaves the folder empty', async (t) => {
  const { port, resultsDir } = await start(t);
  const ok = json('[1]');
  const cases = [
    ['another path', { ...ok, path: '/other' }, 405],
    ['another method', { ...ok, method: 'PUT' }, 405],
    ['OPTIONS', { ...ok, method: 'OPTIONS' }, 405],
    ['text/plain', { ...ok, headers: { ...ok.headers, 'content-type': 'text/plain' } }, 415],
    ['another Origin', { ...ok, headers: { ...ok.headers, origin: 'https://evil.example' } }, 403],
    ['no Origin', { ...ok, headers: { ...ok.headers, origin: undefined } }, 403],
    ['over the write cap', json('[' + '1,'.repeat(60) + '1]'), 413],
    ['no Content-Length', { ...ok, headers: { ...ok.headers, 'content-length': undefined, 'transfer-encoding': 'chunked' } }, 413],
    ['not JSON', json('[1'), 400],
  ];
  for (const [name, req, status] of cases) {
    assert.equal((await request(port, req)).status, status, name);
  }
  assert.deepEqual(files(resultsDir), []);
});

test('a write past the folder cap is refused', async (t) => {
  const { port, resultsDir } = await start(t);
  const rows = '[' + '1,'.repeat(44) + '1]'; // 91 bytes: three fit under 300, a fourth does not
  for (let i = 0; i < 3; i++) assert.equal((await request(port, json(rows))).status, 201);
  assert.equal((await request(port, json(rows))).status, 507);
  assert.equal(files(resultsDir).length, 3);
});

test('a results file is never served', async (t) => {
  const { port } = await start(t);
  const { file } = JSON.parse((await request(port, json('[1]'))).text);
  assert.equal((await request(port, { path: '/results/' + file })).status, 404);
});

test('a write that fails before its rename leaves no file, and the server keeps serving', async (t) => {
  const { port, resultsDir } = await start(t);
  t.mock.method(fsp, 'rename', async () => {
    throw new Error('disk');
  });
  assert.equal((await request(port, json('[1]'))).status, 500);
  assert.deepEqual(files(resultsDir).filter((f) => f.endsWith('.json')), []);
  assert.equal((await request(port)).status, 200);
});

test('a file that goes during the cap scan does not refuse the write', async (t) => {
  const { port, resultsDir } = await start(t);
  fs.writeFileSync(path.join(resultsDir, 'gone.json'), '[1]');
  t.mock.method(fsp, 'stat', async () => {
    throw Object.assign(new Error('gone'), { code: 'ENOENT' });
  });
  assert.equal((await request(port, json('[1]'))).status, 201);
});

test('any other failure in the cap scan refuses the write', async (t) => {
  const { port, resultsDir } = await start(t);
  fs.writeFileSync(path.join(resultsDir, 'locked.json'), '[1]');
  t.mock.method(fsp, 'stat', async () => {
    throw Object.assign(new Error('locked'), { code: 'EACCES' });
  });
  assert.equal((await request(port, json('[1]'))).status, 500);
});

test('a page that fails to read cuts only that answer', async (t) => {
  const { port } = await start(t);
  const failing = () => new Readable({ read() { this.destroy(new Error('EACCES')); } });
  t.mock.method(fs, 'createReadStream', failing, { times: 1 });
  await assert.rejects(request(port));
  assert.equal((await request(port)).status, 200);
  // The cut answer writes no request line, so the failure is logged where it is handled.
  assert.deepEqual(console.error.mock.calls[0]?.arguments.slice(0, 2), ['read failed:', '/']);
});

test('the log line carries the caller address serve passes on', async (t) => {
  const { port } = await start(t);
  await request(port, { path: '/index.html', headers: { 'x-forwarded-for': '100.101.102.103' } });
  // The line is written when the answer finishes, which can be just after the client has it.
  let line;
  for (let i = 0; i < 100 && !line; i++) {
    line = console.log.mock.calls.map((c) => JSON.parse(c.arguments[0])).find((l) => l.url === '/index.html');
    if (!line) await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(line.forwardedFor, '100.101.102.103');
});

test('run from the command line, it listens on 127.0.0.1 only and keeps its own caps', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resultsDir = path.join(root, 'exports', 'results'); // neither folder is there yet: the server makes both
  const env = { BENCH_PORT: '0', BENCH_ORIGIN: ORIGIN, BENCH_RESULTS_DIR: resultsDir };
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], { env });
  t.after(() => child.kill());
  const [line] = await once(child.stdout, 'data');
  const port = Number(String(line).match(/^bench server on 127\.0\.0\.1:(\d+) /)[1]);
  // No caps passed: the server's own write cap takes a row, and its 50 MiB folder cap stops the next.
  assert.equal((await request(port, json('[1]'))).status, 201);
  fs.writeFileSync(path.join(resultsDir, 'full.json'), '');
  fs.truncateSync(path.join(resultsDir, 'full.json'), 50 * 1024 * 1024);
  assert.equal((await request(port, json('[1]'))).status, 507);
});
