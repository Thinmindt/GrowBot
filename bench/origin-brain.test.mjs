// Run: node --test bench/origin-brain.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { TAGS, errorFor, translate, callBrain } from './origin-brain.mjs';
import { CONFIG_SLUG } from './origin-server.mjs';

const PAGE = fs.readFileSync(fileURLToPath(new URL('../app/v3/next.html', import.meta.url)), 'utf8');
const MAP = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./origin-brain-map.json', import.meta.url)), 'utf8'));
const ENTRY = { model: 'mm-flash', effort: 'reasoning_effort', responseFormat: 'pass' };
const MSGS = [{ role: 'user', content: 'hi' }];

// What the page sends (next.html:6596, _mkBody), with a provider pin as it sends for some slugs.
const pageBody = (more = {}) => ({
  model: 'google/gemini-3.8-flash',
  max_tokens: 256,
  messages: MSGS,
  reasoning: { effort: 'low' },
  response_format: { type: 'json_object' },
  provider: { order: ['x'], allow_fallbacks: true },
  ...more,
});

test('the body loses its provider pin and gets the map entry\'s model and reasoning setting', () => {
  assert.deepEqual(translate(pageBody({ stream: true }), ENTRY), {
    model: 'mm-flash',
    max_tokens: 256,
    messages: MSGS,
    reasoning_effort: 'low',
    response_format: { type: 'json_object' },
    stream: true,
  });
  const nested = translate(pageBody(), { ...ENTRY, effort: 'reasoning', responseFormat: 'drop' });
  assert.deepEqual(nested.reasoning, { effort: 'low' });
  assert.equal('response_format' in nested, false);
  const dropped = translate(pageBody(), { ...ENTRY, effort: 'drop' });
  assert.equal('reasoning' in dropped || 'reasoning_effort' in dropped, false);
  for (const effort of ['reasoning_effort', 'reasoning']) {
    const off = translate(pageBody({ reasoning: { enabled: false } }), { ...ENTRY, effort });
    assert.equal('reasoning' in off || 'reasoning_effort' in off, false, effort);
  }
});

test('the shipped map knows the slug the config sends', () => {
  assert.ok(MAP[CONFIG_SLUG].model);
});

// The page's own patterns, each read from the line that holds it, so a change to the page fails here.
const PATTERNS = [
  /out_of_credits|rate_limited|model_too_pricey|model_required|daily_limit|house_quota_exhausted|metering_unavailable|route_unverifiable|wall_cap/, // gate words, next.html:7726
  /out_of_credits|rate_limited|model_too_pricey|daily_limit|house_quota_exhausted|metering_unavailable/, // no blind retry, :7840
  /reasoning is mandatory|cannot be disabled/i, // :7833, :7899
  /\b429\b/, // eases off 15 s, :13297
  /free-models-per-day/, // :13272
  /model_too_pricey/, // removes the brain pick, :13266
  /wall_cap/, // :13275
  /\bHTTP 403\b.*key limit exceeded/i, // :13278
  /^HTTP (404|400|502|503)/, // blind retry on a picture turn, :7839
];

test('no error the adapter gives matches a page pattern it is not meant to', () => {
  for (const re of PATTERNS) assert.ok(PAGE.includes(re.source), 'the page no longer holds ' + re);
  const upstreams = [400, 401, 402, 403, 404, 408, 409, 422, 429, 500, 502, 503, 504];
  // Every answer the adapter gives: one per upstream status, and its own setup fault.
  const answers = [...upstreams.map((s) => [s, errorFor(s)]), ['setup', { status: 500, tag: 'brain_setup' }]];
  assert.deepEqual(new Set(answers.map(([, a]) => a.tag)), new Set(TAGS));
  for (const [upstream, { status, tag }] of answers) {
    assert.ok([500, 502, 429].includes(status), `${upstream} -> ${status}`);
    // What the page builds from it: "HTTP <status> <tag>" (next.html:7800), and the raw body (:7890).
    const message = `HTTP ${status} ${tag}`;
    const bodyText = JSON.stringify({ error: tag });
    const meant = { 429: [/\b429\b/], 502: [/^HTTP (404|400|502|503)/] }[status] || [];
    for (const re of PATTERNS) {
      if (meant.some((m) => m.source === re.source)) continue;
      assert.ok(!re.test(message) && !re.test(bodyText), `${upstream}: "${message}" matches ${re}`);
    }
  }
  assert.deepEqual([400, 404, 422].map((s) => errorFor(s).status), [502, 502, 502]); // a refused shape: the picture retry
  assert.deepEqual(errorFor(429), { status: 429, tag: 'brain_busy' }); // eases off, and the stream lane does not retry
  assert.deepEqual([401, 403, 500, 503].map((s) => errorFor(s).status), [500, 500, 500, 500]);
});

