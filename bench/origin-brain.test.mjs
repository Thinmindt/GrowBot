// Run: node --test bench/origin-brain.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { TAGS, OPENROUTER_BASE, errorFor, upstreamBody, callBrain, modelCatalog } from './origin-brain.mjs';
import { CONFIG_SLUG } from './origin-server.mjs';
import { capture, EAR } from './openrouter-capture.mjs';

const PAGE = fs.readFileSync(fileURLToPath(new URL('../app/v3/next.html', import.meta.url)), 'utf8');
const MAP = JSON.parse(fs.readFileSync(fileURLToPath(new URL('./origin-brain-map.json', import.meta.url)), 'utf8'));
const CAPTURE = fileURLToPath(new URL('./fixtures/openrouter/capture.json', import.meta.url));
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

test('the shipped list has the slug the config sends', () => {
  assert.ok(Object.hasOwn(MAP, CONFIG_SLUG));
});

// A slug is safe with reasoning as the page sends it when the page seeds its effort (so it never
// sends `reasoning: {enabled: false}` there), when a call with reasoning off was recorded as 200, when
// OpenRouter's catalogue said on a given date that its reasoning is optional, or when its entry names
// an effort the origin sends instead of off ("none" is off under another name, so it does not count).
function unsafeSlugs(map, seed) {
  const date = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d);
  const off = (r) => r?.status === 200 && r.reasoning?.enabled === false && date(r.date);
  const optional = (c) => c?.reasoning === 'optional' && date(c.date);
  const effort = (e) => typeof e === 'string' && e !== '' && e !== 'none';
  return Object.keys(map).filter((slug) => {
    const e = map[slug];
    return !seed.includes(slug) && !off(e.recorded) && !optional(e.catalogue) && !effort(e.effort);
  });
}

