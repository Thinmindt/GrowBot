// Run: node --test bench/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { plan, nextRun, nextDeadline, motionCounts, percentile, summarize, pool, posedPart, paceFails, verdict, OUTCOMES, ownRows, stamp } from './pages/ar-camera.mjs';
import { MAX_WRITE } from './server.mjs';

const fill = (n, value) => Array(n).fill(value);
const TRACKED = ['textured-off', 'long'];
const COVERED = ['covered-on', 'covered-no-jpeg', 'covered-no-small', 'covered-off'];

// A run's stored numbers, as the page leaves them: a quiet, still, lit 55 s window, 1,375 ticks
// 1 ms late and 3,300 motion gaps of 16.7 ms; AR runs with no pose, the tracked ones posed
// throughout. `over` replaces fields, one level deep.
function row(key, over = {}) {
  const r = {
    key,
    id: key.replace('-rerun', ''),
    secs: 60,
    windowMs: 55000,
    ticks: { lateness: fill(1375, 1), gaps: fill(1375, 40), longestGap: 41 },
    motion: { gaps: fill(3300, 16.7), longestGap: 30 },
    hold: { rotation: 0.4, gravity: 0.3, brightness: 92, flags: [] },
    readLog: { judged: 22, stalled: 0 },
    posed: { changes: [], ms: 0, ticks: [], motion: [] },
    eye: { facingMode: 'user', longestGap: 40, state: 'live', muted: false },
    events: [],
  };
  if (/^(covered|textured|long)/.test(key)) {
    r.ar = { overlay: 'screen', xrFrames: 1650, realFrames: 0, emulatedFrames: 0, endAsked: 60000, endedAt: 60004 };
    r.after = { eyeState: 'live', eyeMuted: false, eyeAge: 30, motionAge: 20 };
  }
  if (TRACKED.includes(r.id)) {
    r.ar.realFrames = 1600;
    r.posed = { changes: [[800, true]], ms: 55000, ticks: [[0, 1375]], motion: [[0, 3300]], quiet: { ticks: 41, motion: 30 } };
  }
  for (const [field, value] of Object.entries(over)) r[field] = value?.constructor === Object ? { ...r[field], ...value } : value;
  return r;
}
// 80 of 1,375 ticks `ms` late: the run's p99.
const late = (ms) => ({ ticks: { lateness: [...fill(1295, 1), ...fill(80, ms)] } });
const flag = { hold: { rotation: 40, gravity: 6, brightness: 92, flags: ['rotation', 'gravity'] } };

// Every run of the plan, sound: a nudge that flags, a covered read-on run that stalls at every
// read and fails pace, stalls that the gate sees. `over` maps a row's key to its changes.
function series(over = {}) {
  const rows = Object.fromEntries(plan().map((run) => [run.id, row(run.id)]));
  rows.nudge = row('nudge', flag);
  rows['covered-on'] = row('covered-on', { ...late(60), readLog: { judged: 22, stalled: 22 } });
  rows['stall-light'] = row('stall-light', { stall: { ms: 30, every: 210 }, ticks: { lateness: [...fill(1240, 1), ...fill(135, 25)] } });
  rows['stall-heavy'] = row('stall-heavy', { ticks: { lateness: [...fill(1100, 1), ...fill(110, 60)] }, motion: { gaps: [...fill(3000, 16.7), ...fill(300, 70)] } });
  rows.long = row('long', { windowMs: 295000, ticks: { lateness: fill(7375, 1), gaps: fill(7375, 40) }, motion: { gaps: fill(17700, 16.7) }, posed: { changes: [[800, true]], ms: 295000, ticks: [[0, 7375]], motion: [[0, 17700]] } });
  for (const [key, changes] of Object.entries(over)) rows[key] = row(key, changes);
  return rows;
}
const why = (v) => v.why.join(' | ');

