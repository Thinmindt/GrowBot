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

// pcmUttStop (next.html:8869) closing one second of silence: the unvoiced gate drops it before the ear is asked.
// rescue: the page may give the clip one look from its speech judge first; here the look finds no speech.
function closeUnvoiced({ rescue }) {
  const did = { drops: [], toasts: [] };
  const page = {
    _pcmLive: true, _pcmUtt: { t0: Date.now() - 1000, pre: 0, n: 16000, buf: new Float32Array(16000), nf: 0.01 },
    _pcmRate: 16000, noiseFloor: 0.01, LISTEN_ON: false, JUDGE_ON: rescue, _vadKill: false, _vadSess: {},
    window: { ort: {} }, _clipMax: 0, _clipSum: 0, _clipN: 0, _clipHot: 0,
    _earSlice: () => false, encodeWav: () => ({}),
    _listenGated: (f32, wav, why, stats, miss) => miss && miss(),
    logEv: (ev, row) => ev === 'drop' && did.drops.push(row.w),
    toast: (msg) => did.toasts.push(msg),
  };
  vm.runInNewContext(`${source('pcmUttStop')}\npcmUttStop(true, 0);`, page);
  return did;
}

test('unvoiced noise is dropped with no toast', () => {
  assert.deepEqual(closeUnvoiced({ rescue: false }), { drops: ['unvoiced'], toasts: [] });
});

test('unvoiced noise the speech judge also refuses is dropped with no toast', () => {
  assert.deepEqual(closeUnvoiced({ rescue: true }), { drops: ['unvoiced'], toasts: [] });
});
