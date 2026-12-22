#!/usr/bin/env node
// Writes allowlist.json: every storage key the page's code names, less what never crosses. Names the page uses only
// in sessionStorage come along, harmlessly: the export reads localStorage.
//
//   node bench/move/allowlist.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELD, matches } from './rules.mjs';

const NAMES = [
  /(["'`])((?:gb|pb2?)_\w+[:./]?)\1/g, // quoted: a call's argument, a constant, a wrapper's key; a family ends in : . or /
  /localStorage\.()((?:gb|pb2?)_\w+)/g, // property style
  /\.(?:get|set|remove)Item\((["'`])(\w+)\1\s*[,)]/g, // the keys without the prefix
];

export function allowlist(appDir) {
  const found = new Set();
  for (const entry of fs.readdirSync(appDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const text = fs.readFileSync(path.join(entry.parentPath, entry.name), 'utf8');
    for (const names of NAMES) for (const match of text.matchAll(names)) found.add(match[2]);
    for (const [, flag] of text.matchAll(/_devFlag\("(\w+)"\)/g)) found.add(`gb_${flag}`); // the page adds the prefix
  }
  const stays = (name) => name === 'pb2_erase' || HELD.some(([pattern]) => matches(pattern, name));
  return [...found]
    .filter((name) => !stays(name))
    .map((name) => (/\w$/.test(name) ? name : `${name}*`))
    .sort();
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const list = allowlist(fileURLToPath(new URL('../../app', import.meta.url)));
  fs.writeFileSync(new URL('./allowlist.json', import.meta.url), `${JSON.stringify(list, null, 2)}\n`);
}