test('the plan: the nudge, the four covered arms, the textured arm, five controls, the two stalls, then the 5-minute run', () => {
  const runs = plan({ secs: 45, stallMs: 35 });
  assert.deepEqual(runs.map((r) => r.id), [
    'nudge', 'covered-on', 'covered-no-jpeg', 'covered-no-small', 'covered-off', 'textured-off',
    'control1', 'control2', 'control3', 'control4', 'control5', 'stall-light', 'stall-heavy', 'long',
  ]);
  const by = Object.fromEntries(runs.map((r) => [r.id, r]));
  assert.deepEqual(COVERED.map((id) => [by[id].arm, by[id].lens, by[id].secs]), fill(4, ['ar', 'capped', 45]));
  assert.deepEqual(COVERED.map((id) => by[id].reads), [
    { jpeg: true, small: true }, { jpeg: false, small: true }, { jpeg: true, small: false }, { jpeg: false, small: false },
  ]);
  assert.deepEqual([by['textured-off'].lens, by['textured-off'].reads], ['open', { jpeg: false, small: false }]);
  assert.deepEqual([by.long.lens, by.long.reads, by.long.secs], ['open', { jpeg: true, small: true }, 300]);
  assert.deepEqual([by.nudge.arm, by.nudge.nudge, by.nudge.secs], ['control', true, 20]);
  assert.deepEqual([by.control3.arm, by.control3.reads, by.control3.secs], ['control', { jpeg: true, small: true }, 45]);
  assert.deepEqual([by['stall-light'].stall, by['stall-light'].secs], [{ ms: 35, every: 210 }, 25]);
  assert.deepEqual(by['stall-heavy'].stall, { ms: 60, every: 500 });
});

