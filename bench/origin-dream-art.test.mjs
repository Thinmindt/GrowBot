// Run: node --test bench/origin-dream-art.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { PAGE_CONTRACT, DEFAULT_PAINTER_MODEL, ASPECTS, AS_ASKED, MAX_PANELS, MAX_SCENE, GAP_MS, FUSE_PER_HOUR, PAINT_MS, PAINTERS, PROMPT_FILE, PROMPT_VERSION, loadPrompt, painterFromEnv, painterFor, pickable, pickPainter, nearShape, createArtGuard, readPicture } from './origin-dream-art.mjs';
import { use } from './origin-use.mjs';
import { createOriginServer } from './origin-server.mjs';
import { PRIVACY } from './origin-brain.mjs';
import { captureImage, DREAM, ASPECT } from './openrouter-image-capture.mjs';

const PAGE = fs.readFileSync(fileURLToPath(new URL('../app/v3/dream-stage.js', import.meta.url)), 'utf8');
const CAPTURE = fileURLToPath(new URL('./fixtures/openrouter/image-capture.json', import.meta.url));
const ORIGIN = 'https://box.example.ts.net:8443';
const HOST = 'box.example.ts.net:8443';

// Cuts DreamHooks._paint out of the page and reads, by text, the headers it sends, the request
// fields it sets and the answer fields it reads. A use of the request or the answer in any other
// form fails here, so the stand-in is looked at again.
function paintContract(page) {
  const body = page.match(/\n {2}async _paint\([^)]*\) \{\n([\s\S]*?)\n {2}\}\n/)[1];
  const count = (re) => [...body.matchAll(re)].length;

  assert.equal(count(/\bheaders\b/g), 1);
  const lanes = body.match(/headers: house \? \{([^}]*)\} : \{([^}]*)\},/).slice(1);
  const headers = lanes.flatMap((lane) => lane.split(',').map((entry) => entry.trim().match(/^'([a-z-]+)': (?:'[^']*'|\w+)$/)[1]));

  const declared = body.match(/const ask = \{([^}]*)\};/)[1].split(',').map((entry) => entry.trim().match(/^(\w+): /)[1]);
  const set = [...body.matchAll(/\bask\.(\w+) = /g)].map((m) => m[1]);
  const [, narration, scene] = body.match(/ask\.script = \{ panels: L\.map\(\((\w+)\) => \(\{ \1 \}\)\), (\w+) \};/);
  assert.equal(count(/\bask\b/g), 1 + set.length + count(/JSON\.stringify\(ask\)/g), 'the request is built in another form');
  const request = [...declared, ...set.filter((k) => k !== 'script'), `script.panels.${narration}`, `script.${scene}`];

  const reads = [...body.matchAll(/\bj\.(\w+(?:\.\w+)*)/g)].map((m) => m[1]);
  const bare = count(/let j = null;|\bj = await res\.json\(\);|\bj = null;|!j\b|\bj && /g);
  assert.equal(count(/\bj\b/g), reads.length + bare, 'the answer is read in another form');
  const answer = reads.filter((r) => !reads.some((other) => other.startsWith(r + '.')));

  return { headers: new Set(headers), request: new Set(request), answer: new Set(answer) };
}

test("the stand-in takes exactly what the page's _paint sends and reads", () => {
  const page = paintContract(PAGE);
  assert.deepEqual(page, { headers: new Set(PAGE_CONTRACT.headers), request: new Set(PAGE_CONTRACT.request), answer: new Set(PAGE_CONTRACT.answer) });
});

test('the route takes the shapes and the most sentences and scene words the page sends', () => {
  // Every entry in the page's form, ['w:h', ratio], or the test fails rather than skip it.
  const shapes = PAGE.match(/\nexport const DREAM_ART_ASPECTS = \[(.*)\];\n/)[1];
  const entries = shapes.split(/(?<=\]), (?=\[)/);
  assert.deepEqual(entries.map((entry) => entry.match(/^\['(\d+:\d+)', [\d /]+\]$/)?.[1]), ASPECTS);
  assert.equal(Number(PAGE.match(/const L = Array\.isArray\(lines\) \? .*\.slice\(0, (\d+)\) : \[\];/)[1]), MAX_PANELS);
  assert.equal(Number(PAGE.match(/const scene = Array\.isArray\(o\.scene\) \? .*\.slice\(0, (\d+)\) : \[\];/)[1]), MAX_SCENE);
});

// What the route reads of the Images API's answer, pinned on the recorded day-1 call
// (bench/openrouter-image-capture.mjs): a 200 inside the route's time limit, with the picture where
// readPicture finds it.
function assertRouteReads({ date, status, ms, answer }) {
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(status, 200);
  assert.ok(ms < PAINT_MS, `${ms} ms`);
  readPicture(answer);
}

test('the recorded Images API answer still carries the picture where the route reads it', { skip: !fs.existsSync(CAPTURE) && 'no capture yet: see "Dream pictures" in bench/README.md' }, () => {
  assertRouteReads(JSON.parse(fs.readFileSync(CAPTURE, 'utf8')));
});

// A stand-in for OpenRouter's Images API.
async function fakeOpenRouter(t, answer) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    seen.push({ path: req.url, headers: req.headers, body: JSON.parse(text) });
    answer(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { base: `http://127.0.0.1:${server.address().port}/api/v1`, seen };
}
const B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk';
const PICTURE = { created: 1, data: [{ b64_json: B64, media_type: 'image/png' }], usage: { cost: 0.067 } };
const paints = (body = PICTURE) => (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json', 'x-provider-name': 'Google Vertex', 'x-generation-id': 'gen-1' });
  res.end(JSON.stringify(body));
};
const fails = (status) => (req, res) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end('{"error":{"code":' + status + ',"message":"I rolled down a hill"}}');
};

