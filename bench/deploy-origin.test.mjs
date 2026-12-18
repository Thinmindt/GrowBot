import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deploy } from './deploy-origin.mjs';

const HOST = 'box.example.ts.net:8443';
const UNIT = 'growbot-origin@someone.service';
const PASS = "import test from 'node:test'; test('ok', () => {});\n";
const FAIL = "import test from 'node:test'; test('broken', () => { throw new Error('no'); });\n";

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8' }).trim();

// A remote holding one passing test, the live clone of it, and a stand-in for the service on a port
// it holds for the whole test. Like the origin it answers /api/config for HOST only, with updatedAt
// its start time. restart() drops connections for 300 ms, then answers as a newly started process.
async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-test-'));
  const remote = path.join(dir, 'remote');
  const live = path.join(dir, 'live');
  fs.mkdirSync(path.join(remote, 'bench'), { recursive: true });
  git(remote, 'init', '--quiet', '-b', 'main');
  const push = (body) => {
    fs.writeFileSync(path.join(remote, 'bench', 'a.test.mjs'), body);
    git(remote, 'add', '.');
    git(remote, 'commit', '--quiet', '-m', 'change');
    return git(remote, 'rev-parse', 'HEAD');
  };
  push(PASS);
  git(dir, 'clone', '--quiet', remote, live);

  const r = { live, push, restarts: 0, restartedOn: null, lines: [], up: true, answers: 'json', startedAt: 1 };
  r.head = () => git(live, 'rev-parse', 'HEAD');
  const service = http.createServer((req, res) => {
    if (!r.up) return req.socket.destroy();
    if (r.answers === 'never') return;
    if (r.answers === 'stalls') return res.writeHead(200).write('{');
    if (r.answers === 'text') return res.writeHead(200).end('not json');
    if (req.headers.host !== HOST) return res.writeHead(403).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, updatedAt: r.startedAt }));
  });
  await new Promise((resolve) => service.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    service.closeAllConnections();
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  r.restart = () => {
    r.restarts++;
    r.restartedOn = r.head();
    r.up = false;
    setTimeout(() => Object.assign(r, { up: true, startedAt: Date.now() }), 300);
  };
  r.deploy = (opts = {}) =>
    deploy({
      live,
      unit: UNIT,
      port: service.address().port,
      host: HOST,
      within: 3000,
      say: (line) => r.lines.push(line),
      restart: () => r.restart(),
      ...opts,
    });
  return r;
}

test('a dirty live tree is refused; the same tree, clean, deploys and restarts on the new commit', async (t) => {
  const r = await setup(t);
  const start = r.head();
  const next = r.push(PASS + '// next\n');
  fs.writeFileSync(path.join(r.live, 'bench', 'a.test.mjs'), 'edited by hand\n');

  assert.equal(await r.deploy(), 1);
  assert.deepEqual([r.head(), r.restarts], [start, 0]);
  assert.match(r.lines.at(-1), /uncommitted changes: nothing fetched, growbot-origin@someone\.service not restarted/);

  git(r.live, 'checkout', '--', '.');
  assert.equal(await r.deploy(), 0);
  assert.deepEqual([r.head(), r.restartedOn], [next, next]);
  assert.match(r.lines.at(-1), /deployed .*: growbot-origin@someone\.service answers \/api\/config/);
});

test('failing tests on the fetched commit leave HEAD and the service alone; passing tests restart', async (t) => {
  const r = await setup(t);
  const start = r.head();
  r.push(FAIL);

  assert.equal(await r.deploy(), 1);
  assert.deepEqual([r.head(), r.restarts], [start, 0]);
  assert.match(r.lines.at(-1), /tests failed .* the live tree and growbot-origin@someone\.service are left as they were/);
  assert.match(r.lines.at(-2), /\bfail 1\b/);
  assert.equal(git(r.live, 'worktree', 'list').split('\n').length, 1);

  const fixed = r.push(PASS);
  assert.equal(await r.deploy(), 0);
  assert.deepEqual([r.head(), r.restartedOn], [fixed, fixed]);
});

test('a live tree with a commit of its own is not moved and the service is not restarted', async (t) => {
  const r = await setup(t);
  // With an identity of its own, the live tree could take a merge commit if the deploy allowed one.
  git(r.live, 'config', 'user.name', 'someone');
  git(r.live, 'config', 'user.email', 'someone@example.com');
  fs.writeFileSync(path.join(r.live, 'local.txt'), 'by hand\n');
  git(r.live, 'add', '.');
  git(r.live, 'commit', '--quiet', '-m', 'local');
  const local = r.head();
  r.push(PASS + '// next\n');

  await assert.rejects(r.deploy());
  assert.deepEqual([r.head(), r.restarts], [local, 0]);
});

test('the answer check names the service that did not come back, and how to go back', { timeout: 60000 }, async (t) => {
  const r = await setup(t);
  const start = r.head().slice(0, 7);
  const way = new RegExp(`live tree moved ${start} -> .*git reset --hard ${start}, then restart growbot-origin@someone\\.service`);

  // Not restarted: the process that was already running still answers, with its old start time.
  r.push(PASS + '// 1\n');
  assert.equal(await r.deploy({ restart: () => {} }), 1);
  assert.match(r.lines.at(-1), /^growbot-origin@someone\.service did not answer \/api\/config as a new process/);
  assert.match(r.lines.at(-1), way);

  // The restart itself is refused.
  r.push(PASS + '// 2\n');
  assert.equal(await r.deploy({ restart: () => { throw new Error('sudo: a password is required'); } }), 1);
  assert.match(r.lines.at(-1), /^growbot-origin@someone\.service was not restarted \(sudo: a password is required\)/);
  assert.match(r.lines.at(-1), /to go back: git reset --hard \w+; if growbot-origin@someone\.service is not running, it needs root to start$/);

  // Restarted, but asked with a Host that is not its own, which the origin refuses.
  r.push(PASS + '// 3\n');
  assert.equal(await r.deploy({ host: 'elsewhere.example:8443' }), 1);
  assert.match(r.lines.at(-1), /^growbot-origin@someone\.service did not answer/);

  // Restarted, but it takes the connection and never answers; sends headers and stalls; answers not JSON.
  for (const [n, answers] of [[4, 'never'], [5, 'stalls'], [6, 'text']]) {
    r.push(PASS + `// ${n}\n`);
    r.answers = answers;
    assert.equal(await r.deploy(), 1);
    assert.match(r.lines.at(-1), /^growbot-origin@someone\.service did not answer .*git reset --hard \w+, then restart/);
  }
});
