/**
 * The creature origin's dream pictures: a stand-in for growbot.dev's /api/dream-art, painting on
 * OpenRouter's Images API with the operator's own key.
 *
 * The page asks for one picture per staged dream (app/v3/dream-stage.js, DreamHooks._paint) and
 * reads back a data URL. The prompt is bench/origin-dream-prompt.txt, filled in here with the dream's
 * sentences and scene words, which go to OpenRouter and the provider it routes to, never to the log. A
 * runaway guard sits in front of every call: one at a time, a gap between calls, and an hourly fuse that holds pictures off until
 * the server restarts. The painter is the operator's pick from the painter list (on the computer or the
 * phone's settings screen), or with no pick the
 * one DREAM_ART_PAINTER names, if it is on the list. See bench/README.md, "Dream pictures" and "The painter dial".
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRIVACY } from './origin-brain.mjs';

export const DEFAULT_PAINTER_MODEL = 'google/gemini-3.1-flash-image';

// The page's shapes (app/v3/dream-stage.js, DREAM_ART_ASPECTS), and the most sentences and scene
// words it sends. A test reads all three from the page.
export const ASPECTS = ['21:9', '16:9', '3:2', '4:3', '1:1', '3:4', '2:3', '9:16'];
export const MAX_PANELS = 6;
export const MAX_SCENE = 4;

// What the page's _paint sends and reads, as this route takes it. A test cuts _paint out of the page
// and compares these with it as exact sets. Of the headers, the content type and the device token
// are not read, and `x-openrouter-key` (a person's own key, sent with `imageModel`) is answered 501
// `no_own_key` without being read. Of the request, `panorama` is not read.
export const PAGE_CONTRACT = {
  headers: ['content-type', 'x-pb-device', 'x-openrouter-key'],
  request: ['part', 'panorama', 'imageModel', 'aspectRatio', 'script.panels.narration', 'script.scene'],
  answer: ['dataUrl', 'model', 'usage.cost', 'error'],
};

export const GAP_MS = 90 * 1000;
export const FUSE_PER_HOUR = 10;
const HOUR = 60 * 60 * 1000;
export const PAINT_MS = 25 * 1000; // the page gives up at 30 s

// The painter list, and the operator's pick from it, written by bench/origin-use.mjs or from the phone.
export const PAINTERS = fileURLToPath(new URL('./origin-painters.json', import.meta.url));
export const PICK = fileURLToPath(new URL('./origin-painter-pick', import.meta.url));

// Each page shape sent as the Images API's own aspect_ratio, as every painter takes it today.
export const AS_ASKED = Object.fromEntries(ASPECTS.map((a) => [a, a]));

// How far a picture's width over height may sit from the shape asked for, as a fraction of it.
const SHAPE_SLACK = 0.1;
export function nearShape(width, height, shape) {
  const [w, h] = shape.split(':').map(Number);
  return Math.abs((width / height) / (w / h) - 1) <= SHAPE_SLACK;
}

// A painter: the model, its aspect_ratio for each page shape, and its quality where it has one.
// Unset is the default model, `off` is no pictures, anything else names another OpenRouter image
// model, asked at the page's shapes as they are.
export function painterFromEnv(env) {
  const named = env.DREAM_ART_PAINTER || DEFAULT_PAINTER_MODEL;
  return named === 'off' ? null : { model: named, shapes: AS_ASKED };
}

// A painter on the list with a passed probe, run at the quality, shapes and trial mark the entry has
// now: an entry edited since its probe needs a new one. Anything else is none.
export function probedPainter(list, slug) {
  const entry = list[slug];
  const probe = entry?.probed;
  const same = probe && probe.quality === entry.quality && probe.trial === entry.trial && JSON.stringify(probe.shapes) === JSON.stringify(entry.shapes);
  return same ? { model: slug, shapes: entry.shapes, quality: entry.quality, ...(entry.trial && { trial: true }) } : null;
}

// The painters a pick may name, in the list's order, each trial painter marked: the phone's choices.
export function pickable(list) {
  return Object.keys(list).filter((slug) => probedPainter(list, slug)).map((slug) => (list[slug].trial ? { slug, trial: true } : { slug }));
}

// Writes the pick file whole: a temp file beside it, then a rename, so a call that reads it mid-write
// finds the old pick or the new one, never none. A leftover temp file is git-ignored (.gitignore).
export function savePick(pickFile, pick) {
  const temp = `${pickFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, pick + '\n');
  fs.renameSync(temp, pickFile);
}

// The one check-and-write for a painter pick, `use`'s and the phone's (POST /api/painter): a painter
// the list holds as its own key, with a passed probe. Returns whether it was written.
export function pickPainter(list, slug, pickFile) {
  if (!Object.hasOwn(list, slug) || !probedPainter(list, slug)) return false;
  savePick(pickFile, slug);
  return true;
}

// The painter for this call and where it came from, read on every call so a pick needs no restart
// and the route and the config agree. `painter` is what the route paints with, or none; `source` is
// `picked` (a probed painter from the pick file), `default` (no pick file: the environment's painter,
// if it is on the list) or `none`, with the `cause`; `slug` names the painter meant, where there is one.
export function painterFor(env, list, pickFile) {
  if (env.DREAM_ART_PAINTER === 'off') return { source: 'none', cause: 'env_off' };
  let pick;
  try {
    pick = fs.readFileSync(pickFile, 'utf8').trim();
  } catch {
    const painter = painterFromEnv(env);
    const slug = painter.model;
    return list[slug] ? { source: 'default', slug, painter } : { source: 'none', cause: 'not_listed', slug };
  }
  if (pick === 'off') return { source: 'none', cause: 'pick_off' };
  const painter = probedPainter(list, pick);
  return painter ? { source: 'picked', slug: pick, painter } : { source: 'none', cause: 'not_probed', slug: pick };
}

// Counts calls sent, not pictures delivered: a call the phone gave up on can still be billed.
export function createArtGuard(now = Date.now) {
  let busy = false;
  let held = false;
  const starts = [];
  return {
    // A refusal, or null with the call counted as started.
    take() {
      if (held) return { status: 503, tag: 'art_hold' };
      if (busy) return { status: 429, tag: 'art_busy' };
      const t = now();
      if (t - starts.at(-1) < GAP_MS) return { status: 429, tag: 'art_soon' }; // before the first call, NaN: never too soon
      busy = true;
      starts.push(t);
      while (t - starts[0] >= HOUR) starts.shift();
      if (starts.length >= FUSE_PER_HOUR) this.hold(`${FUSE_PER_HOUR} calls in an hour`);
      return null;
    },
    done() {
      busy = false;
    },
    // Latches on purpose: a runaway is a bug, and a bug wants a person.
    hold(why) {
      console.error(`dream pictures held until restart: ${why}`);
      held = true;
    },
  };
}

// The page's house request: one to six sentences and up to four scene words.
export function validAsk(ask) {
  const panels = ask?.script?.panels;
  const scene = ask?.script?.scene;
  return (
    ask?.part === 'image' &&
    ASPECTS.includes(ask.aspectRatio) &&
    Array.isArray(panels) &&
    panels.length >= 1 &&
    panels.length <= MAX_PANELS &&
    panels.every((p) => typeof p.narration === 'string') &&
    Array.isArray(scene) &&
    scene.length <= MAX_SCENE
  );
}

// The prompt's words, and their version for the log: raise it with every change to the file. Version 1
// is `promptV1`, the words before there was a file, used when the file can't be.
export const PROMPT_FILE = fileURLToPath(new URL('./origin-dream-prompt.txt', import.meta.url));
export const PROMPT_VERSION = 2;
const PROMPT_MAX = 4000;

export function promptV1({ panels, scene }) {
  const parts = panels.map((p, i) => `(${i + 1}) ${p.narration}`).join(' ');
  const setting = scene.length ? ` Setting: ${scene.join(', ')}.` : '';
  return `A soft, dreamlike painting of one wide scene, read left to right, one part per sentence: ${parts}${setting} No words or letters.`;
}

const SLOT = /\{([^{}]*)\}/g;

// Every slot the file may use, with its words for one dream. A sentence the dream doesn't have is empty.
function slotsFor({ panels, scene }, shape) {
  const slots = {
    sentences: panels.map((p, i) => `(${i + 1}) ${p.narration}`).join(' '),
    count: String(panels.length),
    scene_words: scene.join(', '),
    shape,
  };
  for (let i = 0; i < MAX_PANELS; i++) slots[`sentence_${i + 1}`] = panels[i]?.narration ?? '';
  return slots;
}

// Fills every slot in one pass, so braces in a dream's own words stay words. A line with an empty slot
// is left out.
function fillPrompt(text, script, shape) {
  const slots = slotsFor(script, shape);
  const kept = text.split('\n').filter((line) => [...line.matchAll(SLOT)].every(([, name]) => slots[name] !== ''));
  return kept.map((line) => line.replace(SLOT, (_, name) => slots[name])).join('\n');
}

// Why the text can't be the prompt, or null. The last check fills it for every number of sentences the
// page sends, with no scene words, since a line left out can take a sentence with it.
function promptFault(text) {
  if (!text.trim()) return 'is empty';
  if (text.length > PROMPT_MAX) return `is over ${PROMPT_MAX} characters`;
  const known = slotsFor({ panels: [], scene: [] });
  if ([...text.matchAll(SLOT)].some(([, name]) => !Object.hasOwn(known, name))) return 'has an unknown slot';
  if (/[{}]/.test(text.replace(SLOT, ''))) return 'has a stray brace';
  for (let count = 1; count <= MAX_PANELS; count++) {
    const panels = Array.from({ length: count }, (_, i) => ({ narration: `<<${i + 1}>>` }));
    const filled = fillPrompt(text, { panels, scene: [] }, ASPECTS[0]);
    if (!panels.every((p) => filled.includes(p.narration))) return `can't show every sentence when a dream has ${count} and no scene words`;
  }
  return null;
}

const shortHash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 8);

// The prompt from its file, read once when the server starts: `fill(script, shape)` gives the words for
// one dream, `version` and `hash` name them in the log. A file that can't be used gives version 1, with
// the reason on stderr and none of the file's words.
export function loadPrompt(file) {
  let text;
  let fault;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    fault = 'is missing or unreadable';
  }
  fault ??= promptFault(text);
  if (fault) {
    console.error(`dream prompt: version 1 is used, because ${path.basename(file)} ${fault}`);
    return { version: 1, hash: shortHash(String(promptV1)), fill: promptV1 };
  }
  return { version: PROMPT_VERSION, hash: shortHash(text), fill: (script, shape) => fillPrompt(text, script, shape) };
}

// The Images API request: the painter's own shape and quality, the bytes inline, never a stored copy
// behind a link, and the same no-training, zero-retention routing as the brain. A trial painter (an
// entry marked `"trial": true`, for a model with no zero-retention provider) keeps no-training only.
// A painter with no quality sends none (JSON drops the undefined).
export function imagesBody(painter, prompt, aspect) {
  const provider = painter.trial ? { data_collection: PRIVACY.data_collection } : PRIVACY;
  return { model: painter.model, prompt, aspect_ratio: painter.shapes[aspect], quality: painter.quality, n: 1, response_format: 'b64_json', provider };
}

// Where the picture is read in the Images API's answer, and its cost when there is one. It throws on
// an answer with no picture in it, an error answer included. An answer with a `url` in place of the
// bytes is refused: fetching it would mean a second host.
export function readPicture(answer) {
  const item = answer.data[0];
  if (typeof item.b64_json !== 'string' || !/^image\//.test(item.media_type)) throw new Error('no picture where the route reads it');
  return { mime: item.media_type, b64: item.b64_json, cost: answer.usage?.cost };
}

export function requestPicture({ base, key, painter, prompt, aspect, signal }) {
  return fetch(base + '/images', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify(imagesBody(painter, prompt, aspect)),
    signal,
  });
}

function answer(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// Handles one POST /api/dream-art. Every error but one is a bare tag the page records as it is: a body
// that is not JSON throws here and gets the server's generic 500. OpenRouter's wording never reaches
// the page, since it can echo the prompt. `note` collects the log line's additions: the model, the
// shape, the number of sentences, the prompt's version and hash, the guard's refusal, OpenRouter's
// status and the cost, never a word.
export async function dreamArt(res, raw, headers, { choosePainter, prompt, guard, base, key, note }) {
  if (headers['x-openrouter-key'] !== undefined) return answer(res, 501, { error: 'no_own_key' });
  const ask = JSON.parse(raw);
  if (!validAsk(ask)) return answer(res, 400, { error: 'bad_request' });
  const chosen = choosePainter().painter;
  if (!chosen) return answer(res, 503, { error: 'art_off' });
  Object.assign(note, { art: chosen.model, aspect: ask.aspectRatio, panels: ask.script.panels.length, prompt: prompt.version, promptHash: prompt.hash });
  const refused = guard.take();
  if (refused) {
    note.refused = refused.tag; // both art_busy and art_soon are a 429
    return answer(res, refused.status, { error: refused.tag });
  }

  // Dropped when the phone gives up, and at 25 s whatever happens.
  const ctl = new AbortController();
  res.on('close', () => ctl.abort());
  const timer = setTimeout(() => ctl.abort(), PAINT_MS);
  try {
    const up = await requestPicture({ base, key, painter: chosen, prompt: prompt.fill(ask.script, ask.aspectRatio), aspect: ask.aspectRatio, signal: ctl.signal });
    note.up = up.status;
    if (up.status === 402) guard.hold('OpenRouter says the credits are gone');
    const picture = readPicture(await up.json()); // an answer with no picture ends as a miss with the rest
    note.cost = picture.cost;
    return answer(res, 200, { dataUrl: `data:${picture.mime};base64,${picture.b64}`, model: chosen.model, usage: { cost: picture.cost } });
  } catch {
    return answer(res, 502, { error: 'art_down' });
  } finally {
    clearTimeout(timer);
    guard.done();
  }
}
