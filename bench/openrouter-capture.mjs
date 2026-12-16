#!/usr/bin/env node
/**
 * Records one buffered and one streamed OpenRouter answer, sent as the origin sends the page's spoken
 * turn, and one buffered answer to the ear's call with a short sound clip, each with its status, to
 * bench/fixtures/openrouter/capture.json with the day's date. The contract test in
 * origin-brain.test.mjs reads it. Three short calls on the operator's key; see bench/README.md,
 * "The contract".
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

// One second of a 440 Hz tone as a 16-bit mono wav, in base64: a clip of our own, no one's voice.
function toneWav(rate = 16000) {
  const bytes = rate * 2;
  const wav = Buffer.alloc(44 + bytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + bytes, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(bytes, 40);
  for (let i = 0; i < rate; i++) wav.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2);
  return wav.toString('base64');
}

// The ear's body (app/v3/next.html:8668-8670): the ear's slug, no reasoning, a text part and the clip.
export const EAR = {
  model: 'google/gemini-3.7-flash',
  max_tokens: 400,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Listen. Name the sound in 8 words or fewer.' }, { type: 'input_audio', input_audio: { data: toneWav(), format: 'wav' } }] }],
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
  return { date: new Date().toISOString().slice(0, 10), buffered: await answer(TURN), stream: await answer({ ...TURN, stream: true }), ear: await answer(EAR) };
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const record = await capture(OPENROUTER_BASE, process.env.OPENROUTER_API_KEY);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(record, null, 2) + '\n');
  console.log(`wrote ${path.relative(process.cwd(), OUT)}: buffered ${record.buffered.status}, streamed ${record.stream.status}, ear ${record.ear.status}`);
}
