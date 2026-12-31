// Run: node --test bench/origin-server.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createOriginServer, originRefusal, guard, configAnswer, CONFIG_SLUG, CAPS } from './origin-server.mjs';
import { createStore } from './origin-store.mjs';
import { createWalks } from './origin-walks.mjs';
import { painterFor, pickable, PAINTERS } from './origin-dream-art.mjs';
import { BrainDial } from '../app/brain-dial.js';

const ORIGIN = 'https://box.example.ts.net:8443';
const HOST = 'box.example.ts.net:8443';
const SERVER = fileURLToPath(new URL('./origin-server.mjs', import.meta.url));
const SHIPPED = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./origin-brain-map.json', import.meta.url)), 'utf8'));
const SHIPPED_PAINTERS = JSON.parse(fs.readFileSync(PAINTERS, 'utf8'));

test('it will not start on a name the page runs unredacted on, or without https', () => {
  for (const url of ['http://box.example.ts.net:8443', 'https://localhost:8443', 'https://127.0.0.1', 'https://box.local:8443', 'https://BOX.LOCAL', 'not a url']) {
    assert.ok(originRefusal(url), url);
  }
  for (const url of [ORIGIN, 'https://100.101.102.103:8443', 'https://box.example.ts.net']) assert.equal(originRefusal(url), null, url);
});

test('the names it refuses are the ones the page runs unredacted on, read from the page', () => {
  const page = fs.readFileSync(fileURLToPath(new URL('../app/v3/next.html', import.meta.url)), 'utf8');
  const clauses = page.match(/function isStaging\(\)\{[^}]*return ([^;]*);/)[1].split('||');
  const names = clauses.map((c) => c.match(/^h==="([^"]+)"$/)?.[1]).filter(Boolean);
  const endings = clauses.map((c) => c.match(/^h\.slice\(-\d+\)==="([^"]+)"$/)?.[1]).filter(Boolean);
  // A clause of any other form fails here, so the refusal is looked at again.
  assert.equal(names.length + endings.length, clauses.length, clauses.join(' || '));
  assert.deepEqual([names, endings], [['phone-body-staging.vercel.app', 'localhost', '127.0.0.1'], ['.local']]);
  // The vercel name is a deploy this computer cannot hold.
  for (const name of names.slice(1)) assert.ok(originRefusal(`https://${name}:8443`), name);
  for (const ending of endings) assert.ok(originRefusal(`https://box${ending}:8443`), ending);
});

test('run from the command line, it refuses a localhost origin or no OPENROUTER_API_KEY, and otherwise listens on 127.0.0.1', { timeout: 10000 }, async (t) => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-cli-'));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  const pick = path.join(store, 'origin-painter-pick'); // never the checkout's own
  const base = { ORIGIN_PORT: '0', ORIGIN_STORE_DIR: path.join(store, 's'), ORIGIN_PAINTER_PICK: pick };
  const env = { ...base, OPENROUTER_API_KEY: 'k' };
  const refused = spawn(process.execPath, [SERVER], { env: { ...env, ORIGIN_URL: 'https://localhost:8443' } });
  const [code] = await once(refused, 'exit');
  assert.equal(code, 1);
  assert.equal(fs.existsSync(env.ORIGIN_STORE_DIR), false); // refused before the store is made

  // The Mammouth settings an old run line still sets are not read.
  const noKey = spawn(process.execPath, [SERVER], { env: { ...base, ORIGIN_URL: ORIGIN, MAMMOUTH_KEY: 'k' } });
  t.after(() => noKey.kill());
  let said = '';
  noKey.stderr.on('data', (c) => (said += c));
  const [noKeyCode] = await once(noKey, 'close'); // 'close', not 'exit': stderr may still be unread at exit
  assert.deepEqual([noKeyCode, said], [1, 'not starting: OPENROUTER_API_KEY is not set\n']);

  // Its first lines: where it listens, and the painter.
  const start = async (more) => {
    const proc = spawn(process.execPath, [SERVER], { env: { ...env, ORIGIN_URL: ORIGIN, ...more } });
    t.after(() => proc.kill());
    let out = '';
    proc.stdout.on('data', (c) => (out += c)); // kept reading: the server logs each request there
    while (!/dream pictures: .*\n/.test(out)) await once(proc.stdout, 'data');
    return [Number(out.match(/^creature origin on 127\.0\.0\.1:(\d+) for https:\/\/box\.example\.ts\.net:8443/)[1]), out.match(/dream pictures: (.*)\n/)[1]];
  };
  const config = async (p) => {
    const { da, painter: { choices: _, ...painter }, walklog } = JSON.parse((await request(p, { path: '/api/config' })).text);
    return [da, painter, walklog];
  };
  // With no DREAM_ART_PAINTER, the environment's default painter, on the shipped list, is on; DREAM_ART_PAINTER=off turns it off.
  const [port, painter] = await start({});
  assert.equal(painter, 'google/gemini-3.1-flash-image');
  assert.deepEqual(await config(port), [1, { source: 'default', slug: 'google/gemini-3.1-flash-image' }, 0]);
  // A pick of off reaches the running origin with no restart.
  fs.writeFileSync(pick, 'off\n');
  assert.deepEqual(await config(port), [0, { source: 'none', cause: 'pick_off' }, 0]);
  fs.rmSync(pick); // so the next off comes from DREAM_ART_PAINTER alone
  const [offPort, offPainter] = await start({ DREAM_ART_PAINTER: 'off', ORIGIN_WALK_DIR: store }); // a folder for walks turns their recording on
  assert.equal(offPainter, 'off (env_off)');
  assert.deepEqual(await config(offPort), [0, { source: 'none', cause: 'env_off' }, 1]);
  // A DREAM_ART_PAINTER not on the list: off, and the first lines say why.
  const [, offListPainter] = await start({ DREAM_ART_PAINTER: 'x/not-on-list' });
  assert.equal(offListPainter, 'off (not_listed: x/not-on-list)');
  // A pick from the phone is a file on disk: a second origin started on the same pick reads it.
  const [{ slug }] = pickable(SHIPPED_PAINTERS);
  assert.equal((await request(port, write('POST', '/api/painter', JSON.stringify({ slug })))).status, 200);
  const [againPort, againPainter] = await start({});
  assert.equal(againPainter, slug);
  assert.deepEqual(await config(againPort), [1, { source: 'picked', slug }, 0]);
});

