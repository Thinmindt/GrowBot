// Walk recordings: the page's recorder and sender, cut out of the page and run here, and the origin's route for them.
// Run: node --test bench/origin-walks.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOriginServer, configAnswer } from './origin-server.mjs';
import { createStore } from './origin-store.mjs';
import { createWalks } from './origin-walks.mjs';
import { KEEP_DAYS, runFilter } from './watch-filter.mjs';

const ORIGIN = 'https://box.example.ts.net:8443';
const app = (file) => fs.readFileSync(fileURLToPath(new URL(`../app/v3/${file}`, import.meta.url)), 'utf8');
const PAGE = app('next.html');
const cut = (re) => PAGE.match(re)[0];
const settled = () => new Promise((r) => setImmediate(r));

const HOME = configAnswer(1, { source: 'none' }, [], () => {}); // the origin's config with a walk folder
const NO_FOLDER = configAnswer(1, { source: 'none' }, []);
const FALLBACK = new Function(`return ${PAGE.match(/CFG_FALLBACK=(\{[^}]*\})/)[1]}`)(); // what the page runs on when config fails

// The page's recorder, its sender and its cloud-notes switch, in stand-ins for the rest of the page.
function openPage({ search = '', orCfg = null, notes = {} } = {}) {
  const page = { posts: [], downloads: [], built: 0, now: 1.8e12, answer: async () => ({ ok: true }) };
  const element = () => ({ style: {}, remove() {}, click() { page.downloads.push(this.download); } });
  const names = {
    location: { search }, localStorage: { getItem: (k) => notes[k] ?? null },
    document: { createElement: element, body: { appendChild() {} } }, $: () => null,
    window: { addEventListener() {} }, setTimeout() {}, setInterval: (f) => (page.tick = f),
    Date: class extends Date { constructor(t) { super(t); } static now() { return page.now; } }, performance: { now: () => 5000 },
    URL: { createObjectURL: () => 'blob:', revokeObjectURL() {} },
    fetch: (url, init) => (page.posts.push([url, init.method, JSON.parse(init.body), init.signal]), page.answer()),
    JSON: { stringify: (doc) => (page.built++, JSON.stringify(doc)) }, calNow: () => ({ L_OFF: 1 }), body: { id: 'b' }, _wheels: 0, logEv() {}, accel: { x: 0, y: -9.7, z: 1 }, rate: { a: 0, b: 0, g: 0 }, ori: null,
  };
  const code = [cut(/^function logOn\(\)\{[\s\S]*?^\}catch\(e\)\{ return true; \} \}/m), cut(/^function _earSlice\(\)\{.*$/m), cut(/^var _IMULOG=[\s\S]*?\/\*\}WALK-SEND\*\/$/m)].join('\n');
  Object.assign(page, new Function('orCfg', ...Object.keys(names), `var _motion=null;\n${code}
    return { start: (gait) => { _motion={kind:"walk"}; _imuStart(gait,null); return !!_imuR; }, capture: (mode) => _imuArm(mode,null), sample: () => _imuSample(),
      end: () => { _imuEnd("done"); _motion.runDone=1; }, config: (j) => { orCfg=j; } };`)(orCfg, ...Object.values(names)));
  page.walk = async (gait = 'spin_left') => {
    const recorded = page.start(gait);
    page.sample();
    page.end();
    page.tick();
    await settled();
    return [recorded, page.posts.length, page.downloads.length];
  };
  return page;
}

