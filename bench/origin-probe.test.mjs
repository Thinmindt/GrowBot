// Run: node --test bench/origin-probe.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probe, probePainter, pictureSize, main } from './origin-probe.mjs';
import { AS_ASKED } from './origin-dream-art.mjs';
import { PRIVACY } from './origin-brain.mjs';

const LIST = '{\n  "google/gemini-3.8-flash": {},\n  "x/listed": { "effort": "low" }\n}\n';
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// A stand-in for OpenRouter that answers the calls with the given statuses in turn, and a list file.
// With `hold`, no call is answered until that many have arrived.
async function rig(t, statuses, hold = 1) {
  const seen = [];
  const held = [];
  const or = http.createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    seen.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(text) });
    const status = statuses[seen.length - 1];
    held.push(() => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(status === 200 ? '{"choices":[{"message":{"content":"{\\"say\\":\\"hi\\"}"}}]}' : '{"error":{"message":"from the stand-in"}}');
    });
    if (seen.length >= hold) held.splice(0).forEach((answer) => answer());
  });
  await new Promise((r) => or.listen(0, '127.0.0.1', r));
  t.after(() => or.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const list = path.join(dir, 'origin-brain-map.json');
  fs.writeFileSync(list, LIST);
  const base = `http://127.0.0.1:${or.address().port}/api/v1`;
  const run = (slug) => probe(slug, { base, key: 'test-key', list });
  return { run, seen, base, list, read: () => fs.readFileSync(list, 'utf8') };
}

test('a model that answers with reasoning off goes on the list marked hand, with the call; the lines there stay as they were', async (t) => {
  const { run, seen, read } = await rig(t, [200]);
  assert.match(await run('x/new'), /^added x\/new/);
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].path, seen[0].auth], ['/api/v1/chat/completions', 'Bearer test-key']);
  // The page's think as the origin sends it: the page's body keys, reasoning off, the provider block.
  const sent = seen[0].body;
  assert.deepEqual(Object.keys(sent).sort(), ['max_tokens', 'messages', 'model', 'provider', 'reasoning', 'response_format']);
  assert.deepEqual([sent.model, sent.reasoning, sent.provider], ['x/new', { enabled: false }, { data_collection: 'deny', zdr: true }]);

  const after = read();
  const entry = JSON.parse(after)['x/new'];
  assert.match(entry.recorded.date, DATE);
  assert.deepEqual(entry, { hand: true, recorded: { status: 200, reasoning: { enabled: false }, date: entry.recorded.date } });
  // One line added at the end, in the list's own layout; the lines there stay as they were.
  assert.equal(after, LIST.replace(/\n}\n$/, `,\n  "x/new": ${JSON.stringify(entry)}\n}\n`));
});

test('a model that refuses reasoning off but answers at effort low goes on as one that cannot turn it off', async (t) => {
  const { run, seen, read } = await rig(t, [400, 200]);
  assert.match(await run('x/thinker'), /^added x\/thinker/);
  assert.deepEqual(seen.map((s) => s.body.reasoning), [{ enabled: false }, { effort: 'low' }]);
  const entry = JSON.parse(read())['x/thinker'];
  assert.match(entry.recorded.date, DATE);
  assert.deepEqual(entry, { hand: true, recorded: { status: 200, reasoning: { effort: 'low' }, date: entry.recorded.date }, effort: 'low', mandatory: true, efforts: ['low'] });
});

test('a model that fails both ways, or answers anything else, adds nothing and the line says why', async (t) => {
  for (const [statuses, calls, said] of [
    [[400, 400], 2, /^not added: OpenRouter answered 400 with reasoning \{"effort":"low"\}: .*from the stand-in/],
    [[404], 1, /^not added: OpenRouter answered 404 with reasoning \{"enabled":false\}: .*from the stand-in/],
  ]) {
    const { run, seen, read } = await rig(t, statuses);
    assert.match(await run('x/gone'), said);
    assert.equal(seen.length, calls);
    assert.equal(read(), LIST);
  }
});