test('every listed slug is seeded by the page, recorded or catalogued with reasoning off, or names an effort', () => {
  const seed = JSON.parse(PAGE.match(/var _seed=(\[[^\]]*\]);/)[1]); // next.html:6971
  seed.push(PAGE.match(/\/\*GLM-DEFAULT\{\*\/ if\(!o\["([^"]+)"\]\)/)[1]); // the page's other seed, same line
  assert.deepEqual(unsafeSlugs(MAP, seed), []);
  const recorded = { status: 200, reasoning: { enabled: false }, date: '2026-12-15' };
  const catalogue = { reasoning: 'optional', date: '2026-12-15' };
  const map = { [seed[0]]: {}, 'x/unseeded': {}, 'x/recorded': { recorded }, 'x/catalogue': { catalogue }, 'x/effort': { effort: 'low' }, 'x/none': { effort: 'none' } };
  assert.deepEqual(unsafeSlugs(map, seed), ['x/unseeded', 'x/none']);
});

test('the dial\'s catalog is the list in its order, with the page\'s fields from each entry, and never a price, a callEst or a free slug', () => {
  const map = {
    'x/plain': {},
    'x/named': { name: 'Named', intel: 42, reasoning: true, mandatory: true, efforts: ['low', 'high'], pp: 0.000001, cp: 0.000004, callEst: 0 },
    'x/gratis:free': {},
    'x/by-hand': { hand: true, recorded: { status: 200, reasoning: { enabled: false }, date: '2026-12-19' } },
  };
  const { simple, all } = modelCatalog(map);
  assert.deepEqual(JSON.parse(JSON.stringify(simple)), [
    { id: 'x/plain' },
    { id: 'x/named', name: 'Named', intel: 42, reasoning: true, mandatory: true, efforts: ['low', 'high'] },
    { id: 'x/by-hand', name: 'hand: x/by-hand' },
  ]);
  assert.equal(all, simple);
});

// The page's ear call (next.html:8668-8670), read in its own form: the slug, the token limit when it
// is not asked about music, no reasoning, a text part and the clip as a wav.
const EAR_CALL = /var body=\{model:"([^"]+)",max_tokens:\/\*MUSIC-DESC\{\*\/[^/]*\/\*\}MUSIC-DESC\*\/(\d+),messages:\[\{role:"user",content:\[ *(?:\/\/[^\n]*)?\n\s*\{type:"text",text:prompt\},\n\s*\{type:"input_audio",input_audio:\{data:[^,]*,format:"wav"\}\}\]\}\]\};/;

test('the capture\'s ear call is the page\'s, and the list has its slug', () => {
  const page = PAGE.match(EAR_CALL);
  assert.ok(page, 'the page builds its ear call in another form');
  // A part added on the line that holds the comment is another form too.
  assert.equal(PAGE.replace('content:[   // NO reasoning', 'content:[{type:"text",text:SYS},   // NO reasoning').match(EAR_CALL), null);
  assert.deepEqual([EAR.model, EAR.max_tokens], [page[1], Number(page[2])]);
  assert.deepEqual(Object.keys(EAR).sort(), ['max_tokens', 'messages', 'model']);
  assert.deepEqual(EAR.messages[0].content.map((part) => part.input_audio?.format ?? part.type), ['text', 'wav']);
  assert.ok(Object.hasOwn(MAP, EAR.model), EAR.model);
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
  assert.deepEqual([500, 503].map((s) => errorFor(s).status), [500, 500]);
});

test('the no-training and zero-retention fields are set over whatever provider routing the page sent', () => {
  const { provider: _, ...plain } = pageBody();
  assert.deepEqual(upstreamBody(plain).provider, { data_collection: 'deny', zdr: true });
  // The picture-memory compare's own provider (next.html:7796).
  assert.deepEqual(upstreamBody(pageBody({ provider: { require_parameters: true, data_collection: 'deny' } })).provider, {
    require_parameters: true,
    data_collection: 'deny',
    zdr: true,
  });
  const asked = { order: ['a'], allow_fallbacks: false, ignore: ['b'], require_parameters: true, data_collection: 'allow', zdr: false };
  assert.deepEqual(upstreamBody(pageBody({ provider: asked })).provider, { ...asked, data_collection: 'deny', zdr: true });
});

// Closes a test server with its open connections, which close() alone leaves waiting.
function shut(server) {
  server.closeAllConnections();
  server.close();
}

// A stand-in for OpenRouter, and a server that hands every request to callBrain.
async function rig(t, upstream, { key = 'test-key', map = { 'google/gemini-3.8-flash': {} } } = {}) {
  const seen = [];
  const or = http.createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    seen.push({ method: req.method, path: req.url, headers: req.headers, body: JSON.parse(text) });
    upstream(req, res);
  });
  await new Promise((r) => or.listen(0, '127.0.0.1', r));
  t.after(() => shut(or));
  const notes = [];
  const front = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const note = {};
    notes.push(note);
    // A throw answers 500 here, so a broken adapter fails its test instead of leaving it waiting.
    callBrain(res, raw, { stream: req.url === '/stream', map, base: `http://127.0.0.1:${or.address().port}/api/v1`, key, note }).catch(() => {
      res.writeHead(500);
      res.end('rig: callBrain threw');
    });
  });
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  t.after(() => shut(front));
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

const ok = (req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{}');
};

test('a buffered and a streamed call reach OpenRouter\'s chat completions with the key and the content type, and none of the page\'s headers', async (t) => {
  assert.equal(OPENROUTER_BASE, 'https://openrouter.ai/api/v1');
  const { port, seen } = await rig(t, ok);
  const pageHeaders = { 'x-pb-device': 'PAGE-1', 'x-openrouter-key': 'PAGE-2', cookie: 'PAGE-3', origin: 'https://PAGE-4', referer: 'https://PAGE-5/', 'user-agent': 'PAGE-6' };
  await post(port, pageBody(), { headers: pageHeaders });
  await post(port, pageBody({ stream: true }), { path: '/stream', headers: pageHeaders });
  // What fetch adds to every request on its own; the adapter's are the other two.
  const transport = ['accept', 'accept-encoding', 'accept-language', 'connection', 'content-length', 'host', 'sec-fetch-mode', 'user-agent'];
  for (const s of seen) {
    assert.deepEqual([s.method, s.path], ['POST', '/api/v1/chat/completions']);
    assert.deepEqual(Object.keys(s.headers).filter((h) => !transport.includes(h)).sort(), ['authorization', 'content-type']);
    assert.equal(s.headers.authorization, 'Bearer test-key');
    assert.equal(s.headers['content-type'], 'application/json');
    assert.doesNotMatch(JSON.stringify(s.headers), /PAGE-/);
  }
  assert.equal(seen.length, 2);
});

