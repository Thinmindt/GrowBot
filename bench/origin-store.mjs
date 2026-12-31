/**
 * The creature origin's store: the page's journal and episodes, kept on this computer.
 *
 * Everything lives under one folder outside the repository, which no agent seat may mount: the
 * rows are redacted, but the creature's own replies are kept as written. Each creature key (the
 * page's `sid`) becomes a folder named by HMAC-SHA256(salt, sid), so the key, which is also the
 * delete credential, is never written. See bench/README.md, "The creature origin".
 *
 *   salt                          random, made on first start, mode 0600
 *   journal/<h>/live.json         the latest snapshot (latest wins)
 *   journal/<h>/archive.ndjson    one row per line, from chunk and dream posts, each row once
 *   journal/<h>/posts.ndjson      one line per archived post: time, reason, rows sent and appended
 *   episodes/<h>/lines.ndjson     the episode lines
 *   <lane>/<h>/fence.json         after a forget: rows at or before its time are dropped
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAX_STORE = 500 * 1024 * 1024; // the whole store folder

const json = (status, body) => ({ status, json: body });
const sha = (line) => crypto.createHash('sha256').update(line).digest('hex');

// Written under another name, flushed to disk, then renamed: a reader never sees half a file.
export async function writeWhole(file, text, tmp = file + '.tmp') {
  const fh = await fsp.open(tmp, 'w');
  try {
    await fh.writeFile(text);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmp, file);
}

// An append cut short by a power cut leaves a last line with no newline: the next append starts on
// a line of its own rather than joining it. An append that fails is taken back, since a failed sync
// leaves bytes that read back but may never reach the disk: the retry writes and syncs them again.
async function appendSynced(file, text) {
  const fh = await fsp.open(file, 'a+');
  try {
    const { size } = await fh.stat();
    const { buffer } = size ? await fh.read(Buffer.alloc(1), 0, 1, size - 1) : { buffer: Buffer.from('\n') };
    try {
      await fh.writeFile((buffer[0] === 10 ? '' : '\n') + text);
      await fh.sync();
    } catch (err) {
      await fh.truncate(size);
      throw err;
    }
  } finally {
    await fh.close();
  }
}

// The fallback when the file is not there; any other failure stands.
const unlessGone = (promise, fallback) =>
  promise.catch((err) => {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  });
const readOr = (file, fallback) => unlessGone(fsp.readFile(file, 'utf8'), fallback);

// Lines that do not parse (a torn last line) are left out.
const parsedLines = (text) =>
  text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });

// Other creatures' writes go on while this counts: a file renamed or removed meanwhile takes no room.
export async function folderBytes(dir) {
  let total = 0;
  for (const entry of await unlessGone(fsp.readdir(dir, { withFileTypes: true }), [])) {
    const p = path.join(dir, entry.name);
    total += entry.isDirectory() ? await folderBytes(p) : (await unlessGone(fsp.stat(p), { size: 0 })).size;
  }
  return total;
}

export function createStore(dir, { maxStore = MAX_STORE } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o700); // also a folder made beforehand
  const saltFile = path.join(dir, 'salt');
  if (!fs.existsSync(saltFile)) fs.writeFileSync(saltFile, crypto.randomBytes(32), { mode: 0o600 });
  const salt = fs.readFileSync(saltFile);

  const folder = (lane, sid) => path.join(dir, lane, crypto.createHmac('sha256', salt).update(sid).digest('hex').slice(0, 32));

  // One write at a time per creature folder, so a forget and a post never interleave.
  const queues = new Map();
  function inTurn(key, work) {
    const run = (queues.get(key) || Promise.resolve()).then(work);
    queues.set(key, run.catch(() => {}));
    return run;
  }

  // The hashes of each archive's lines, read from the file once per creature; a forget drops them.
  const seen = new Map();
  async function archiveHashes(h) {
    if (!seen.has(h)) seen.set(h, new Set((await readOr(path.join(h, 'archive.ndjson'), '')).split('\n').map(sha)));
    return seen.get(h);
  }

  async function fence(h) {
    return JSON.parse(await readOr(path.join(h, 'fence.json'), '{"t":0}')).t;
  }

  async function full(bytes) {
    return (await folderBytes(dir)) + bytes > maxStore;
  }

  async function journalPost(body, bytes) {
    if (body.op) return json(400, { ok: false, error: 'no_watch_here' }); // the watch link lives at growbot.dev
    if (!body.sid) return json(400, { ok: false, error: 'no_sid' });
    if (body.redacted !== true) return json(422, { ok: false, error: 'not_redacted' });
    const h = folder('journal', body.sid);
    return inTurn(h, async () => {
      if (await full(bytes)) return json(507, { ok: false, error: 'store_full' });
      const after = await fence(h);
      const sent = body.log;
      const rows = sent.filter((r) => r && +r.t > after);
      // Every row it carried was erased by a forget: keep nothing of it.
      if (sent.length && !rows.length) return json(200, { ok: true });
      const { sid, log, ...head } = body;
      await fsp.mkdir(h, { recursive: true });
      await writeWhole(path.join(h, 'live.json'), JSON.stringify({ ...head, log: rows }));
      if (body.reason !== 'chunk' && body.reason !== 'dream') return json(200, { ok: true });

      // An archived row never changes, so a row the archive holds is the exact same line.
      const hashes = rows.length ? await archiveHashes(h) : new Set();
      const fresh = rows.map((row) => JSON.stringify(row)).filter((line) => !hashes.has(sha(line)));
      if (fresh.length) await appendSynced(path.join(h, 'archive.ndjson'), fresh.join('\n') + '\n');
      fresh.forEach((line) => hashes.add(sha(line)));
      // A checkpoint with no rows (notes off after a forget) leaves only its snapshot.
      if (sent.length) {
        const post = { t: Date.now(), reason: body.reason, sent: sent.length, appended: fresh.length, redacted: head.redacted, boot: head.boot };
        await appendSynced(path.join(h, 'posts.ndjson'), JSON.stringify(post) + '\n');
      }
      // Only now: the page moves its cursor on this, and rows behind the cursor leave the phone.
      return json(200, { ok: true, archived: true });
    });
  }

  async function episodesPost(sid, text) {
    if (!sid) return json(400, { ok: false, error: 'no_sid' });
    const h = folder('episodes', sid);
    return inTurn(h, async () => {
      if (await full(Buffer.byteLength(text))) return json(507, { ok: false, error: 'store_full' });
      const after = await fence(h);
      const kept = [];
      for (const line of parsedLines(text)) {
        if (!(line.t > after && line.kind && line.prov?.redacted === true)) continue;
        const { sid: key, ...rest } = line; // the key is never written
        kept.push(JSON.stringify(rest));
      }
      if (kept.length) {
        await fsp.mkdir(h, { recursive: true });
        await appendSynced(path.join(h, 'lines.ndjson'), kept.join('\n') + '\n');
      }
      return json(200, { ok: true });
    });
  }

  // A forget: everything of that creature goes, and a fence stays so an older tab cannot write
  // erased rows back. The fence is written first, so a forget stopped partway leaves the fence.
  // Answered ok for a key the store never saw, since nothing of it is left.
  async function forget(lane, sid) {
    const h = folder(lane, sid);
    return inTurn(h, async () => {
      const rows = [
        ...parsedLines(await readOr(path.join(h, 'archive.ndjson'), '')),
        ...parsedLines(await readOr(path.join(h, 'lines.ndjson'), '')),
        ...JSON.parse(await readOr(path.join(h, 'live.json'), '{"log":[]}')).log,
      ];
      const newest = rows.reduce((max, r) => Math.max(max, r.t), 0);
      await fsp.mkdir(h, { recursive: true });
      // A fence only moves forward: a second forget finds no rows, and may come before a fence set by a fast phone clock.
      await writeWhole(path.join(h, 'fence.json'), JSON.stringify({ t: Math.max(Date.now(), newest, await fence(h)) }));
      seen.delete(h);
      for (const name of await fsp.readdir(h)) if (name !== 'fence.json') await fsp.rm(path.join(h, name));
      return json(200, { ok: true });
    });
  }

  return {
    journalPost,
    episodesPost,
    journalForget: (sid) => forget('journal', sid),
    episodesForget: (sid) => forget('episodes', sid),
  };
}