// What records, and where its file goes: [recorded, posts, downloads] after one walk.
const nothing = [false, 0, 0];
const posted = [true, 1, 0];
const saved = [true, 0, 1];
for (const [what, page, expected] of [
  ['the origin, nothing added', { orCfg: HOME }, posted],
  ['the origin, a value with no meaning', { orCfg: HOME, search: '?imulog=yes' }, posted],
  ['the origin, imulog=1', { orCfg: HOME, search: '?imulog=1' }, posted],
  ['the origin, imulog=0', { orCfg: HOME, search: '?imulog=0' }, nothing],
  ['the origin, cloud notes off', { orCfg: HOME, notes: { gb_next_log: '0' } }, nothing],
  ['the origin, cloud notes off, imulog=1', { orCfg: HOME, search: '?imulog=1', notes: { gb_next_log: '0' } }, nothing],
  ['no config yet', {}, nothing],
  ['no config yet, imulog=1', { search: '?imulog=1' }, saved],
  ['config failed', { orCfg: FALLBACK }, nothing],
  ['config failed, imulog=1', { orCfg: FALLBACK, search: '?imulog=1' }, saved],
  ['another address, or an origin with no walk folder', { orCfg: NO_FOLDER }, nothing],
  ['another address, imulog=1', { orCfg: NO_FOLDER, search: '?imulog=1' }, saved],
]) {
  test(`a walk is recorded and sent as the address and settings say: ${what}`, async () => {
    assert.deepEqual(await openPage(page).walk(), expected);
  });
}
for (const mode of ['act', 'still']) {
  test(`a walk is recorded and sent as the address and settings say: the origin, imulog=${mode}`, () => {
    const page = openPage({ orCfg: HOME, search: `?imulog=${mode}` });
    assert.equal(page.start('spin_left'), false); // a walk's start leaves these alone
    page.capture(mode);
    page.end();
    page.tick();
    assert.deepEqual([page.posts.length, page.downloads.length], [0, 1]);
  });
}

test('the config is read at each walk: one that lands after the page opened counts from the next walk', async () => {
  const page = openPage();
  assert.deepEqual(await page.walk(), nothing);
  page.config(HOME);
  assert.deepEqual(await page.walk('screen_forward'), posted);
  const [url, method, doc, signal] = page.posts[0];
  assert.deepEqual([url, method, doc.header.gait, doc.header.end_why, doc.imu.length], ['/api/walk', 'POST', 'screen_forward', 'done', 1]);
  assert.ok(signal instanceof AbortSignal); // a send that hangs is given up, or nothing after it would go
});

test('a file is built and sent only while no walk runs, one at a time, and cloud notes turned off drop what waits', async () => {
  const notes = {};
  const page = openPage({ orCfg: HOME, notes });
  page.start('spin_left');
  page.end();
  page.start('spin_right'); // the next walk is running
  page.tick();
  assert.deepEqual([page.built, page.posts.length], [0, 0]);
  page.end();
  let answer;
  page.answer = () => new Promise((r) => (answer = r));
  page.tick();
  page.tick(); // the first is still on its way
  assert.deepEqual(page.posts.map((p) => p[2].header.walk), [1]);
  answer({ ok: true });
  await settled();
  notes.pb2_journal = '0';
  page.tick();
  delete notes.pb2_journal;
  page.tick();
  assert.equal(page.posts.length, 1); // the second is gone, not held
});

test('a file that is refused or gets no answer is tried again a minute later, and after five tries it is a download', async () => {
  const page = openPage({ orCfg: HOME });
  page.answer = async () => ({ ok: false, status: 507 });
  await page.walk();
  page.answer = async () => { throw new Error('no answer'); };
  for (let sent = 1; sent < 5; sent++) {
    page.now += 59999;
    page.tick();
    assert.equal(page.posts.length, sent);
    page.now += 1;
    page.tick();
    await settled();
    assert.equal(page.posts.length, sent + 1);
  }
  assert.equal(page.downloads.length, 0);
  page.now += 60000;
  page.tick();
  assert.deepEqual([page.posts.length, page.downloads], [5, ['imu-walk-1-2027-01-15T08-00-00-000Z.json']]);
  page.answer = async () => ({ ok: true });
  assert.deepEqual(await page.walk(), [true, 6, 1]); // the next walk goes to the origin again
});

