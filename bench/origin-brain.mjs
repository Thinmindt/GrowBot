/**
 * The creature origin's brain adapter: the page's brain calls, sent to OpenRouter on the operator's
 * own key.
 *
 * The page posts `{model, max_tokens, messages, reasoning, response_format, provider?, stream?}`
 * to /api/llm?target=openrouter (buffered) or /api/llm-stream?target=openrouter (a stream). Only
 * slugs on the list (bench/origin-brain-map.json, or ORIGIN_BRAIN_MAP) are sent, and only those
 * body keys, as the page wrote them, except `provider`: no-training and zero-retention routing are
 * set on top of whatever the page asked for. The upstream request carries that body and the key
 * alone, so none of the page's headers (its device token, a person's own key, cookies) leave the
 * computer.
 *
 * An error answers `{"error":"<tag>"}` with a tag from TAGS and a status the page handles as
 * intended (errorFor, below), except the ear's refusals, which are the tag as plain text (see isEar).
 * OpenRouter's own wording never reaches the page.
 */

import { Readable } from 'node:stream';

// In code, not the environment, so the key can only ever go here. Tests pass their own base.
export const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';

export const BODY_KEYS = ['model', 'max_tokens', 'messages', 'reasoning', 'response_format', 'provider', 'stream'];

// Upstream status -> what the page is told. The page's reading of each status:
//   500: "brain error" for 10 s, and the stream lane falls back to the buffered lane once.
//   502: the model refused the request; on a turn with a picture the page retries once without it.
//   429: the creature eases off for 15 s; the stream lane does not fall back.
// Never 400 (the stream lane reads it as a gate), 401 (it blocks the fallback), 402 (the creature
// sleeps and opens the credit screen) or 403 ("turned away at the brain door").
export const TAGS = ['brain_setup', 'brain_down', 'brain_refused', 'brain_busy'];

export function errorFor(upstreamStatus) {
  if (upstreamStatus === 400 || upstreamStatus === 404 || upstreamStatus === 422) return { status: 502, tag: 'brain_refused' };
  if (upstreamStatus === 429) return { status: 429, tag: 'brain_busy' };
  return { status: 500, tag: 'brain_down' };
}

// No training on what is sent, and only providers that keep none of it. Forced on every call to
// OpenRouter: the brain's, the ear's and the dream pictures'.
export const PRIVACY = { data_collection: 'deny', zdr: true };

// The listed keys, as the page sent them (a key it left out is undefined and JSON drops it), with
// the page's provider routing kept and the two privacy fields forced over it. A list entry's
// `effort` goes up in place of the page's reasoning off, which some models refuse.
export function upstreamBody(body, entry) {
  const out = Object.fromEntries(BODY_KEYS.map((k) => [k, body[k]]));
  if (entry?.effort && body.reasoning?.enabled === false) out.reasoning = { effort: entry.effort };
  out.provider = { ...body.provider, ...PRIVACY };
  return out;
}

// The brain dial's catalog, as the page reads it from /api/models (app/brain-dial.js): every listed
// slug, in the list's order, with the fields the page reads taken from its entry. A model put on the
// list by hand is named "hand: <slug>" on the dial. No prices: a guessed one would show as "about $X
// per reply". Never a `callEst` or a `:free` slug, which the page takes for its free brain
// (app/v3/next.html:6998) and runs its free-lane logic on.
export function modelCatalog(map) {
  const models = Object.entries(map)
    .filter(([slug]) => !slug.endsWith(':free'))
    .map(([slug, e]) => ({ id: slug, name: e.hand ? 'hand: ' + slug : e.name, intel: e.intel, reasoning: e.reasoning, mandatory: e.mandatory, efforts: e.efforts }));
  return { simple: models, all: models };
}

// The ear's call carries a sound clip. A JSON error gives the ear an empty name and no strike
// (app/v3/next.html:8732), so a refused clip (a slug not on the list, or OpenRouter refusing it)
// would leave the ear deaf with no sign. A refusal is a plain-text 503 instead, which the page counts
// as a strike and logs as a `listen` row with `skip: "err"` (:8729). Two strikes turn the ear off
// until the page reloads (:8714), so a busy or failing OpenRouter, which clears on its own, stays JSON.
const isEar = (body) => body.messages.some((m) => Array.isArray(m.content) && m.content.some((part) => part.type === 'input_audio'));

function answer(res, status, tag, ear) {
  if (ear) {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(tag);
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: tag }));
}

// Handles one brain call. `note` collects what the request's log line adds: the upstream status,
// and `hand` for a model put on the list by hand.
export async function callBrain(res, raw, { stream, map, base, key, note }) {
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return answer(res, 500, 'brain_setup');
  }
  if (!Array.isArray(body?.messages)) return answer(res, 500, 'brain_setup'); // isEar reads the list
  const ear = isEar(body);
  const provider = body.provider ?? {};
  if (!Object.hasOwn(map, body.model) || !key || typeof provider !== 'object' || Array.isArray(provider)) {
    return answer(res, 500, 'brain_setup', ear);
  }
  if (map[body.model].hand) note.hand = true;

  // When the phone gives up, so does the call to OpenRouter.
  const ctl = new AbortController();
  res.on('close', () => ctl.abort());
  let up;
  try {
    up = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify(upstreamBody(body, map[body.model])),
      signal: ctl.signal,
    });
  } catch {
    return answer(res, 500, 'brain_down');
  }
  note.up = up.status;
  if (!up.ok) {
    await up.body.cancel(); // frees the connection
    const { status, tag } = errorFor(up.status);
    return answer(res, status, tag, ear && tag === 'brain_refused');
  }
  res.writeHead(
    200,
    stream
      ? { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' }
      : { 'Content-Type': 'application/json; charset=utf-8' },
  );
  Readable.fromWeb(up.body).on('error', () => res.destroy()).pipe(res);
}