test('the capture asks as the route asks and records what the pin reads, with the bytes cut', async (t) => {
  const or = await fakeOpenRouter(t, paints({ ...PICTURE, data: [{ b64_json: B64.repeat(3), media_type: 'image/png' }] }));
  const record = await captureImage(or.base, 'test-key', painterFromEnv({}));
  assertRouteReads(record);
  assert.deepEqual([record.provider, record.generation, record.answer.data[0].b64_json, record.answer.data[0].b64_length], ['Google Vertex', 'gen-1', B64.repeat(3).slice(0, 64), B64.length * 3]);
  assert.deepEqual([or.seen[0].path, or.seen[0].headers.authorization, or.seen[0].body.model], ['/api/v1/images', 'Bearer test-key', DEFAULT_PAINTER_MODEL]);
  assert.equal(or.seen[0].body.prompt, loadPrompt(PROMPT_FILE).fill(DREAM, ASPECT));
  // An answer the route could not use fails the pin: no picture, or not a 200.
  assert.throws(() => assertRouteReads({ ...record, answer: { data: [{ url: 'https://example.com/p.png' }] } }), /no picture/);
  assert.throws(() => assertRouteReads({ ...record, status: 402 }));
});

test('the capture, run with pictures off, says so and makes no call', () => {
  const run = spawnSync(process.execPath, [fileURLToPath(new URL('./openrouter-image-capture.mjs', import.meta.url))], { env: { DREAM_ART_PAINTER: 'off' }, encoding: 'utf8' });
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, 'nothing recorded: DREAM_ART_PAINTER is off; unset it, or name a model, to record one picture\n', '']);
});

test('the capture keeps an answer it cannot cut as it came: a link in place of the bytes, an error, or a page that is not JSON', async (t) => {
  const link = { created: 1, data: [{ url: 'https://cdn.example/p.png', media_type: 'image/png' }] };
  const error = { error: { code: 404, message: 'No endpoints found' } };
  for (const [status, body] of [[200, link], [404, error]]) {
    const or = await fakeOpenRouter(t, (req, res) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    const record = await captureImage(or.base, 'test-key', painterFromEnv({}));
    assert.deepEqual([record.status, record.answer], [status, body]);
  }
  const or = await fakeOpenRouter(t, (req, res) => {
    res.writeHead(502, { 'content-type': 'text/html', 'x-provider-name': 'Google Vertex' });
    res.end('<html>bad gateway</html>');
  });
  const record = await captureImage(or.base, 'test-key', painterFromEnv({}));
  assert.deepEqual([record.status, record.provider, record.text, record.answer], [502, 'Google Vertex', '<html>bad gateway</html>', undefined]);
});

const ASK = { part: 'image', panorama: true, aspectRatio: '21:9', script: { panels: [{ narration: 'I floated over a sea of milk.' }, { narration: 'A lamp waited on the shore.' }], scene: ['sea', 'lamp'] } };
const always = () => ({ painter: painterFromEnv({}) });

async function origin(t, base, more = {}) {
  const server = createOriginServer({ originUrl: ORIGIN, appDir: '.', thirdPartyDir: '.', store: {}, brainMap: {}, brainBase: base, brainKey: 'test-key', choosePainter: always, ...more });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  return server.address().port;
}

function call(port, { method = 'POST', path = '/api/dream-art', body = ASK, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, agent: false, method, path, headers: { host: HOST, origin: ORIGIN, 'content-type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? JSON.stringify(body) : undefined);
  });
}
const logged = () => console.log.mock.calls.map((c) => JSON.parse(c.arguments[0]));
const until = async (check) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  return check();
};

