/**
 * The creature origin's brain adapter: the page's OpenRouter-style brain calls, sent to Mammouth.
 *
 * The page posts `{model, max_tokens, messages, reasoning, response_format, provider?, stream?}`
 * to /api/llm?target=openrouter (buffered) or /api/llm-stream?target=openrouter (a stream). The
 * map (bench/origin-brain-map.json, or ORIGIN_BRAIN_MAP) names, for each slug the page sends, the
 * Mammouth model and what to do with `reasoning` and `response_format`. The upstream request is
 * built from nothing but the translated body and the key, so none of the page's headers (its
 * device token, a person's own key, cookies) leave the computer.
 *
 * An error answers `{"error":"<tag>"}` with a tag from TAGS and a status the page handles as
 * intended (ERRORS, below); Mammouth's own wording never reaches the page.
 */

import { Readable } from 'node:stream';

// Upstream status -> what the page is told. The page's reading of each status:
//   500: "brain error" for 10 s, and the stream lane falls back to the buffered lane once.
//   502: the model refused the request; on a turn with a picture the page retries once without it.
//   429: the creature eases off for 15 s; the stream lane does not fall back.
// Never 400 (the stream lane reads it as a gate), 401 (it blocks the fallback), 402 (the creature
// sleeps and opens the credit screen) or 403 ("turned away at the brain door").
export const TAGS = ['brain_setup', 'brain_key', 'brain_down', 'brain_refused', 'brain_busy'];

export function errorFor(upstreamStatus) {
  if (upstreamStatus === 401 || upstreamStatus === 403) return { status: 500, tag: 'brain_key' };
  if (upstreamStatus === 400 || upstreamStatus === 404 || upstreamStatus === 422) return { status: 502, tag: 'brain_refused' };
  if (upstreamStatus === 429) return { status: 429, tag: 'brain_busy' };
  return { status: 500, tag: 'brain_down' };
}

// The page's body, in the shape the map entry says Mammouth takes. `provider` is OpenRouter's
// routing and always goes. `reasoning: {effort}` becomes `reasoning_effort` or `reasoning`, or
// goes; `reasoning: {enabled: false}` has no effort to pass and goes.
export function translate(body, entry) {
  const { provider, reasoning, response_format: format, ...rest } = body;
  const out = { ...rest, model: entry.model };
  const effort = reasoning?.effort;
  if (effort && entry.effort === 'reasoning_effort') out.reasoning_effort = effort;
  if (effort && entry.effort === 'reasoning') out.reasoning = { effort };
  if (format && entry.responseFormat === 'pass') out.response_format = format;
  return out;
}

function answer(res, status, tag) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error: tag }));
}

// Handles one brain call. `note` collects what the request's log line adds: the upstream status.
export async function callBrain(res, raw, { stream, map, base, key, note }) {
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return answer(res, 500, 'brain_setup');
  }
  const entry = map[body.model];
  if (!entry || !key) return answer(res, 500, 'brain_setup');

  // When the phone gives up, so does the call to Mammouth.
  const ctl = new AbortController();
  res.on('close', () => ctl.abort());
  let up;
  try {
    up = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify(translate(body, entry)),
      signal: ctl.signal,
    });
  } catch {
    return answer(res, 500, 'brain_down');
  }
  note.up = up.status;
  if (!up.ok) {
    await up.body?.cancel();
    const { status, tag } = errorFor(up.status);
    return answer(res, status, tag);
  }
  const headers = { 'Content-Type': up.headers.get('content-type') || 'application/json' };
  if (stream) Object.assign(headers, { 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
  res.writeHead(200, headers);
  res.flushHeaders();
  Readable.fromWeb(up.body).on('error', () => res.destroy()).pipe(res);
}
