// Run: node --test bench/server.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBenchServer } from './server.mjs';

const ORIGIN = 'https://bench.example.ts.net';
const HOST = 'bench.example.ts.net';

async function start(t, { resultsDir, maxWrite = 100, maxFolder = 300 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const benchDir = path.join(root, 'pages');
  fs.mkdirSync(benchDir);
  fs.writeFileSync(path.join(benchDir, 'index.html'), '<h1>bench</h1>');
  fs.writeFileSync(path.join(root, 'secret.txt'), 'outside');
  if (!resultsDir) {
    resultsDir = path.join(root, 'results');
    fs.mkdirSync(resultsDir);
  }

  const server = createBenchServer({ benchDir, resultsDir, origin: ORIGIN, maxWrite, maxFolder });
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
      res.on('end', () => resolve({ status: res.statusCode, text }));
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
  assert.deepEqual(await request(port), { status: 200, text: '<h1>bench</h1>' });
  assert.equal((await request(port, { path: '/%2e%2e%2fsecret.txt' })).status, 403);
  assert.equal((await request(port, { path: '/%00' })).status, 400);
  assert.equal((await request(port, { path: '/%E0%A4%A' })).status, 400);
  assert.equal((await request(port, { path: 'http://[' })).status, 400);
  assert.equal((await request(port, { headers: { host: '127.0.0.1:8790' } })).status, 403);
});

test("a run's rows land in the results folder as one file the server names", async (t) => {
  const { port, resultsDir } = await start(t);
  const rows = '[{"run":1,"ar":true}]';
  const res = await request(port, json(rows));
  assert.equal(res.status, 201);
  const { file } = JSON.parse(res.text);
  assert.match(file, /^\d{4}-\d\d-\d\dT[\d-]+Z-[0-9a-f]{6}\.json$/);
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
  assert.equal((await request(port, { path: '/' + file })).status, 404);
});

test('a write that fails answers 500 and the server keeps serving', async (t) => {
  const notAFolder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bench-')), 'file');
  fs.writeFileSync(notAFolder, '');
  t.after(() => fs.rmSync(path.dirname(notAFolder), { recursive: true, force: true }));
  const { port } = await start(t, { resultsDir: notAFolder });
  assert.equal((await request(port, json('[1]'))).status, 500);
  assert.equal((await request(port)).status, 200);
});