test('a dream is painted on the Images API with no training or retention, and answered as the page reads it', async (t) => {
  const or = await fakeOpenRouter(t, paints());
  const port = await origin(t, or.base);
  const res = await call(port, { headers: { 'x-pb-device': 'tok' } });
  assert.deepEqual(res, { status: 200, json: { dataUrl: 'data:image/png;base64,' + B64, model: DEFAULT_PAINTER_MODEL, usage: { cost: 0.067 } } });
  const [sent] = or.seen;
  assert.deepEqual([sent.path, sent.headers.authorization, sent.headers['x-pb-device']], ['/api/v1/images', 'Bearer test-key', undefined]);
  const { prompt, ...rest } = sent.body;
  assert.deepEqual(rest, { model: DEFAULT_PAINTER_MODEL, aspect_ratio: '21:9', n: 1, response_format: 'b64_json', provider: PRIVACY }); // the brain's own block
  for (const words of ['I floated over a sea of milk.', 'A lamp waited on the shore.']) assert.ok(prompt.includes(words), words);
  // The log line has the picture's numbers and none of the dream's words.
  assert.ok(await until(() => logged().length));
  const [line] = logged();
  assert.deepEqual([line.art, line.aspect, line.panels, line.prompt, line.up, line.cost], [DEFAULT_PAINTER_MODEL, '21:9', 2, PROMPT_VERSION, 200, 0.067]);
  assert.ok(!/milk|lamp|shore/.test(JSON.stringify(line)));
});

const dreamOf = (count, scene = []) => ({ panels: Array.from({ length: count }, (_, i) => ({ narration: `Dream part ${i + 1}.` })), scene });
function promptFile(t, text) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dream-prompt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'words.txt');
  if (text !== undefined) fs.writeFileSync(file, text);
  return file;
}

test('the shipped prompt file is used, and shows every sentence of 1 to 6, with and without scene words, with no brace left', () => {
  const prompt = loadPrompt(PROMPT_FILE);
  assert.equal(prompt.version, PROMPT_VERSION);
  for (let count = 1; count <= MAX_PANELS; count++) {
    for (const scene of [[], ['sea', 'lamp']]) {
      const dream = dreamOf(count, scene);
      const words = prompt.fill(dream, '9:16');
      for (const { narration } of dream.panels) assert.ok(words.includes(narration), `${count}: ${narration}`);
      assert.ok(!/[{}]/.test(words), words);
    }
  }
});

test('every slot is filled in one pass, and a line with an empty slot is left out', (t) => {
  const slots = [1, 2, 3, 4, 5, 6].map((n) => `${n}: {sentence_${n}}`).join('\n');
  const { fill } = loadPrompt(promptFile(t, `{count} in {shape}\n\n{sentences}\nSetting: {scene_words}\n${slots}\nThe end`));
  const panels = [{ narration: 'I met {sentence_2} and $&.' }, { narration: 'A {lamp' }];
  assert.equal(fill({ panels, scene: ['sea', '{count}'] }, '1:1'), '2 in 1:1\n\n(1) I met {sentence_2} and $&. (2) A {lamp\nSetting: sea, {count}\n1: I met {sentence_2} and $&.\n2: A {lamp\nThe end');
  assert.equal(fill({ panels, scene: [] }, '1:1'), '2 in 1:1\n\n(1) I met {sentence_2} and $&. (2) A {lamp\n1: I met {sentence_2} and $&.\n2: A {lamp\nThe end');
});

