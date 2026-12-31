#!/usr/bin/env node
/**
 * Records one dream picture from OpenRouter's Images API, asked as the origin asks for the page's
 * dream, to bench/fixtures/openrouter/image-capture.json with the day's date, the time it took and
 * the provider OpenRouter names. The picture's bytes are cut to their first 64 characters, enough to
 * show where they sit and what kind they are; their full length is kept. The contract test in
 * origin-dream-art.test.mjs reads it. One picture on the operator's key; see bench/README.md,
 * "Dream pictures".
 *
 * Usage: OPENROUTER_API_KEY in the environment, then node bench/openrouter-image-capture.mjs, in a
 * feature-branch worktree, never the live bench checkout (a file there stops the next pull once a
 * commit adds it). DREAM_ART_PAINTER names another model, as it does for the server.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPENROUTER_BASE } from './origin-brain.mjs';
import { painterFromEnv, loadPrompt, requestPicture, PROMPT_FILE } from './origin-dream-art.mjs';

const OUT = fileURLToPath(new URL('./fixtures/openrouter/image-capture.json', import.meta.url));

// A two-sentence dream of our own, at the page's widest shape.
export const DREAM = { panels: [{ narration: 'I rolled down a hill of warm sand.' }, { narration: 'At the bottom a small lamp was waiting.' }], scene: ['dunes', 'lamp'] };
export const ASPECT = '21:9';

// The answer as it came, but for the bytes, or its first 500 characters when it is not JSON; the
// contract test is what refuses one the route cannot use.
export async function captureImage(base, key, painter) {
  const started = Date.now();
  const res = await requestPicture({ base, key, painter, prompt: loadPrompt(PROMPT_FILE).fill(DREAM, ASPECT), aspect: ASPECT });
  const text = await res.text();
  const record = { date: new Date().toISOString().slice(0, 10), model: painter.model, aspect: ASPECT, status: res.status, ms: Date.now() - started, provider: res.headers.get('x-provider-name'), generation: res.headers.get('x-generation-id') };
  try {
    record.answer = JSON.parse(text);
  } catch {
    return { ...record, text: text.slice(0, 500) };
  }
  for (const item of record.answer.data ?? []) {
    if (!item.b64_json) continue;
    item.b64_length = item.b64_json.length;
    item.b64_json = item.b64_json.slice(0, 64);
  }
  return record;
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const painter = painterFromEnv(process.env);
  if (!painter) {
    console.log('nothing recorded: DREAM_ART_PAINTER is off; unset it, or name a model, to record one picture');
    process.exit(0);
  }
  const record = await captureImage(OPENROUTER_BASE, process.env.OPENROUTER_API_KEY, painter);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(record, null, 2) + '\n');
  console.log(`wrote ${path.relative(process.cwd(), OUT)}: ${record.status} in ${record.ms} ms from ${record.provider}, generation ${record.generation}`);
}
