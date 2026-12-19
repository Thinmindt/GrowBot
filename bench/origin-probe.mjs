#!/usr/bin/env node
/**
 * Puts a model on the brain's list by hand, once one small call shows it answers the way the page
 * will call it: the page's think body with reasoning off, and the origin's provider block. On a 200
 * the slug goes on bench/origin-brain-map.json marked `hand`, with the call recorded. On a 400 it
 * tries once more at effort low; if that answers, the entry says the model cannot turn reasoning
 * off. Anything else adds nothing. See bench/README.md, "The brain dial".
 *
 * Usage: OPENROUTER_API_KEY in the environment, then node bench/origin-probe.mjs <slug>, in a
 * feature-branch worktree, never the live bench checkout (the deploy refuses a changed file there).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPENROUTER_BASE, upstreamBody } from './origin-brain.mjs';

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

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await probe(process.argv[2], { base: OPENROUTER_BASE, key: process.env.OPENROUTER_API_KEY, list: LIST }));
}