test('a prompt file that cannot be used gives version 1, and the log names the fault without its words', (t) => {
  t.mock.method(console, 'error', () => {});
  const faults = [
    [undefined, 'is missing or unreadable'],
    [' \n', 'is empty'],
    ['{sentences}'.padEnd(4001, 'moth'), 'is over 4000 characters'],
    ['{sentences} {constructor}', 'has an unknown slot'],
    ['{sentences} moth}', 'has a stray brace'],
    ['moth {sentence_1}\n{sentence_2}\n{sentence_3}\n{sentence_4}\n{sentence_5}', "can't show every sentence when a dream has 6 and no scene words"],
    ['moth {scene_words} {sentences}', "can't show every sentence when a dream has 1 and no scene words"],
  ];
  for (const [text, fault] of faults) {
    const { version, hash, fill } = loadPrompt(promptFile(t, text));
    assert.deepEqual([version, hash.length], [1, 8]);
    assert.equal(fill(ASK.script, '21:9'), 'A soft, dreamlike painting of one wide scene, read left to right, one part per sentence: (1) I floated over a sea of milk. (2) A lamp waited on the shore. Setting: sea, lamp. No words or letters.');
    assert.equal(console.error.mock.calls.at(-1).arguments[0], `dream prompt: version 1 is used, because words.txt ${fault}`);
  }
  assert.equal(loadPrompt(promptFile(t, '{sentences}'.padEnd(4000, 'moth'))).version, PROMPT_VERSION);
});

test("the route paints with the prompt the server started with, and the log line names its version and hash", async (t) => {
  const or = await fakeOpenRouter(t, paints());
  const file = promptFile(t, 'moth {shape} {sentences}\n{scene_words}');
  const port = await origin(t, or.base, { prompt: loadPrompt(file) });
  fs.writeFileSync(file, 'later words {sentences}');
  await call(port);
  assert.equal(or.seen[0].body.prompt, 'moth 21:9 (1) I floated over a sea of milk. (2) A lamp waited on the shore.\nsea, lamp');
  assert.ok(await until(() => logged().length));
  assert.deepEqual([logged()[0].prompt, logged()[0].promptHash], [PROMPT_VERSION, 'fbbeaab0']);
});

test('the route and the config get the painter from one function, asked on every call', async (t) => {
  const or = await fakeOpenRouter(t, paints());
  let pick = { model: 'a/painter-one', shapes: AS_ASKED };
  let now = 0;
  const port = await origin(t, or.base, { choosePainter: () => ({ painter: pick }), artGuard: createArtGuard(() => now) });
  assert.equal((await call(port, { method: 'GET', path: '/api/config' })).json.da, 1);
  await call(port);
  pick = { model: 'b/painter-two', shapes: AS_ASKED };
  now += GAP_MS;
  await call(port);
  assert.deepEqual(or.seen.map((s) => s.body.model), ['a/painter-one', 'b/painter-two']);
  pick = null;
  assert.equal((await call(port, { method: 'GET', path: '/api/config' })).json.da, 0);
  assert.deepEqual(await call(port), { status: 503, json: { error: 'art_off' } });
  assert.equal(or.seen.length, 2);
});

test('the environment names the painter: the default, another model, or off', () => {
  assert.deepEqual(painterFromEnv({}), { model: 'google/gemini-3.1-flash-image', shapes: AS_ASKED });
  assert.deepEqual(painterFromEnv({ DREAM_ART_PAINTER: 'x/other' }), { model: 'x/other', shapes: AS_ASKED });
  assert.equal(painterFromEnv({ DREAM_ART_PAINTER: 'off' }), null);
});

// A painter list of the shipped shape, and a place for the pick, as the box has them beside each other.
const probed = (entry) => ({ ...entry, probed: { date: '2026-12-19', quality: entry.quality, shapes: entry.shapes, trial: entry.trial, calls: [] } });
const LISTED = {
  'x/wide': probed({ shapes: { ...AS_ASKED, '21:9': '2:1' }, quality: 'low' }),
  'x/plain': probed({ shapes: AS_ASKED }),
  'x/trial': probed({ trial: true, shapes: AS_ASKED }),
  'x/untried': { shapes: AS_ASKED },
  // Edited after their probe: a dearer quality, a mapping the probe never asked, and a trial mark it never had.
  'x/dearer': { ...probed({ shapes: AS_ASKED, quality: 'low' }), quality: 'high' },
  'x/remapped': { ...probed({ shapes: AS_ASKED }), shapes: { ...AS_ASKED, '21:9': '2:1' } },
  'x/marked': { ...probed({ shapes: AS_ASKED }), trial: true },
};
function dial(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'painter-dial-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const list = path.join(dir, 'origin-painters.json');
  fs.writeFileSync(list, JSON.stringify(LISTED, null, 2) + '\n');
  return { list, pick: path.join(dir, 'origin-painter-pick') };
}