// A stand-in for Mammouth, and a server that hands every request to callBrain.
async function rig(t, upstream, { key = 'test-key', map = { 'google/gemini-3.8-flash': ENTRY } } = {}) {
  const seen = [];
  const mm = http.createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    seen.push({ path: req.url, headers: req.headers, body: JSON.parse(text) });
    upstream(req, res);
  });
  await new Promise((r) => mm.listen(0, '127.0.0.1', r));
  t.after(() => mm.close());
  const notes = [];
  const front = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const note = {};
    notes.push(note);
    callBrain(res, raw, { stream: req.url === '/stream', map, base: `http://127.0.0.1:${mm.address().port}/v1`, key, note });
  });
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  t.after(() => front.close());
  return { port: front.address().port, seen, notes };
}

function post(port, body, { path = '/', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', agent: false, headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

test('a buffered call goes to Mammouth with only the key, and its answer comes back as sent', async (t) => {
  const reply = { choices: [{ message: { content: '{"say":"hi"}' } }], usage: { total_tokens: 9 } };
  const { port, seen } = await rig(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'x-gb-bld': 'abc' });
    res.end(JSON.stringify(reply));
  });
  const res = await post(port, pageBody(), { headers: { 'x-pb-device': 'tok', 'x-openrouter-key': 'own', cookie: 'c=1', origin: 'https://o' } });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.text), reply);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal(res.headers['x-gb-bld'], undefined);
  assert.equal(seen[0].path, '/v1/chat/completions');
  assert.equal(seen[0].headers.authorization, 'Bearer test-key');
  for (const h of ['x-pb-device', 'x-openrouter-key', 'cookie', 'origin']) assert.equal(seen[0].headers[h], undefined, h);
  assert.equal(seen[0].body.model, 'mm-flash');
  assert.equal(seen[0].body.provider, undefined);
});

test('a refusal from Mammouth reaches the page as a bare tag, never its wording', async (t) => {
  const { port, notes } = await rig(t, (req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Reasoning is mandatory for this endpoint and cannot be disabled' } }));
  });
  const res = await post(port, pageBody());
  assert.equal(res.status, 502);
  assert.equal(res.text, '{"error":"brain_refused"}');
  assert.equal(notes[0].up, 400); // the upstream status goes to the log line only
});

test('an unknown slug, a missing key, or a body that is not JSON is the adapter\'s own fault: 500', async (t) => {
  const { port, seen } = await rig(t, () => assert.fail('no call'));
  assert.equal((await post(port, pageBody({ model: 'some/other-model' }))).text, '{"error":"brain_setup"}');
  assert.equal((await post(port, '{')).text, '{"error":"brain_setup"}');
  const noKey = await rig(t, () => assert.fail('no call'), { key: '' });
  const res = await post(noKey.port, pageBody());
  assert.deepEqual([res.status, res.text], [500, '{"error":"brain_setup"}']);
  assert.equal(seen.length, 0);
});

test('Mammouth out of reach is 500 brain_down', async (t) => {
  const front = http.createServer(async (req, res) => {
    for await (const c of req);
    callBrain(res, JSON.stringify(pageBody()), { map: { 'google/gemini-3.8-flash': ENTRY }, base: 'http://127.0.0.1:9/v1', key: 'k', note: {} });
  });
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  t.after(() => front.close());
  const res = await post(front.address().port, '');
  assert.deepEqual([res.status, res.text], [500, '{"error":"brain_down"}']);
});

test('a stream is passed on as it arrives, frame by frame', async (t) => {
  let sendNext;
  const { port } = await rig(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n');
    sendNext = () => res.end('data: {"choices":[{"delta":{"content":"b"}}]}\n\ndata: [DONE]\n\n');
  });
  const res = await new Promise((resolve) => {
    http.request({ host: '127.0.0.1', port, path: '/stream', method: 'POST', agent: false }, resolve).end(JSON.stringify(pageBody({ stream: true })));
  });
  assert.equal(res.headers['content-type'], 'text/event-stream');
  assert.equal(res.headers['cache-control'], 'no-cache, no-transform');
  const [first] = await once(res, 'data'); // arrives while Mammouth is still holding the rest
  assert.match(String(first), /"content":"a"/);
  sendNext();
  let rest = '';
  for await (const c of res) rest += c;
  assert.match(rest, /"content":"b"[\s\S]*\[DONE\]/);
});

test('when the phone gives up, the call to Mammouth is dropped', async (t) => {
  let upstreamClosed;
  const closed = new Promise((r) => (upstreamClosed = r));
  const { port } = await rig(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {}\n\n');
    res.on('close', upstreamClosed);
  });
  const req = http.request({ host: '127.0.0.1', port, path: '/stream', method: 'POST', agent: false });
  req.end(JSON.stringify(pageBody({ stream: true })));
  const [res] = await once(req, 'response');
  await once(res, 'data');
  req.destroy();
  await closed;
});