test('only the listed body keys go upstream, each as the page sent it', async (t) => {
  const { port, seen } = await rig(t, ok);
  const sent = pageBody({ stream: true, plugins: [{ id: 'web' }], models: ['x/other'], transforms: ['middle-out'] });
  await post(port, sent, { path: '/stream' });
  const up = seen[0].body;
  assert.deepEqual(Object.keys(up).sort(), ['max_tokens', 'messages', 'model', 'provider', 'reasoning', 'response_format', 'stream']);
  for (const k of ['model', 'max_tokens', 'messages', 'reasoning', 'response_format', 'stream']) assert.deepEqual(up[k], sent[k], k);
  assert.deepEqual(up.provider, { ...sent.provider, data_collection: 'deny', zdr: true });
});

test('a listed effort replaces reasoning off and nothing else', async (t) => {
  const map = { 'x/needs-effort': { effort: 'low' }, 'x/plain': {} };
  const { port, seen } = await rig(t, ok, { map });
  const off = { enabled: false };
  await post(port, pageBody({ model: 'x/needs-effort', reasoning: off })); // a think, or a dream while DREAM_DEEP is off
  await post(port, pageBody({ model: 'x/needs-effort', reasoning: { effort: 'medium' } })); // an effort the page chose
  await post(port, pageBody({ model: 'x/plain', reasoning: off }));
  assert.deepEqual(seen.map((s) => s.body.reasoning), [{ effort: 'low' }, { effort: 'medium' }, off]);
});

test('a buffered answer comes back as sent, without OpenRouter\'s own headers', async (t) => {
  const reply = { choices: [{ message: { content: '{"say":"hi"}' }, finish_reason: 'stop' }], usage: { total_tokens: 9, cost: 0.0001 } };
  const { port } = await rig(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'x-gb-bld': 'abc' });
    res.end(JSON.stringify(reply));
  });
  const res = await post(port, pageBody());
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.text), reply);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal(res.headers['x-gb-bld'], undefined);
});

test('a refusal from OpenRouter reaches the page as a bare tag, never its wording', async (t) => {
  const { port, notes } = await rig(t, (req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Reasoning is mandatory for this endpoint and cannot be disabled' } }));
  });
  const res = await post(port, pageBody());
  assert.equal(res.status, 502);
  assert.equal(res.text, '{"error":"brain_refused"}');
  assert.equal(notes[0].up, 400); // the upstream status goes to the log line only
});

// The ear's body (next.html:8668-8670), as the capture sends it: no reasoning, a text part and a wav part.
const EAR_SLUG = EAR.model;
const earBody = (model = EAR_SLUG) => ({ ...EAR, model });