test('two probes at once both stay on the list, and one model probed twice at once goes on once', async (t) => {
  // Which call is answered first is not fixed, so the lines and the keys are compared sorted.
  const keys = (text) => [...text.matchAll(/^ {2}"([^"]+)":/gm)].map((m) => m[1]).slice(2).sort();
  for (const [slugs, said, listed] of [
    [['x/a', 'x/b'], ['added x/a', 'added x/b'], ['x/a', 'x/b']],
    [['x/a', 'x/a'], ['added x/a', 'not added: x/a is on the list already'], ['x/a']],
  ]) {
    const { run, read } = await rig(t, [200, 200], 2); // both calls are out before either is answered
    const lines = await Promise.all(slugs.map(run));
    assert.deepEqual(lines.map((l) => l.replace(/: OpenRouter.*/s, '')).sort(), said);
    assert.deepEqual(keys(read()), listed);
  }
});

test('a free slug, or one on the list already, is refused before any call', async (t) => {
  const { run, seen, read } = await rig(t, [200, 200]); // a call made anyway is answered, and counted
  assert.match(await run('x/gratis:free'), /^refused: /);
  assert.match(await run('x/listed'), /^not added: x\/listed is on the list already/);
  assert.equal(seen.length, 0);
  assert.equal(read(), LIST);
});

// The painter probe.

const u32 = (n) => Buffer.from([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
const png = (w, h) => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), u32(w), u32(h), Buffer.alloc(5)]);
const picture = (bytes, more = {}) => ({ status: 200, body: { created: 1, data: [{ b64_json: bytes.toString('base64'), media_type: 'image/png' }], usage: { cost: 0.0336 }, ...more } });
const WIDE = picture(png(1584, 672));
const TALL = picture(png(768, 1376));
const byShape = (body) => (body.aspect_ratio === '9:16' ? TALL : WIDE);
const PAINTERS = {
  'x/listed': { shapes: { ...AS_ASKED, '21:9': '2:1' }, quality: 'low' },
  'x/other': { shapes: AS_ASKED },
  'x/trial': { trial: true, shapes: AS_ASKED },
};
// OpenRouter's zero-retention list: the listed painter and the hand one on Google, and not x/nozdr.
const ZDR = [
  { model_id: 'x/listed', provider_name: 'Google' },
  { model_id: 'x/hand', provider_name: 'Google' },
  { model_id: 'x/b', provider_name: 'Google' },
  { model_id: 'x/other', provider_name: 'Somebody Else' },
];

