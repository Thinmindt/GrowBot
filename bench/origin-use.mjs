#!/usr/bin/env node
/**
 * Picks the dream painter on the box: writes the pick to bench/origin-painter-pick, beside the painter
 * list, where the origin reads it on every picture call, so no restart is needed. The pick is a
 * painter on the list with a passed probe (bench/origin-probe.mjs --painter), or `off`. The file is
 * git-ignored, so the deploy still sees a clean live tree; removing it goes back to DREAM_ART_PAINTER.
 * DREAM_ART_PAINTER=off still turns pictures off, whatever the pick.
 * See bench/README.md, "The painter dial".
 *
 * Usage, in the live checkout: node bench/origin-use.mjs <painter | off>
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAINTERS, PICK, probedPainter } from './origin-dream-art.mjs';

// Returns the line to print. It names the file written, so a pick made in another checkout shows.
export function use(painter, { list, pick }) {
  if (painter !== 'off' && !probedPainter(JSON.parse(fs.readFileSync(list, 'utf8')), painter)) {
    return `not used: ${painter} is not on the painter list with a passed probe`;
  }
  fs.writeFileSync(pick, painter + '\n');
  const now = painter === 'off' ? 'dream pictures are off' : `dream pictures are painted with ${painter}`;
  return `${now} from the next call (pick written to ${pick})`;
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(use(process.argv[2], { list: PAINTERS, pick: PICK }));
}