test('a refused call that carries a sound clip is a plain-text 503, so the page counts the ear as deaf; a refused picture, or a busy or failing ear, stays JSON', async (t) => {
  let status;
  const { port } = await rig(t, (req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end('{"error":{"message":"audio input is not supported"}}');
  }, { map: { [EAR_SLUG]: {} } });
  for (const [why, model, upstream] of [['refused', EAR_SLUG, 400], ['unlisted', 'x/deaf', 200]]) {
    status = upstream;
    const res = await post(port, earBody(model));
    assert.equal(res.status, 503, why);
    assert.match(res.headers['content-type'], /^text\/plain/, why);
    assert.throws(() => JSON.parse(res.text), why); // the page's r.json() fails: a strike, and a listen row with skip "err"
  }
  // A refused picture turn (next.html:12909) stays brain_refused, so the page asks again without it.
  const picture = { ...EAR, messages: [{ role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AA' } }] }] };
  // A busy or failing ear clears on its own. As JSON it gives an empty name and no strike
  // (next.html:8732), so two of them do not turn the ear off until the page reloads (:8714).
  for (const [why, body, upstream, answered] of [
    ['picture', picture, 400, [502, '{"error":"brain_refused"}']],
    ['busy', earBody(), 429, [429, '{"error":"brain_busy"}']],
    ['down', earBody(), 500, [500, '{"error":"brain_down"}']],
  ]) {
    status = upstream;
    const res = await post(port, body);
    assert.deepEqual([res.status, res.text], answered, why);
  }
});

test('a bad key, no credits or the key\'s own limit (401, 402, 403) each reach the page as exactly 500 brain_down', async (t) => {
  let status;
  const { port, notes } = await rig(t, (req, res) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: status, message: 'Insufficient credits' } }));
  });
  for (status of [401, 402, 403]) {
    const res = await post(port, pageBody());
    assert.deepEqual([res.status, res.text], [500, '{"error":"brain_down"}'], String(status));
  }
  assert.deepEqual(notes.map((n) => n.up), [401, 402, 403]);
});

test('an unlisted slug, a missing key, or a body that is not JSON is the adapter\'s own fault: 500', async (t) => {
  const { port, seen } = await rig(t, ok);
  for (const model of ['some/other-model', 'constructor']) {
    assert.equal((await post(port, pageBody({ model }))).text, '{"error":"brain_setup"}', model);
  }
  assert.equal((await post(port, '{')).text, '{"error":"brain_setup"}');
  const noKey = await rig(t, ok, { key: '' });
  const res = await post(noKey.port, pageBody());
  assert.deepEqual([res.status, res.text], [500, '{"error":"brain_setup"}']);
  assert.deepEqual([seen.length, noKey.seen.length], [0, 0]);
});

test('a provider that is not an object is 500 brain_setup, and nothing is sent', async (t) => {
  const { port, seen } = await rig(t, ok);
  for (const provider of ['Google', ['Google']]) {
    const res = await post(port, pageBody({ provider }));
    assert.deepEqual([res.status, res.text], [500, '{"error":"brain_setup"}'], JSON.stringify(provider));
  }
  assert.equal(seen.length, 0);
});

test('a body with no messages list is 500 brain_setup, and nothing is sent', async (t) => {
  const { port, seen } = await rig(t, ok);
  const { messages: _, ...noMessages } = pageBody();
  for (const body of [noMessages, pageBody({ messages: 'hi' }), null]) {
    const res = await post(port, body);
    assert.deepEqual([res.status, res.text], [500, '{"error":"brain_setup"}'], JSON.stringify(body));
  }
  assert.equal(seen.length, 0);
});

test('OpenRouter out of reach is 500 brain_down, for the ear too', async (t) => {
  const front = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    callBrain(res, raw, { map: { 'google/gemini-3.8-flash': {}, [EAR_SLUG]: {} }, base: 'http://127.0.0.1:9/api/v1', key: 'k', note: {} });
  });
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  t.after(() => front.close());
  for (const body of [pageBody(), earBody()]) {
    const res = await post(front.address().port, body);
    assert.deepEqual([res.status, res.text], [500, '{"error":"brain_down"}'], body.model);
  }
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
  const [first] = await once(res, 'data'); // arrives while OpenRouter is still holding the rest
  assert.match(String(first), /"content":"a"/);
  sendNext();
  let rest = '';
  for await (const c of res) rest += c;
  assert.match(rest, /"content":"b"[\s\S]*\[DONE\]/);
});