test('every painter on the shipped list maps all eight of the page\'s shapes, each to one close to it', () => {
  const list = JSON.parse(fs.readFileSync(PAINTERS, 'utf8'));
  for (const [slug, entry] of Object.entries(list)) {
    assert.deepEqual(Object.keys(entry.shapes), ASPECTS, slug);
    for (const shape of ASPECTS) {
      const [w, h] = entry.shapes[shape].split(':').map(Number);
      assert.ok(nearShape(w, h, shape), `${slug} at ${shape}: ${entry.shapes[shape]}`);
    }
  }
  assert.ok(!nearShape(4, 3, '3:2')); // the slack keeps the closest two shapes apart
});

test('the pick and its source: with no pick file the environment\'s painter if it is on the list, and with one only a probed painter on the list', (t) => {
  const { list, pick } = dial(t);
  const painters = JSON.parse(fs.readFileSync(list, 'utf8'));
  const now = (env = { DREAM_ART_PAINTER: 'x/untried' }) => painterFor(env, painters, pick);
  // No pick file: the environment's painter is the default when it is on the list, probed or not, and none when it is not.
  assert.deepEqual(now(), { source: 'default', slug: 'x/untried', painter: { model: 'x/untried', shapes: AS_ASKED } });
  assert.deepEqual(now({ DREAM_ART_PAINTER: 'x/env' }), { source: 'none', cause: 'not_listed', slug: 'x/env' });
  assert.equal(use('x/wide', { list, pick }), `dream pictures are painted with x/wide from the next call (pick written to ${pick})`);
  assert.deepEqual(now(), { source: 'picked', slug: 'x/wide', painter: { model: 'x/wide', shapes: LISTED['x/wide'].shapes, quality: 'low' } });
  use('x/trial', { list, pick });
  assert.deepEqual(now().painter, { model: 'x/trial', shapes: AS_ASKED, quality: undefined, trial: true });
  // DREAM_ART_PAINTER=off still turns pictures off, whatever the pick.
  assert.deepEqual(now({ DREAM_ART_PAINTER: 'off' }), { source: 'none', cause: 'env_off' });
  assert.equal(use('off', { list, pick }), `dream pictures are off from the next call (pick written to ${pick})`);
  assert.deepEqual(now(), { source: 'none', cause: 'pick_off' });
  // A pick written before its painter left the list, or by hand, or edited since its probe, is no painter.
  for (const written of ['x/untried', 'x/gone', 'x/dearer', 'x/remapped', 'x/marked']) {
    fs.writeFileSync(pick, written + '\n');
    assert.deepEqual(now(), { source: 'none', cause: 'not_probed', slug: written }, written);
  }
});

test('use refuses a painter that is not on the list with a passed probe, and leaves the pick as it was', (t) => {
  const { list, pick } = dial(t);
  use('x/plain', { list, pick });
  assert.equal(use('x/untried', { list, pick }), 'not used: x/untried is not on the painter list with a passed probe');
  assert.equal(fs.readFileSync(pick, 'utf8'), 'x/plain\n');
});

test('the phone\'s choices are the probed painters in the list\'s order, each trial painter marked', () => {
  assert.deepEqual(pickable(LISTED), [{ slug: 'x/wide' }, { slug: 'x/plain' }, { slug: 'x/trial', trial: true }]);
});

test('a pick is only a painter the list holds as its own key with a passed probe', (t) => {
  const { pick } = dial(t);
  assert.equal(pickPainter(LISTED, 'x/trial', pick), true);
  for (const slug of ['', undefined]) assert.equal(pickPainter(LISTED, slug, pick), false, String(slug)); // the route's test has the rest
  assert.equal(pickPainter(Object.create(LISTED), 'x/wide', pick), false); // on the list's prototype, not the list
  assert.equal(fs.readFileSync(pick, 'utf8'), 'x/trial\n');
});