test('the next run is the first one missing; a flagged run goes once more under its rerun key; twice flagged ends the series', () => {
  assert.equal(nextRun({}, {}).key, 'nudge');
  const start = { nudge: row('nudge', flag) };
  assert.equal(nextRun(start, {}).key, 'covered-on', 'the nudge is meant to flag');
  const once = { ...start, 'covered-on': row('covered-on', flag) };
  assert.deepEqual([nextRun(once, {}).key, nextRun(once, {}).id], ['covered-on-rerun', 'covered-on']);
  assert.equal(nextRun({ ...once, 'covered-on-rerun': row('covered-on-rerun') }, {}).key, 'covered-no-jpeg');
  assert.equal(nextRun({ ...once, 'covered-on-rerun': row('covered-on-rerun', flag) }, {}), undefined);
  assert.equal(nextRun(series(), {}), undefined);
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

const still = (at) => [at, 16, 0.2, 0, 0, 9.8];
const quiet = { raf: [], eye: [], jpeg: [], small: [], poses: [] };

test('a run is measured from 5 s after its start, to 0.1 ms, and a stream that stops shows its gap to the end', () => {
  const s = summarize({
    ...quiet,
    t0: 1000,
    end: 26000,
    ticks: [[3000, 40, 9], [6000, 40, 1.26], [6040, 40.04, 1.24], [26005, 19965, 5]],
    motion: [[7000, 16.66, 0.2, 0, 0, 9.8]],
    raf: [6500, 7000],
    eye: [1500, 2900, 7000],
  });
  assert.equal(s.windowMs, 20000);
  assert.deepEqual(s.ticks.lateness, [1.3, 1.2]);
  assert.deepEqual(s.ticks.gaps, [40, 40]);
  assert.equal(s.ticks.first, 5000);
  assert.equal(s.ticks.rate, 0.1);
  assert.equal(s.ticks.longestGap, 19965);
  assert.deepEqual(s.motion.gaps, [16.7]);
  assert.equal(s.motion.longestGap, 19000);
  assert.deepEqual(s.raf, { fps: 0.1, longestGap: 19000 });
  assert.deepEqual(s.eye, { frames: 1, startGap: 3100, longestGap: 19000 });
});

test('a run with no motion, no ticks and no eye frames shows each as quiet for the whole run', () => {
  const s = summarize({ ...quiet, t0: 0, end: 25000, ticks: [], motion: [] });
  assert.equal(s.ticks.longestGap, 25000);
  assert.equal(s.motion.longestGap, 25000);
  assert.equal(s.motion.max, -Infinity);
  assert.equal(s.ticks.first, 25000, 'with no tick in the window, the first tick reads as the run end');
  assert.deepEqual(s.eye, { frames: 0, startGap: 5000, longestGap: 20000 });
});

test('each read logs its start from t0 and its step times; a JPEG read stalled when a tick within 150 ms of it fired over 20 ms late', () => {
  const s = summarize({
    ...quiet,
    t0: 1000,
    end: 21000,
    // 9490 and 9651 are late but outside 9500's 150 ms, one just before it and one just after.
    ticks: [[6010, 40, 1], [7030, 40, 30], [9490, 40, 30], [9530, 40, 15], [9651, 40, 30], [20960, 40, 25]],
    motion: [still(7000)],
    jpeg: [[2000, 0.1, 2, 9], [7000, 0.12, 3.04, 20.06], [9500, 0.1, 2, 8], [20900, 0.1, 2, 8]],
    small: [[6250, 0.51, 0.24, null, 91.94], [6500, 0.5, 0.2, 0.04, 50]],
  });
  assert.deepEqual(s.readLog.jpeg[1], [6000, 0.1, 3, 20.1]);
  assert.deepEqual(s.readLog.small, [[5250, 0.5, 0.2, null, 91.9], [5500, 0.5, 0.2, 0, 50]]);
  assert.deepEqual([s.readLog.judged, s.readLog.stalled], [2, 1], 'the read before the window and the one too near its end are not judged; 15 ms late is not a stall');
});

test('the hold: peak rotation, how far gravity moved, and the dimmest small read, each flagged past its threshold', () => {
  const tilted = [8000, 16, 6.04, 0, 9.8 * Math.sin((4 * Math.PI) / 180), 9.8 * Math.cos((4 * Math.PI) / 180)];
  const moved = summarize({ ...quiet, t0: 1000, end: 21000, ticks: [], motion: [[4000, 16, 50, 9.8, 0, 0], still(7000), tilted], small: [[3000, 1, 1, null, 3], [7000, 1, 1, null, 50]] });
  assert.deepEqual(moved.hold, { rotation: 6, gravity: 4, brightness: 50, flags: ['rotation', 'gravity'] }, 'what came before the window does not count');
  // (0, 0.1, 9.8) against itself rounds to a cosine just over 1.
  const dark = summarize({ ...quiet, t0: 1000, end: 21000, ticks: [], motion: [[7000, 16, 0.2, 0, 0.1, 9.8], [8000, 16, 5, 0, 0.1, 9.8]], small: [[7000, 1, 1, null, 19.9]] });
  assert.deepEqual(dark.hold, { rotation: 5, gravity: 0, brightness: 19.9, flags: ['dark'] });
});

test('pose changes are logged from t0, and the time with a real pose is kept as index spans of the window', () => {
  const s = summarize({
    ...quiet,
    t0: 1000,
    end: 21000,
    ticks: [[6010, 40, 1], [7030, 40, 1], [9530, 40, 1], [20960, 40, 1]],
    motion: [still(7000), still(8000)],
    poses: [[1200, true], [1800, false], [2500, true], [10000, false], [13000, true], [21500, false]],
  });
  assert.deepEqual(s.posed, {
    changes: [[200, true], [800, false], [1500, true], [9000, false], [12000, true], [20500, false]],
    ms: 12000,
    ticks: [[0, 3], [3, 4]],
    motion: [[0, 2], [2, 2]],
    quiet: { ticks: 7960, motion: 8000 },
  }, 'a pose gained and lost before the window adds no time, and one lost after the run ends counts to the end');
});

test('the posed grade counts a stream that stops before a posed stretch ends, to that end', () => {
  const every = (step, from, to) => Array.from({ length: Math.floor((to - from) / step) }, (_, i) => from + i * step);
  const grade = (motion, poses, ticksTo = 60000) => {
    const s = summarize({ ...quiet, t0: 0, end: 60000, ticks: every(40, 0, ticksTo).map((at) => [at, 40, 1]), motion: motion.map(still), poses });
    return paceFails(pool([posedPart(s)]), pool([row('control1')]));
  };
  assert.ok(grade(every(16.7, 0, 60000), [[0, true]], 59000).includes('stops'), 'ticks stopped for the last second');
  assert.deepEqual(grade(every(16.7, 0, 60000), [[0, true]]), [], 'a steady stream keeps pace');
  assert.deepEqual(grade(every(16.7, 0, 30000), [[0, true]]), ['stops'], 'stopped at 30 s, through the run end');
  assert.deepEqual(grade([...every(16.7, 0, 30000), ...every(16.7, 45000, 60000)], [[0, true], [40000, false]]), ['stops'], 'stopped at 30 s, through the pose lost at 40 s');
  assert.deepEqual(grade([], [[0, true]]), ['stops'], 'no motion sample while posed');
});

test("the 5-minute run's row fits one write to the server", () => {
  const n = (i, lo, span) => Math.round((lo + ((i * 7919) % 1000) / (1000 / span)) * 1000) / 1000;
  const t0 = 1000.123;
  const ticks = Array.from({ length: 7500 }, (_, i) => [t0 + i * 40 + n(i, 0, 9), n(i, 30, 20), n(i, 0, 9)]);
  const motion = Array.from({ length: 18000 }, (_, i) => [t0 + i * 16.667, n(i, 10, 20), n(i, 0, 1), n(i, 0, 1), n(i, 0, 1), n(i, 9, 1)]);
  const small = Array.from({ length: 1200 }, (_, i) => [t0 + i * 250, n(i, 0, 2), n(i, 0, 2), null, n(i, 40, 100)]);
  const jpeg = Array.from({ length: 120 }, (_, i) => [t0 + i * 2500, n(i, 0, 1), n(i, 0, 4), n(i, 5, 30)]);
  const poses = Array.from({ length: 20 }, (_, i) => [t0 + i * 15000, i % 2 === 0]);
  const measured = summarize({ t0, end: t0 + 300000, ticks, motion, raf: [], eye: [], jpeg, small, poses });
  const longRow = { ...row('long'), ...measured, eye: { ...measured.eye, settings: { width: 320, height: 240, frameRate: 30, facingMode: 'user', deviceId: 'x'.repeat(64), groupId: 'x'.repeat(64) } } };
  assert.ok(JSON.stringify([longRow]).length < MAX_WRITE);
});

test('each pace rule fails on its own, just past the margin', () => {
  const controls = pool([row('control1')]);
  assert.deepEqual(paceFails(pool([row('ar1')]), controls), []);
  assert.deepEqual(paceFails(pool([row('ar1', { ticks: { lateness: fill(1361, 1) } })]), controls), ['rate']);
  assert.deepEqual(paceFails(pool([row('ar1', { ticks: { lateness: fill(1362, 1) } })]), controls), []);
  assert.deepEqual(paceFails(pool([row('ar1', late(11.1))]), controls), ['lateness']);
  assert.deepEqual(paceFails(pool([row('ar1', late(11))]), controls), []);
  assert.deepEqual(paceFails(pool([row('ar1', late(20.1))]), pool([row('control1', late(10.1))])), [], 'exactly 10 ms in tenths is not over');
  assert.deepEqual(paceFails(pool([row('ar1', { motion: { gaps: [...fill(3260, 16.7), ...fill(40, 26.8)] } })]), controls), ['motion']);
  assert.deepEqual(paceFails(pool([row('ar1', { ticks: { longestGap: 251 } })]), controls), ['stops']);
  assert.deepEqual(paceFails(pool([row('ar1', { motion: { longestGap: 1001 } })]), controls), ['stops']);
  const controlsCross = pool([row('control1', { ticks: { longestGap: 300 }, motion: { longestGap: 1500 } })]);
  assert.deepEqual(paceFails(pool([row('ar1', { motion: { longestGap: 1001 } })]), controlsCross), []);
  assert.deepEqual(paceFails(pool([row('ar1', { ticks: { longestGap: 251 } })]), controlsCross), []);
});

test('(b) passes when a covered arm with a read off keeps pace, and says what it costs', () => {
  const v = verdict(series({ 'covered-no-jpeg': late(30), 'covered-off': late(30) }));
  assert.equal(v.outcome, 'pass');
  assert.equal(why(v), 'covered-no-small kept pace against the controls');
  assert.match(OUTCOMES.pass, /reads skipped while AR has no pose.*growbot-8/);
  assert.deepEqual(v.arms['covered-on'].lateness, { p50: 1, p95: 60, p99: 60, max: 60 });
  for (const id of ['covered-no-jpeg', 'covered-off']) {
    const others = ['covered-no-jpeg', 'covered-no-small', 'covered-off'].filter((other) => other !== id);
    assert.equal(why(verdict(series(Object.fromEntries(others.map((other) => [other, late(30)]))))), `${id} kept pace against the controls`);
  }
});

test('(b) fails on criterion 4 when no covered arm with a read off keeps pace, the both-off arm included', () => {
  const v = verdict(series({ 'covered-no-jpeg': late(30), 'covered-no-small': { ticks: { longestGap: 300 } }, 'covered-off': late(30) }));
  assert.equal(v.outcome, 'fail');
  assert.equal(why(v), 'covered-no-jpeg fails lateness | covered-no-small fails stops | covered-off fails lateness');
});

test('a flagged row is graded by its rerun; the verdict waits for every run of the plan', () => {
  const rerun = series({ 'covered-no-small': flag, 'covered-no-small-rerun': late(30), 'covered-no-jpeg': late(30), 'covered-off': late(30) });
  assert.equal(verdict(rerun).outcome, 'fail', 'the flagged row kept pace, but its rerun is the one graded');
  const missing = series();
  delete missing['stall-heavy'];
  assert.deepEqual(verdict(missing), { outcome: 'incomplete', why: [], arms: {} });
  assert.equal(verdict(series({ control2: flag })).outcome, 'incomplete', 'a flagged control waits for its rerun');
});

test('what the bench cannot decide goes to Fathom, each gate before the pace verdict', () => {
  const cases = [
    [{ control2: flag, 'control2-rerun': flag }, /^control2: flagged twice \(rotation, gravity\): the setup is off/],
    [{ nudge: {} }, /the nudge was not flagged for motion/],
    [{ nudge: { hold: { brightness: 12, flags: ['dark'] } } }, /the nudge was not flagged for motion/],
    [{ 'covered-off': { eye: { longestGap: 1000.1 } } }, /covered-off: the front camera stopped/],
    [{ long: { after: { eyeAge: 1000 } } }, /long: the front camera was not back/],
    [{ 'covered-on': { ar: { overlay: null } } }, /covered-on: the overlay was not granted/],
    [{ 'textured-off': { events: [{ at: 9000, what: 'hidden' }] } }, /textured-off: the page hid/],
    [{ 'covered-no-jpeg': { after: { motionAge: 1000 } } }, /covered-no-jpeg: motion was not back/],
    [{ 'covered-no-small': { ar: { endedAt: 3000 } } }, /covered-no-small: the AR session ended before the run did/],
    [{ 'textured-off': { posed: { changes: [[5001, true]] } } }, /^textured-off: no real pose within 5 s$/],
    [{ 'textured-off': { posed: { changes: [] } } }, /^textured-off: no real pose within 5 s$/],
    [{ long: { posed: { changes: [[800, true], [3000, false]], ms: 0, ticks: [], motion: [] } } }, /^long: no real pose in the graded window$/],
    [{ control1: { secs: 75 }, control3: late(30) }, /controls 1, 3, 5 fail lateness.*longer than 75 s/],
    [{ 'stall-light': { stall: { ms: 35, every: 210 } } }, /light stall passed.*above 35 ms/],
    [{ 'stall-heavy': { ticks: { lateness: [...fill(1100, 1), ...fill(110, 60)] } } }, /heavy stall passed motion$/],
    [{ 'covered-no-small': { ar: { emulatedFrames: 7 } } }, /^covered-no-small: 0 real and 7 emulated poses with the lens capped$/],
    [{ 'covered-off': { ar: { realFrames: 3 } } }, /^covered-off: 3 real and 0 emulated poses/],
    [{ 'covered-on': { ...late(60), readLog: { judged: 22, stalled: 21 } } }, /stalled at 21 of 22 JPEG reads and failed lateness/],
    [{ 'covered-on': { readLog: { judged: 22, stalled: 22 } } }, /stalled at 22 of 22 JPEG reads and failed no pace rule/],
    [{ 'covered-on': { ...late(60), readLog: { judged: 0, stalled: 0 } } }, /stalled at 0 of 0 JPEG reads/],
    [{ long: { ...late(30), windowMs: 55000 } }, /covered-no-jpeg, covered-no-small, covered-off kept pace, but the 5-minute run's posed time fails lateness/],
  ];
  for (const [changes, reason] of cases) {
    const v = verdict(series(changes));
    assert.equal(v.outcome, 'fathom', String(reason));
    assert.match(why(v), reason);
  }
});

test("the 5-minute run is graded on its posed time; a pose lost while mounted is a growbot-8 finding, not a (b) fail", () => {
  const lateness = [...fill(3000, 1), ...fill(375, 60), ...fill(4000, 1)];
  const posed = { changes: [[800, true], [125000, false], [140000, true]], ms: 280000, ticks: [[0, 3000], [3375, 7375]], motion: [[0, 17700]] };
  const v = verdict(series({ long: { windowMs: 295000, ticks: { lateness, gaps: fill(7375, 40) }, motion: { gaps: fill(17700, 16.7) }, posed } }));
  assert.equal(v.outcome, 'pass');
  assert.match(why(v), /growbot-8 finding, not a \(b\) fail: the mounted 5-minute run lost its pose 1 time\(s\), at 125000 ms/);
  assert.equal(v.arms.long.lateness.p99, 60);
  assert.equal(v.arms['long, posed'].lateness.p99, 1);
});

test("Start over clears every version's rows of this page, and not growbot-13's unversioned key", () => {
  assert.deepEqual(ownRows(['growbot-bench:ar-camera:000000000000', 'growbot-bench:ar-camera', 'other-page']), ['growbot-bench:ar-camera:000000000000']);
});

test('the version stamp is the SHA-256 of the page and the module, as the README checks it', async () => {
  const files = ['ar-camera.html', 'ar-camera.mjs'].map((name) => fs.readFileSync(new URL(`./pages/${name}`, import.meta.url)));
  const expected = crypto.createHash('sha256').update(Buffer.concat(files)).digest('hex').slice(0, 12);
  assert.equal(await stamp(files.map((bytes) => bytes.toString('utf8'))), expected);
});
