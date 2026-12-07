// Run: node --test bench/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { plan, nextRun, nextDeadline, motionCounts, percentile, summarize, pool, paceFails, verdict, startFailed, stamp } from './pages/ar-camera.mjs';

const fill = (n, value) => Array(n).fill(value);

// A run's stored numbers, as the page leaves them: a quiet 20 s window, 500 ticks 1 ms late and
// 1,200 motion gaps of 16.7 ms. `over` replaces fields, one level deep.
function row(id, over = {}) {
  const r = {
    id,
    secs: 25,
    windowMs: 20000,
    ticks: { lateness: fill(500, 1), last60: 0, longestGap: 41 },
    motion: { gaps: fill(1200, 16.7), last60: 0, longestGap: 30 },
    eye: { facingMode: 'user', longestGap: 40, state: 'live', muted: false },
    events: [],
  };
  if (/^(ar|long|light|warmup)/.test(id)) {
    r.ar = { started: true, firstRealPose: 800, overlay: 'screen', endAsked: 25000, endedAt: 25004 };
    r.after = { eyeState: 'live', eyeMuted: false, eyeAge: 30, motionAge: 20 };
  }
  for (const [key, value] of Object.entries(over)) r[key] = value?.constructor === Object ? { ...r[key], ...value } : value;
  return r;
}

// Every run of the plan, healthy, with stalls that the gate sees. `over` maps a run id to its changes.
function series(over = {}) {
  const rows = Object.fromEntries(plan().filter((run) => !run.light).map((run) => [run.id, row(run.id)]));
  rows['stall-light'] = row('stall-light', { stall: { ms: 30, every: 210 }, ticks: { lateness: [...fill(450, 1), ...fill(50, 25)] } });
  rows['stall-heavy'] = row('stall-heavy', { ticks: { lateness: [...fill(400, 1), ...fill(40, 60)] }, motion: { gaps: [...fill(1100, 16.7), ...fill(100, 70)] } });
  rows.long = row('long', { windowMs: 295000, ticks: { lateness: fill(7375, 1), last60: 5875, last60Gap: 41 }, motion: { gaps: fill(17700, 16.7), last60: 14100, last60Gap: 30 } });
  for (const [id, changes] of Object.entries(over)) rows[id] = row(id, changes);
  return rows;
}
// 30 of 500 ticks `ms` late: the run's p99, and still the p99 when five such runs are pooled.
const late = (ms) => ({ ticks: { lateness: [...fill(470, 1), ...fill(30, ms)] } });

test('the plan: a warm-up, AR and control alternating five times, the two stalls, the 5-minute run, then the light rerun', () => {
  const runs = plan({ secs: 40, stallMs: 35 });
  assert.deepEqual(runs.map((r) => r.id), [
    'warmup', 'ar1', 'control1', 'ar2', 'control2', 'ar3', 'control3', 'ar4', 'control4', 'ar5', 'control5',
    'stall-light', 'stall-heavy', 'long', 'light1', 'light2', 'light3', 'light4', 'light5',
  ]);
  assert.deepEqual(runs.find((r) => r.id === 'stall-light').stall, { ms: 35, every: 210 });
  assert.deepEqual(runs.find((r) => r.id === 'stall-heavy').stall, { ms: 60, every: 500 });
  assert.equal(runs.find((r) => r.id === 'ar1').secs, 40);
  assert.equal(runs.find((r) => r.id === 'long').secs, 300);
});

test('the next run is the first one missing; the light rerun comes only when the verdict asks; a camera fail ends the series', () => {
  assert.equal(nextRun({}, {}).id, 'warmup');
  assert.equal(nextRun({ warmup: row('warmup'), ar1: row('ar1') }, {}).id, 'control1');
  assert.equal(nextRun(series(), {}), undefined);
  assert.equal(nextRun(series({ ar2: late(30) }), {}).id, 'light1');
  assert.equal(nextRun({ warmup: row('warmup'), ar1: row('ar1', { ar: { started: false } }) }, {}), undefined);
});

test('the loop is due every 40 ms, and a tick 40 ms or more late re-anchors it', () => {
  assert.equal(nextDeadline(1000, 1010), 1040);
  assert.equal(nextDeadline(1000, 1040), 1080);
});

test('a motion sample counts only when gravity and rotation are all finite', () => {
  const gravity = { x: 0, y: 9.8, z: 0.1 };
  const rotation = { alpha: 1, beta: 2, gamma: 3 };
  assert.equal(motionCounts(gravity, rotation), true);
  assert.equal(motionCounts(gravity, null), false);
  assert.equal(motionCounts(null, rotation), false);
  assert.equal(motionCounts(gravity, { ...rotation, gamma: null }), false);
});

test('percentiles are by nearest rank', () => {
  const values = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.equal(percentile(values, 99), 99);
  assert.equal(percentile([4, 1, 3, 2], 50), 2);
});