test('the guard: the right Host, and the origin\'s own Origin on every write and on any read that names one', () => {
  const opts = { host: HOST, origin: ORIGIN };
  const g = (method, host, origin) => guard({ method, host, origin }, opts)?.status ?? 'ok';
  assert.equal(g('GET', HOST, undefined), 'ok');
  assert.equal(g('GET', HOST, ORIGIN), 'ok');
  assert.equal(g('POST', HOST, ORIGIN), 'ok');
  assert.equal(g('GET', 'box.example.ts.net', undefined), 403); // the port is part of the host
  assert.equal(g('GET', '127.0.0.1:8791', undefined), 403);
  assert.equal(g('GET', HOST, 'https://evil.example'), 403);
  for (const m of ['POST', 'DELETE', 'OPTIONS', 'PUT']) {
    assert.equal(g(m, HOST, undefined), 403, m);
    assert.equal(g(m, HOST, 'null'), 403, m);
  }
});

test('the config answer has exactly the eleven keys, with a nonzero updatedAt and the painter named without its shapes, with the choices', () => {
  const choice = { source: 'picked', slug: 'x/p', painter: { model: 'x/p', shapes: {} } };
  const choices = [{ slug: 'x/p' }, { slug: 'x/t', trial: true }];
  assert.deepEqual(configAnswer(1765500000000, choice, choices), { ok: true, fast: CONFIG_SLUG, active: CONFIG_SLUG, dream: CONFIG_SLUG, fallback: CONFIG_SLUG, fe: 2, da: 1, painter: { source: 'picked', slug: 'x/p', choices }, walklog: 0, vmcompare: 'same', updatedAt: 1765500000000 });
});