// A stand-in for OpenRouter's Images API, its activity records and its zero-retention list. `images`
// answers each picture call; `served` names the provider each record shows; the first `late` record
// reads are 404, as a record not written yet; with `hang`, picture calls are never answered, and
// with `recordHang` record reads; `zdr` is 'down' for a 500 from the zero-retention list, 'hang' for
// none, and `zdrDelay` holds its answer that long, as a loaded machine might. `limit` is the probe's
// time limit.
async function painterRig(t, { images = byShape, served = () => 'Google', late = 0, hang = false, recordHang = false, zdr, zdrDelay = 0, limit } = {}) {
  const seen = [];
  let reads = 0;
  const or = http.createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    seen.push({ method: req.method, path: req.url, auth: req.headers.authorization, body: text ? JSON.parse(text) : undefined });
    const json = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/api/v1/endpoints/zdr') {
      if (zdr === 'hang') return;
      await new Promise((r) => setTimeout(r, zdrDelay));
      return zdr === 'down' ? json(500, { error: { message: 'down' } }) : json(200, { data: ZDR });
    }
    if (req.url.startsWith('/api/v1/generation?')) {
      if (recordHang) return;
      const id = new URL(req.url, 'http://or').searchParams.get('id');
      return reads++ < late ? json(404, { error: { message: 'not found' } }) : json(200, { data: { id, provider_name: served(id) } });
    }
    if (hang) return;
    const n = seen.filter((s) => s.path === '/api/v1/images').length;
    const { status, body } = images(seen.at(-1).body, n);
    json(status, body, { 'x-generation-id': `gen-${n}` });
  });
  await new Promise((r) => or.listen(0, '127.0.0.1', r));
  t.after(() => {
    or.closeAllConnections();
    or.close();
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'painter-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const list = path.join(dir, 'origin-painters.json');
  const text = JSON.stringify(PAINTERS, null, 2) + '\n';
  fs.writeFileSync(list, text);
  const waits = [];
  const base = `http://127.0.0.1:${or.address().port}/api/v1`;
  const run = (slug, more) => probePainter(slug, { base, key: 'test-key', list, limit, wait: async (ms) => waits.push(ms), ...more });
  const pictures = () => seen.filter((s) => s.path === '/api/v1/images');
  return { run, seen, pictures, waits, text, base, list, read: () => fs.readFileSync(list, 'utf8') };
}

test('the command line probes a painter for the painter list with --painter, and a brain model for the brain list without', async (t) => {
  const brain = await rig(t, [200]);
  const painter = await painterRig(t);
  const lists = { brain: brain.list, painters: painter.list };
  assert.match(await main(['--painter', 'x/listed'], { base: painter.base, key: 'test-key' }, lists), /^added x\/listed: /);
  assert.ok(JSON.parse(painter.read())['x/listed'].probed);
  assert.match(await main(['x/new'], { base: brain.base, key: 'test-key' }, lists), /^added x\/new/);
  assert.ok(Object.hasOwn(JSON.parse(brain.read()), 'x/new'));
});

test('a painter that passes both calls gets its probe on its own entry: shape, time, bytes, size, cost, date, quality, and who served each', async (t) => {
  const { run, seen, pictures, read } = await painterRig(t);
  assert.match(await run('x/listed'), /^added x\/listed: 21:9 1584x672 in \d+\.\d s from Google, 9:16 768x1376 in \d+\.\d s from Google$/);
  // Asked as the route asks, at the page's widest and tallest shapes, in the entry's own shape and quality.
  const [wide, tall] = pictures();
  for (const s of [wide, tall]) assert.deepEqual([s.method, s.auth], ['POST', 'Bearer test-key']);
  const { prompt, ...rest } = wide.body;
  assert.deepEqual(rest, { model: 'x/listed', aspect_ratio: '2:1', quality: 'low', n: 1, response_format: 'b64_json', provider: PRIVACY });
  assert.deepEqual([tall.body.aspect_ratio, tall.body.prompt], ['9:16', prompt]);
  // Each call's activity record, read with the key.
  const records = seen.filter((s) => s.path.startsWith('/api/v1/generation'));
  assert.deepEqual(records.map((s) => [s.path, s.auth]), [['/api/v1/generation?id=gen-1', 'Bearer test-key'], ['/api/v1/generation?id=gen-2', 'Bearer test-key']]);

  const after = JSON.parse(read());
  const { probed } = after['x/listed'];
  assert.match(probed.date, DATE);
  const ms = probed.calls.map((c) => c.ms);
  assert.ok(ms.every((m) => Number.isInteger(m) && m >= 0), ms);
  const bytes = (w, h) => png(w, h).length;
  assert.deepEqual(probed, {
    date: probed.date,
    quality: 'low',
    shapes: PAINTERS['x/listed'].shapes,
    calls: [
      { shape: '21:9', ms: ms[0], bytes: bytes(1584, 672), type: 'png', width: 1584, height: 672, cost: 0.0336, generation: 'gen-1', provider: 'Google' },
      { shape: '9:16', ms: ms[1], bytes: bytes(768, 1376), type: 'png', width: 768, height: 1376, cost: 0.0336, generation: 'gen-2', provider: 'Google' },
    ],
  });
  // The rest of the list stays as it was, in the list's own layout.
  assert.equal(read(), JSON.stringify({ ...PAINTERS, 'x/listed': { ...PAINTERS['x/listed'], probed } }, null, 2) + '\n');
});

test('a painter typed in that is not on the list is tried at the page\'s shapes as they are and goes on marked hand; no cost in the answer, none recorded', async (t) => {
  const noCost = (body) => ({ ...byShape(body), body: { ...byShape(body).body, usage: undefined } });
  const { run, pictures, read } = await painterRig(t, { images: noCost });
  assert.match(await run('x/hand'), /^added x\/hand: /);
  assert.deepEqual(pictures().map((s) => [s.body.aspect_ratio, 'quality' in s.body]), [['21:9', false], ['9:16', false]]);
  const entry = JSON.parse(read())['x/hand'];
  assert.deepEqual(Object.keys(entry), ['hand', 'shapes', 'probed']);
  assert.deepEqual([entry.hand, entry.shapes, 'quality' in entry.probed], [true, AS_ASKED, false]);
  assert.deepEqual(entry.probed.calls.map((c) => 'cost' in c), [false, false]);
});

// The timeout makes a probe that never gives up fail here rather than hang the run.
test('a refusal, a link, an answer that is not a picture or not the shape asked, or no answer in time adds nothing and says why, and stops the probe there', { timeout: 10000 }, async (t) => {
  const wide = (b) => (b.aspect_ratio === '9:16' ? picture(png(1000, 600)) : WIDE);
  const jpeg = Buffer.from('ffd8ffe000104a46494600010100000100010000ffc0001108', 'hex');
  for (const [images, calls, said] of [
    [() => ({ status: 400, body: { error: { message: 'from the stand-in' } } }), 1, /^not added: OpenRouter answered 400 at 21:9: .*from the stand-in/],
    [() => ({ status: 404, body: { error: { message: 'No endpoints found' } } }), 1, /^not added: OpenRouter answered 404 at 21:9: .*No endpoints found/],
    [() => ({ status: 200, body: { created: 1, data: [{ url: 'https://cdn.example/p.png', media_type: 'image/png' }] } }), 1, /^refused: x\/listed answered at 21:9 without the picture's bytes/],
    [() => picture(Buffer.from('<html>not a picture</html>')), 1, /^not added: the answer at 21:9 is not a PNG, JPEG or WebP picture$/],
    [() => picture(jpeg), 1, /^not added: the answer at 21:9 is not a PNG, JPEG or WebP picture$/], // a JPEG cut before its size
    [() => picture(png(1024, 1024)), 1, /^not added: asked for 21:9, the picture is 1024x1024$/],
    [wide, 2, /^not added: asked for 9:16, the picture is 1000x600$/],
  ]) {
    const { run, pictures, read, text } = await painterRig(t, { images });
    assert.match(await run('x/listed'), said);
    assert.equal(pictures().length, calls);
    assert.equal(read(), text);
  }
  // The limit leaves the list read room under load; only the picture call runs it out.
  const { run, read, text } = await painterRig(t, { hang: true, zdrDelay: 100 });
  assert.equal(await run('x/listed', { limit: 500 }), 'not added: x/listed gave no answer at 21:9 within 0.5 s');
  assert.equal(read(), text);
});

test('a call whose activity record does not show a zero-retention provider of that painter refuses it; a record that is late is asked again', { timeout: 10000 }, async (t) => {
  for (const [slug, more, said] of [
    ['x/listed', { served: () => 'Google AI Studio' }, /^refused: OpenRouter's record of the call at 21:9 \(gen-1\) shows Google AI Studio, not a zero-retention provider of x\/listed$/],
    ['x/listed', { served: (id) => (id === 'gen-2' ? 'Somebody Else' : 'Google') }, /^refused: .* at 9:16 \(gen-2\) shows Somebody Else/],
    ['x/other', {}, /^refused: .* shows Google, not a zero-retention provider of x\/other$/], // on the list, with another provider
    ['x/listed', { late: 5 }, /^refused: .* shows no record \(OpenRouter answered 404\), not/],
    // The limit leaves the list read and the picture room under load; only the record reads run it out.
    ['x/listed', { recordHang: true, zdrDelay: 250, limit: 1000 }, /^refused: .* shows no record \(no answer\), not/],
  ]) {
    const { run, read, text } = await painterRig(t, more);
    assert.match(await run(slug), said);
    assert.equal(read(), text);
  }
  const { run, waits, seen } = await painterRig(t, { late: 4 });
  assert.match(await run('x/listed'), /^added x\/listed/);
  assert.deepEqual(waits, [10000, 10000, 10000, 10000]);
  assert.equal(seen.filter((s) => s.path.startsWith('/api/v1/generation')).length, 6);
});

test('a painter marked trial is added whoever painted it, asked with no training but no zero-retention ask, and its record keeps the mark', async (t) => {
  const { run, pictures, read } = await painterRig(t, { served: () => 'Seed' }); // Seed is on no zero-retention list
  assert.match(await run('x/trial'), /^added x\/trial \(trial: no zero retention\): 21:9 1584x672 in \d+\.\d s from Seed, 9:16 768x1376 in \d+\.\d s from Seed$/);
  for (const p of pictures()) assert.deepEqual(p.body.provider, { data_collection: 'deny' });
  const { probed } = JSON.parse(read())['x/trial'];
  assert.deepEqual([probed.trial, probed.calls.map((c) => c.provider)], [true, ['Seed', 'Seed']]);
});

test('a zero-retention list that cannot be read adds nothing, and no picture is bought', { timeout: 10000 }, async (t) => {
  for (const zdr of ['down', 'hang']) {
    const { run, pictures, read, text } = await painterRig(t, { zdr, limit: 200 });
    assert.equal(await run('x/listed'), "not added: OpenRouter's zero-retention list could not be read", zdr);
    assert.deepEqual([pictures().length, read()], [0, text]);
  }
});

test('two painters probed at once both keep their probe on the list', async (t) => {
  const { run, read } = await painterRig(t);
  const lines = await Promise.all(['x/listed', 'x/b'].map((slug) => run(slug)));
  assert.deepEqual(lines.map((l) => l.split(':')[0]), ['added x/listed', 'added x/b']);
  const after = JSON.parse(read());
  assert.deepEqual([Object.keys(after), Boolean(after['x/listed'].probed), Boolean(after['x/b'].probed)], [[...Object.keys(PAINTERS), 'x/b'], true, true]);
});

test('the size is read from the header of a PNG, a JPEG and each kind of WebP; anything else has none', () => {
  const riff = (chunk, body) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP' + chunk), Buffer.alloc(4), body]);
  const le = (n, bytes) => {
    const b = Buffer.alloc(bytes);
    b.writeUIntLE(n, 0, bytes);
    return b;
  };
  const jpeg = Buffer.from('ffd8' + 'ffe000104a46494600010100000100010000' + 'ffc00011080150' + '0300' + '03012200021101031101', 'hex');
  for (const [bytes, size] of [
    [png(1584, 672), { type: 'png', width: 1584, height: 672 }],
    [jpeg, { type: 'jpeg', width: 768, height: 336 }], // the frame header comes after an APP0 segment
    [Buffer.concat([jpeg.subarray(0, 2), Buffer.from('ffc4000400ff', 'hex'), jpeg.subarray(2)]), { type: 'jpeg', width: 768, height: 336 }], // a Huffman table (C4) is not the frame
    [riff('VP8 ', Buffer.concat([Buffer.from('0000009d012a', 'hex'), le(1584, 2), le(672, 2)])), { type: 'webp', width: 1584, height: 672 }],
    [riff('VP8L', Buffer.concat([Buffer.from([0x2f]), le((1584 - 1) | ((672 - 1) << 14), 4)])), { type: 'webp', width: 1584, height: 672 }],
    [riff('VP8X', Buffer.concat([Buffer.alloc(4), le(1584 - 1, 3), le(672 - 1, 3)])), { type: 'webp', width: 1584, height: 672 }],
  ]) {
    assert.deepEqual(pictureSize(bytes), size, size.type);
  }
  const wave = Buffer.from(riff('VP8X', Buffer.alloc(10)).toString('latin1').replace('WEBP', 'WAVE'), 'latin1');
  for (const other of [Buffer.from('GIF89a' + 'x'.repeat(30)), riff('ALPH', Buffer.alloc(10)), wave]) assert.equal(pictureSize(other), null);
});
