#!/usr/bin/env node
/**
 * The creature origin (zero dependencies, Node 18+).
 *
 * Serves GrowBot's page (app/, unchanged) from an origin the operator holds, so a creature's
 * page, journal and brain run on this computer instead of growbot.dev. It listens on 127.0.0.1
 * only and sits behind `tailscale serve` on its own HTTPS port (never Funnel). It answers the
 * page's /api calls: fixed answers for config and device, the journal and episodes store
 * (origin-store.mjs), walk recordings (origin-walks.mjs), the brain's lanes through OpenRouter and the
 * brain dial's catalog of the listed models (origin-brain.mjs), dream pictures on OpenRouter's Images API (origin-dream-art.mjs), the dream painter pick from the phone's settings
 * screen and hearing through a local whisper server. Everything else under /api answers 501.
 * The painter pick's only guard is the Origin check in `guard`, which stops only other sites' pages in
 * a browser: any device on the tailnet, or program on this computer, that sends the origin's own Origin
 * header can change the pick. See bench/README.md, "The creature origin".
 *
 * Usage:
 *   ORIGIN_URL=https://<machine>.<tailnet>.ts.net:8443 ORIGIN_PORT=8791 ORIGIN_STORE_DIR=~/growbot-origin-store \
 *   WHISPER_URL=http://127.0.0.1:8178/inference node bench/origin-server.mjs
 *   with OPENROUTER_API_KEY in the environment. Optional: ORIGIN_APP_DIR (default app/),
 *   ORIGIN_THIRD_PARTY_DIR (default bench/third-party), ORIGIN_BRAIN_MAP (default bench/origin-brain-map.json),
 *   DREAM_ART_PAINTER (an OpenRouter image model, default google/gemini-3.1-flash-image, or off), the
 *   painter when there is no pick from the painter list (bench/origin-use.mjs or the phone) if it is on that list,
 *   and off whatever the pick. ORIGIN_WALK_DIR (an existing folder, the watch filter's raw folder) turns walk
 *   recordings on.
 *   The tests set ORIGIN_PAINTER_PICK to keep their pick apart from the checkout's; on the box it stays
 *   unset, since bench/origin-use.mjs writes only bench/origin-painter-pick.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createStore } from './origin-store.mjs';
import { createWalks } from './origin-walks.mjs';
import { callBrain, modelCatalog, OPENROUTER_BASE } from './origin-brain.mjs';
import { dreamArt, painterFor, pickable, pickPainter, createArtGuard, loadPrompt, PAINTERS, PICK, PROMPT_FILE } from './origin-dream-art.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The slug the config names for every lane. The page has it seeded to reasoning effort low, so it
// never learns "reasoning is mandatory" from an error and writes that to storage for good.
export const CONFIG_SLUG = 'google/gemini-3.8-flash';

// Body caps, counted while reading. The journal's is the cap the page itself writes for (81,920).
export const CAPS = { journal: 81920, episodes: 1024 * 1024, brain: 8 * 1024 * 1024, hearing: 10 * 1024 * 1024, art: 16 * 1024, painter: 1024, walk: 10 * 1024 * 1024 };

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.mp4': 'video/mp4',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.tflite': 'application/octet-stream',
};

// Scripts and workers only from this origin: the page's own inline code, modules, wasm and
// workers run, and the third-party tracker the page loads does not. Fonts, styles, images,
// fetches, the relay socket, camera and microphone are untouched. `same-origin` keeps the
// machine name out of the Referer that Google Fonts gets (not `no-referrer`, which can make a
// browser send `Origin: null` on the page's own writes).
const HEADERS = {
  'Content-Security-Policy': "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; worker-src 'self' blob:",
  'Referrer-Policy': 'same-origin',
};

// The page runs with redaction off on these names, so the origin is never one of them.
export function originRefusal(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'ORIGIN_URL is not a URL';
  }
  if (u.protocol !== 'https:') return 'ORIGIN_URL must be https';
  const name = u.hostname; // URL lowercases it
  if (name === 'localhost' || name === '127.0.0.1' || name.endsWith('.local')) return `the page turns redaction off on ${name}`;
  return null;
}

// Before any routing. The Host check stops a DNS-rebinding page reading the creature's files; the
// Origin checks stop any other site open on a tailnet device from writing or reading the API. A
// write with no Origin, or `Origin: null`, is refused; OPTIONS is never answered with permission.
export function guard({ method, host, origin }, opts) {
  if (host !== opts.host) return { status: 403, text: 'Forbidden host' };
  const write = method !== 'GET' && method !== 'HEAD';
  if (write && origin !== opts.origin) return { status: 403, text: 'Forbidden origin' };
  if (!write && origin !== undefined && origin !== opts.origin) return { status: 403, text: 'Forbidden origin' };
  return null;
}

// The dream painter as the settings screen's painter row draws it: painterFor's slug and source, or its
// cause when there is none, without the painter itself, and the `choices` a pick may name.
export function painterAnswer({ painter, ...named }, choices) {
  return { ...named, choices };
}

// Exactly eleven keys. `updatedAt` must be there and nonzero: the page reads its fleet flags only
// from an answer that has it. `da` is 1 while there is a painter: the page loads its dream stage on
// the next load after it stores that. `painter` is painterAnswer's, for the settings screen's painter
// row (`fallback` is the brain's). `walklog` is 1 while there is a folder for walk recordings: the page
// then records every walk and posts it to /api/walk. `vmcompare` keeps picture compares on the waking
// model. Never `raw` (redaction off on any origin), `bld` (build reloads), `wall`, `fishwa` or `fellBack`.
export function configAnswer(updatedAt, choice, choices, walks) {
  return { ok: true, fast: CONFIG_SLUG, active: CONFIG_SLUG, dream: CONFIG_SLUG, fallback: CONFIG_SLUG, fe: 2, da: choice.painter ? 1 : 0, painter: painterAnswer(choice, choices), walklog: walks ? 1 : 0, vmcompare: 'same', updatedAt };
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

class TooBig extends Error {}

// Counted as it arrives, whatever Content-Length says. Past the cap the rest is dropped unkept.
function readBody(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= cap) return chunks.push(chunk);
      reject(new TooBig());
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

// The path guard from local-server.mjs: decode, and stay inside the folder (a NUL fails the stat).
async function findFile(pathname, dirs) {
  const reqPath = decodeURIComponent(pathname);
  for (const dir of dirs) {
    const resolved = path.resolve(dir, '.' + reqPath);
    if (!resolved.startsWith(dir + path.sep)) continue;
    const stat = await fsp.stat(resolved).catch(() => null);
    if (stat?.isFile()) return { file: resolved, size: stat.size };
  }
  return null;
}

async function serveStatic(res, pathname, opts) {
  // The page switches on its own path; both open next.html.
  const wanted = pathname === '/' || pathname === '/move' ? '/v3/next.html' : pathname;
  let found;
  try {
    found = await findFile(wanted, [opts.appDir, opts.thirdPartyDir]);
  } catch {
    return sendText(res, 400, 'Bad Request');
  }
  if (!found) return sendText(res, 404, 'Not found');
  res.writeHead(200, {
    ...HEADERS,
    'Content-Type': MIME[path.extname(found.file)] || 'application/octet-stream',
    'Content-Length': found.size,
    'Cache-Control': 'no-cache',
  });
  pipeline(fs.createReadStream(found.file), res, (err) => {
    if (err) console.error('read failed:', pathname);
  });
}

// Hearing: the page's form goes to whisper as it came, multipart boundary and all; nothing else
// of the request goes with it. Any failure is 503, never 429 (which parks the ear for two minutes).
// When the phone gives up (its 8 s leash) or drops an early call, the call to whisper is dropped too,
// and whisper stops that clip after its voice detection: with whisper loaded, the next one took no
// longer than usual (under 0.3 s, 2026-12-24).
async function hear(res, form, contentType, whisperUrl) {
  const ctl = new AbortController();
  res.on('close', () => ctl.abort());
  try {
    const up = await fetch(whisperUrl, { method: 'POST', headers: { 'content-type': contentType }, body: form, signal: ctl.signal });
    if (!up.ok) throw new Error('whisper ' + up.status);
    return sendJson(res, 200, await up.json());
  } catch {
    return sendJson(res, 503, { error: 'ear_down' });
  }
}

async function api(req, res, url, opts, note) {
  const p = url.pathname;
  const target = url.searchParams.get('target');
  const sid = url.searchParams.get('sid');
  const m = req.method;

  if (p === '/api/config') return sendJson(res, 200, configAnswer(opts.startedAt, opts.choosePainter(), opts.choices, opts.walks));
  if (p === '/api/models') return sendJson(res, 200, modelCatalog(opts.brainMap));
  // A device token of the server's own; nothing checks it later.
  if (p === '/api/device' && m === 'POST') {
    return sendJson(res, 200, { ok: true, token: crypto.randomBytes(24).toString('hex'), did: crypto.randomBytes(8).toString('hex') });
  }
  // A pass, and never a money field: the page asks the browser to keep its storage, and offers no purchase.
  if (p === '/api/device') return sendJson(res, 200, { ok: true, hasPass: true });
  if (p === '/api/hit' || p === '/api/ev') {
    res.writeHead(204);
    return res.end();
  }

  if (p === '/api/journal' && m === 'POST') {
    const raw = await readBody(req, CAPS.journal);
    let body;
    try {
      body = JSON.parse(raw.toString('utf8')); // whatever the Content-Type says: the page's fetches send text/plain
    } catch {
      return sendJson(res, 400, { ok: false, error: 'not_json' });
    }
    const out = await opts.store.journalPost(body, raw.length);
    return sendJson(res, out.status, out.json);
  }
  if (p === '/api/journal' && m === 'DELETE') {
    const out = await opts.store.journalForget(sid);
    return sendJson(res, out.status, out.json);
  }
  if (p === '/api/episodes' && m === 'POST') {
    const out = await opts.store.episodesPost(sid, (await readBody(req, CAPS.episodes)).toString('utf8'));
    return sendJson(res, out.status, out.json);
  }
  if (p === '/api/episodes' && m === 'DELETE') {
    const out = await opts.store.episodesForget(sid);
    return sendJson(res, out.status, out.json);
  }

  if (p === '/api/walk' && m === 'POST' && opts.walks) {
    const out = await opts.walks(await readBody(req, CAPS.walk));
    return sendJson(res, out.status, out.json);
  }

  // POST only, here and on the brain and dream pictures: `guard` lets a GET with no Origin through, which is
  // what a link on any web page sends, and a call to whisper starts it.
  if (p === '/api/llm' && m === 'POST' && target === 'groq-audio') {
    return hear(res, await readBody(req, CAPS.hearing), req.headers['content-type'], opts.whisperUrl);
  }
  if ((p === '/api/llm' || p === '/api/llm-stream') && m === 'POST' && target === 'openrouter') {
    const raw = (await readBody(req, CAPS.brain)).toString('utf8');
    return callBrain(res, raw, { stream: p === '/api/llm-stream', map: opts.brainMap, base: opts.brainBase, key: opts.brainKey, note });
  }
  // The phone's painter pick, `{slug}`: checked and written as `use` does, then answered with the painter
  // as the config would name it now. Anything but a painter on the list with a passed probe is 400.
  if (p === '/api/painter' && m === 'POST') {
    const raw = await readBody(req, CAPS.painter);
    let slug;
    try {
      slug = JSON.parse(raw.toString('utf8')).slug;
    } catch {
      return sendJson(res, 400, { error: 'not_json' });
    }
    if (!opts.pickPainter(slug)) return sendJson(res, 400, { error: 'not_a_painter' });
    return sendJson(res, 200, painterAnswer(opts.choosePainter(), opts.choices));
  }
  if (p === '/api/dream-art' && m === 'POST') {
    const raw = (await readBody(req, CAPS.art)).toString('utf8');
    return dreamArt(res, raw, req.headers, { choosePainter: opts.choosePainter, prompt: opts.prompt, guard: opts.artGuard, base: opts.brainBase, key: opts.brainKey, note });
  }
  // The backup ears, fish voice, gallery, redeem, transfer, feedback and the rest: not here.
  return sendJson(res, 501, { error: 'not_here' });
}

// `choosePainter` (painterFor's answer) is asked on every call; with none passed there are no dream pictures.
// `painters` is the painter list as the server holds it, and a pick from the phone is checked against it
// and written to `pickFile`; with none passed there is nothing to pick. `walks` (createWalks) keeps the walk
// recordings; with none passed there is no route for them and the page records nothing.
// `prompt` (loadPrompt) is the dream pictures' words, read once here from bench/origin-dream-prompt.txt.
export function createOriginServer({ originUrl, appDir, thirdPartyDir, store, brainMap, brainBase, brainKey, whisperUrl, walks, choosePainter = () => ({ source: 'none' }), painters = {}, pickFile, prompt = loadPrompt(PROMPT_FILE), artGuard = createArtGuard() }) {
  const u = new URL(originUrl);
  const opts = {
    host: u.host,
    origin: u.origin,
    appDir: path.resolve(appDir),
    thirdPartyDir: path.resolve(thirdPartyDir),
    store,
    brainMap,
    brainBase,
    brainKey,
    whisperUrl,
    walks,
    choosePainter,
    choices: pickable(painters),
    pickPainter: (slug) => pickPainter(painters, slug, pickFile),
    prompt,
    artGuard,
    startedAt: Date.now(),
  };

  return http.createServer((req, res) => {
    const started = Date.now();
    const host = req.headers.host;
    const origin = req.headers.origin;
    let url;
    try {
      url = new URL(req.url, 'http://origin');
    } catch {
      return sendText(res, 400, 'Bad Request');
    }
    // One line per request, and never the whole URL: the query carries the pairing code and the
    // journal key. No headers and no bodies either. Written on close, so an answer cut off (the
    // phone gave up, a stream broke) has its line too, marked `cut`.
    const note = {};
    res.on('close', () => {
      // A request cut off before its answer began has no status: null, never Node's default 200.
      const status = res.headersSent ? res.statusCode : null;
      const line = { method: req.method, path: url.pathname, status, host, origin, ms: Date.now() - started, ...note };
      if (!res.writableFinished) line.cut = true;
      if (url.pathname.startsWith('/api/llm')) line.target = url.searchParams.get('target');
      console.log(JSON.stringify(line));
    });

    const refused = guard({ method: req.method, host, origin }, opts);
    if (refused) return sendText(res, refused.status, refused.text);
    if (url.pathname.startsWith('/api/')) {
      return api(req, res, url, opts, note).catch((err) => {
        if (err instanceof TooBig) return sendJson(res, 413, { ok: false, error: 'too_big' });
        console.error('api failed:', url.pathname, err.code);
        sendJson(res, 500, { ok: false, error: 'failed' });
      });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'Method not allowed');
    serveStatic(res, url.pathname, opts);
  });
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const brainKey = env.OPENROUTER_API_KEY;
  // Without the key it would start as usual and answer every brain call 500 brain_setup.
  const refusal = originRefusal(env.ORIGIN_URL) || (brainKey ? null : 'OPENROUTER_API_KEY is not set');
  if (refusal) {
    console.error('not starting: ' + refusal);
    process.exit(1);
  }
  const painters = JSON.parse(fs.readFileSync(PAINTERS, 'utf8'));
  const pickFile = env.ORIGIN_PAINTER_PICK || PICK;
  const choosePainter = () => painterFor(env, painters, pickFile);
  const server = createOriginServer({
    originUrl: env.ORIGIN_URL,
    appDir: env.ORIGIN_APP_DIR || path.join(__dirname, '..', 'app'),
    thirdPartyDir: env.ORIGIN_THIRD_PARTY_DIR || path.join(__dirname, 'third-party'),
    store: createStore(env.ORIGIN_STORE_DIR),
    brainMap: JSON.parse(fs.readFileSync(env.ORIGIN_BRAIN_MAP || path.join(__dirname, 'origin-brain-map.json'), 'utf8')),
    brainBase: OPENROUTER_BASE,
    brainKey,
    whisperUrl: env.WHISPER_URL,
    walks: env.ORIGIN_WALK_DIR && createWalks(env.ORIGIN_WALK_DIR),
    choosePainter,
    painters,
    pickFile,
  });
  server.listen(Number(env.ORIGIN_PORT), '127.0.0.1', () => {
    const { address, port } = server.address();
    console.log(`creature origin on ${address}:${port} for ${new URL(env.ORIGIN_URL).origin}`);
    const { painter, cause, slug } = choosePainter();
    console.log(`dream pictures: ${painter ? painter.model : `off (${[cause, slug].filter(Boolean).join(': ')})`}`);
  });
}