test('a pick is written to a temp file and renamed over the pick, so a read mid-write finds the old pick', (t) => {
  const { list, pick } = dial(t);
  use('x/plain', { list, pick });
  const seen = [];
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    seen.push([path.basename(file), fs.readFileSync(pick, 'utf8')]); // what a call reading the pick now would find
    return write(file, ...rest);
  });
  use('x/wide', { list, pick });
  use('off', { list, pick });
  t.mock.restoreAll();
  const temp = `origin-painter-pick.${process.pid}.tmp`;
  assert.deepEqual(seen, [[temp, 'x/plain\n'], [temp, 'x/wide\n']]);
  assert.equal(fs.readFileSync(pick, 'utf8'), 'off\n');
  assert.deepEqual(fs.readdirSync(path.dirname(pick)).sort(), ['origin-painter-pick', 'origin-painters.json']); // no temp file left
});

test('the route reads the pick on every call with no restart; the guards hold across a change of pick, and it never clears the fuse', async (t) => {
  const or = await fakeOpenRouter(t, paints());
  const { list, pick } = dial(t);
  const painters = JSON.parse(fs.readFileSync(list, 'utf8'));
  let now = 0;
  const guard = createArtGuard(() => now);
  const port = await origin(t, or.base, { choosePainter: () => painterFor({}, { ...painters, [DEFAULT_PAINTER_MODEL]: {} }, pick), artGuard: guard });
  await call(port); // no pick yet: the environment's default
  use('x/wide', { list, pick });
  now += GAP_MS - 1;
  assert.deepEqual(await call(port), { status: 429, json: { error: 'art_soon' } }); // the gap holds across the change
  now += 1;
  assert.equal((await call(port)).json.model, 'x/wide');
  const { prompt: _, ...sent } = or.seen[1].body;
  assert.deepEqual(sent, { model: 'x/wide', aspect_ratio: '2:1', quality: 'low', n: 1, response_format: 'b64_json', provider: PRIVACY }); // its own shape and quality
  use('x/trial', { list, pick });
  now += GAP_MS;
  assert.equal((await call(port)).json.model, 'x/trial');
  assert.deepEqual(or.seen[2].body.provider, { data_collection: 'deny' }); // a trial painter: no training, but no zero-retention ask
  use('off', { list, pick });
  now += GAP_MS;
  assert.deepEqual(await call(port), { status: 503, json: { error: 'art_off' } });
  guard.hold('a test');
  use('x/plain', { list, pick });
  assert.deepEqual(await call(port), { status: 503, json: { error: 'art_hold' } }); // the latch outlives the change
  assert.deepEqual(or.seen.map((s) => s.body.model), [DEFAULT_PAINTER_MODEL, 'x/wide', 'x/trial']);
});

test('a person\'s own key, or a request not in the page\'s shape, is answered without a call, and the next dream is painted at the fewest and the most the page sends', async (t) => {
  const or = await fakeOpenRouter(t, paints());
  let now = 0;
  const port = await origin(t, or.base, { artGuard: createArtGuard(() => now) });
  assert.deepEqual(await call(port, { headers: { 'x-openrouter-key': 'sk-or-mine' }, body: { ...ASK, imageModel: 'x' } }), { status: 501, json: { error: 'no_own_key' } });
  const script = (more) => ({ ...ASK, script: { ...ASK.script, ...more } });
  const { part: _, ...noPart } = ASK;
  const { script: __, ...noScript } = ASK;
  const notAsked = [
    { ...ASK, aspectRatio: '5:4' },
    noPart,
    noScript,
    null,
    script({ panels: [] }),
    script({ panels: Array(7).fill({ narration: 'and then' }) }),
    script({ panels: [{ narration: 7 }] }),
    script({ scene: 'sea' }),
    script({ scene: ['a', 'b', 'c', 'd', 'e'] }),
  ];
  for (const body of notAsked) {
    assert.deepEqual(await call(port, { body }), { status: 400, json: { error: 'bad_request' } }, JSON.stringify(body));
  }
  assert.equal(or.seen.length, 0);
  const fewest = script({ panels: [{ narration: 'A door.' }], scene: [] });
  const most = script({ panels: Array(MAX_PANELS).fill({ narration: 'and then' }), scene: ['a', 'b', 'c', 'd'] });
  for (const body of [fewest, most]) {
    assert.equal((await call(port, { body })).status, 200, JSON.stringify(body));
    now += GAP_MS;
  }
  assert.equal(or.seen.length, 2);
});