test('a run is measured from 5 s after its start, to 0.1 ms, and a stream that stops shows its gap to the end', () => {
  const s = summarize({
    t0: 1000,
    end: 26000,
    ticks: [[3000, 40, 9], [6000, 40, 1.26], [6040, 40.04, 1.24], [26005, 19965, 5]],
    motion: [[7000, 16.66]],
    raf: [6500, 7000],
    eye: [1500, 2900, 7000],
  });
  assert.equal(s.windowMs, 20000);
  assert.deepEqual(s.ticks.lateness, [1.3, 1.2]);
  assert.deepEqual(s.ticks.gaps, [40, 40]);
  assert.equal(s.ticks.rate, 0.1);
  assert.equal(s.ticks.longestGap, 19965);
  assert.deepEqual(s.motion.gaps, [16.7]);
  assert.equal(s.motion.longestGap, 19000);
  assert.deepEqual(s.raf, { fps: 0.1, longestGap: 19000 });
  assert.deepEqual(s.eye, { frames: 1, startGap: 3100, longestGap: 19000 });
});

test('a run with no motion, no ticks and no eye frames shows each as quiet for the whole run', () => {
  const s = summarize({ t0: 0, end: 25000, ticks: [], motion: [], raf: [], eye: [] });
  assert.equal(s.ticks.longestGap, 25000);
  assert.equal(s.motion.longestGap, 25000);
  assert.equal(s.motion.max, -Infinity);
  assert.deepEqual(s.eye, { frames: 0, startGap: 5000, longestGap: 20000 });
});

test('the 5-minute run marks where its last 60 s begin', () => {
  const s = summarize({ t0: 0, end: 300000, ticks: [[239000, 40, 1], [241000, 40, 1]], motion: [[239000, 16], [241000, 16]], raf: [], eye: [] });
  assert.equal(s.ticks.last60, 1);
  assert.equal(s.motion.last60, 1);
  const ticks = summarize({ t0: 0, end: 300000, ticks: [[30000, 260, 1], [250000, 40, 1], [299990, 40, 1]], motion: [], raf: [], eye: [] }).ticks;
  assert.deepEqual([ticks.longestGap, ticks.last60Gap], [260, 40]);
  assert.deepEqual(pool([{ ...s, windowMs: 295000 }], true).lateness, [1]);
});

test('each pace rule fails on its own, just past the margin', () => {
  const controls = pool([row('control1')]);
  assert.deepEqual(paceFails(pool([row('ar1')]), controls), []);
  assert.deepEqual(paceFails(pool([row('ar1', { ticks: { lateness: fill(494, 1) } })]), controls), ['rate']);
  assert.deepEqual(paceFails(pool([row('ar1', { ticks: { lateness: fill(496, 1) } })]), controls), []);
  assert.deepEqual(paceFails(pool([row('ar1', late(11.1))]), controls), ['lateness']);
  assert.deepEqual(paceFails(pool([row('ar1', late(11))]), controls), []);
  assert.deepEqual(paceFails(pool([row('ar1', late(20.1))]), pool([row('control1', late(10.1))])), [], 'exactly 10 ms in tenths is not over');
  assert.deepEqual(paceFails(pool([row('ar1', { motion: { gaps: [...fill(1185, 16.7), ...fill(15, 26.8)] } })]), controls), ['motion']);
  assert.deepEqual(paceFails(pool([row('ar1', { ticks: { longestGap: 251 } })]), controls), ['stops']);
  assert.deepEqual(paceFails(pool([row('ar1', { motion: { longestGap: 1001 } })]), controls), ['stops']);
  const controlsCross = pool([row('control1', { ticks: { longestGap: 300 }, motion: { longestGap: 1500 } })]);
  assert.deepEqual(paceFails(pool([row('ar1', { motion: { longestGap: 1001 } })]), controlsCross), []);
  assert.deepEqual(paceFails(pool([row('ar1', { ticks: { longestGap: 251 } })]), controlsCross), []);
});

test('a healthy series passes', () => {
  const v = verdict(series());
  assert.equal(v.outcome, 'pass');
  assert.equal(v.arms.control.rate, 25);
  assert.deepEqual(v.arms.ar.lateness, { p50: 1, p95: 1, p99: 1, max: 1 });
});

test('the camera fails (criterion 4) when AR will not start, the eye stops, freezes or is not back, or the page hides with the overlay', () => {
  const cases = [
    [{ ar: { started: false } }, /^ar3: AR did not start beside the front camera in either order$/],
    [{ eye: { longestGap: 1000.1 } }, /ar3: the front camera stopped/],
    [{ eye: { facingMode: 'environment' } }, /ar3: the front camera stopped/],
    [{ eye: { state: 'ended' } }, /ar3: the front camera stopped/],
    [{ eye: { muted: true } }, /ar3: the front camera stopped/],
    [{ after: { eyeState: 'ended' } }, /ar3: the front camera was not back/],
    [{ after: { eyeMuted: true } }, /ar3: the front camera was not back/],
    [{ after: { eyeAge: 1000 } }, /ar3: the front camera was not back/],
    [{ events: [{ at: 9000, what: 'hidden' }] }, /ar3: hidden with the overlay granted/],
  ];
  for (const [changes, why] of cases) {
    const v = verdict(series({ ar3: changes }));
    assert.equal(v.outcome, 'camera');
    assert.match(v.why.join(' | '), why);
  }
  assert.equal(verdict({ warmup: row('warmup', { ar: { started: false } }) }).outcome, 'incomplete', 'the warm-up is not graded');
});