test('a lasting refusal holds up no other recording: each has its own five tries', async () => {
  const page = openPage({ orCfg: HOME });
  page.answer = async () => ({ ok: false, status: 507 });
  for (let i = 0; i < 3; i++) await page.walk();
  for (let s = 0; s < 360; s += 2) {
    page.now += 2000;
    page.tick();
    await settled();
  }
  assert.deepEqual([page.posts.length, page.downloads.length], [15, 3]);
});

test('the privacy text says how long recordings stay and that delete does not reach them, and only where they are kept', () => {
  const block = cut(/^ {2}function _walkNote\(\)\{[\s\S]*?^ {4}bt\.textContent/m).replace(/bt\.textContent$/, '}');
  const text = (orCfg, on) => {
    const el = {};
    new Function('orCfg', 'eraseView', '$', 'logOn', `${block}\nbpDataStat();`)(orCfg, () => 'done', () => el, () => on);
    return el.textContent;
  };
  const kept = `stays on the computer that serves this page for ${KEEP_DAYS} days, and delete does not reach it.`;
  assert.equal(text(HOME, true), `${text(NO_FOLDER, true)} the full recording of each walk ${kept}`);
  assert.equal(text(HOME, false), `${text(NO_FOLDER, false)} walks are not recorded either. a recording already made ${kept}`);
  assert.equal(text(null, true), text(NO_FOLDER, true)); // the panel can be opened before the config lands
  assert.ok(PAGE.includes('and stop keeping new ones?"+_walkNote())) return;')); // and the question delete asks first
});

test('picture compares stay on the waking model on this origin with nothing in the address, and an address still wins', () => {
  const code = app('visual-memory.js').match(/^function vmCompareSlug\([\s\S]*?^\}/m)[0];
  const slug = (search, orCfg) => new Function('location', 'orCfg', `${code}\nreturn vmCompareSlug("google/gemini-3.8-flash",null);`)({ search }, orCfg);
  assert.equal(slug('', HOME), 'google/gemini-3.8-flash');
  assert.equal(slug('?vmcompare=2.5', HOME), 'google/gemini-2.5-flash');
  for (const other of [null, FALLBACK]) assert.equal(slug('', other), 'google/gemini-2.5-flash');
});

// ---- The route ----

async function start(t, { folder = 'raw' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-walks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const raw = path.join(root, 'raw');
  fs.mkdirSync(raw);
  const walks = folder && createWalks(path.join(root, folder) + path.sep);
  const server = createOriginServer({ originUrl: ORIGIN, appDir: root, thirdPartyDir: root, store: createStore(path.join(root, 'store')), brainMap: {}, walks });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const request = (method, url, body, origin = ORIGIN) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: url, headers: { host: new URL(ORIGIN).host, ...(origin && { origin }) } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve([res.statusCode, text]));
    });
    req.on('error', reject);
    req.end(body);
  });
  const post = async (body, origin) => (await request('POST', '/api/walk', typeof body === 'string' ? body : JSON.stringify(body), origin))[0];
  return { root, raw, request, post };
}
const START = Date.UTC(2026, 11, 30, 20, 0, 0, 7);
const walkFile = (walk, more = {}) => ({ header: { format: 'growbot-imulog-1', walk, gait: 'spin_left', end_why: 'done', cal: {}, anchor: { wall_ms: START + walk * 1000, perf_ms: walk * 1000 }, ...more }, imu: [], pose: [] });

