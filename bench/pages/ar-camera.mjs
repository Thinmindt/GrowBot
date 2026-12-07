/**
 * The bench check "does AR run beside the page's own camera?": the run plan, the numbers each
 * run's raw samples come to, and the verdict. Plain values in, plain values out; ar-camera.html
 * does the camera, the sensors, the AR session, storage and the writes.
 */

export const MARGIN = { ms: 10, rate: 0.01 }; // the pace margin: 10 ms on p99, 1% on the tick rate
const DOUBLE = { ms: 20, rate: 0.02 }; // the close-call band for the getViewerPose-only rerun
const SETTLE_MS = 5000; // every window starts 5 s after the session starts (AR) or the tap (control)
const LAST_MS = 60000; // the 5-minute run is judged on its last 60 s

const five = (prefix) => [1, 2, 3, 4, 5].map((i) => prefix + i);
const AR = five('ar');
const CONTROL = five('control');
const LIGHT = five('light');

// Every run in order, each one tap. The light runs are asked for only when the verdict says so.
export function plan({ secs = 25, stallMs = 30 } = {}) {
  const runs = [{ id: 'warmup', arm: 'ar', secs }];
  for (let i = 0; i < 5; i++) runs.push({ id: AR[i], arm: 'ar', secs }, { id: CONTROL[i], arm: 'control', secs });
  runs.push(
    { id: 'stall-light', arm: 'control', secs, stall: { ms: stallMs, every: 210 } },
    { id: 'stall-heavy', arm: 'control', secs, stall: { ms: 60, every: 500 } },
    { id: 'long', arm: 'ar', secs: 300 },
    ...LIGHT.map((id) => ({ id, arm: 'ar', secs, light: true })),
  );
  return runs;
}

// The run the next tap starts, or null when the series is over.
export function nextRun(rows, opts) {
  const { outcome } = verdict(rows);
  if (outcome === 'camera') return null;
  return plan(opts).find((run) => !rows[run.id] && (!run.light || outcome === 'light')) ?? null;
}

// The forward walk's 40 ms deadline chain (app/forward-walk.js:81): a tick 40 ms or more late re-anchors.
export const nextDeadline = (prev, now) => (prev + 40 > now ? prev + 40 : now + 40);

// A motion sample counts only if its gravity and rotation readings are all finite (app/forward-walk.js:49-50).
export const motionCounts = (gravity, rotation) =>
  [gravity?.x, gravity?.y, gravity?.z, rotation?.alpha, rotation?.beta, rotation?.gamma].every(Number.isFinite);

// Nearest rank, so a p99 is one of the values.
export function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1];
}

const round1 = (x) => Math.round(x * 10) / 10;
const max = (values) => values.reduce((a, b) => (b > a ? b : a), 0);
const spread = (values) => ({
  p50: percentile(values, 50),
  p95: percentile(values, 95),
  p99: percentile(values, 99),
  max: max(values),
});
// The longest stretch with no event, counting the window's own start and end as events.
function longestQuiet(times, start, end) {
  const points = [start, ...times, end];
  return max(points.slice(1).map((at, i) => at - points[i]));
}

/**
 * One run's numbers from its raw samples, all performance.now() milliseconds. t0 is when the run
 * started (the session resolving, or the tap), end is t0 plus the run's length. ticks are
 * [at, gap, lateness] and motion [at, gap], each gap measured from the sample before, even one
 * before t0; raf and eye are frame times.
 */
