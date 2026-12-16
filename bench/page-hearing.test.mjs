// Run: node --test bench/page-hearing.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const PAGE = fs.readFileSync(fileURLToPath(new URL('../app/v3/next.html', import.meta.url)), 'utf8');

// The page's own source of one top-level function, up to the next one.
const source = (name) => PAGE.match(new RegExp(`\\nfunction ${name}\\([\\s\\S]*?(?=\\nfunction )`))[0];

// heardText (next.html:3277) with what it calls before its empty-answer rule, and a record of what it did.
function hear(txt) {
  const did = { drops: [], toasts: [] };
  const page = {
    _listenStash: null, _sttLane: 'rec', _listenFire() {},
    _heardDrop: (why) => did.drops.push(why),
    toast: (msg) => did.toasts.push(msg),
  };
  vm.runInNewContext(`${source('heardSegs')}\n${source('heardText')}\nheardText(txt, {});`, { ...page, txt });
  return did;
}

test('an empty answer from the ear is dropped with no toast', () => {
  assert.deepEqual(hear(''), { drops: ['empty'], toasts: [] });
});

test('an answer that is only a sound label is dropped with no toast', () => {
  assert.deepEqual(hear(' *thud*\n'), { drops: ['empty'], toasts: [] });
});