test('when the phone gives up, the call to OpenRouter is dropped', async (t) => {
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

// What the page reads of OpenRouter's answers, pinned on a capture (bench/openrouter-capture.mjs):
// all three answered 200; content, which must not be empty (an empty reply is a failed turn,
// next.html:7801-7809), finish_reason and usage (:6937-6942); for the stream the data lines,
// delta.content and the end marker (:7922-7924); and for the ear the name and its cost (:8679-8681).
function assertPageReads({ date, buffered, stream, ear }) {
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual([buffered.status, stream.status, ear.status], [200, 200, 200]);
  const heard = JSON.parse(ear.text);
  assert.ok(typeof heard.choices[0].message.content === 'string' && heard.choices[0].message.content.trim(), 'the ear named nothing');
  assert.equal(typeof heard.usage.cost, 'number', 'ear cost');
  const { choices, usage } = JSON.parse(buffered.text);
  assert.ok(typeof choices[0].message.content === 'string' && choices[0].message.content, 'empty reply');
  assert.equal(typeof choices[0].finish_reason, 'string');
  for (const k of ['cost', 'prompt_tokens', 'completion_tokens', 'total_tokens']) assert.equal(typeof usage[k], 'number', k);

  const data = stream.text.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
  assert.equal(data.at(-1), '[DONE]');
  const frames = data.slice(0, -1).map((d) => JSON.parse(d));
  assert.ok(frames.some((f) => typeof f.choices?.[0]?.delta?.content === 'string' && f.choices[0].delta.content));
}

test('the recorded OpenRouter answers still carry what the page reads', { skip: !fs.existsSync(CAPTURE) && 'no capture yet: see "The contract" in bench/README.md' }, () => {
  assertPageReads(JSON.parse(fs.readFileSync(CAPTURE, 'utf8')));
});

// In OpenRouter's shapes, made up for the stand-in: an answer the page can use, and one it cannot.
const BUFFERED = (content) =>
  JSON.stringify({
    id: 'gen-1',
    provider: 'Google',
    choices: [{ index: 0, finish_reason: content ? 'stop' : 'length', message: { role: 'assistant', content } }],
    usage: { prompt_tokens: 20, completion_tokens: 9, total_tokens: 29, cost: 0.00002 },
  });
const STREAM = [': OPENROUTER PROCESSING', 'data: {"choices":[{"delta":{"content":"{\\"say\\":"}}]}', 'data: {"choices":[{"delta":{"content":"\\"hi\\"}"},"finish_reason":"stop"}]}', 'data: [DONE]', ''].join('\n\n');

test('the capture sends the spoken turn and the ear\'s clip as the origin does and records what the pin reads', async (t) => {
  const seen = [];
  const or = http.createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    const body = JSON.parse(text);
    seen.push({ path: req.url, auth: req.headers.authorization, body });
    res.writeHead(200, { 'content-type': body.stream ? 'text/event-stream' : 'application/json' });
    res.end(body.stream ? STREAM : BUFFERED(body.model === EAR.model ? 'a steady electronic beep' : '{"say":"hello there friend"}'));
  });
  await new Promise((r) => or.listen(0, '127.0.0.1', r));
  t.after(() => or.close());
  const base = `http://127.0.0.1:${or.address().port}/api/v1`;

  const record = await capture(base, 'test-key');
  assertPageReads(record);
  assert.deepEqual(seen.map((s) => [s.path, s.auth, s.body.model, s.body.stream]), [
    ['/api/v1/chat/completions', 'Bearer test-key', CONFIG_SLUG, undefined],
    ['/api/v1/chat/completions', 'Bearer test-key', CONFIG_SLUG, true],
    ['/api/v1/chat/completions', 'Bearer test-key', EAR_SLUG, undefined],
  ]);
  for (const s of seen) assert.deepEqual(s.body.provider, { data_collection: 'deny', zdr: true });
  // The ear's call as the page makes it: no reasoning, and the clip as a wav.
  assert.deepEqual([seen[2].body.reasoning, seen[2].body.messages], [undefined, EAR.messages]);
  assert.equal(Buffer.from(EAR.messages[0].content[1].input_audio.data, 'base64').subarray(0, 4).toString(), 'RIFF');

  // A capture the page could not use fails the pin: an empty reply or name, or an answer that is not a 200.
  assert.throws(() => assertPageReads({ ...record, buffered: { status: 200, text: BUFFERED('') } }), /empty reply/);
  assert.throws(() => assertPageReads({ ...record, ear: { status: 200, text: BUFFERED('') } }), /named nothing/);
  assert.throws(() => assertPageReads({ ...record, buffered: { status: 402, text: '{"error":{"code":402}}' } }), /200/);
});