export function summarize({ t0, end, ticks, motion, raf, eye }) {
  const from = t0 + SETTLE_MS;
  const inWindow = (at) => at >= from && at <= end;
  const tickWin = ticks.filter(([at]) => inWindow(at));
  const motionWin = motion.filter(([at]) => inWindow(at));
  const lateness = tickWin.map(([, , late]) => round1(late));
  const motionGaps = motionWin.map(([, gap]) => round1(gap));
  const secs = (end - from) / 1000;
  // Over the whole run, with the time since the last sample at the end, so a stream that stops still shows.
  const longestRunGap = (samples) => round1(max([...samples.map(([, gap]) => gap), end - (samples.at(-1)?.[0] ?? t0)]));
  const beforeLast60 = (samples) => samples.filter(([at]) => at < end - LAST_MS).length;
  return {
    windowMs: end - from,
    ticks: {
      lateness,
      gaps: tickWin.map(([, gap]) => round1(gap)),
      last60: beforeLast60(tickWin),
      rate: round1(tickWin.length / secs),
      ...spread(lateness),
      over80: lateness.filter((late) => late > 80).length,
      longestGap: longestRunGap(ticks),
    },
    motion: { gaps: motionGaps, last60: beforeLast60(motionWin), ...spread(motionGaps), longestGap: longestRunGap(motion) },
    raf: { fps: round1(raf.filter(inWindow).length / secs), longestGap: round1(longestQuiet(raf.filter(inWindow), from, end)) },
    eye: {
      frames: eye.filter(inWindow).length,
      startGap: round1(longestQuiet(eye.filter((at) => at > t0 && at < from), t0, from)),
      longestGap: round1(longestQuiet(eye.filter(inWindow), eye.filter((at) => at < from).at(-1) ?? from, end)),
    },
  };
}

// The pace samples of some runs, pooled from their raw values.
export function pool(rows, last60 = false) {
  const cut = (values, at) => (last60 ? values.slice(at) : values);
  return {
    lateness: rows.flatMap((r) => cut(r.ticks.lateness, r.ticks.last60)),
    motionGaps: rows.flatMap((r) => cut(r.motion.gaps, r.motion.last60)),
    ms: rows.reduce((sum, r) => sum + (last60 ? LAST_MS : r.windowMs), 0),
    crossTick: rows.some((r) => r.ticks.longestGap > 250),
    crossMotion: rows.some((r) => r.motion.longestGap > 1000),
  };
}

// Criterion 3's pace rules: the ones `test` fails against `control`.
export function paceFails(test, control, margin = MARGIN) {
  const rate = (p) => p.lateness.length / p.ms;
  const p99Over = (key) => percentile(test[key], 99) - percentile(control[key], 99) > margin.ms;
  const fails = [];
  if (rate(test) < rate(control) * (1 - margin.rate)) fails.push('rate');
  if (p99Over('lateness')) fails.push('lateness');
  if (p99Over('motionGaps')) fails.push('motion');
  if ((test.crossTick && !control.crossTick) || (test.crossMotion && !control.crossMotion)) fails.push('stops');
  return fails;
}

// Criterion 3's checks on one AR run, apart from pace.
export function arChecks(row) {
  if (!row.ar.started) return { started: false };
  return {
    started: true,
    pose: row.ar.firstRealPose !== null && row.ar.firstRealPose <= 5000,
    eye: row.eye.facingMode === 'user' && row.eye.longestGap <= 1000 && row.eye.state === 'live' && !row.eye.muted,
    visible: !row.events.some((e) => e.what === 'hidden'),
    overlay: row.ar.overlay !== null,
    eyeBack: row.after.eyeState === 'live' && !row.after.eyeMuted && row.after.eyeAge < 1000,
    motionBack: row.after.motionAge < 1000,
  };
}

const MISSED = {
  started: 'AR did not start beside the front camera in either order',
  eye: 'the front camera stopped, froze, or was not the front one',
  eyeBack: 'the front camera was not back 5 s after AR ended',
  overlay: 'the overlay was not granted',
  pose: 'no real pose within 5 s',
  motionBack: 'motion was not back 5 s after AR ended',
};

export const OUTCOMES = {
  incomplete: 'Runs still to do.',
  camera: '(b) fails on the camera (criterion 4): growbot-9 drops the open back camera, and distance in growbot-3 moves to an overhead camera.',
  setup: 'Setup failure: the overlay was not granted. Fix it and rerun (Start over).',
  light: 'Only pace failed, and the controls passed: tap for the rerun of the five AR runs with nothing but getViewerPose.',
  fathom: 'Not decided by the bench: send the rows to Fathom.',
  pass: '(b) passes.',
};

