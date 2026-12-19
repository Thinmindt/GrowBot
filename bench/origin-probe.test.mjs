// Run: node --test bench/origin-probe.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probe } from './origin-probe.mjs';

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
  const run = (slug) => probe(slug, { base: `http://127.0.0.1:${or.address().port}/api/v1`, key: 'test-key', list });
  return { run, seen, read: () => fs.readFileSync(list, 'utf8') };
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
