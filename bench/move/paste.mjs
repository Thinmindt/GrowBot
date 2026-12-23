#!/usr/bin/env node
// Prints one of the move's two snippets, ready to paste into a browser console: the allow-list, the live checkout's
// brain list and rules.mjs, then export.js or import.js.
//
//   node bench/move/paste.mjs <export | import> <live checkout>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowlist } from './allowlist.mjs';

const read = (name) => fs.readFileSync(new URL(name, import.meta.url), 'utf8');

export function snippet(which, live) {
  const list = JSON.parse(read('./allowlist.json'));
  if (JSON.stringify(allowlist(path.join(live, 'app'))) !== JSON.stringify(list)) {
    throw new Error(`${live}/app names other storage keys than allowlist.json, so nothing may be moved with it`);
  }
  const brainMap = JSON.parse(fs.readFileSync(path.join(live, 'bench', 'origin-brain-map.json'), 'utf8'));
  return `(async () => {
window.go = undefined; // an earlier paste's
const ALLOWED = ${JSON.stringify(list)};
const BRAIN_MAP = ${JSON.stringify(brainMap)};
${read('./rules.mjs').replace(/^export /gm, '')}
${read(`./${which}.js`)}
})();
`;
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(snippet(...process.argv.slice(2)));
}
