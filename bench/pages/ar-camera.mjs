/**
 * The bench check "does the eye's camera read stall the walk while AR has no pose, and does
 * skipping the read remove it?": the run plan, the numbers each run's raw samples come to, and the
 * verdict. Plain values in, plain values out; ar-camera.html does the camera, the sensors, the AR
 * session, storage and the writes.
 */

export const MARGIN = { ms: 10, rate: 0.01 }; // the pace margin: 10 ms on p99, 1% on the tick rate
const DOUBLE = { ms: 20, rate: 0.02 }; // the close-call band for the getViewerPose-only rerun
const SETTLE_MS = 5000; // every window starts 5 s after the session starts (AR) or the tap (control)

// Set before the series: a row whose window crosses one is flagged, kept ungraded, and run once more.
export const HOLD = { rotation: 5, gravity: 3, dark: 20 }; // peak deg/s; degrees moved; mean brightness 0-255
// A JPEG read stalled when a tick within 150 ms of its start fired more than 20 ms late (Fathom's growbot-13 rule).
const STALL = { late: 20, within: 150 };

const five = (prefix) => [1, 2, 3, 4, 5].map((i) => prefix + i);
const CONTROL = five('control');
const ON = { jpeg: true, small: true };
const OFF = { jpeg: false, small: false };
// The covered arms with a read off: one of them passing pace is criterion 4's pass.
const READ_OFF = ['covered-no-jpeg', 'covered-no-small', 'covered-off'];
const RERUN = '-rerun'; // the key a flagged run's second row goes under

// Every run in order, each one tap.
export function plan({ secs, stallMs } = {}) {
  const covered = (id, reads) => ({ id, arm: 'ar', lens: 'capped', secs, reads });
  return [
    { id: 'nudge', arm: 'control', secs: 20, reads: ON, nudge: true },
    covered('covered-on', ON),
    covered('covered-no-jpeg', { jpeg: false, small: true }),
    covered('covered-no-small', { jpeg: true, small: false }),
    covered('covered-off', OFF),
    { id: 'textured-off', arm: 'ar', lens: 'open', secs, reads: OFF },
    ...CONTROL.map((id) => ({ id, arm: 'control', secs, reads: ON })),
    { id: 'stall-light', arm: 'control', secs: 25, reads: ON, stall: { ms: stallMs, every: 210 } },
    { id: 'stall-heavy', arm: 'control', secs: 25, reads: ON, stall: { ms: 60, every: 500 } },
    { id: 'long', arm: 'ar', lens: 'open', secs: 300, reads: ON },
  ];
}

const flagged = (row) => row.hold.flags.length > 0;
// The key a run's next row goes under: its id, then once more if that row was flagged (not the
// nudge, which is meant to be); null once the run is done.
function nextKey(rows, run) {
  if (!rows[run.id]) return run.id;
  if (!run.nudge && flagged(rows[run.id]) && !rows[run.id + RERUN]) return run.id + RERUN;
  return null;
}
const graded = (rows, id) => rows[id + RERUN] ?? rows[id];
const flaggedTwice = (rows) => plan().filter((run) => rows[run.id + RERUN] && flagged(rows[run.id + RERUN]));

