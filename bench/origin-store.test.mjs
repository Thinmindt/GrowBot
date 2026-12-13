// Run: node --test bench/origin-store.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore } from './origin-store.mjs';

const SID = 'nx-test-creature-1';

function open(t, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, store: createStore(dir, options) };
}

// A snapshot in the page's shape (next.html:651).
const snap = (log, more = {}) => ({ sid: SID, kind: 'next-test', mode: 'play', redacted: true, ua: 'test', n: log.length, soul: null, log, boot: { t: 1, hc: 'other' }, ...more });
const row = (t, e = 'think', more = {}) => ({ t, e, ...more });

// Every file under the store, path relative to it.
function filesIn(dir) {
  return fs.readdirSync(dir, { recursive: true }).filter((p) => fs.statSync(path.join(dir, p)).isFile());
}
const only = (dir, name) => filesIn(dir).find((p) => p.endsWith(name));
const lines = (dir, name) => fs.readFileSync(path.join(dir, only(dir, name)), 'utf8').split('\n').filter(Boolean);

test('a post the page did not redact, or with no key, is refused and nothing is written', async (t) => {
  const { dir, store } = open(t);
  const cases = [
    [snap([row(1)], { redacted: false }), 422],
    [snap([row(1)], { redacted: undefined }), 422],
    [snap([row(1)], { sid: '' }), 400],
    [snap([row(1)], { sid: undefined }), 400],
    [{ op: 'watchid', sid: SID, w: 'a'.repeat(32) }, 400],
  ];
  for (const [body, status] of cases) assert.equal((await store.journalPost(body, 100)).status, status);
  assert.deepEqual(filesIn(dir), ['salt']);
});

test('a live post replaces the latest snapshot and is not archived', async (t) => {
  const { dir, store } = open(t);
  assert.deepEqual((await store.journalPost(snap([row(1)]), 100)).json, { ok: true });
  assert.deepEqual((await store.journalPost(snap([row(1), row(2)]), 100)).json, { ok: true });
  const live = JSON.parse(fs.readFileSync(path.join(dir, only(dir, 'live.json')), 'utf8'));
  assert.deepEqual(live.log, [row(1), row(2)]);
  assert.equal(only(dir, 'archive.ndjson'), undefined);
});

test('a chunk is archived before it is acknowledged, and a chunk sent twice adds nothing', async (t) => {
  const { dir, store } = open(t);
  const chunk = snap([row(1), row(2)], { reason: 'chunk' });
  const out = await store.journalPost(chunk, 100);
  assert.deepEqual(out.json, { ok: true, archived: true });
  assert.deepEqual(lines(dir, 'archive.ndjson').map((l) => JSON.parse(l)), [row(1), row(2)]); // on disk by the time it answers
  await store.journalPost(chunk, 100);
  await store.journalPost(snap([row(2), row(3)], { reason: 'dream' }), 100); // overlapping, as the page sends
  assert.deepEqual(lines(dir, 'archive.ndjson').map((l) => JSON.parse(l).t), [1, 2, 3]);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, only(dir, 'archive.ndjson')), 'utf8'), /^\n|\n\n/); // a resend adds no blank line
  const posts = lines(dir, 'posts.ndjson').map((l) => JSON.parse(l));
  assert.deepEqual(posts.map((p) => [p.reason, p.sent, p.appended, p.redacted, p.boot.hc]), [
    ['chunk', 2, 2, true, 'other'],
    ['chunk', 2, 0, true, 'other'],
    ['dream', 2, 1, true, 'other'],
  ]);
});

test('a null row in the log is passed over', async (t) => {
  const { dir, store } = open(t);
  assert.equal((await store.journalPost(snap([row(1), null, row(2)], { reason: 'chunk' }), 100)).status, 200);
  assert.equal(lines(dir, 'archive.ndjson').length, 2);
});

