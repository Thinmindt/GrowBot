import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { steps } from './whisper-hold.mjs';

// A hold file and its copy in a temporary folder, with a stand-in for NanoClaw's hold script: `on`
// overwrites the file with a new time, `off` removes it.
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whisper-hold-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = { holdFile: path.join(dir, 'playground-gpu-hold'), copyFile: path.join(dir, 'copy'), calls: [], lines: [] };
  let n = 0;
  r.byHand = () => fs.writeFileSync(r.holdFile, `set ${++n}\n`);
  r.hold = (arg) => {
    r.calls.push(arg);
    if (arg === 'on') r.byHand();
    else fs.rmSync(r.holdFile, { force: true });
  };
  r.say = (line) => r.lines.push(line);
  r.run = (step) => steps[step](r);
  r.held = () => fs.existsSync(r.holdFile);
  return r;
}

test('the ear sets the hold when it starts and lifts it when it stops; with no hold on, release does nothing', (t) => {
  const r = setup(t);
  r.run('take');
  assert.ok(r.held());
  r.run('release');
  assert.deepEqual([r.held(), r.calls, fs.existsSync(r.copyFile)], [false, ['on', 'off'], false]);
  r.run('release');
  assert.deepEqual([r.calls, r.lines.at(-1)], [['on', 'off'], 'no GPU hold on']);
});

test('a hold already on when the ear starts is neither set nor lifted by it', (t) => {
  const r = setup(t);
  r.byHand();
  r.run('take');
  r.run('release');
  assert.deepEqual([r.held(), r.calls], [true, []]);
  assert.match(r.lines.at(-1), /not the one the ear set: left on/);
});

test('a hold set again by hand while the ear is up stays on when the ear stops', (t) => {
  const r = setup(t);
  r.run('take');
  r.byHand();
  r.run('release');
  assert.deepEqual([r.held(), r.calls], [true, ['on']]);
});