// The run the next tap starts, with the key its row goes under, or undefined when the series is over.
export function nextRun(rows, opts) {
  if (flaggedTwice(rows).length) return undefined;
  for (const run of plan(opts)) {
    const key = nextKey(rows, run);
    if (key) return { ...run, key };
  }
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
const max = (values) => Math.max(...values);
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
const degrees = (a, b) => {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return (Math.acos(Math.min(1, dot / (Math.hypot(...a) * Math.hypot(...b)))) * 180) / Math.PI;
};
// The [from, to) index ranges of the samples whose time falls in one of the spans.
const ranges = (times, spans) => spans.map(([from, to]) => [times.findIndex((at) => at >= from), times.findIndex((at) => at >= to)].map((i) => (i < 0 ? times.length : i)));

/**
 * One run's numbers from its raw samples, all performance.now() milliseconds. t0 is when the run
 * started (the session resolving, or the tap), end is t0 plus the run's length. ticks are
 * [at, gap, lateness]; motion [at, gap, rotation rate deg/s, gravity x, y, z]; each gap measured
 * from the sample before, even one before t0. raf and eye are frame times. jpeg reads are
 * [start, canvas reset, drawImage, toDataURL] and small reads [start, drawImage, getImageData,
 * FaceDetector call or null, brightness], the steps in ms. poses are [at, real pose or not], one
 * at each change.
 */
export function summarize({ t0, end, ticks, motion, raf, eye, jpeg, small, poses }) {
  const from = t0 + SETTLE_MS;
  const inWindow = (at) => at >= from && at <= end;
  const tickWin = ticks.filter(([at]) => inWindow(at));
  const motionWin = motion.filter(([at]) => inWindow(at));
  const lateness = tickWin.map(([, , late]) => round1(late));
  const motionGaps = motionWin.map(([, gap]) => round1(gap));
  const secs = (end - from) / 1000;
  // Over the whole run, with the time since the last sample at the end, so a stream that stops still shows.
  const longestRunGap = (samples) => round1(max([...samples.map(([, gap]) => gap), end - (samples.at(-1)?.[0] ?? t0)]));

  const gravity = motionWin.map(([, , , ...g]) => g);
  const brightness = small.filter(([at]) => inWindow(at)).map((read) => read[4]);
  const hold = {
    rotation: round1(max(motionWin.map(([, , rate]) => rate))),
    gravity: round1(max(gravity.map((g) => degrees(gravity[0], g)))),
    brightness: round1(Math.min(...brightness)),
  };
  hold.flags = [hold.rotation > HOLD.rotation && 'rotation', hold.gravity > HOLD.gravity && 'gravity', hold.brightness < HOLD.dark && 'dark'].filter(Boolean);

  const judged = jpeg.map(([start]) => start).filter((start) => start >= from && start + STALL.within <= end);
  const stalled = judged.filter((start) => tickWin.some(([at, , late]) => at >= start && at <= start + STALL.within && late > STALL.late));

  // The spans with a real pose, inside the window.
  const spans = poses.flatMap(([at, real], i) => (real ? [[Math.max(at, from), Math.min(poses[i + 1]?.[0] ?? end, end)]] : [])).filter(([a, b]) => b > a);
  const rel = (at) => round1(at - t0);
  // The longest stretch with no sample inside any posed span, counted to the span's edges.
  const posedQuiet = (times) => round1(max(spans.map(([a, b]) => longestQuiet(times.filter((at) => at >= a && at < b), a, b))));
  return {
    windowMs: end - from,
    ticks: {
      first: rel(tickWin[0]?.[0] ?? end),
      lateness,
      gaps: tickWin.map(([, gap]) => round1(gap)),
      rate: round1(tickWin.length / secs),
      ...spread(lateness),
      over80: lateness.filter((late) => late > 80).length,
      longestGap: longestRunGap(ticks),
    },
    motion: { gaps: motionGaps, ...spread(motionGaps), longestGap: longestRunGap(motion) },
    hold,
    readLog: {
      jpeg: jpeg.map(([start, ...steps]) => [rel(start), ...steps.map(round1)]),
      small: small.map(([start, ...steps]) => [rel(start), ...steps.map((s) => (s === null ? null : round1(s)))]),
      judged: judged.length,
      stalled: stalled.length,
    },
    posed: {
      changes: poses.map(([at, real]) => [rel(at), real]),
      ms: round1(spans.reduce((sum, [a, b]) => sum + b - a, 0)),
      ticks: ranges(tickWin.map(([at]) => at), spans),
      motion: ranges(motionWin.map(([at]) => at), spans),
      quiet: { ticks: posedQuiet(tickWin.map(([at]) => at)), motion: posedQuiet(motionWin.map(([at]) => at)) },
    },
    raf: { fps: round1(raf.filter(inWindow).length / secs), longestGap: round1(longestQuiet(raf.filter(inWindow), from, end)) },
    eye: {
      frames: eye.filter(inWindow).length,
      startGap: round1(longestQuiet(eye.filter((at) => at < from), t0, from)),
      longestGap: round1(longestQuiet(eye.filter(inWindow), eye.filter((at) => at < from).at(-1) ?? from, end)),
    },
  };
}

// The pace samples of some runs, pooled from their raw values.
export function pool(rows) {
  return {
    lateness: rows.flatMap((r) => r.ticks.lateness),
    motionGaps: rows.flatMap((r) => r.motion.gaps),
    ms: rows.reduce((sum, r) => sum + r.windowMs, 0),
    crossTick: rows.some((r) => r.ticks.longestGap > 250),
    crossMotion: rows.some((r) => r.motion.longestGap > 1000),
  };
}

// A run cut to its time with a real pose, in the shape pool reads.
export function posedPart(row) {
  const pick = (values, spans) => spans.flatMap(([a, b]) => values.slice(a, b));
  return {
    windowMs: row.posed.ms,
    ticks: { lateness: pick(row.ticks.lateness, row.posed.ticks), longestGap: row.posed.quiet.ticks },
    motion: { gaps: pick(row.motion.gaps, row.posed.motion), longestGap: row.posed.quiet.motion },
  };
}

// The pace rules: the ones `test` fails against `control`.
export function paceFails(test, control, margin = MARGIN) {
  const rate = (p) => p.lateness.length / p.ms;
  // In whole tenths of a millisecond, as the values are stored, so exactly the margin is not over it.
  const p99Over = (key) => Math.round((percentile(test[key], 99) - percentile(control[key], 99)) * 10) > margin.ms * 10;
  const fails = [];
  if (rate(test) < rate(control) * (1 - margin.rate)) fails.push('rate');
  if (p99Over('lateness')) fails.push('lateness');
  if (p99Over('motionGaps')) fails.push('motion');
  if ((test.crossTick && !control.crossTick) || (test.crossMotion && !control.crossMotion)) fails.push('stops');
  return fails;
}

// The checks on one AR run, apart from pace and poses.
export function arChecks(row) {
  return {
    eye: row.eye.facingMode === 'user' && row.eye.longestGap <= 1000 && row.eye.state === 'live' && !row.eye.muted,
    visible: !row.events.some((e) => e.what === 'hidden'),
    overlay: row.ar.overlay !== null,
    eyeBack: row.after.eyeState === 'live' && !row.after.eyeMuted && row.after.eyeAge < 1000,
    motionBack: row.after.motionAge < 1000,
    held: row.ar.endedAt >= row.ar.endAsked,
  };
}

const MISSED = {
  eye: 'the front camera stopped, froze, or was not the front one',
  eyeBack: 'the front camera was not back 5 s after AR ended',
  overlay: 'the overlay was not granted',
  visible: 'the page hid',
  motionBack: 'motion was not back 5 s after AR ended',
  held: 'the AR session ended before the run did',
};

export const OUTCOMES = {
  pass: "(b) passes with the eye's reads skipped while AR has no pose. The app's eye goes blind in those stretches; growbot-8 sets how often they happen.",
  fail: '(b) fails on criterion 4: no covered arm with a read off kept pace, the both-off arm included. growbot-9 drops the open back camera, and distance in growbot-3 moves to an overhead camera.',
  fathom: 'Not decided by the bench: send the rows to Fathom.',
};

/**
 * The verdict on (b). outcome is 'incomplete' until every run is in, then a key of OUTCOMES; why
 * says which runs and rules decided it; arms has each pool's rate and p50, p95, p99 and max,
 * logged, not graded.
 */
export function verdict(rows) {
  const decide = (outcome, why, arms = {}) => ({ outcome, why, arms });
  const twice = flaggedTwice(rows).map((run) => `${run.id}: flagged twice (${graded(rows, run.id).hold.flags.join(', ')}): the setup is off; send the rows to Fathom before a third try`);
  if (twice.length) return decide('fathom', twice);
  if (plan().some((run) => nextKey(rows, run))) return decide('incomplete', []);

  const row = (id) => graded(rows, id);
  const controls = pool(CONTROL.map(row));
  const arRuns = plan().filter((run) => run.arm === 'ar');
  const covered = arRuns.filter((run) => run.lens === 'capped').map((run) => run.id);
  const arms = { control: stats(controls), ...Object.fromEntries(arRuns.map((run) => [run.id, stats(pool([row(run.id)]))])), 'long, posed': stats(pool([posedPart(row('long'))])) };

  const nudge = row('nudge').hold;
  if (!nudge.flags.some((name) => name !== 'dark')) return decide('fathom', [`the nudge was not flagged for motion (${JSON.stringify(nudge)}): the hold thresholds would miss handling`], arms);
  const health = arRuns.flatMap(({ id }) => {
    const checks = arChecks(row(id));
    const missed = Object.keys(MISSED).filter((name) => checks[name] === false);
    return missed.length ? [`${id}: ${missed.map((name) => MISSED[name]).join('; ')}`] : [];
  });
  const tracked = ['textured-off', 'long'].flatMap((id) => {
    if (!(row(id).posed.changes.find(([, real]) => real)?.[0] <= 5000)) return [`${id}: no real pose within 5 s`];
    return row(id).posed.ms ? [] : [`${id}: no real pose in the graded window`]; // else paceFails would pass an empty pool
  });
  if (health.length || tracked.length) return decide('fathom', [...health, ...tracked], arms);

  // The gate itself, before any pace verdict counts.
  const sameArm = paceFails(pool(['control1', 'control3', 'control5'].map(row)), pool(['control2', 'control4'].map(row)));
  if (sameArm.length) return decide('fathom', [`controls 1, 3, 5 fail ${sameArm.join(', ')} against controls 2, 4: make the runs longer than ${row('control1').secs} s (?secs=), tap Start over, and run the series again; the margin stays`], arms);
  const light = paceFails(pool([row('stall-light')]), controls);
  if (!light.includes('lateness')) return decide('fathom', [`the light stall passed the lateness rule: raise it above ${row('stall-light').stall.ms} ms (?stall=, under 40 ms), tap Start over, and run the series again; the 10 ms margin stays`], arms);
  const heavy = paceFails(pool([row('stall-heavy')]), controls);
  const heavyMissed = ['rate', 'lateness', 'motion'].filter((rule) => !heavy.includes(rule));
  if (heavyMissed.length) return decide('fathom', [`the heavy stall passed ${heavyMissed.join(', ')}`], arms);

  // A capped lens must leave AR with no pose at all: an emulated one takes another path than growbot-13's untracked one.
  const posedCovered = covered.filter((id) => row(id).ar.realFrames + row(id).ar.emulatedFrames > 0);
  if (posedCovered.length) return decide('fathom', posedCovered.map((id) => `${id}: ${row(id).ar.realFrames} real and ${row(id).ar.emulatedFrames} emulated poses with the lens capped`), arms);
  const positive = row('covered-on');
  const positiveFails = paceFails(pool([positive]), controls);
  if (!positive.readLog.judged || positive.readLog.stalled < positive.readLog.judged || !positiveFails.length) {
    return decide('fathom', [`the covered run with both reads on stalled at ${positive.readLog.stalled} of ${positive.readLog.judged} JPEG reads and failed ${positiveFails.join(', ') || 'no pace rule'}: it must stall at every read and fail pace`], arms);
  }

  const lost = row('long').posed.changes.filter(([, real]) => !real).map(([at]) => at);
  const finding = lost.length ? [`growbot-8 finding, not a (b) fail: the mounted 5-minute run lost its pose ${lost.length} time(s), at ${lost.join(', ')} ms`] : [];
  const offPace = READ_OFF.map((id) => [id, paceFails(pool([row(id)]), controls)]);
  const kept = offPace.filter(([, fails]) => !fails.length).map(([id]) => id);
  if (!kept.length) return decide('fail', [...offPace.map(([id, fails]) => `${id} fails ${fails.join(', ')}`), ...finding], arms);
  const longFails = paceFails(pool([posedPart(row('long'))]), controls);
  if (longFails.length) return decide('fathom', [`${kept.join(', ')} kept pace, but the 5-minute run's posed time fails ${longFails.join(', ')}`, ...finding], arms);
  return decide('pass', [`${kept.join(', ')} kept pace against the controls`, ...finding], arms);
}

function stats(p) {
  return { rate: round1(p.lateness.length / (p.ms / 1000)), lateness: spread(p.lateness), motionGaps: spread(p.motionGaps) };
}

// Each version's rows on the phone are under ROWS + its version. growbot-13's rows, under the same
// name with no colon and no version, are not this page's to clear.
export const ROWS = 'growbot-bench:ar-camera:';
export const ownRows = (keys) => keys.filter((key) => key.startsWith(ROWS));

// The version stamp: the first 12 hex digits of the SHA-256 of the page and this module, in that order.
export async function stamp(texts) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texts.join('')));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 12);
}