test('a store file that cannot be read fails the post rather than reading as empty', async (t) => {
  const { store } = open(t);
  await store.journalForget(SID);
  t.mock.method(fsp, 'readFile', async () => {
    throw Object.assign(new Error('locked'), { code: 'EACCES' });
  });
  await assert.rejects(store.journalPost(snap([row(1)], { reason: 'chunk' }), 100));
});

test('two rows with the same time and name but different fields are both kept', async (t) => {
  const { dir, store } = open(t);
  await store.journalPost(snap([row(5, 'js_err', { m: 'a' }), row(5, 'js_err', { m: 'b' })], { reason: 'chunk' }), 100);
  assert.equal(lines(dir, 'archive.ndjson').length, 2);
});

test('the archive is read back after a restart, so a resent chunk still adds nothing', async (t) => {
  const { dir, store } = open(t);
  await store.journalPost(snap([row(1)], { reason: 'chunk' }), 100);
  const again = createStore(dir);
  await again.journalPost(snap([row(1), row(2)], { reason: 'chunk' }), 100);
  assert.deepEqual(lines(dir, 'archive.ndjson').map((l) => JSON.parse(l).t), [1, 2]);
});

// fsp.open, failing for the files whose name ends as given and passing the rest through.
function failOpen(t, ending) {
  const real = fsp.open;
  return t.mock.method(fsp, 'open', async (file, ...rest) => {
    if (String(file).endsWith(ending)) throw Object.assign(new Error('disk'), { code: 'EIO' });
    return real(file, ...rest);
  });
}

test('the archive is read once per creature, not for a post with no rows, and afresh after a forget', async (t) => {
  const { store } = open(t);
  const real = fsp.readFile;
  const reads = t.mock.method(fsp, 'readFile', (...a) => real(...a));
  const archiveReads = () => reads.mock.calls.filter((c) => String(c.arguments[0]).endsWith('archive.ndjson')).length;
  for (const n of [1, 2, 3]) await store.journalPost(snap([row(n)], { reason: 'chunk' }), 100);
  assert.equal(archiveReads(), 1);
  await store.journalForget(SID);
  const after = archiveReads();
  await store.journalPost(snap([], { reason: 'dream' }), 100);
  assert.equal(archiveReads(), after);
  await store.journalPost(snap([row(Date.now() + 60000)], { reason: 'chunk' }), 100);
  assert.equal(archiveReads(), after + 1); // nothing of the forgotten archive is kept in memory
});

test('a chunk whose archive write fails is not acknowledged', async (t) => {
  const { store } = open(t);
  failOpen(t, 'archive.ndjson');
  await assert.rejects(store.journalPost(snap([row(1)], { reason: 'chunk' }), 100));
});

test('an archive append whose sync fails is written and synced again on the retry, each row once', async (t) => {
  const { dir, store } = open(t);
  const real = fsp.open;
  let syncs = 0;
  t.mock.method(fsp, 'open', async (file, ...rest) => {
    const fh = await real(file, ...rest);
    if (String(file).endsWith('archive.ndjson')) {
      const sync = fh.sync.bind(fh);
      fh.sync = async () => {
        if (syncs++ === 0) throw Object.assign(new Error('disk'), { code: 'EIO' });
        return sync();
      };
    }
    return fh;
  });
  const post = snap([row(1), row(2), row(3)], { reason: 'chunk' });
  await assert.rejects(store.journalPost(post, 100));
  await store.journalPost(post, 100);
  assert.equal(syncs, 2); // the rows acknowledged are the ones a sync that succeeded wrote
  assert.deepEqual(lines(dir, 'archive.ndjson').map((l) => JSON.parse(l).t), [1, 2, 3]);
});

test('a torn last line neither swallows the next row nor blocks a forget', async (t) => {
  const { dir, store } = open(t);
  await store.journalPost(snap([row(1)], { reason: 'chunk' }), 100);
  fs.appendFileSync(path.join(dir, only(dir, 'archive.ndjson')), '{"t":2,"e":"th'); // a power cut mid-append
  await store.journalPost(snap([row(3)], { reason: 'chunk' }), 100);
  assert.deepEqual(JSON.parse(lines(dir, 'archive.ndjson').at(-1)), row(3));
  assert.deepEqual(await store.journalForget(SID), { status: 200, json: { ok: true } });
  assert.deepEqual(filesIn(dir).filter((p) => p !== 'salt').map((p) => path.basename(p)), ['fence.json']);
});

