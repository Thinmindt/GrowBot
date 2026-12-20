// NanoClaw's GPU hold, taken while Sprout's ear is up, so the seats' GPU runs give way to it. Run by
// growbot-whisper.service and growbot-whisper.socket ("The ear on demand" in README.md):
//
//   node bench/whisper-hold.mjs take      # whisper starting: set the hold, unless one is already on
//   node bench/whisper-hold.mjs release   # whisper stopped, or the distro started: lift it if it is still ours
//
// The hold is one file that the operator also sets by hand, and NanoClaw's `on` overwrites it. So take
// keeps a copy of the file it set (HOLD_COPY), and release lifts the hold only while the file still
// matches that copy. NANOCLAW_DIR is NanoClaw's install root, where its hold script runs.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// `hold('on' | 'off')` runs NanoClaw's hold script; `say` gets one line for the journal.
export const steps = {
  take({ holdFile, copyFile, hold, say }) {
    if (read(holdFile) !== null) return say('a GPU hold was already on: left to whoever set it');
    hold('on');
    fs.writeFileSync(copyFile, read(holdFile));
    say('GPU hold set: new --gpu runs are refused while the ear is up');
  },
  release({ holdFile, copyFile, hold, say }) {
    const now = read(holdFile);
    if (now === null) say('no GPU hold on');
    else if (now === read(copyFile)) {
      hold('off');
      say('GPU hold lifted');
    } else say('the GPU hold is not the one the ear set: left on');
    fs.rmSync(copyFile, { force: true });
  },
};

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.env.NANOCLAW_DIR;
  steps[process.argv[2]]({
    holdFile: path.join(root, 'data', 'playground-gpu-hold'),
    copyFile: process.env.HOLD_COPY,
    hold: (arg) => {
      const r = spawnSync('pnpm', ['exec', 'tsx', 'scripts/playground-gpu-hold.ts', arg], { cwd: root, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`NanoClaw's hold script failed (${arg}): ${r.error ?? r.stderr}`);
    },
    say: console.log,
  });
}