test('a posted walk is one file named from its number and start; a repeat is ok, leaves the file as it was, and is one walk to the filter', async (t) => {
  const { root, raw, post } = await start(t);
  assert.equal(await post(walkFile(1)), 200);
  const file = path.join(raw, 'imu-walk-1-2026-12-30T20-00-01-007Z.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), walkFile(1));
  fs.utimesSync(file, 1000, 1000);
  assert.deepEqual(await Promise.all([post(walkFile(1)), post(walkFile(2)), post(walkFile(2))]), [200, 200, 200]);
  assert.equal(fs.statSync(file).mtimeMs, 1e6);
  assert.deepEqual(fs.readdirSync(raw).sort(), [path.basename(file), 'imu-walk-2-2026-12-30T20-00-02-007Z.json']);
  assert.deepEqual(fs.readdirSync(root).sort(), ['raw', 'store']);

  // The same walk by hand as well, under the name the mover gives a second copy.
  fs.copyFileSync(file, path.join(raw, 'imu-walk-1-2026-12-30T20-00-01-007Z-m1.json'));
  const out = path.join(root, 'out');
  fs.mkdirSync(out);
  runFilter(raw, out);
  const rows = fs.readFileSync(path.join(out, 'session-0001.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual([rows[0].walk_files, rows.slice(1).map((r) => r.walk)], [2, [1, 2]]);
});

test('the route takes what the page itself sends', async (t) => {
  const page = openPage({ orCfg: HOME });
  await page.walk();
  const { raw, post } = await start(t);
  assert.equal(await post(page.posts[0][2]), 200);
  assert.deepEqual(fs.readdirSync(raw), ['imu-walk-1-2027-01-15T08-00-00-000Z.json']);
});

test('what the walk route refuses writes nothing: no Origin, not a walk file, a body or a folder over its cap', async (t) => {
  const first = JSON.stringify(walkFile(1));
  const { raw, request, post } = await start(t);
  assert.equal(await post(walkFile(1), null), 403);
  const notWalks = ['', 'null', '{}', { soul_format: 1, t: 1 }, walkFile(1, { gait: 'act' }), walkFile(1, { format: 'x' }), walkFile(1, { walk: '/../../1' }), walkFile(1, { anchor: { wall_ms: 1e300, perf_ms: 1 } })];
  for (const body of notWalks) assert.equal(await post(body), 400, JSON.stringify(body));
  const cap = 10 * 1024 * 1024;
  assert.deepEqual([await post('x'.repeat(cap)), await post('x'.repeat(cap + 1))], [400, 413]); // read whole, then not read
  assert.equal((await request('GET', '/api/walk'))[0], 501);
  assert.deepEqual(fs.readdirSync(raw), []);

  // Room for one walk under the 200 MiB: exactly full is taken; the next is refused, and what is there stays.
  fs.writeFileSync(path.join(raw, 'other.json'), '');
  fs.truncateSync(path.join(raw, 'other.json'), 200 * 1024 * 1024 - first.length);
  assert.equal(await post(first), 200);
  assert.equal(await post(walkFile(2)), 507);
  assert.equal(await post(first), 200); // a repeat needs no room
  assert.equal(fs.readdirSync(raw).length, 2);
});

test('a half-written walk is never in the folder, and a write that fails leaves nothing and does not stop the next', async (t) => {
  const { root, raw, post } = await start(t);
  const rename = fsp.rename;
  const seen = [];
  const broken = t.mock.method(fsp, 'rename', async (from) => {
    seen.push(path.dirname(from), fs.readFileSync(from, 'utf8'), ...fs.readdirSync(raw));
    throw new Error('disk');
  });
  assert.equal(await post(walkFile(1)), 500);
  assert.deepEqual(seen, [root, JSON.stringify(walkFile(1))]);
  assert.deepEqual([fs.readdirSync(raw), fs.readdirSync(root).sort()], [[], ['raw', 'store']]);
  broken.mock.mockImplementation(rename);
  assert.equal(await post(walkFile(1)), 200);
});

test('with no walk folder set there is no route, and the config tells the page to record nothing', async (t) => {
  const walklog = async ({ request }) => JSON.parse((await request('GET', '/api/config'))[1]).walklog;
  const off = await start(t, { folder: null });
  assert.deepEqual([await off.post(walkFile(1)), await walklog(off)], [501, 0]);
  assert.equal(await walklog(await start(t)), 1);
});