test('a file or folder that goes while the store is measured takes no room', async (t) => {
  const { dir, store } = open(t);
  await store.journalPost(snap([row(1)], { reason: 'chunk' }), 100);
  const gone = () => Object.assign(new Error('gone'), { code: 'ENOENT' });
  const { stat, readdir } = fsp;
  let statOnce = true;
  let readdirOnce = true;
  t.mock.method(fsp, 'stat', async (...a) => (statOnce ? ((statOnce = false), Promise.reject(gone())) : stat(...a)));
  t.mock.method(fsp, 'readdir', async (p, ...a) => (readdirOnce && p !== dir ? ((readdirOnce = false), Promise.reject(gone())) : readdir(p, ...a)));
  const ep = JSON.stringify({ kind: 'turn', t: 1, prov: { redacted: true } }) + '\n';
  assert.deepEqual(await store.episodesPost('ep', ep), { status: 200, json: { ok: true } });
  assert.equal(statOnce || readdirOnce, false);
});

test('a forget whose fence cannot be written removes nothing, and a retry finishes it', async (t) => {
  const { dir, store } = open(t);
  await store.journalPost(snap([row(1)], { reason: 'chunk' }), 100);
  const failing = failOpen(t, 'fence.json.tmp');
  await assert.rejects(store.journalForget(SID));
  assert.deepEqual(lines(dir, 'archive.ndjson').map((l) => JSON.parse(l)), [row(1)]);
  failing.mock.restore();
  await store.journalForget(SID);
  assert.deepEqual(filesIn(dir).filter((p) => p !== 'salt').map((p) => path.basename(p)), ['fence.json']);
});

test('no file name or file content holds the creature key', async (t) => {
  const { dir, store } = open(t);
  await store.journalPost(snap([row(1)], { reason: 'chunk' }), 100);
  await store.episodesPost(SID, JSON.stringify({ kind: 'turn', t: 1, sid: SID, prov: { redacted: true } }) + '\n');
  for (const p of filesIn(dir)) {
    assert.ok(!p.includes(SID), p);
    assert.ok(!fs.readFileSync(path.join(dir, p)).includes(SID), p);
  }
});

test('the store folder and its salt are readable by their owner only, also in a folder made beforehand', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-store-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const made = path.join(root, 'made');
  fs.mkdirSync(made);
  fs.chmodSync(made, 0o755); // whatever the umask
  for (const dir of [path.join(root, 'store'), made]) {
    createStore(dir);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700, dir);
    assert.equal(fs.statSync(path.join(dir, 'salt')).mode & 0o777, 0o600, dir);
  }
});

test('a forget answers ok, also for a key the store never saw, and leaves only the fence', async (t) => {
  const { dir, store } = open(t);
  await store.journalPost(snap([row(1)], { reason: 'chunk' }), 100);
  assert.deepEqual(await store.journalForget(SID), { status: 200, json: { ok: true } });
  assert.deepEqual(await store.journalForget('nx-never-seen'), { status: 200, json: { ok: true } });
  assert.deepEqual(filesIn(dir).filter((p) => p !== 'salt').map((p) => path.basename(p)), ['fence.json', 'fence.json']);
});

test('after a forget an older row is dropped and a newer one kept', async (t) => {
  const { dir, store } = open(t);
  const future = Date.now() + 60000; // a row stamped later than the server's clock sets the fence
  await store.journalPost(snap([row(future)], { reason: 'chunk' }), 100);
  await store.journalForget(SID);
  // An older tab sends the erased rows back: nothing of them is kept.
  assert.deepEqual((await store.journalPost(snap([row(1), row(future)], { reason: 'chunk' }), 100)).json, { ok: true });
  assert.deepEqual(filesIn(dir).filter((p) => p !== 'salt').map((p) => path.basename(p)), ['fence.json']);
  await store.journalPost(snap([row(future), row(future + 1)], { reason: 'chunk' }), 100);
  assert.deepEqual(lines(dir, 'archive.ndjson').map((l) => JSON.parse(l).t), [future + 1]);
});