test('a painter that fails, or answers with a link in place of the bytes or with no picture kind, is a bare tag, and the next dream still goes up', async (t) => {
  const noKind = { created: 1, data: [{ b64_json: B64 }] };
  const answers = [fails(500), paints({ created: 1, data: [{ url: 'https://cdn.example/p.png', media_type: 'image/png' }] }), paints(noKind)];
  let next = 0;
  const or = await fakeOpenRouter(t, (req, res) => answers[next++](req, res));
  let now = 0;
  const port = await origin(t, or.base, { artGuard: createArtGuard(() => now) });
  for (let i = 0; i < answers.length; i++) {
    assert.deepEqual(await call(port), { status: 502, json: { error: 'art_down' } }, `answer ${i + 1}`);
    now += GAP_MS;
  }
  assert.equal(or.seen.length, answers.length);
});

test('a picture with no cost in the answer still goes to the page', () => {
  assert.deepEqual(readPicture({ created: 1, data: [{ b64_json: B64, media_type: 'image/webp' }] }), { mime: 'image/webp', b64: B64, cost: undefined });
});

test('a picture that takes over 25 s is dropped and answered as a miss', async (t) => {
  let reached;
  const arrived = new Promise((r) => (reached = r));
  let dropped;
  const gone = new Promise((r) => (dropped = r));
  const or = await fakeOpenRouter(t, (req, res) => {
    res.on('close', dropped);
    reached();
  });
  const port = await origin(t, or.base);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const answered = call(port);
  await arrived;
  t.mock.timers.tick(PAINT_MS);
  assert.deepEqual(await answered, { status: 502, json: { error: 'art_down' } });
  await gone;
});

test('the runaway guard: one call at a time, a gap, and a fuse that holds until a restart', () => {
  let now = 0;
  const guard = createArtGuard(() => now);
  assert.equal(guard.take(), null);
  assert.deepEqual(guard.take(), { status: 429, tag: 'art_busy' });
  guard.done();
  now += GAP_MS - 1;
  assert.deepEqual(guard.take(), { status: 429, tag: 'art_soon' });
  for (let i = 1; i < FUSE_PER_HOUR; i++) {
    now += GAP_MS;
    assert.equal(guard.take(), null, `call ${i + 1}`);
    guard.done();
  }
  now += 24 * 60 * 60 * 1000;
  assert.deepEqual(guard.take(), { status: 503, tag: 'art_hold' });
  assert.equal(createArtGuard(() => now).take(), null); // a restart
});

test('a refused picture\'s log line names the guard that refused it', async (t) => {
  const or = await fakeOpenRouter(t, paints());
  const port = await origin(t, or.base, { artGuard: createArtGuard(() => 0) });
  await call(port);
  assert.deepEqual(await call(port), { status: 429, json: { error: 'art_soon' } });
  assert.ok(await until(() => logged().length === 2));
  assert.deepEqual(logged().map((line) => [line.status, line.refused]), [[200, undefined], [429, 'art_soon']]);
});

test('the calls an hour ago no longer count toward the fuse', () => {
  let now = 0;
  const guard = createArtGuard(() => now);
  for (let i = 0; i < FUSE_PER_HOUR * 2; i++) {
    assert.equal(guard.take(), null, `call ${i + 1}`);
    guard.done();
    now += 60 * 60 * 1000 / (FUSE_PER_HOUR - 1);
  }
});

test('OpenRouter saying the credits are gone holds pictures until a restart', async (t) => {
  const or = await fakeOpenRouter(t, fails(402));
  let now = 0;
  const port = await origin(t, or.base, { artGuard: createArtGuard(() => now) });
  assert.deepEqual(await call(port), { status: 502, json: { error: 'art_down' } });
  now += GAP_MS;
  assert.deepEqual(await call(port), { status: 503, json: { error: 'art_hold' } });
  assert.equal(or.seen.length, 1);
});

// The timeout keeps the route's own 25 s cap from passing this in the phone's place.
test('when the phone gives up on a picture, the call to OpenRouter is dropped', { timeout: 5000 }, async (t) => {
  let reached;
  const arrived = new Promise((r) => (reached = r));
  let dropped;
  const gone = new Promise((r) => (dropped = r));
  const or = await fakeOpenRouter(t, (req, res) => {
    res.on('close', dropped);
    reached();
  });
  const port = await origin(t, or.base);
  const req = http.request({ host: '127.0.0.1', port, agent: false, method: 'POST', path: '/api/dream-art', headers: { host: HOST, origin: ORIGIN } });
  req.on('error', () => {});
  req.end(JSON.stringify(ASK));
  await arrived;
  req.destroy();
  await gone;
  assert.ok(await until(() => logged().length));
  assert.equal(logged()[0].cut, true);
});
