#!/usr/bin/env node
/**
 * Records one buffered and one streamed OpenRouter answer, each with its status, sent as the origin
 * sends the page's spoken turn, to bench/fixtures/openrouter/capture.json with the day's date. The
 * contract test in origin-brain.test.mjs reads it. Two short calls on the operator's key; see
 * bench/README.md, "The contract".
 *
 * Usage: OPENROUTER_API_KEY in the environment, then node bench/openrouter-capture.mjs, in a
 * feature-branch worktree, never the live bench checkout (a file there stops the next pull once a
 * commit adds it).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPENROUTER_BASE, upstreamBody } from './origin-brain.mjs';
import { CONFIG_SLUG } from './origin-server.mjs';

const OUT = fileURLToPath(new URL('./fixtures/openrouter/capture.json', import.meta.url));

// The page's body for a spoken turn (app/v3/next.html:6596), with a short prompt of our own.
const TURN = {
  model: CONFIG_SLUG,
  max_tokens: 256,
  messages: [{ role: 'user', content: 'Answer in JSON as {"say": "<a three-word greeting>"}.' }],
  reasoning: { effort: 'low' },
  response_format: { type: 'json_object' },
};

// Each answer as it came; the contract test is what refuses one that is not a 200.
export async function capture(base, key) {
  const answer = async (body) => {
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify(upstreamBody(body)),
    });
    return { status: res.status, text: await res.text() };
  };
  return { date: new Date().toISOString().slice(0, 10), buffered: await answer(TURN), stream: await answer({ ...TURN, stream: true }) };
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const record = await capture(OPENROUTER_BASE, process.env.OPENROUTER_API_KEY);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(record, null, 2) + '\n');
  console.log(`wrote ${path.relative(process.cwd(), OUT)}: buffered ${record.buffered.status}, streamed ${record.stream.status}`);
}