test('a second forget never moves the fence back', async (t) => {
  const { dir, store } = open(t);
  const future = Date.now() + 60000; // a phone clock ahead of the server's
  await store.journalPost(snap([row(future)], { reason: 'chunk' }), 100);
  await store.journalForget(SID);
  await store.journalForget(SID); // the page's "try erasing again"
  await store.journalPost(snap([row(future - 1000)], { reason: 'chunk' }), 100);
  assert.equal(only(dir, 'archive.ndjson'), undefined);
});

test('a forget also fences rows only the live snapshot held', async (t) => {
  const { dir, store } = open(t);
  const future = Date.now() + 60000;
  await store.journalPost(snap([row(future)]), 100);
  await store.journalForget(SID);
  await store.journalPost(snap([row(future)], { reason: 'chunk' }), 100);
  assert.equal(only(dir, 'archive.ndjson'), undefined);
});

test('a dream checkpoint with notes off writes its snapshot after a forget, and nothing that grows', async (t) => {
  const { dir, store } = open(t);
  await store.journalForget(SID);
  assert.deepEqual((await store.journalPost(snap([], { reason: 'dream' }), 100)).json, { ok: true, archived: true });
  await store.journalPost(snap([], { reason: 'dream' }), 100);
  assert.deepEqual(filesIn(dir).filter((p) => p !== 'salt').map((p) => path.basename(p)).sort(), ['fence.json', 'live.json']);
});

test('episode lines are kept only when redacted and whole, and a forget fences them', async (t) => {
  const { dir, store } = open(t);
  const ep = (t, more = {}) => JSON.stringify({ kind: 'turn', t, prov: { redacted: true }, ...more });
  const body = [ep(1), ep(2, { prov: { redacted: false } }), ep(3, { prov: undefined }), ep(4, { kind: undefined }), '{"kind":', ep(5)].join('\n') + '\n';
  assert.deepEqual(await store.episodesPost('ep-key', ep(1, { prov: { redacted: false } }) + '\n'), { status: 200, json: { ok: true } });
  assert.deepEqual(filesIn(dir), ['salt']); // a batch with nothing to keep writes nothing
  assert.deepEqual(await store.episodesPost('ep-key', body), { status: 200, json: { ok: true } });
  assert.deepEqual(lines(dir, 'lines.ndjson').map((l) => JSON.parse(l).t), [1, 5]);
  assert.equal((await store.episodesPost('', body)).status, 400);
  assert.deepEqual(await store.episodesForget('ep-key'), { status: 200, json: { ok: true } });
  await store.episodesPost('ep-key', ep(5) + '\n' + ep(Date.now() + 60000) + '\n');
  assert.equal(lines(dir, 'lines.ndjson').length, 1);
});

test('a write past the store cap is refused with 507', async (t) => {
  const { store } = open(t, { maxStore: 600 });
  assert.equal((await store.journalPost(snap([row(1)], { reason: 'chunk' }), 100)).status, 200);
  assert.equal((await store.journalPost(snap([row(2)], { reason: 'chunk' }), 500)).status, 507);
  assert.equal((await store.episodesPost('ep', 'x'.repeat(500))).status, 507);
});

test('a forget waits for a post to the same creature that is still being written', async (t) => {
  const { dir, store } = open(t);
  const post = store.journalPost(snap([row(Date.now() + 60000)], { reason: 'chunk' }), 100);
  const forget = store.journalForget(SID);
  await Promise.all([post, forget]);
  assert.deepEqual(filesIn(dir).filter((p) => p !== 'salt').map((p) => path.basename(p)), ['fence.json']);
});