test('the page turns its fast ear on, with its longer cut, from the config answer', () => {
  const page = fs.readFileSync(fileURLToPath(new URL('../app/v3/next.html', import.meta.url)), 'utf8');
  const [, block] = page.match(/^\/\*FAST-EAR\{\*\/([\s\S]*?)^\/\*\}FAST-EAR\*\//m);
  const [, seam] = page.match(/orCfg=j;\/\*FAST-EAR\{\*\/([\s\S]*?)\/\*\}FAST-EAR\*\//); // where the page hands its config over
  const read = new Function('j', 'location', 'localStorage', 'setInterval', `${block}; ${seam}; return [FAST_EAR, FE_B];`);
  assert.deepEqual(read(configAnswer(1, { source: 'none' }, []), { search: '' }, {}, () => {}), [true, 1]);
});

// The settings screen's dream painter row and picker: the fork's own change to the upstream author's page, cut out of the
// page with the page's own icons, escaping and row maker and run here, with its line in the panel's click handler, so a
// later copy of the page that drops either, or renames what they use, fails the bench tests.
test('the settings screen has a dream painter row under the brain dial that opens into a picker, and none when the origin sends no painter', async (t) => {
  const page = fs.readFileSync(fileURLToPath(new URL('../app/v3/next.html', import.meta.url)), 'utf8');
  const [, block] = page.match(/\/\*DREAM-PAINTER\{\*\/([\s\S]*?)\/\*\}DREAM-PAINTER\*\//);
  const [icons] = page.match(/var IC=\{[\s\S]*?<\/svg>';\}/); // IC and px
  const [esc] = page.match(/function esc\(x\)\{[^\n]*\}/);
  const [wRow] = page.match(/function wRow\(id,ic,tint,title,sub\)\{[\s\S]*?<\/button>'; \}/);
  const W = {};
  const win = {};
  const posts = [];
  let answer;
  const fetch = async (url, init) => (posts.push([url, init.method, JSON.parse(init.body)]), typeof answer === 'function' ? answer(init) : answer);
  const pending = new Set(); // the block's timers that have neither fired nor been cleared
  const setTimer = (f, ms) => { const id = globalThis.setTimeout(() => (pending.delete(id), f()), ms); pending.add(id); return id; };
  const clearTimer = (id) => (pending.delete(id), globalThis.clearTimeout(id));
  const { painterLine, painterRow, painterTap } = new Function('W', 'window', 'fetch', 'renderBrainP', 'setTimeout', 'clearTimeout', `${icons}\n${esc}\n${wRow}\n${block}; return { painterLine, painterRow, painterTap };`)(W, win, fetch, () => {}, setTimer, clearTimer);
  const settled = () => new Promise((r) => setImmediate(r));
  assert.ok(page.includes(`id="gbkCsDef">use default</button></div></div></div>';\n  }\n  h+=painterRow(window.orCfg&&window.orCfg.painter);`)); // right under the brain dial
  const click = page.match(/g\("gbkBBody"\)\.addEventListener\("click",function\(e\)\{\n([\s\S]*?)\n \}\);\n/)[1]; // the panel's click handler
  assert.ok(click.includes(`\n if((x=c("[data-paint]"))){ painterTap(x.getAttribute("data-paint"),x.hasAttribute("data-go")); return; }`));

  const choices = [{ slug: 'x/p' }, { slug: 'x/t', trial: true }];
  assert.equal(painterLine({ source: 'picked', slug: 'x/p', choices }), 'x/p, picked');
  assert.equal(painterLine({ source: 'picked', slug: 'x/t', choices }), 'x/t (trial), picked');
  assert.equal(painterLine({ source: 'default', slug: 'x/d', choices }), 'x/d: the fallback, because nothing is picked');
  const causes = {
    env_off: 'no dream pictures: DREAM_ART_PAINTER is off',
    pick_off: 'no dream pictures: the pick is off',
    not_probed: 'no dream pictures: the pick, x/q, has no passing probe',
    not_listed: 'no dream pictures: x/q is not on the painter list',
  };
  for (const [cause, line] of Object.entries(causes)) assert.equal(painterLine({ source: 'none', cause, slug: 'x/q' }), line);
  // Every cause painterFor gives has its own words on the page.
  const dreamArt = fs.readFileSync(fileURLToPath(new URL('./origin-dream-art.mjs', import.meta.url)), 'utf8');
  assert.deepEqual([...dreamArt.matchAll(/cause: '(\w+)'/g)].map((m) => m[1]).sort(), Object.keys(causes).sort());
  assert.equal(painterRow(undefined), ''); // an origin that sends no painter: no row

  // Closed, the row opens the way the brain dial's does, and says the pick is one for every device.
  win.orCfg = { painter: { source: 'default', slug: 'x/<d>', choices } };
  const closed = painterRow(win.orCfg.painter);
  assert.ok(closed.includes('data-w="painter"'));
  assert.ok(closed.includes('<b>dream painter</b><small>x/&lt;d>: the fallback, because nothing is picked<br>one pick for every device, not per phone like the brain dial</small>'));
  assert.ok(!closed.includes('data-paint'));
  // Open, one choice per painter the origin offers, the trial ones marked.
  W.open = 'painter';
  const buttons = (row) => [...row.matchAll(/data-paint="([^"]*)"( data-go="1")?[^>]*>([^<]*)</g)].map((m) => [m[1], !!m[2], m[3]]);
  assert.deepEqual(buttons(painterRow(win.orCfg.painter)), [['x/p', false, 'x/p'], ['x/t', false, 'x/t \u00b7 trial']]);
  // Only the picked painter is lit: the fallback painter is not, even when it is one of the choices.
  const lit = (row) => [[...row.matchAll(/data-paint="([^"]*)" aria-pressed="true"/g)], [...row.matchAll(/data-paint="([^"]*)" aria-pressed="\w+" style="border-color:#37E0C8/g)]].map((ms) => ms.map((m) => m[1]));
  assert.deepEqual(lit(painterRow({ source: 'default', slug: 'x/p', choices })), [[], []]);
  assert.deepEqual(lit(painterRow({ source: 'picked', slug: 'x/p', choices })), [['x/p'], ['x/p']]);

  // A plain painter: one tap, and the row redraws from the route's answer.
  answer = { ok: true, json: async () => ({ source: 'picked', slug: 'x/p', choices }) };
  painterTap('x/p', false);
  await settled();
  assert.deepEqual(posts, [['/api/painter', 'POST', { slug: 'x/p' }]]);
  assert.equal(painterLine(win.orCfg.painter), 'x/p, picked');
  // A trial painter: tap one arms it and sends nothing; cancel disarms; tap two, on the red button, picks it.
  painterTap('x/t', false);
  assert.deepEqual([W.rs, W.pa, posts.length], ['paint', 'x/t', 1]);
  assert.deepEqual(buttons(painterRow(win.orCfg.painter)).slice(2), [['x/t', true, 'yes, paint with it'], ['', false, 'cancel']]);
  painterTap('', false);
  assert.deepEqual([W.rs, buttons(painterRow(win.orCfg.painter)).length], ['', 2]);
  painterTap('x/t', false);
  answer = { ok: true, json: async () => ({ source: 'picked', slug: 'x/t', choices }) };
  painterTap('x/t', true);
  await settled();
  assert.deepEqual(posts.at(-1), ['/api/painter', 'POST', { slug: 'x/t' }]);
  assert.deepEqual([W.rs, painterLine(win.orCfg.painter)], ['', 'x/t (trial), picked']);
  // A refused pick keeps the row as it was and says so.
  answer = { ok: false, status: 400, json: async () => ({ error: 'not_a_painter' }) };
  painterTap('x/p', false);
  await settled();
  assert.equal(win.orCfg.painter.slug, 'x/t');
  assert.ok(painterRow(win.orCfg.painter).includes("couldn't save that, try again"));
  // Arming a trial painter, and cancel, each clear the note.
  painterTap('x/t', false);
  assert.ok(!painterRow(win.orCfg.painter).includes("couldn't save that"));
  painterTap('', false);
  painterTap('x/p', false);
  await settled();
  assert.ok(painterRow(win.orCfg.painter).includes("couldn't save that"));
  painterTap('', false);
  assert.ok(!painterRow(win.orCfg.painter).includes("couldn't save that"));
  painterTap('x/p', false);
  await settled();
  answer = { ok: true, json: async () => ({ source: 'picked', slug: 'x/p', choices }) };
  painterTap('x/p', false);
  await settled();
  assert.ok(!painterRow(win.orCfg.painter).includes("couldn't save that")); // the next pick that goes through clears it
  // One pick in flight at a time: a tap while one is on its way sends nothing, so the row draws the pick file's last write.
  const sent = posts.length;
  let answerFirst;
  answer = new Promise((r) => (answerFirst = r));
  painterTap('x/q', false);
  painterTap('x/p', false); // dropped: x/q is still on its way
  answerFirst({ ok: true, json: async () => ({ source: 'picked', slug: 'x/q', choices }) });
  await settled();
  assert.deepEqual([posts.length - sent, win.orCfg.painter.slug, W.note], [1, 'x/q', '']);
  answer = { ok: false, status: 400 };
  painterTap('x/p', false); // answered, so the next tap goes out
  await settled();
  painterTap('x/p', false); // and after a refusal too
  await settled();
  assert.equal(posts.length - sent, 3);
  // A pick whose answer never comes is dropped after 20 s, as the Move-me flow's POSTs are: the note shows and the next tap goes out.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  answer = { ok: true, json: async () => ({ source: 'picked', slug: 'x/q', choices }) };
  painterTap('x/q', false);
  await settled();
  answer = (init) => new Promise((_, no) => init.signal?.addEventListener('abort', () => no(new Error('aborted'))));
  painterTap('x/p', false);
  t.mock.timers.tick(19999);
  await settled();
  painterTap('x/t', true); // still waiting: dropped
  assert.deepEqual([posts.length - sent, W.note], [5, '']);
  t.mock.timers.tick(1);
  await settled();
  assert.deepEqual([posts.length - sent, win.orCfg.painter.slug, W.note], [5, 'x/q', 'paint']);
  answer = { ok: true, json: async () => ({ source: 'picked', slug: 'x/p', choices }) };
  painterTap('x/p', false);
  await settled();
  assert.deepEqual([posts.length - sent, win.orCfg.painter.slug, W.note], [6, 'x/p', '']);
  assert.equal(pending.size, 0); // every pick, answered or refused, leaves no 20 s timer behind
  // A browser with no AbortController: the pick goes out with no signal and no timer, and its answer frees the picker.
  const sentBare = [];
  const fetchBare = async (url, init) => (sentBare.push(init), { ok: true, json: async () => ({ source: 'picked', slug: 'x/p', choices }) });
  const tapBare = new Function('W', 'window', 'fetch', 'renderBrainP', 'setTimeout', 'clearTimeout', 'AbortController', `${icons}\n${esc}\n${wRow}\n${block}; return painterTap;`)({}, { orCfg: { painter: { source: 'default', slug: 'x/d', choices } } }, fetchBare, () => {}, setTimer, clearTimer, undefined);
  tapBare('x/p', false);
  assert.deepEqual([sentBare.length, sentBare[0].signal, pending.size], [1, undefined, 0]);
  await settled();
  tapBare('x/p', false);
  assert.equal(sentBare.length, 2);
  // An origin from before the picker (no `choices`), as between a deploy's fast-forward and its restart: the row, nothing to pick.
  assert.ok(painterRow({ source: 'picked', slug: 'x/p' }).includes('<small>x/p, picked<br>'));
  assert.deepEqual(buttons(painterRow({ source: 'picked', slug: 'x/p' })), []);
});

test('a pick from the phone: a probed painter on the server\'s list is written and answered as the config names it; anything else is refused and the pick file is left byte for byte', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-pick-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pickFile = path.join(dir, 'origin-painter-pick');
  const painters = {
    'x/p': { shapes: {}, probed: { shapes: {} } },
    'x/t': { trial: true, shapes: {}, probed: { trial: true, shapes: {} } },
    'x/u': { shapes: {} },
  };
  let env = {};
  const { port } = await start(t, { painters, pickFile, choosePainter: () => painterFor(env, painters, pickFile) });
  const choices = [{ slug: 'x/p' }, { slug: 'x/t', trial: true }];
  const pick = (body, headers, method = 'POST') => request(port, write(method, '/api/painter', body, headers));
  const answered = async (res) => [res.status, JSON.parse(res.text)];

  assert.deepEqual(await answered(await pick('{"slug":"x/t"}')), [200, { source: 'picked', slug: 'x/t', choices }]);
  assert.equal(fs.readFileSync(pickFile, 'utf8'), 'x/t\n');
  assert.deepEqual(JSON.parse((await request(port, { path: '/api/config' })).text).painter, { source: 'picked', slug: 'x/t', choices });

  const before = fs.readFileSync(pickFile);
  const refusals = [
    ['an unknown slug', '{"slug":"x/nope"}', 400],
    ['a painter with no passing probe', '{"slug":"x/u"}', 400],
    ['off', '{"slug":"off"}', 400],
    ['empty', '', 400],
    ['constructor', '{"slug":"constructor"}', 400],
    ['__proto__', '{"slug":"__proto__"}', 400],
    ['not JSON', 'x/p', 400],
    ['a body over the cap', JSON.stringify({ slug: 'x/p', pad: 'p'.repeat(CAPS.painter) }), 413],
    ['no Origin', '{"slug":"x/p"}', 403, { origin: undefined }],
    ['a GET, which the guard lets through with no Origin', '{"slug":"x/p"}', 501, { origin: undefined }, 'GET'],
  ];
  for (const [what, body, status, headers, method] of refusals) {
    assert.equal((await pick(body, headers, method)).status, status, what);
    assert.deepEqual(fs.readFileSync(pickFile), before, what);
  }

  // With DREAM_ART_PAINTER=off the pick is saved, and the answer says pictures are off.
  env = { DREAM_ART_PAINTER: 'off' };
  assert.deepEqual(await answered(await pick('{"slug":"x/p"}')), [200, { source: 'none', cause: 'env_off', choices }]);
  assert.equal(fs.readFileSync(pickFile, 'utf8'), 'x/p\n');
});

async function start(t, more = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appDir = path.join(root, 'app');
  fs.mkdirSync(path.join(appDir, 'v3'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'v3', 'next.html'), '<p>creature</p>');
  fs.writeFileSync(path.join(appDir, 'v3', 'face.js'), 'x');
  const thirdPartyDir = path.join(root, 'third-party');
  fs.mkdirSync(path.join(thirdPartyDir, 'v3'), { recursive: true });
  fs.writeFileSync(path.join(thirdPartyDir, 'v3', 'mespeak.js'), 'voice');
  fs.writeFileSync(path.join(thirdPartyDir, 'face.tflite'), 'm');
  fs.writeFileSync(path.join(thirdPartyDir, 'face.task'), 'm');
  fs.writeFileSync(path.join(root, 'secret.txt'), 'outside');
  const storeDir = path.join(root, 'store');
  const server = createOriginServer({ originUrl: ORIGIN, appDir, thirdPartyDir, store: createStore(storeDir), brainMap: {}, ...more });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  return { port: server.address().port, storeDir };
}

// A raw request, so every header (Host and Origin included) is what the test says.
function request(port, { method = 'GET', path: p = '/', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const sent = Object.fromEntries(Object.entries({ host: HOST, ...headers }).filter(([, v]) => v !== undefined));
    const req = http.request({ host: '127.0.0.1', port, agent: false, method, path: p, headers: sent, signal }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}
const write = (method, p, body, headers = {}) => ({ method, path: p, body, headers: { origin: ORIGIN, ...headers } });

test('the page is served at / and /move with the script policy, and files from app/ then the third-party folder', async (t) => {
  const { port } = await start(t);
  for (const p of ['/', '/move', '/?id=abc&mode=legs']) {
    const page = await request(port, { path: p });
    assert.equal(page.text, '<p>creature</p>', p);
    assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
    assert.match(page.headers['content-security-policy'], /^script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:$/);
    assert.equal(page.headers['referrer-policy'], 'same-origin');
    assert.equal(page.headers['cache-control'], 'no-cache');
    assert.equal(page.headers['x-gb-bld'], undefined);
  }
  assert.equal((await request(port, { path: '/v3/face.js?v=3' })).text, 'x');
  assert.equal((await request(port, { path: '/v3/mespeak.js' })).text, 'voice');
  assert.equal((await request(port, { path: '/face.tflite' })).headers['content-type'], 'application/octet-stream');
  assert.equal((await request(port, { path: '/face.task' })).headers['content-type'], 'application/octet-stream'); // a kind the list does not name
  assert.equal((await request(port, { method: 'HEAD', path: '/v3/face.js' })).status, 200);
  for (const p of ['/members', '/_vercel/insights/script.js', '/v3', '/%2e%2e%2fsecret.txt', '/%2e%2e/%2e%2e/secret.txt']) {
    assert.equal((await request(port, { path: p })).status, 404, p);
  }
  assert.equal((await request(port, { path: '/%00' })).status, 404);
  assert.equal((await request(port, { path: '/%E0%A4%A' })).status, 400);
  assert.equal((await request(port, { path: 'http://[' })).status, 400);
  assert.equal((await request(port)).status, 200); // and the server is still there
  assert.equal((await request(port, write('POST', '/v3/face.js', 'x'))).status, 405);
  assert.equal((await request(port, { headers: { host: 'localhost:8791' } })).status, 403);
});

test('the fixed answers', async (t) => {
  const { port } = await start(t);
  const config = JSON.parse((await request(port, { path: '/api/config' })).text);
  assert.ok(config.updatedAt > 0);
  const minted = JSON.parse((await request(port, write('POST', '/api/device'))).text);
  assert.equal(minted.ok, true);
  assert.match(minted.token, /^[0-9a-f]{48}$/);
  assert.match(minted.did, /^[0-9a-f]{16}$/);
  assert.notEqual(JSON.parse((await request(port, write('POST', '/api/device'))).text).token, minted.token);
  assert.deepEqual(JSON.parse((await request(port, { path: '/api/device' })).text), { ok: true, hasPass: true });
  assert.equal((await request(port, write('POST', '/api/hit', '{}'))).status, 204);
  assert.equal((await request(port, write('POST', '/api/ev', '{}'))).status, 204);
});

// The routes the page calls that the origin leaves to its catch-all, on purpose.
const NOT_HERE = ['/api/feedback', '/api/fish-tts', '/api/gallery', '/api/llm?target=deepinfra-audio', '/api/llm?target=openrouter-audio', '/api/redeem', '/api/transfer'];

// Every quoted /api path in a file's text; an unquoted one, as in most comments, is not read.
// Keyed by name, plus the target where there is one: the origin routes /api/llm and
// /api/llm-stream on it.
function apiRoutes(text) {
  return [...text.matchAll(/["'`](\/api\/[^"'`?]*)(\?[^"'`]*)?/g)].map(([, name, query]) => {
    const target = new URLSearchParams(query).get('target');
    return target ? `${name}?target=${target}` : name;
  });
}

test('a quoted /api path is read whole, up to its query, so a sub-path or a built one is probed as itself', () => {
  const page = 'fetch("/api/journal/" + id); fetch(`/api/${kind}`); fetch("/api/llm?target=groq-audio"); // /api/status';
  assert.deepEqual(apiRoutes(page), ['/api/journal/', '/api/${kind}', '/api/llm?target=groq-audio']);
});

test('every /api route the page calls is answered, or is on the not-here list', async (t) => {
  const appDir = fileURLToPath(new URL('../app/', import.meta.url));
  const files = fs.readdirSync(appDir, { recursive: true }).filter((f) => /\.(html|m?js)$/.test(f));
  const called = new Set(files.flatMap((f) => apiRoutes(fs.readFileSync(path.join(appDir, f), 'utf8'))));
  const { port } = await start(t, { walks: createWalks('unused') }); // `{}` is no walk file, so nothing is written
  const notHere = [];
  for (const route of called) {
    const answers = [await request(port, { path: route }), await request(port, write('POST', route, '{}'))];
    if (answers.every((res) => res.status === 501)) notHere.push(route);
  }
  assert.deepEqual(notHere.sort(), NOT_HERE);
});

test('the journal: a text/plain post is stored, a watch registration gets a JSON 400, and a body past 81,920 bytes is 413', async (t) => {
  const { port, storeDir } = await start(t);
  const snap = JSON.stringify({ sid: 'nx-k', redacted: true, reason: 'chunk', log: [{ t: 1, e: 'boot' }] });
  const res = await request(port, write('POST', '/api/journal', snap, { 'content-type': 'text/plain;charset=UTF-8' }));
  assert.deepEqual([res.status, JSON.parse(res.text)], [200, { ok: true, archived: true }]);
  const beacon = await request(port, write('POST', '/api/journal', snap, { 'content-type': 'application/json' }));
  assert.equal(beacon.status, 200);
  const watch = await request(port, write('POST', '/api/journal', JSON.stringify({ op: 'watchid', sid: 'nx-k', w: 'a'.repeat(32) })));
  assert.deepEqual([watch.status, JSON.parse(watch.text).ok], [400, false]);
  assert.equal((await request(port, write('POST', '/api/journal', '{'))).status, 400);
  const big = JSON.stringify({ sid: 'nx-k', redacted: true, log: [{ t: 2, e: 'x', pad: 'p'.repeat(81920) }] });
  assert.equal((await request(port, write('POST', '/api/journal', big))).status, 413);
  const del = await request(port, write('DELETE', '/api/journal?sid=nx-k'));
  assert.deepEqual([del.status, JSON.parse(del.text)], [200, { ok: true }]);
  const ep = await request(port, write('POST', '/api/episodes?sid=e1', '{"kind":"turn","t":1,"prov":{"redacted":true}}\n', { 'content-type': 'text/plain' }));
  assert.deepEqual([ep.status, JSON.parse(ep.text)], [200, { ok: true }]);
  assert.deepEqual(JSON.parse((await request(port, write('DELETE', '/api/episodes?sid=e1'))).text), { ok: true });
});

test('a post the phone drops partway through its body leaves the server serving', async (t) => {
  const { port } = await start(t);
  const req = http.request({ host: '127.0.0.1', port, agent: false, method: 'POST', path: '/api/journal', headers: { host: HOST, origin: ORIGIN, 'content-length': '1000' } });
  req.on('error', () => {});
  req.write('{"sid":"nx-k",');
  await new Promise((r) => setTimeout(r, 50));
  req.destroy();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await request(port)).status, 200);
});

test('a failed store write is a 500 and the server keeps serving', async (t) => {
  const failing = { journalPost: async () => { throw new Error('disk'); } };
  const { port } = await start(t, { store: failing });
  const res = await request(port, write('POST', '/api/journal', '{"sid":"k","redacted":true}'));
  assert.deepEqual([res.status, JSON.parse(res.text)], [500, { ok: false, error: 'failed' }]);
  assert.equal((await request(port)).status, 200);
});

// A stand-in for whisper.cpp's server.
async function fakeWhisper(t, answer) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ headers: req.headers, body });
    answer(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${server.address().port}/inference`, seen };
}

test('hearing goes to whisper with its form as sent, and nothing else of the request', async (t) => {
  const whisper = await fakeWhisper(t, (res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"text":"hello","segments":[{"no_speech_prob":0.1}]}');
  });
  const { port } = await start(t, { whisperUrl: whisper.url });
  const type = 'multipart/form-data; boundary=----gb123';
  const form = '------gb123\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-large-v3-turbo\r\n------gb123--\r\n';
  const res = await request(port, write('POST', '/api/llm?target=groq-audio', form, { 'content-type': type, 'x-pb-device': 'tok', referer: ORIGIN + '/', 'accept-encoding': 'br' }));
  assert.deepEqual([res.status, JSON.parse(res.text).text], [200, 'hello']);
  assert.equal(whisper.seen[0].headers['content-type'], type);
  assert.equal(whisper.seen[0].body, form);
  for (const h of ['origin', 'referer', 'x-pb-device']) assert.equal(whisper.seen[0].headers[h], undefined, h);
  assert.notEqual(whisper.seen[0].headers['accept-encoding'], 'br'); // fetch's own, which it decodes itself
});

test('a whisper that fails or is not there is 503 JSON, never 429', async (t) => {
  const busy = await fakeWhisper(t, (res) => {
    res.writeHead(429);
    res.end('slow down');
  });
  const failing = await fakeWhisper(t, (res) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end('{"error":"model not loaded"}');
  });
  for (const whisperUrl of [busy.url, failing.url, 'http://127.0.0.1:9/inference', undefined]) {
    const { port } = await start(t, { whisperUrl });
    const res = await request(port, write('POST', '/api/llm?target=groq-audio', 'x', { 'content-type': 'multipart/form-data; boundary=b' }));
    assert.deepEqual([res.status, res.text], [503, '{"error":"ear_down"}'], String(whisperUrl));
  }
});

test('hearing, the brain and dream pictures answer only a POST: a GET or HEAD is 501 with its body unread, and whisper gets no call', { timeout: 10000 }, async (t) => {
  const whisper = await fakeWhisper(t, (res) => res.end('{}'));
  const { port } = await start(t, { whisperUrl: whisper.url });
  for (const p of ['/api/llm?target=groq-audio', '/api/llm?target=openrouter', '/api/llm-stream?target=openrouter', '/api/dream-art']) {
    // The last promises a body and never sends it, so a server that reads the body first never answers. The
    // signal then drops the request at the test's timeout, or the open server would keep the run going.
    for (const [method, headers] of [['GET'], ['HEAD'], ['GET', { 'content-length': '5' }]]) {
      const res = await request(port, { method, path: p, headers, signal: t.signal });
      assert.deepEqual([res.status, res.text], [501, method === 'HEAD' ? '' : '{"error":"not_here"}'], `${method} ${p}`);
    }
  }
  assert.equal(whisper.seen.length, 0);
});

// Sends a request and destroys it once `ready` says so, without waiting for an answer.
function abandon(port, p, body, ready) {
  const req = http.request({ host: '127.0.0.1', port, agent: false, method: 'POST', path: p, headers: { host: HOST, origin: ORIGIN, 'content-type': 'text/plain' } });
  req.on('error', () => {});
  req.on('response', (res) => res.once('data', () => req.destroy()));
  req.end(body);
  ready.then(() => req.destroy());
}
const until = async (check) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  return check();
};

test('when the phone gives up on hearing, the call to whisper is dropped', async (t) => {
  let heard;
  const reached = new Promise((r) => (heard = r));
  let dropped = false;
  const whisper = await fakeWhisper(t, (res) => {
    res.on('close', () => (dropped = true));
    heard();
  });
  const { port } = await start(t, { whisperUrl: whisper.url });
  abandon(port, '/api/llm?target=groq-audio', 'x', reached);
  assert.ok(await until(() => dropped && console.log.mock.calls.length));
  // Nothing was answered, so the line says so rather than a status never sent.
  const [line] = console.log.mock.calls.map((c) => JSON.parse(c.arguments[0]));
  assert.deepEqual([line.path, line.status, line.cut], ['/api/llm', null, true]);
});

test('a stream the phone gives up on still leaves its log line', async (t) => {
  const upstream = http.createServer(async (req, res) => {
    for await (const c of req);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[]}\n\n'); // and holds the rest
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const brainMap = { [CONFIG_SLUG]: {} };
  const { port } = await start(t, { brainMap, brainBase: `http://127.0.0.1:${upstream.address().port}/v1`, brainKey: 'k' });
  abandon(port, '/api/llm-stream?target=openrouter', JSON.stringify({ model: CONFIG_SLUG, messages: [] }), new Promise(() => {}));
  const logged = () => console.log.mock.calls.map((c) => JSON.parse(c.arguments[0]));
  assert.ok(await until(() => logged().length));
  assert.deepEqual([logged()[0].path, logged()[0].status, logged()[0].up, logged()[0].cut], ['/api/llm-stream', 200, 200, true]);
});

test('the brain lanes reach OpenRouter through the adapter', async (t) => {
  const upstream = http.createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    if (JSON.parse(text).model === 'x/by-hand') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"choices":[{"message":{"content":"ok"}}]}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => upstream.close());
  const brainMap = { [CONFIG_SLUG]: {}, 'x/by-hand': { hand: true } };
  const { port } = await start(t, { brainMap, brainBase: `http://127.0.0.1:${upstream.address().port}/v1`, brainKey: 'k' });
  for (const p of ['/api/llm?target=openrouter', '/api/llm-stream?target=openrouter']) {
    const res = await request(port, write('POST', p, JSON.stringify({ model: CONFIG_SLUG, messages: [] }), { 'content-type': 'application/json' }));
    assert.deepEqual([res.status, res.text], [200, '{"choices":[{"message":{"content":"ok"}}]}'], p);
  }
  // A model put on the list by hand is marked in its log line, beside OpenRouter's status, on a failure too.
  await request(port, write('POST', '/api/llm?target=openrouter', JSON.stringify({ model: 'x/by-hand', messages: [] })));
  const logged = () => console.log.mock.calls.map((c) => JSON.parse(c.arguments[0]));
  assert.ok(await until(() => logged().length === 3));
  assert.deepEqual(logged().map((l) => [l.up, l.hand]), [[200, undefined], [200, undefined], [404, true]]);
});

test('the page\'s own brain dial loads the listed models from /api/models', async (t) => {
  const { port } = await start(t, { brainMap: SHIPPED });
  // brain-dial.js asks fetch('/api/models'), here answered by this origin.
  t.mock.method(globalThis, 'fetch', async (url) => {
    const res = await request(port, { path: url });
    return new Response(res.text, { status: res.status });
  });
  await BrainDial.load(true); // a failed load is the panel's "brain list is offline right now" (app/v3/next.html:11015)
  assert.deepEqual(BrainDial.simple().map((m) => m.id), Object.keys(SHIPPED));
});

test('the log line holds no query string, header value or body', async (t) => {
  const { port } = await start(t);
  await request(port, write('POST', '/api/fish-tts?sid=SECRET-SID', '{"text":"BODY-WORDS"}', { 'x-fish-key': 'FISH-KEY', cookie: 'COOKIE' }));
  await request(port, { path: '/?id=PAIR-CODE&mode=legs' });
  await request(port, write('POST', '/api/llm?target=deepinfra-audio', 'x'));
  // A line is written when its answer finishes, which can be just after the client has it.
  for (let i = 0; i < 100 && console.log.mock.calls.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
  const logged = console.log.mock.calls.map((c) => c.arguments.join(' '));
  for (const secret of ['SECRET-SID', 'BODY-WORDS', 'FISH-KEY', 'COOKIE', 'PAIR-CODE']) {
    assert.ok(!logged.some((l) => l.includes(secret)), secret);
  }
  const lines = logged.map((l) => JSON.parse(l));
  assert.deepEqual(Object.keys(lines[0]).sort(), ['host', 'method', 'ms', 'origin', 'path', 'status']);
  assert.deepEqual([lines[0].path, lines[0].status, lines[0].host, lines[0].origin], ['/api/fish-tts', 501, HOST, ORIGIN]);
  assert.equal(lines[2].target, 'deepinfra-audio');
});
