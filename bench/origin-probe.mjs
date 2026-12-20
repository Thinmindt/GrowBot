#!/usr/bin/env node
/**
 * Puts a model on the brain's list by hand, once one small call shows it answers the way the page
 * will call it: the page's think body with reasoning off, and the origin's provider block. On a 200
 * the slug goes on bench/origin-brain-map.json marked `hand`, with the call recorded. On a 400 it
 * tries once more at effort low; if that answers, the entry says the model cannot turn reasoning
 * off. Anything else adds nothing. See bench/README.md, "The brain dial".
 *
 * With --painter, it tries a dream painter instead: two pictures, at the page's widest and tallest
 * shapes, asked as the route asks. It records the painter's probe on bench/origin-painters.json only
 * if both answer in time with a picture of the shape asked, and OpenRouter's record of each call shows
 * a provider on its zero-retention list (not asked of an entry marked `"trial": true`). See
 * bench/README.md, "The painter dial".
 *
 * Usage: OPENROUTER_API_KEY in the environment, then node bench/origin-probe.mjs <slug>, or
 * node bench/origin-probe.mjs --painter <slug>, in a feature-branch worktree, never the live bench
 * checkout (the deploy refuses a changed file there).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPENROUTER_BASE, upstreamBody } from './origin-brain.mjs';
import { AS_ASKED, PAINTERS, requestPicture, nearShape } from './origin-dream-art.mjs';

const LIST = fileURLToPath(new URL('./origin-brain-map.json', import.meta.url));

// The page's think (app/v3/next.html:6596), with a short prompt of our own.
const think = (model, reasoning) => ({
  model,
  max_tokens: 256,
  messages: [{ role: 'user', content: 'Answer in JSON as {"say": "<a three-word greeting>"}.' }],
  reasoning,
  response_format: { type: 'json_object' },
});

// Returns the line to print.
export async function probe(slug, { base, key, list }) {
  if (slug.endsWith(':free')) return `refused: ${slug} is a free model, which the page runs its free-brain logic on`;
  const listed = () => Object.hasOwn(JSON.parse(fs.readFileSync(list, 'utf8')), slug);
  if (listed()) return `not added: ${slug} is on the list already`;

  const call = async (reasoning) => {
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify(upstreamBody(think(slug, reasoning))),
    });
    return { reasoning, status: res.status, text: await res.text() };
  };
  let answer = await call({ enabled: false });
  let mandatory = {};
  if (answer.status === 400) {
    answer = await call({ effort: 'low' });
    mandatory = { effort: 'low', mandatory: true, efforts: ['low'] };
  }
  const tried = JSON.stringify(answer.reasoning);
  if (answer.status !== 200) return `not added: OpenRouter answered ${answer.status} with reasoning ${tried}: ${answer.text}`;

  // Read again: another probe may have added to the list while this one waited on OpenRouter.
  if (listed()) return `not added: ${slug} is on the list already`;
  const entry = { hand: true, recorded: { status: 200, reasoning: answer.reasoning, date: new Date().toISOString().slice(0, 10) }, ...mandatory };
  // Appended as the file's last line, so the lines already there stay as they are.
  const kept = fs.readFileSync(list, 'utf8').trimEnd().slice(0, -1).trimEnd();
  fs.writeFileSync(list, `${kept},\n  ${JSON.stringify(slug)}: ${JSON.stringify(entry)}\n}\n`);
  return `added ${slug}: OpenRouter answered 200 with reasoning ${tried}`;
}

// The painter probe asks at the page's two extreme shapes, with a neutral prompt of our own, and
// gives each call 20 s, which leaves headroom under the route's 25 s cap.
const PROBE_SHAPES = ['21:9', '9:16'];
const PROBE_MS = 20 * 1000;
const PROBE_PROMPT = 'A small potted plant on a wooden table by a window, in soft daylight. No words or letters.';

// The kind, width and height in a PNG, JPEG or WebP file's header; null for anything else.
export function pictureSize(b) {
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return { type: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (b[0] === 0xff && b[1] === 0xd8) {
    // Segment by segment to the frame header, a marker from C0 to CF that is not C4, C8 or CC.
    for (let i = 2; i + 9 <= b.length; i += 2 + b.readUInt16BE(i + 2)) {
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { type: 'jpeg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
    }
    return null;
  }
  if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WEBP') return null;
  const chunk = b.toString('latin1', 12, 16);
  if (chunk === 'VP8 ') return { type: 'webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (chunk === 'VP8L') {
    const bits = b.readUInt32LE(21);
    return { type: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (chunk === 'VP8X') return { type: 'webp', width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
  return null;
}

// The provider OpenRouter's activity record names for a call. The record can lag the call by more than
// 8 s (seen 2026-12-20), so it is asked for five times at most, 10 s apart.
async function servedBy(base, key, id, wait, limit) {
  for (let tries = 1; ; tries++) {
    let why;
    try {
      const res = await fetch(`${base}/generation?id=${encodeURIComponent(id)}`, { headers: { authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(limit) });
      if (res.ok) return (await res.json()).data.provider_name;
      why = `OpenRouter answered ${res.status}`;
    } catch {
      why = 'no answer';
    }
    if (tries === 5) return `no record (${why})`;
    await wait(10000);
  }
}

// OpenRouter's public zero-retention list; none when it cannot be read.
async function zeroRetention(base, limit) {
  try {
    return (await (await fetch(base + '/endpoints/zdr', { signal: AbortSignal.timeout(limit) })).json()).data;
  } catch {
    return undefined;
  }
}

// Returns the line to print. A painter not on the list is tried at the page's shapes as they are,
// and goes on marked `hand`.
export async function probePainter(slug, { base, key, list, limit = PROBE_MS, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const entry = JSON.parse(fs.readFileSync(list, 'utf8'))[slug] ?? { hand: true, shapes: AS_ASKED };
  const painter = { model: slug, shapes: entry.shapes, quality: entry.quality, trial: entry.trial };
  // Read first: with no list to check against, no picture is bought.
  const zdr = await zeroRetention(base, limit);
  if (!zdr) return "not added: OpenRouter's zero-retention list could not be read";
  const calls = [];
  for (const shape of PROBE_SHAPES) {
    const started = Date.now();
    let res, text;
    try {
      res = await requestPicture({ base, key, painter, prompt: PROBE_PROMPT, aspect: shape, signal: AbortSignal.timeout(limit) });
      text = await res.text();
    } catch {
      return `not added: ${slug} gave no answer at ${shape} within ${limit / 1000} s`;
    }
    const ms = Date.now() - started;
    if (res.status !== 200) return `not added: OpenRouter answered ${res.status} at ${shape}: ${text}`;
    const answer = JSON.parse(text);
    const item = answer.data[0];
    // A link would mean fetching the picture from a second host, inside the route's time.
    if (typeof item.b64_json !== 'string') return `refused: ${slug} answered at ${shape} without the picture's bytes (a link in their place is refused too)`;
    const bytes = Buffer.from(item.b64_json, 'base64');
    const size = pictureSize(bytes);
    if (!size) return `not added: the answer at ${shape} is not a PNG, JPEG or WebP picture`;
    if (!nearShape(size.width, size.height, shape)) return `not added: asked for ${shape}, the picture is ${size.width}x${size.height}`;
    const generation = res.headers.get('x-generation-id');
    const provider = await servedBy(base, key, generation, wait, limit);
    // A trial painter has no zero-retention provider to hold it to; its record still names who painted.
    if (!entry.trial && !zdr.some((e) => e.model_id === slug && e.provider_name === provider)) {
      return `refused: OpenRouter's record of the call at ${shape} (${generation}) shows ${provider}, not a zero-retention provider of ${slug}`;
    }
    calls.push({ shape, ms, bytes: bytes.length, ...size, cost: answer.usage?.cost, generation, provider });
  }

  // Read again: another probe may have written the list while this one waited on OpenRouter.
  const now = JSON.parse(fs.readFileSync(list, 'utf8'));
  // The quality, shapes and trial mark asked go in the record: an entry edited after it is not picked (probedPainter).
  now[slug] = { ...entry, probed: { date: new Date().toISOString().slice(0, 10), quality: entry.quality, shapes: entry.shapes, trial: entry.trial, calls } };
  fs.writeFileSync(list, JSON.stringify(now, null, 2) + '\n');
  const trial = entry.trial ? ' (trial: no zero retention)' : '';
  return `added ${slug}${trial}: ${calls.map((c) => `${c.shape} ${c.width}x${c.height} in ${(c.ms / 1000).toFixed(1)} s from ${c.provider}`).join(', ')}`;
}

// The command line: --painter <slug> probes a painter for the painter list, a bare slug a brain model.
export function main([first, slug], call, lists = { brain: LIST, painters: PAINTERS }) {
  return first === '--painter' ? probePainter(slug, { ...call, list: lists.painters }) : probe(first, { ...call, list: lists.brain });
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await main(process.argv.slice(2), { base: OPENROUTER_BASE, key: process.env.OPENROUTER_API_KEY }));
}