test('an overlay that was not granted is a setup failure, hidden or not', () => {
  assert.equal(verdict(series({ long: { ar: { overlay: null }, events: [{ at: 9000, what: 'hidden' }] } })).outcome, 'setup');
});

test('the verdict waits for every run of the plan', () => {
  const rows = series();
  delete rows['stall-heavy'];
  assert.deepEqual(verdict(rows), { outcome: 'incomplete', why: [], arms: {} });
});

test('what criteria 4 and 5 do not decide goes to Fathom: a late pose, motion not back, a failed gate, a 5-minute run off pace', () => {
  const cases = [
    [{ ar2: { ar: { firstRealPose: 5001 } } }, /ar2: no real pose/],
    [{ ar2: { ar: { firstRealPose: null } } }, /ar2: no real pose/],
    [{ ar2: { after: { motionAge: 1000 } } }, /ar2: motion was not back/],
    [{ control1: { secs: 40 }, control3: late(30) }, /controls 1, 3, 5 fail lateness.*longer than 40 s .*tap Start over/],
    [{ 'stall-light': { stall: { ms: 35, every: 210 } } }, /light stall passed.*above 35 ms .*tap Start over/],
    [{ 'stall-heavy': { ticks: { lateness: [...fill(400, 1), ...fill(40, 60)] } } }, /heavy stall passed motion$/],
    [{ long: { windowMs: 295000, ticks: { lateness: [...fill(7345, 1), ...fill(30, 40)], last60: 5875 }, motion: { gaps: fill(17700, 16.7), last60: 14100 } } }, /last 60 s fail lateness/],
    [{ long: { windowMs: 295000, ticks: { lateness: fill(7375, 1), last60: 5875, last60Gap: 260 }, motion: { gaps: fill(17700, 16.7), last60: 14100, last60Gap: 30 } } }, /last 60 s fail stops/],
    [{ ar2: { ar: { endedAt: 3000 } } }, /ar2: the AR session ended before the run did/],
  ];
  for (const [changes, why] of cases) {
    const v = verdict(series(changes));
    assert.equal(v.outcome, 'fathom');
    assert.match(v.why.join(' | '), why);
  }
});

test('the 5-minute run is judged on its last 60 s for the stops too', () => {
  const long = { windowMs: 295000, ticks: { lateness: fill(7375, 1), last60: 5875, longestGap: 260, last60Gap: 41 }, motion: { gaps: fill(17700, 16.7), last60: 14100, longestGap: 1500, last60Gap: 30 } };
  assert.equal(verdict(series({ long })).outcome, 'pass');
});

test('AR that will not start beside the open eye gets one more tap in the other order, then a row', () => {
  const first = { order: 'eye-first', error: 'NotSupportedError: no' };
  assert.deepEqual(startFailed('eye-first', [], 'NotSupportedError: no'), { order: 'eye-last', errors: [first], row: null });
  const second = { order: 'eye-last', error: 'NotReadableError: busy' };
  assert.deepEqual(startFailed('eye-last', [first], 'NotReadableError: busy'), { order: 'eye-last', errors: [], row: { ar: { started: false, errors: [first, second] } } });
});

test('AR off pace with a sound gate asks for the getViewerPose-only rerun, whose miss decides', () => {
  const offPace = { ar2: late(30) };
  assert.equal(verdict(series(offPace)).outcome, 'light');
  const withRerun = (lightRun) => series({ ...offPace, ...Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`light${i}`, lightRun])) });
  const cases = [
    [late(21.1), 'camera', /still fails lateness by more than double/],
    [late(21), 'fathom', /misses lateness within double/],
    [{ ticks: { longestGap: 251 } }, 'fathom', /misses stops within double/],
    [{}, 'fathom', /rerun passed/],
  ];
  for (const [lightRun, outcome, why] of cases) {
    const v = verdict(withRerun(lightRun));
    assert.equal(v.outcome, outcome);
    assert.match(v.why.join(' | '), why);
  }
});

test('the version stamp is the SHA-256 of the page and the module, as the README checks it', async () => {
  const files = ['ar-camera.html', 'ar-camera.mjs'].map((name) => fs.readFileSync(new URL(`./pages/${name}`, import.meta.url)));
  const expected = crypto.createHash('sha256').update(Buffer.concat(files)).digest('hex').slice(0, 12);
  assert.equal(await stamp(files.map((bytes) => bytes.toString('utf8'))), expected);
});
