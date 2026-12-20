import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { steps } from './whisper-hold.mjs';

// A hold file and its copy in a temporary folder, with a stand-in for NanoClaw's hold script: `on`
// overwrites the file with a new time, `off` removes it.
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whisper-hold-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = { dir, holdFile: path.join(dir, 'playground-gpu-hold'), copyFile: path.join(dir, 'copy'), calls: [] };
  let n = 0;
  r.byHand = () => fs.writeFileSync(r.holdFile, `set ${++n}\n`);
  r.hold = (arg) => {
    r.calls.push(arg);
    if (arg === 'on') r.byHand();
    else fs.rmSync(r.holdFile, { force: true });
  };
  r.say = () => {};
  r.run = (step) => steps[step](r);
  return r;
}

test('the ear sets the hold when it starts and lifts it when it stops; with no hold on, release does nothing', (t) => {
  const r = setup(t);
  r.run('take');
  r.run('release');
  assert.deepEqual([r.calls, fs.existsSync(r.copyFile)], [['on', 'off'], false]);
  r.run('release');
  assert.deepEqual(r.calls, ['on', 'off']);
});

test('a hold already on when the ear starts is neither set nor lifted by it', (t) => {
  const r = setup(t);
  r.byHand();
  r.run('take');
  r.run('release');
  assert.deepEqual(r.calls, []);
});

test('a hold set again by hand while the ear is up stays on when the ear stops', (t) => {
  const r = setup(t);
  r.run('take');
  r.byHand();
  r.run('release');
  assert.deepEqual(r.calls, ['on']);
});

test('a hold script that cannot run fails the step with the cause named', (t) => {
  const r = setup(t);
  const script = fileURLToPath(new URL('./whisper-hold.mjs', import.meta.url));
  const env = { ...process.env, NANOCLAW_DIR: path.join(r.dir, 'missing'), HOLD_COPY: r.copyFile };
  const run = spawnSync(process.execPath, [script, 'take'], { env, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /NanoClaw's hold script failed \(on\): Error: spawnSync pnpm ENOENT/);
});
