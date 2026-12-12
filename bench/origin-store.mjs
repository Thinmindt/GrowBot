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
async function writeWhole(file, text) {
  const tmp = file + '.tmp';
  const fh = await fsp.open(tmp, 'w');
  try {
    await fh.writeFile(text);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmp, file);
}

async function appendSynced(file, text) {
  const fh = await fsp.open(file, 'a');
  try {
    await fh.writeFile(text);
    await fh.sync();
  } finally {
    await fh.close();
  }
}

async function readOr(file, fallback) {
  try {
    return await fsp.readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

async function folderBytes(dir) {
  let total = 0;
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    total += entry.isDirectory() ? await folderBytes(p) : (await fsp.stat(p)).size;
  }
  return total;
}

export function createStore(dir, { maxStore = MAX_STORE } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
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

  // The hashes of each archive's lines, read from the file on first use.
  const seen = new Map();
  async function archiveHashes(h) {
    if (!seen.has(h)) {
      const text = await readOr(path.join(h, 'archive.ndjson'), '');
      seen.set(h, new Set(text.split('\n').filter(Boolean).map(sha)));
    }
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
    if (typeof body.sid !== 'string' || !body.sid) return json(400, { ok: false, error: 'no_sid' });
    if (body.redacted !== true) return json(422, { ok: false, error: 'not_redacted' });
    const h = folder('journal', body.sid);
    return inTurn(h, async () => {
      if (await full(bytes)) return json(507, { ok: false, error: 'store_full' });
      const after = await fence(h);
      const sent = Array.isArray(body.log) ? body.log : [];
      const rows = sent.filter((r) => r && +r.t > after);
      // Every row it carried was erased by a forget: keep nothing of it.
      if (sent.length && !rows.length) return json(200, { ok: true });
      const { sid, log, ...head } = body;
      await fsp.mkdir(h, { recursive: true });
      await writeWhole(path.join(h, 'live.json'), JSON.stringify({ ...head, log: rows }));
      if (body.reason !== 'chunk' && body.reason !== 'dream') return json(200, { ok: true });

      // An archived row never changes, so a row the archive holds is the exact same line.
      const hashes = await archiveHashes(h);
      const fresh = rows.map((row) => JSON.stringify(row)).filter((line) => !hashes.has(sha(line)));
      if (fresh.length) await appendSynced(path.join(h, 'archive.ndjson'), fresh.join('\n') + '\n');
      fresh.forEach((line) => hashes.add(sha(line)));
      const post = { t: Date.now(), reason: body.reason, sent: sent.length, appended: fresh.length, redacted: head.redacted, boot: head.boot };
      await appendSynced(path.join(h, 'posts.ndjson'), JSON.stringify(post) + '\n');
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
      for (const raw of text.split('\n')) {
        let line;
        try {
          line = JSON.parse(raw);
        } catch {
          continue;
        }
        if (!(line?.t > after && line.kind && line.prov?.redacted === true)) continue;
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
  // erased rows back. Answered ok for a key the store never saw, since nothing of it is left.
  async function forget(lane, sid) {
    if (!sid) return json(400, { ok: false, error: 'no_sid' });
    const h = folder(lane, sid);
    return inTurn(h, async () => {
      const rows = [...(await readOr(path.join(h, 'archive.ndjson'), '')).split('\n'), ...(await readOr(path.join(h, 'lines.ndjson'), '')).split('\n')]
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      rows.push(...JSON.parse(await readOr(path.join(h, 'live.json'), '{"log":[]}')).log);
      const newest = rows.reduce((max, r) => Math.max(max, +r?.t || 0), 0);
      await fsp.rm(h, { recursive: true, force: true });
      seen.delete(h);
      await fsp.mkdir(h, { recursive: true });
      await writeWhole(path.join(h, 'fence.json'), JSON.stringify({ t: Math.max(Date.now(), newest) }));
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