/**
 * The verdict on (b), in criterion 4 and 5's order. outcome is a key of OUTCOMES; why says which
 * runs and rules decided it; arms has each pool's rate and p50, p95, p99 and max, logged, not graded.
 */
export function verdict(rows) {
  const graded = [...AR, 'long', ...LIGHT].filter((id) => rows[id]);
  const checks = Object.fromEntries(graded.map((id) => [id, arChecks(rows[id])]));
  const failing = (names) =>
    graded.flatMap((id) => {
      const missed = names.filter((name) => checks[id][name] === false);
      return missed.length ? [`${id}: ${missed.map((name) => MISSED[name]).join('; ')}`] : [];
    });
  const decide = (outcome, why, arms = {}) => ({ outcome, why, arms });

  // Criterion 4, and criterion 5's "hidden with the overlay granted".
  const camera = [
    ...failing(['started', 'eye', 'eyeBack']),
    ...graded.filter((id) => checks[id].overlay && !checks[id].visible).map((id) => `${id}: hidden with the overlay granted`),
  ];
  if (camera.length) return decide('camera', camera);
  const setup = failing(['overlay']);
  if (setup.length) return decide('setup', setup);
  if (plan().some((run) => !run.light && !rows[run.id])) return decide('incomplete', []);

  const controls = pool(CONTROL.map((id) => rows[id]));
  const arms = { control: stats(controls), ar: stats(pool(AR.map((id) => rows[id]))), long: stats(pool([rows.long], true)) };
  const notCovered = failing(['pose', 'motionBack']);
  if (notCovered.length) return decide('fathom', notCovered.map((line) => `${line} (no rule in criteria 4-5 decides this)`), arms);

  // The gate itself, before any pace verdict counts.
  const odd = pool(['control1', 'control3', 'control5'].map((id) => rows[id]));
  const sameArm = paceFails(odd, pool(['control2', 'control4'].map((id) => rows[id])));
  if (sameArm.length) return decide('fathom', [`controls 1, 3, 5 fail ${sameArm.join(', ')} against controls 2, 4: make the runs longer (?secs=), with the same margin`], arms);
  const light = paceFails(pool([rows['stall-light']]), controls);
  if (!light.includes('lateness')) return decide('fathom', ['the light stall passed the lateness rule: raise it with ?stall= (under 40 ms); the 10 ms margin stays'], arms);
  const heavy = paceFails(pool([rows['stall-heavy']]), controls);
  const heavyMissed = ['rate', 'lateness', 'motion'].filter((rule) => !heavy.includes(rule));
  if (heavyMissed.length) return decide('fathom', [`the heavy stall passed ${heavyMissed.join(', ')}`], arms);

  const pace = paceFails(pool(AR.map((id) => rows[id])), controls);
  if (pace.length) {
    if (LIGHT.some((id) => !rows[id])) return decide('light', [`the AR runs fail ${pace.join(', ')}`], arms);
    const lightPool = pool(LIGHT.map((id) => rows[id]));
    arms.light = stats(lightPool);
    const beyond = paceFails(lightPool, controls, DOUBLE);
    if (beyond.length) return decide('camera', [`the getViewerPose-only rerun still fails ${beyond.join(', ')} by more than double the margin`], arms);
    const within = paceFails(lightPool, controls);
    if (within.length) return decide('fathom', [`the getViewerPose-only rerun misses ${within.join(', ')} within double the margin`], arms);
    return decide('fathom', [`the AR runs failed ${pace.join(', ')} and the getViewerPose-only rerun passed (no rule in criteria 4-5 decides this)`], arms);
  }
  const long = paceFails(pool([rows.long], true), controls);
  if (long.length) return decide('fathom', [`the 5-minute run's last 60 s fail ${long.join(', ')}: heat or a slow leak`], arms);
  return decide('pass', [], arms);
}

function stats(p) {
  return { rate: round1(p.lateness.length / (p.ms / 1000)), lateness: spread(p.lateness), motionGaps: spread(p.motionGaps) };
}

// The version stamp: the first 12 hex digits of the SHA-256 of the page and this module, in that order.
export async function stamp(texts) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texts.join('')));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 12);
}
