/**
 * The creature origin's walk recordings: one file per walk, written into the watch filter's raw folder.
 * See bench/README.md, "Walk recordings".
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { classify } from './watch-filter.mjs';
import { folderBytes, writeWhole } from './origin-store.mjs';

const MAX_WALKS = 200 * 1024 * 1024; // the whole raw folder, which the filter reads into memory at once

const json = (status, body) => ({ status, json: body });

// The page's own download name, from the walk's number and start time; null for anything but a walk file.
function walkName(raw) {
  try {
    const doc = JSON.parse(raw);
    const { walk, anchor } = doc.header;
    if (classify(doc) !== 'walk' || !Number.isInteger(walk)) return null;
    return `imu-walk-${walk}-${new Date(anchor.wall_ms).toISOString().replace(/[:.]/g, '-')}.json`;
  } catch {
    return null;
  }
}

// Answers a function that keeps one posted walk file (a Buffer). It never deletes: the filter does, 14 days on.
export function createWalks(folder) {
  const dir = path.resolve(folder);

  async function keep(raw) {
    const name = walkName(raw);
    if (!name) return json(400, { ok: false, error: 'not_a_walk' });
    const file = path.join(dir, name);
    // Not rewritten: the filter's 14 days run from the file's time.
    if (fs.existsSync(file)) return json(200, { ok: true });
    if ((await folderBytes(dir)) + raw.length > MAX_WALKS) return json(507, { ok: false, error: 'folder_full' });
    const part = `${dir}-${name}.part`; // beside the folder, since the filter reads every file in it
    try {
      await writeWhole(file, raw, part);
    } catch (err) {
      await fsp.rm(part, { force: true });
      throw err;
    }
    return json(200, { ok: true });
  }

  // One at a time, so a repeat waits for the first copy to be whole.
  let last = Promise.resolve();
  return (raw) => {
    const run = last.then(() => keep(raw));
    last = run.catch(() => {});
    return run;
  };
}
