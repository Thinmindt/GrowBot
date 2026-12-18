// Deploys the creature origin from the live checkout it is run in: fetches, runs the bench tests on the
// fetched commit in a separate worktree, and only if they pass fast-forwards the live tree, restarts the
// service and checks that it answers. The origin serves app/ from the live tree on every request, so
// moving the tree before the tests would put an untested page on the phone at once.
//
//   cd ~/growbot-bench && node bench/deploy-origin.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

// True once GET /api/config answers with an updatedAt at `since` or later: updatedAt is the origin's
// start time, so an origin that was not restarted does not count. The origin refuses any Host but its
// own, with a body that is not JSON. Anything else on the port, or a stalled answer, is a retry.
function answers({ port, host, since, within }) {
  const until = Date.now() + within;
  return new Promise((resolve) => {
    const retry = () => (Date.now() < until ? setTimeout(ask, 250) : resolve(false));
    const fresh = (body) => {
      try {
        return JSON.parse(body).updatedAt >= since;
      } catch {
        return false;
      }
    };
    const ask = () => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/config', headers: { host }, timeout: 1000 }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => (fresh(body) ? resolve(true) : retry()));
        res.on('error', retry);
      });
      req.on('timeout', () => req.destroy());
      req.on('error', retry);
    };
    ask();
  });
}

// Returns the exit code. `restart` restarts the service; `say` gets the outcome line. `installed` is
// the unit file root installed; the deploy compares the file, not whether systemd has reloaded it. A git
// failure throws before the live tree moves.
export async function deploy({ live, unit, installed, port, host, restart, say, within = 10000 }) {
  if (run('git', ['status', '--porcelain'], live)) {
    say(`the live tree has uncommitted changes: nothing fetched, ${unit} not restarted`);
    return 1;
  }
  run('git', ['fetch', '--quiet', 'origin'], live);
  const next = run('git', ['rev-parse', '--short', 'origin/main'], live);
  // Ahead of origin/main, a fast-forward would be a no-op and the restart would run untested commits.
  if (spawnSync('git', ['merge-base', '--is-ancestor', 'HEAD', next], { cwd: live }).status !== 0) {
    say(`the live tree has commits that are not on origin/main: nothing moved, ${unit} not restarted`);
    return 1;
  }
  if (run('git', ['show', `${next}:bench/growbot-origin@.service`], live) !== fs.readFileSync(installed, 'utf8').trim()) {
    say(
      `bench/growbot-origin@.service on ${next} differs from the installed ${installed}: nothing moved, ${unit} not restarted. ` +
        `As root: git -c safe.directory=${live} -C ${live} show ${next}:bench/growbot-origin@.service > ${installed} && systemctl daemon-reload, then deploy again`,
    );
    return 1;
  }
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-deploy-'));
  // Run under a test runner (its own tests), the run would report to that runner and exit 0 whatever it found.
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  run('git', ['worktree', 'add', '--quiet', '--detach', tree, next], live);
  const tests = spawnSync(process.execPath, ['--test', 'bench/*.test.mjs'], { cwd: tree, env, encoding: 'utf8' });
  run('git', ['worktree', 'remove', '--force', tree], live);
  if (tests.status !== 0) {
    say(tests.stdout.split('\n').filter((line) => /^\s*not ok /.test(line)).join('\n'));
    say(`tests failed on ${next}: the live tree and ${unit} are left as they were`);
    return 1;
  }
  const prev = run('git', ['rev-parse', '--short', 'HEAD'], live);
  // Fast-forward only: a commit made in the live tree while the tests ran, or merge.ff=false, would
  // otherwise make a merge commit the tests never saw.
  run('git', ['merge', '--quiet', '--ff-only', next], live);
  const since = Date.now();
  let failed = null;
  let back = `git reset --hard ${prev}, then restart ${unit}`;
  try {
    restart();
    if (!(await answers({ port, host, since, within }))) failed = `did not answer /api/config as a new process within ${within / 1000} s`;
  } catch (err) {
    failed = `was not restarted (${err.message.trim()})`;
    back = `git reset --hard ${prev}; if ${unit} is not running, it needs root to start`;
  }
  if (failed) {
    say(`${unit} ${failed}. The live tree moved ${prev} -> ${next}; to go back: ${back}`);
    return 1;
  }
  say(`deployed ${next}: ${unit} answers /api/config`);
  return 0;
}

if (path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The same values growbot-origin@.service starts the origin with.
  const { BENCH_ORIGIN } = parseEnv(fs.readFileSync(path.join(os.homedir(), '.config', 'growbot-bench.env'), 'utf8'));
  const unit = `growbot-origin@${os.userInfo().username}.service`;
  process.exitCode = await deploy({
    live: process.cwd(),
    unit,
    installed: '/etc/systemd/system/growbot-origin@.service',
    port: 8791,
    host: `${new URL(BENCH_ORIGIN).hostname}:8443`,
    restart: () => run('sudo', ['-n', 'systemctl', 'restart', unit]),
    say: console.log,
  });
}
