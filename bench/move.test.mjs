// The move tools' tests (bench/move/), retired with them. The snippets run as they are pasted, in a stand-in for the
// browser; every key, code and creature here is made up. Run: node --test bench/move.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowlist } from './move/allowlist.mjs';
import { snippet } from './move/paste.mjs';
import { bookmarkQuery, compare, describe, namespace, survivesJson } from './move/rules.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MEMORY = fs.readFileSync(path.join(ROOT, 'app/v3/visual-memory.js'), 'utf8');
const vmNs = MEMORY.match(/^function vmNs\(.*$/m)[0];
const vmOpen = MEMORY.match(/^function vmOpen\([\s\S]*?(?=^function )/m)[0];

const SID = 'creature-sid-0001';
const row = (ns, id) => ({ key: `${ns}/${id}`, ns, id, v: 1, kind: 'person', name: 'Ada', desc: undefined, views: [{ j: 'aGVsbG8=', t: 5 }] });

function fakeStorage(keys) {
  const map = new Map(Object.entries(keys));
  return {
    map,
    get length() { return map.size; },
    key: (i) => [...map.keys()][i],
    getItem: (name) => map.get(name) ?? null,
    setItem: (name, value) => map.set(name, value),
  };
}

// `dbs` is what the browser holds: name -> { version, stores: name -> { keyPath, indexes, rows } }. It drops a row
// whose key is `lost`.
function fakeIndexedDb(dbs = {}, lost) {
  const request = (work) => {
    const r = {};
    setImmediate(() => {
      r.result = work(r);
      r.onsuccess?.();
    });
    return r;
  };
  const transaction = (db) => {
    const tx = {
      objectStore: (name) => ({
        getAll: () => request(() => Object.keys(db.stores[name].rows).sort().map((key) => structuredClone(db.stores[name].rows[key]))),
        put: (value) => { if (value.key !== lost) db.stores[name].rows[value[db.stores[name].keyPath]] = structuredClone(value); },
        openCursor: () => request(() => null),
      }),
    };
    setImmediate(() => tx.oncomplete?.());
    return tx;
  };
  const handle = (db) => ({
    get objectStoreNames() {
      const names = Object.keys(db.stores).sort();
      return Object.assign(names, { contains: (name) => names.includes(name) });
    },
    createObjectStore(name, { keyPath }) {
      const store = (db.stores[name] = { keyPath, indexes: {}, rows: {} });
      return { createIndex: (index, on, { unique }) => { store.indexes[index] = { on, unique }; } };
    },
    transaction: () => transaction(db),
    close() {},
  });
  return {
    dbs,
    databases: async () => Object.entries(dbs).map(([name, { version }]) => ({ name, version })),
    open: (name, version) =>
      request((r) => {
        const db = (dbs[name] ??= { version: 0, stores: {} });
        r.result = handle(db);
        r.transaction = transaction(db);
        if (version > db.version) {
          db.version = version;
          r.onupgradeneeded();
        }
        return r.result;
      }),
  };
}

// Picture memory as the page itself makes it, then the rows.
async function pictures(rows, open = vmOpen) {
  const indexedDB = fakeIndexedDb();
  await new Function('window', `var _vmDb = null; ${open}; return vmOpen();`)({ indexedDB });
  for (const [store, list] of Object.entries(rows)) for (const r of list) indexedDB.dbs.gb_vismem.stores[store].rows[r.key] = r;
  return indexedDB;
}

const ROWS = { refs: [row(SID, 'r1'), row(SID, 'r2'), row('older', 'r3')], meta: [row(SID, 'r1')], runs: [] };

// Runs a snippet in a stand-in page. `lines` is what it printed; `error` is what it stopped on.
async function run(which, { keys = {}, indexedDB, live = ROOT, storage = fakeStorage(keys), bld = '5JmzhCaJ7ask', window = {}, host = 'box.example.ts.net:8443' }) {
  const page = { lines: [], storage, indexedDB: indexedDB ?? fakeIndexedDb(), window, element: { style: {}, click() { page.saved = this.download; } } };
  const args = {
    localStorage: storage,
    indexedDB: page.indexedDB,
    window: page.window,
    location: { host, port: host.split(':')[1] ?? '' },
    console: { log: (line) => page.lines.push(line) },
    document: { createElement: () => page.element, body: { prepend: (element) => { page.shown = element; } } },
    URL: { createObjectURL: (blob) => { page.blob = blob; } },
    fetch: async (url) => (assert.equal(url, '/api/config'), { json: async () => ({ bld }) }),
  };
  page.done = new Function(...Object.keys(args), `return ${snippet(which, live)}`)(...Object.values(args));
  page.error = await page.done.then(() => null, (err) => err.message);
  return page;
}

async function exported(keys, rows = ROWS) {
  const page = await run('export', { keys, indexedDB: await pictures(rows) });
  assert.equal(page.error, null);
  page.window.go();
  assert.match(page.saved, /^sprout-move-\d{4}-\d\d-\d\d\.json$/);
  return { ...page, text: await page.blob.text() };
}

async function imported(text, options = {}) {
  const page = await run('import', options);
  assert.equal(page.error, null);
  assert.equal(page.shown.type, 'file');
  page.shown.files = [new Blob([text])];
  page.error = await page.shown.onchange().then(() => null, (err) => err.message);
  return page;
}

const has = (lines, pattern) => assert.ok(lines.some((line) => pattern.test(line)), `${pattern} in\n${lines.join('\n')}`);

// A checkout holding a changed app/ or brain map.
function checkout(t, change) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'move-live-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.join(ROOT, 'app'), path.join(dir, 'app'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'bench'));
  fs.copyFileSync(path.join(ROOT, 'bench/origin-brain-map.json'), path.join(dir, 'bench/origin-brain-map.json'));
  for (const [file, from, to] of change) {
    const text = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.ok(text.includes(from));
    fs.writeFileSync(path.join(dir, file), text.replaceAll(from, to));
  }
  return dir;
}

test('pin: allowlist.json is what app/ names today, and no snippet is made for an app/ with another key', (t) => {
  const committed = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/move/allowlist.json'), 'utf8'));
  assert.deepEqual(allowlist(path.join(ROOT, 'app')), committed);
  const renamed = checkout(t, [['app/v3/next.html', 'gb_bk"', 'gb_bk2"']]);
  assert.notDeepEqual(allowlist(path.join(renamed, 'app')), committed);
  assert.throws(() => snippet('export', renamed), /other storage keys/);
});

test('credentials, redeem codes, the watch link and the credits lane never reach the file, and no value is printed', async () => {
  const kinds = {
    credential: ['pb_byok', 'gb_dream_orkey', 'gb_fish_api', 'pb_device', 'pb_did', 'gb_travel_cards_v1'],
    'redeem code': ['gb_pending_code', 'gb_fm_code', 'gb_fm'],
    'watch link': ['gb_nx_watch'],
    'credits lane': ['pb_energy_out', 'pb_lb_wall', 'gb_wall_t', 'gb_wall_g', 'gb_free_pick', 'gb_free_why', 'gb_seen_g'],
    'this address': ['gb_sg_persist', 'gb_sg_nudge'],
  };
  const held = Object.fromEntries(Object.values(kinds).flat().map((name, i) => [name, `made-up-value-${i}-of-this-test`]));
  const crossing = { pb2_soul: '{"name":"Test creature"}', pb2_sid: SID, gb_walk_id: 'gb-body77', [`gb_vismem_native/${SID}`]: 'pictures on' };
  const page = await exported({ ...held, ...crossing, gb_stt: 'di', 'gb_cs_repair.GBAAAABBBB.d1f': '{"t":71}', 'gb_cs_repair.GBCCCCDDDD.d1f': '{"t":72}' });

  assert.deepEqual(JSON.parse(page.text).keys, crossing);
  const said = page.lines.join('\n');
  for (const [name, value] of Object.entries(held)) {
    assert.ok(!page.text.includes(name) && !page.text.includes(value), name);
    assert.ok(!said.includes(value), name);
  }
  assert.doesNotMatch(page.text, /gb_stt|gb_cs_repair|GBAAAABBBB|GBCCCCDDDD/);
  assert.doesNotMatch(said, /GBAAAABBBB|GBCCCCDDDD|creature-sid|gb-body77|Test creature|pictures on|older|Ada/);
  for (const [kind, names] of Object.entries(kinds)) {
    for (const name of names) has(page.lines, new RegExp(`^${kind} +${name}  length ${held[name].length}  sha256 [0-9a-f]{64}$`));
  }
  has(page.lines, /^credits lane +gb_stt /);
  has(page.lines, /gb_cs_repair\.<code>: 2 keys/);
});

test('a saved voice pick crosses unless it holds the Fish key', async () => {
  const pick = (key) => JSON.stringify({ engine: 'fish', uri: null, fish: { key, voice: '', model: 's2.1-pro-free' } });
  assert.equal(JSON.parse((await exported({ pb2_sid: SID, pb2_voicetest: pick('') })).text).keys.pb2_voicetest, pick(''));
  const page = await exported({ pb2_sid: SID, pb2_voicetest: pick('made-up-fish-key-0001') });
  assert.doesNotMatch(page.text, /pb2_voicetest|made-up-fish-key/);
  has(page.lines, /^credential +pb2_voicetest /);
});

test('the export stops when a key or picture that crosses repeats a credential or a redeem code', async () => {
  const pb_did = '0123456789abcdef';
  const cases = [
    [{ pb_did, pb2_log: `[{"d":"${pb_did}"}]` }, ROWS],
    [{ gb_fm: '{"c":"GBAAAABBBB"}', pb2_log: 'typed GBAAAABBBB' }, ROWS],
    [{ 'gb_cs_repair.GBAAAABBBB.d1f': '1', pb2_log: 'typed GBAAAABBBB' }, ROWS],
    [{ pb_did }, { refs: [{ ...row(SID, 'r1'), name: pb_did }] }],
  ];
  for (const [keys, rows] of cases) {
    const page = await run('export', { keys: { ...keys, pb2_sid: SID }, indexedDB: await pictures(rows) });
    assert.match(page.error, /repeats part of a credential or a redeem code/);
    assert.equal(page.window.go, undefined);
  }
  const body_id = 'gb-0123456789abcdef'; // a saved travel card names the body, as gb_walk_id does
  await exported({ pb2_sid: SID, gb_walk_id: body_id, gb_travel_cards_v1: JSON.stringify([{ body_id }]) });
});

test('the export stops on a picture value the file would change, and names its store and field, not the value', async () => {
  const cases = [
    [{ refs: [row(SID, 'r1'), { ...row(SID, 'r2'), views: [{ j: new Uint8Array([71, 72]), t: 5 }] }] }, "a refs row's views"],
    [{ refs: [row(SID, 'r1')], meta: [{ ...row(SID, 'r1'), t: new Date(71) }] }, "a meta row's t"],
  ];
  for (const [rows, where] of cases) {
    const page = await run('export', { keys: { pb2_sid: SID }, indexedDB: await pictures(rows) });
    assert.equal(page.error, `STOP: ${where} holds a value the file would change`);
    assert.equal(page.window.go, undefined);
  }
});

test('a value survives the file only if JSON gives it back as it was; a field left undefined does', () => {
  for (const value of ['a', '', 3, 0, true, null, [1, ['b']], { a: undefined, b: { c: 'd' } }]) assert.ok(survivesJson(value));
  for (const value of [new Date(0), new Uint8Array(2), new Map(), 1n, NaN, Infinity, -0, [undefined], new Array(1), { a: [{ b: NaN }] }]) {
    assert.ok(!survivesJson(value), String(value));
  }
});

test('an unknown key and a pending erase are reported and left behind; the reported keys are named and written', async () => {
  const reported = { gb_brain_bak: '1', gb_brain_drop: '2', gb_fastear: '3', gb_gu_off: '4', gb_upreflex: '5', gb_nx_log: '6' };
  const page = await exported({ ...reported, pb2_sid: SID, pb2_erase: 'pending', gb_from_a_newer_build: 'x', gb_stt: 'groq' });
  assert.deepEqual(JSON.parse(page.text).keys, { ...reported, pb2_sid: SID, gb_stt: 'groq' });
  assert.doesNotMatch(page.text, /pb2_erase|gb_from_a_newer_build/);
  has(page.lines, /^unknown +gb_from_a_newer_build /);
  has(page.lines, /^pending erase +pb2_erase /);
  for (const name of Object.keys(reported)) has(page.lines, new RegExp(`^reported +${name} `));
  const there = await imported(page.text);
  for (const name of Object.keys(reported)) has(there.lines, new RegExp(`^reported +${name}$`));
});

test('the dry run ends with the unknown keys again, by name and counted, or says 0', async () => {
  const last = async (keys, n) => (await run('export', { keys: { pb2_sid: SID, ...keys }, indexedDB: await pictures(ROWS) })).lines.slice(-n - 1, -1);
  assert.deepEqual(await last({}, 1), ['unknown keys, left behind: 0']);
  const [count, ...names] = await last({ gb_newer: 'value-1', 'gb_newest:value-2': 'value-3' }, 3);
  assert.equal(count, 'unknown keys, left behind: 2');
  assert.equal(names[0], '  gb_newer');
  assert.match(names[1], /^  gb_newest:#[0-9a-f]{8}$/);
});

test('the export stops unless picture memory is exactly gb_vismem 2 with its three stores', async () => {
  const other = await pictures(ROWS);
  other.dbs.another = { version: 1, stores: {} };
  const fourth = await pictures(ROWS);
  fourth.dbs.gb_vismem.stores.extra = { rows: {} };
  const cases = [
    [fakeIndexedDb(), /expected one database/],
    [other, /expected one database/],
    [fakeIndexedDb({ gb_other: { version: 2, stores: {} } }), /expected one database/],
    [await pictures(ROWS, vmOpen.replace('"gb_vismem",2', '"gb_vismem",3')), /expected one database/],
    [fourth, /other stores/],
  ];
  for (const [indexedDB, why] of cases) assert.match((await run('export', { keys: { pb2_sid: SID }, indexedDB })).error, why);
});

test('the dry run gives the databases, the counts per store and owner, the build, and the bookmark', async () => {
  const page = await run('export', { keys: { pb2_sid: SID, gb_gufleet: '1' }, indexedDB: await pictures(ROWS), bld: 'another' });
  const said = page.lines.join('\n');
  assert.match(said, /^databases: gb_vismem version 2$/m);
  assert.match(said, /meta: 1 rows\n {2}owner #[0-9a-f]{8} \(Sprout\): 1\nrefs: 3 rows\n {2}owner #[0-9a-f]{8} \(Sprout\): 2\n {2}owner #[0-9a-f]{8}: 1\nruns: 0 rows/);
  assert.match(said, /runs build another; app\/ is a copy of 5JmzhCaJ7ask/);
  assert.match(said, /ends in \/\?vmcompare=same&getupauto=1&getupreflex=1/);
  assert.equal(page.blob, undefined); // nothing saved before go()
});

test('the bookmark arms get-up only when the fleet switch was on and neither opt-out is set', () => {
  const query = (keys) => bookmarkQuery((name) => keys[name]);
  assert.equal(query({ gb_gufleet: '1' }), '?vmcompare=same&getupauto=1&getupreflex=1');
  for (const keys of [{}, { gb_gufleet: '1', gb_gu_off: '1' }, { gb_gufleet: '1', gb_upreflex: '0' }]) assert.equal(query(keys), '?vmcompare=same');
});

test('the import writes nothing before go(), then exactly the exported keys and rows, and every line says ok', async () => {
  const keys = { pb2_soul: 'cut emoji \ud83d', pb2_sid: SID, gb_walk_cal: '{"L_OFF":3}', [`gb_vismem_native/${SID}`]: '1' };
  const { text } = await exported(keys);
  const page = await imported(text);
  assert.equal(page.error, null);
  assert.deepEqual([page.storage.length, page.indexedDB.dbs], [0, {}]);
  has(page.lines, new RegExp(`^the file was made ${JSON.parse(text).manifest.made}$`));
  has(page.lines, /^allowed +pb2_soul$/);
  has(page.lines, /^refs: 3 rows$/);
  has(page.lines, /^brain pick: none/);

  const from = page.lines.length;
  await page.window.go();
  assert.deepEqual(Object.fromEntries(page.storage.map), keys);
  const { stores } = page.indexedDB.dbs.gb_vismem;
  const plain = (rows) => JSON.parse(JSON.stringify(rows));
  for (const store of Object.keys(ROWS)) assert.deepEqual(Object.values(stores[store].rows), plain(ROWS[store]));
  const checks = page.lines.slice(from);
  assert.equal(checks.pop(), 'all 13 checks ok');
  for (const line of checks) assert.match(line, /^ok /);
});

test('a key or row the browser did not keep reads back as FAIL', async () => {
  const { text } = await exported({ pb2_sid: SID, pb2_soul: 'soul', gb_vol: '3' });
  const storage = fakeStorage({});
  const keep = storage.setItem;
  storage.setItem = (name, value) => name !== 'pb2_soul' && keep(name, name === 'gb_vol' ? '4' : value);
  const page = await imported(text, { storage, indexedDB: fakeIndexedDb({}, `${SID}/r2`) });
  await page.window.go();
  const failed = page.lines.filter((line) => line.startsWith('FAIL'));
  assert.deepEqual(failed, ['FAIL gb_vol', 'FAIL pb2_soul', 'FAIL refs count', 'FAIL refs owners', 'FAIL refs sha256']);
  assert.equal(page.lines.at(-1), '5 FAILED: do step 7 again, then import again');
});

test('the manifest compare names each key and store figure that differs', async () => {
  const data = { keys: { a: '1', b: '2' }, rows: ROWS };
  const wrong = async (changed) => compare(await describe(changed), await describe(data)).filter(([, same]) => !same).map(([what]) => what);
  assert.deepEqual(await wrong(data), []);
  assert.deepEqual(await wrong({ ...data, keys: { a: '9', c: '3' } }), ['a', 'b', 'c']);
  assert.deepEqual(await wrong({ ...data, rows: { ...ROWS, meta: [] } }), ['meta count', 'meta owners', 'meta sha256']);
  assert.deepEqual(await wrong({ ...data, rows: { ...ROWS, meta: [row(SID, 'r9')] } }), ['meta sha256']);
});

test('the import pasted into growbot.dev stops on the address, with no word about clearing it', async () => {
  const page = await run('import', { host: 'growbot.dev', keys: { pb2_sid: SID } });
  assert.equal(page.error, 'STOP: this is growbot.dev, not the address that ends in :8443');
});

test('the import refuses a used address, a changed file, and pictures under another tag', async () => {
  const { text } = await exported({ pb2_sid: SID, gb_vol: '3' });
  assert.match((await run('import', { keys: { gb_vol: '1' } })).error, /already has stored keys/);
  assert.match((await run('import', { indexedDB: await pictures({}) })).error, /gb_vismem already exists/);
  const changed = await imported(text.replace('"gb_vol":"3"', '"gb_vol":"4"'));
  assert.match(changed.error, /does not match its own manifest in 1 places/);
  const { text: untagged } = await exported({ pb2_sid: 'another-creature' });
  const page = await imported(untagged);
  assert.match(page.error, /no picture is under Sprout's own tag/);
  assert.deepEqual([changed.window.go, page.window.go], [undefined, undefined]);
});

test('a pending picture delete for Sprout, or any local brain key, leaves the export with no go()', async () => {
  for (const name of [`gb_vismem_replace/${SID}`, 'pb_llm_url', 'pb_llm_key']) {
    const page = await run('export', { keys: { pb2_sid: SID, [name]: 'made-up-value' }, indexedDB: await pictures(ROWS) });
    has(page.lines, /^DECIDE FIRST/);
    assert.doesNotMatch(page.lines.join(), /made-up-value/);
    assert.equal(page.error, 'STOP: settle that on growbot.dev, then start the export again');
    assert.deepEqual([page.window.go, page.blob], [undefined, undefined]);
  }
  await exported({ pb2_sid: SID, 'gb_vismem_replace/older': '1' });
});

test('the import refuses a file whose manifest holds an open decision', async () => {
  const file = JSON.parse((await exported({ pb2_sid: SID })).text);
  file.manifest.decisions = ['a local brain'];
  const page = await imported(JSON.stringify(file));
  assert.match(page.error, /decide first.*: a local brain$/);
  assert.equal(page.window.go, undefined);
});

test('an earlier go() is gone after either snippet is pasted again, and after a refused file', async () => {
  const { text, window } = await exported({ pb2_sid: SID });
  assert.match((await run('export', { window })).error, /expected one database/);
  assert.equal(window.go, undefined);

  const page = await imported(text);
  assert.equal(typeof page.window.go, 'function');
  page.shown.files = [new Blob([text.replace(SID, 'changed')])];
  await assert.rejects(page.shown.onchange(), /does not match its own manifest/);
  assert.equal(page.window.go, undefined);

  page.shown.files = [new Blob([text])];
  await page.shown.onchange();
  assert.equal(typeof page.window.go, 'function');
  await run('import', { window: page.window });
  assert.equal(page.window.go, undefined);
});

test("the import holds back a key its own list does not name, from a file made with another list", async () => {
  const keys = { pb2_sid: SID, gb_elsewhere: 'x' };
  const text = JSON.stringify({ keys, rows: ROWS, manifest: { decisions: [], ...(await describe({ keys, rows: ROWS })) } });
  const page = await imported(text);
  has(page.lines, /^held back +gb_elsewhere: unknown$/);
  await page.window.go();
  assert.deepEqual(Object.fromEntries(page.storage.map), { pb2_sid: SID });
});

test('pin: the brain pick is written only when the live checkout\'s own brain list names it', async (t) => {
  const slug = 'z-ai/glm-5.3-flash';
  const { text } = await exported({ pb2_sid: SID, gb_brain: slug });
  const kept = await imported(text);
  has(kept.lines, /^brain pick: z-ai\/glm-5\.3-flash, which the origin lists$/);
  await kept.window.go();
  assert.equal(kept.storage.getItem('gb_brain'), slug);

  const live = checkout(t, [['bench/origin-brain-map.json', slug, 'z-ai/another']]);
  const dropped = await imported(text, { live });
  has(dropped.lines, /^held back +gb_brain: the origin does not list z-ai\/glm-5\.3-flash$/);
  has(dropped.lines, /^brain pick: none, so the origin's default$/);
  await dropped.window.go();
  assert.equal(dropped.storage.getItem('gb_brain'), null);
});

test('pin: the import makes picture memory as the page does', async () => {
  const shape = ({ dbs }) =>
    Object.entries(dbs).map(([name, { version, stores }]) => [name, version, Object.keys(stores).sort().map((s) => [s, stores[s].keyPath, stores[s].indexes])]);
  const page = await imported((await exported({ pb2_sid: SID })).text);
  await page.window.go();
  assert.deepEqual(shape(page.indexedDB), shape(await pictures({})));
  assert.notDeepEqual(shape(page.indexedDB), shape(await pictures({}, vmOpen.replace('"gb_vismem",2', '"gb_vismem",3'))));
});

test("pin: Sprout's picture tag is made from the same four keys as the page's", () => {
  const names = ['pb2_sid', 'gb_vm_ns', 'gb_nx_sid', 'gb_vm_gen'];
  const stores = Array.from({ length: 16 }, (_, bits) => Object.fromEntries(names.filter((_, i) => bits & (1 << i)).map((name) => [name, `<${name}>`])));
  const tags = (code) => stores.map((keys) => new Function('localStorage', `${code}; return vmNs();`)(fakeStorage(keys)));
  const ours = stores.map((keys) => namespace((name) => keys[name]));
  assert.deepEqual(ours, tags(vmNs));
  assert.notDeepEqual(ours, tags(vmNs.replace('gb_vm_ns', 'gb_vm_ns2')));
});
