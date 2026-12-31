// The watch filter: Sprout's play data from the phone, cut down to what Pace may read.
//
// It reads a raw folder (walk recordings, soul snapshots, journal rows) and writes JSONL
// into an output folder that is mounted read-only into Pace's seat. It is the boundary for that
// seat: every string it writes is a word from the tables below, never one copied from its input,
// and every number is checked against a range. Anything else is dropped and counted.
// See bench/README.md, "The watch filter".
//
// Run: node bench/watch-filter.mjs <raw folder> <output folder>
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Every table below, and the key list, was read from these six files as they were at these git content ids
// (`git rev-parse HEAD:<file>`). A code the page adds later comes out as `other`, and a key it adds later is
// counted as unlisted, so a rise in either says the tables need a look. A test fails when any of the six
// differs at HEAD; the tables and the key list are then read again, and only then do the ids move.
export const FROM_FILES = {
  'app/v3/next.html': '97492ec1384ce9d4b2778008555859affa52a170',
  'app/v3/visual-memory.js': 'bc38c21cd448d68c70516ece10c3e3b9d75675ea',
  'app/v3/soul.js': '588d66e485fd061b29e9f8fd9acdd2b0250cd118',
  'app/v3/prompts.js': '6e14d303570cbf5381ce615bdafcee60551a3588',
  'app/getup-agent.js': '70badf7266557d0fb1ddc5495d3f430bb858fa89',
  'policies/index.json': '69e2a5c8858f121e6cd6119ba4461ec7010a7e8b',
};
// The label the rows carry for those ids. The `t` is no hex digit, so a label never reads as the commit id
// older rows hold.
export const tablesLabel = (files) => `t${createHash('sha256').update(Object.values(files).join()).digest('hex').slice(0, 8)}`;
export const TABLES = tablesLabel(FROM_FILES);

export const KEEP_DAYS = 14; // raw files older than this are deleted
const SAME_LOAD_MS = 2000; // walk files whose page loads are this close came from one load
const STATE = '.watch-filter-state.json'; // in the raw folder: the page loads seen, so session numbers hold

// ---- Value checks. Each returns the value to write, or undefined when the value fails. ----

const num = (lo, hi) => (v) => (typeof v === 'number' && v >= lo && v <= hi ? v : undefined);
const flag = (v) => (v === 0 || v === 1 ? v : undefined);
// A word from a closed set, or the value fails.
const oneOf = (...words) => Object.assign((v) => words.find((w) => w === v), { words });
// A word from the table, or `other`: for fields the page fills from an open set.
const mapTo = (table) => Object.assign((v) => table.get(v) ?? 'other', { words: [...table.values()] });
const same = (...words) => new Map(words.map((w) => [w, w]));

// A string in lower case, else "". Not String(v): a parsed {"toString":0} would throw and stop every run.
const lower = (v) => (typeof v === 'string' ? v.toLowerCase() : '');

// The page's own direction fold (_moveMeasDir, next.html:4122): whole words only, else "".
export function foldDir(v) {
  const d = lower(v);
  if (/^(f|fwd|forward|forwards|ahead|go|straight|walk|closer|toward|towards|screen[-_ ]?forward)$/.test(d)) return 'fwd';
  if (/^(b|bwd|back|backward|backwards|away|screen[-_ ]?backward)$/.test(d)) return 'back';
  if (/^(l|left|ccw|counterclockwise)$/.test(d)) return 'left';
  if (/^(r|right|cw|clockwise)$/.test(d)) return 'right';
  return '';
}

// ---- Tables ----

// Walk-file and walk-row gait ids to Pace's names (Fathom's gait map and Pace's list, 2026-12-07).
// A saved walk from Try my walk runs as screen_forward, so it comes out `forward`.
export const GAIT = new Map([
  ['screen_forward', 'forward'],
  ['spin_left', 'spin_left'],
  ['spin_right', 'spin_right'],
  ['official', 'screen_backward'],
]);

// Stock walks by the first 16 hex of their sha256 (policies/index.json), to Pace's names.
export const STOCK_WALKS = new Map([
  ['1ad9c42e06a064f1', 'forward'],
  ['aa136d27272e6345', 'forward_no_gyro'],
  ['ca510c4eeba5cee6', 'spin_right'],
  ['ac6a19eb1b7be0b7', 'spin_left'],
  ['ed76c0afafc26b3d', 'screen_backward'],
  ['566d7e6fc9e97e58', 'escape_spin'],
]);
// Pace's saved walks by sha16, copied in from Pace's proposals. None yet, so every saved walk on a
// journal row comes out `custom_walk`.
export const PACE_WALKS = new Map();

// Why a walk ended: the walk file's end_why and the walk rows' why (next.html:12047, :12065, :12253-12261,
// :12401, :12475, :12577, :12679, :12820-12830, and the controllers' abort codes in app/*.js).
export const END_WHY = {
  from: TABLES,
  words: same(
    'done', 'stop', 'superseded', 'interrupted', 'tipped', 'grabbed', 'tilt_sensor_lost', 'no_look', 'step_error',
    'motion_stale', 'motion_no_event', 'motion_invalid_time', 'motion_future_time', 'motion_gravity_missing',
    'motion_gravity_invalid', 'motion_gyro_missing', 'motion_sample_missing', 'motion_sign_mismatch',
    'gravity_sign_unmeasured',
  ),
};
// Why a saved walk fell back to stock (next.html:12534-12538).
export const FALLBACK_WHY = {
  from: TABLES,
  words: same('bad_marker', 'missing', 'no_gyro', 'timeout', 'load_failed', 'invalid', 'wrong_body', 'error'),
};
// Why a get-up ended (Fathom's get-up keep list, 2026-12-08). The word only, never the rest of the raw
// why, which can hold an exception message (app/getup-agent.js:91-101).
export const GETUP_WHY = { from: TABLES, words: same('upright_held', 'not_upright', 'tipped_after_up', 'other') };
export const getupWhy = Object.assign((v) => {
  if (v === 'hold_finished' || v === 'upright_held') return 'upright_held';
  if (typeof v === 'string' && v.startsWith('upright_not_confirmed_')) return 'not_upright';
  if (typeof v === 'string' && v.startsWith('hold_posture_')) return 'tipped_after_up';
  return 'other';
}, { words: [...GETUP_WHY.words.values()] });

const KIND = same('walk', 'spin', 'gesture', 'rest', 'recover', 'recover_screen_up', 'motion', 'unknown');
const POST = same('up', 'screen_up', 'screen_down', 'side', 'slant', 'unknown', 'moving', 'mixed', 'unsure', 'interrupted');
const FAMILIES = ['tone', 'spin', 'shake', 'move', 'bright', 'dark'];
const family = oneOf('', ...FAMILIES);

// The page's keyword lists for a ladder step, in its order (rungProvable, next.html:13389-13400). The first
// six give the family; the seventh (colour) has no sensor, so it, like no match, gives "".
export const STEP_KEYWORDS = [
  ['sing', 'song', 'note', 'melody', 'tune', 'hum', 'harmon'],
  ['spin', 'whirl', 'twirl', 'turn around'],
  ['rock', 'shake', 'wiggle', 'sway', 'jiggle', 'bounce'],
  ['walk', 'step', 'carry', ' go ', 'travel', 'across', 'forward', 'move me'],
  ['bright', 'light', 'lamp', 'sun', 'dazzl'],
  ['dark', 'shadow', 'hide', 'tuck', 'nook'],
  ['color', 'colour', 'rainbow', 'red', 'blue', 'green', 'yellow'],
];
export function stepFamily(step) {
  const s = lower(step);
  const i = STEP_KEYWORDS.findIndex((words) => words.some((w) => s.includes(w)));
  return FAMILIES[i] ?? '';
}

// Journal rows (logEv, next.html:466: {t, e, ...fields}) the filter keeps, field by field. Every other row
// type and field is dropped. These arrive only once a journal feed exists (the watch fetch or growbot-24);
// the walk files and the snapshot carry none of them.
const secs = num(0, 86400);
const measured = { n: num(0, 1e7), sat: num(0, 100), yaw: num(-1e6, 1e6), tilt: num(-1e6, 1e6) };
const walkFields = { gait: mapTo(GAIT), custom: flag, dir: foldDir };
const endWhy = mapTo(END_WHY.words);
export const ROWS = {
  move_end: {
    kind: mapTo(KIND), end: oneOf('done', 'refused', 'failed', 'tipped', 'grabbed', 'stopped'), ...walkFields,
    mode: oneOf('stock', 'escape', 'normal', 'normal_then_escape'), ask: secs, secs, ran: secs, ...measured,
    r: Object.assign((v, row) => (row.kind === 'recover' ? getupWhy(v) : undefined), { words: getupWhy.words }),
  },
  walk_start: { ...walkFields, ask: secs, granted: secs },
  walk_end: { ...walkFields, why: endWhy, ms: num(0, 864e5), ...measured },
  gait_abort: { why: endWhy },
  custom_walk_fallback: { why: mapTo(FALLBACK_WHY.words) },
  ladder_set: { wi: num(0, 3), n: num(0, 3), lf: flag, ch: flag, ga: flag },
  rung: { i: num(0, 2), n: num(0, 3), wi: num(-1, 3), proof: oneOf('sensor', 'claim'), ev: family, evs: oneOf('lin', 'spin', 'both'), last: flag, ga: flag },
  rung_no: { i: num(0, 2), ev: family, ga: flag },
  ladder_drop: { why: oneOf('want_gone', 'rotated', 'set_down', 'for_no_match', 'dream_kept', 'dream_stale'), d: num(0, 3), n: num(0, 3) },
  goal_self: { wi: num(-1, 3), ga: flag },
  goal_swap: { wi: num(-1, 3), ga: flag },
  think: { gd: oneOf('absent', 'invalid', 'blank_kept', 'blank', 'placeholder', 'ignored', 'refractory', 'new', 'swap', 'note', 'same') },
  reflex_fire: {
    trig: oneOf('tap', 'tap2', 'shake', 'dark', 'bright', 'loud', 'fall', 'tone', 'wash', 'face', 'upright'),
    act: oneOf('beep', 'trill', 'droop', 'hum', 'sing', 'word', 'glow', 'move'),
  },
  recover_end: {
    // The runner's rows say wire-1002; the lab lane's carry no adapter and come out `lab`.
    why: getupWhy, adapter: mapTo(new Map([['wire-1002', 'wire']])),
    upright: num(-1, 1), ever_upright: flag, post: mapTo(POST),
  },
  recover_auto_outcome: {
    outcome: oneOf('success', 'unsuccessful', 'unconfirmed', 'cancelled'), reason: getupWhy, quality: oneOf('fresh', 'interrupted'), sent: flag,
  },
};
const WALK_ROWS = ['move_end', 'walk_start', 'walk_end'];

// Which walk ran, from a row's sha: a stock walk by its sha, a saved one by Pace's table, never by its id.
function walkName(row) {
  const sha = typeof row.sha === 'string' && /^[0-9a-f]{16}([0-9a-f]{48})?$/.test(row.sha) ? row.sha.slice(0, 16) : '';
  if (row.custom === 1) return PACE_WALKS.get(sha) ?? 'custom_walk';
  return STOCK_WALKS.get(sha) ?? 'other';
}

// Walk files (_imuJson, next.html:12161-12174).
const IMU_FIELDS = ['t_s', 'ax', 'ay', 'az', 'rate_alpha', 'rate_beta', 'rate_gamma', 'ori_alpha', 'ori_beta', 'ori_gamma'];
const POSE_FIELDS = ['t_s', 'l', 'r', 'send_ok'];
const pageMs = num(0, 1e10);
const accel = num(-200, 200);
const rate = num(-5000, 5000);
const IMU_CHECKS = [accel, accel, accel, rate, rate, rate, num(0, 360), num(-180, 180), num(-90, 90)];
const servo = num(0, 180);
const POSE_CHECKS = [servo, servo, flag];
// The calibration block, rebuilt from its numbers under the filter's own names.
const CAL = [['L_OFF', 'l_off'], ['R_OFF', 'r_off'], ['L_SIGN', 'l_sign'], ['R_SIGN', 'r_sign'], ['IMU_SIGN', 'imu_sign']];
const calValue = num(-180, 180);
const HEADER_KEYS = ['format', 'walk', 'gait', 'end_why', 'gain', 'wheels', 'cal', 'anchor', 'dropped_imu', 'dropped_pose'];

// The keys the page writes that the filter drops, by the place they sit, each with the line that writes
// it, in FROM_FILES at their stored ids. Read from the page's code, never from files seen, so no word
// reaches this list from a raw file. A dropped key is named in the summary only when it is exactly one of
// these at its place; any other is counted, never named. Journal rows have no list yet.
export const KEY_LIST = {
  walk_header: {
    app: 'app/v3/next.html:12164', units: 'app/v3/next.html:12165', gravity_included: 'app/v3/next.html:12166',
    axes: 'app/v3/next.html:12166', imu_fields: 'app/v3/next.html:12167', pose_fields: 'app/v3/next.html:12168',
    body_id: 'app/v3/next.html:12169', post_walk: 'app/v3/next.html:12170',
  },
  snapshot: {
    meta: 'app/v3/soul.js:884', persona: 'app/v3/soul.js:888', dream: 'app/v3/soul.js:889', harness: 'app/v3/soul.js:891',
    identity: 'app/v3/soul.js:892', identityCore: 'app/v3/soul.js:897', creatureTag: 'app/v3/soul.js:901',
    body: 'app/v3/soul.js:902', expression: 'app/v3/soul.js:903', scratch: 'app/v3/soul.js:904',
    log: 'app/v3/soul.js:904', bornAt: 'app/v3/soul.js:904',
  },
  snapshot_goals: {
    call: 'app/v3/soul.js:259', nextTry: 'app/v3/soul.js:259', owner: 'app/v3/soul.js:259', selfName: 'app/v3/soul.js:259',
    replyLanguage: 'app/v3/soul.js:260', inputLanguage: 'app/v3/soul.js:260', active: 'app/v3/next.html:11322',
    lastLived: 'app/v3/next.html:13462', pendingReached: 'app/v3/next.html:13463',
  },
  snapshot_ladder: { ch: 'app/v3/next.html:13436' },
  snapshot_fun: { t: 'app/v3/soul.js:686' },
};

// Every string the filter can write, for the test that its output holds nothing else.
export function vocabulary() {
  const words = [
    TABLES, 'other', 'type', 't_s', 'session', 'walk', 'walk_files', 'walk_first', 'walk_last', 'walk_gaps',
    'gait', 'end_why', 'gain', 'wheels', 'cal', 'dropped_imu', 'dropped_pose', 'imu_fields', 'imu', 'pose_fields', 'pose',
    'snapshot', 'wi', 'steps', 'family', 'done', 'proof', 'sensor', 'claim', 'longing', 'fun',
    'summary', 'tables', 'sessions', 'files', 'journal', 'unknown', 'refused', 'act', 'still', 'rows', 'late_rows',
    'dropped_rows', 'dropped_listed', 'dropped_unlisted', 'dropped_values', 'custom_walk', 'lab',
    'walk_anchor', 'walk_cal', 'snapshot_rung', 'goals', 'ladder', 'rungs', 'wants', 'funLog',
    ...IMU_FIELDS, ...POSE_FIELDS, ...CAL.map(([, to]) => to), ...STOCK_WALKS.values(), ...PACE_WALKS.values(),
  ];
  for (const [place, keys] of Object.entries(KEY_LIST)) words.push(place, ...Object.keys(keys));
  for (const [type, spec] of Object.entries(ROWS)) {
    words.push(type, ...Object.keys(spec));
    for (const check of Object.values(spec)) words.push(...(check.words ?? []));
  }
  words.push('fwd', 'back', 'left', 'right', '', ...END_WHY.words.values());
  return new Set(words);
}

// ---- Counting ----

const bump = (o, k) => { o[k] = (o[k] ?? 0) + 1; };
// A count under a row type or place, by field or key.
const bumpIn = (o, place, k) => bump(o[place] ??= {}, k);

// Count each key of obj that is not kept: a key on the place's list by its name, any other by place alone.
function dropKeys(counts, place, obj, kept, listed = {}) {
  for (const k of Object.keys(obj)) {
    if (kept.includes(k)) continue;
    if (Object.hasOwn(listed, k)) bumpIn(counts.dropped_listed, place, k);
    else bump(counts.dropped_unlisted, place);
  }
}

// Check each field the spec names. Keys it does not name are counted, never written.
function keepFields(type, row, counts) {
  const spec = ROWS[type];
  const out = {};
  for (const [key, check] of Object.entries(spec)) {
    if (!Object.hasOwn(row, key)) continue;
    const v = check(row[key], row);
    if (v === undefined) bumpIn(counts.dropped_values, type, key);
    else {
      if (v === 'other') bumpIn(counts.other, type, key);
      out[key] = v;
    }
  }
  dropKeys(counts, type, row, ['t', 'e', ...Object.keys(spec)]);
  return out;
}

const toS = (ms) => Math.round(ms) / 1000; // ms to seconds, to the millisecond
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

// ---- One raw file to rows ----

function walkRow(doc, counts) {
  const h = doc.header;
  const drop = (field) => bumpIn(counts.dropped_values, 'walk', field);
  const word = (field, table, v) => {
    const w = table.get(v) ?? 'other';
    if (w === 'other') bumpIn(counts.other, 'walk', field);
    return w;
  };
  const samples = (field, list, checks) => {
    const out = [];
    if (!Array.isArray(list)) drop(field);
    for (const s of Array.isArray(list) ? list : []) {
      const vals = Array.isArray(s) && s.length === checks.length + 2 ? s.slice(2).map((v, i) => checks[i](v)) : [undefined];
      if (vals.includes(undefined) || pageMs(s[1]) === undefined) drop(field);
      else out.push([toS(s[1]), ...vals]);
    }
    return out;
  };
  const cal = {};
  if (isObj(h.cal)) {
    for (const [from, to] of CAL) {
      if (!Object.hasOwn(h.cal, from)) continue;
      const v = calValue(h.cal[from]);
      if (v === undefined) drop('cal');
      else cal[to] = v;
    }
    dropKeys(counts, 'walk_cal', h.cal, CAL.map(([from]) => from));
  } else drop('cal'); // the page always writes one (calNow(), next.html:12134)
  // Keys the filter does not read, in the header and beside it.
  dropKeys(counts, 'walk_header', h, HEADER_KEYS, KEY_LIST.walk_header);
  dropKeys(counts, 'walk', doc, ['header', 'imu', 'pose']);
  dropKeys(counts, 'walk_anchor', h.anchor, ['wall_ms', 'perf_ms']);
  const row = {
    type: 'walk', t_s: toS(h.anchor.perf_ms), walk: num(1, 1e6)(h.walk), gait: word('gait', GAIT, h.gait),
    end_why: word('end_why', END_WHY.words, h.end_why), gain: num(0, 5)(h.gain), wheels: flag(h.wheels), cal,
    dropped_imu: num(0, 1e9)(h.dropped_imu), dropped_pose: num(0, 1e9)(h.dropped_pose),
    imu_fields: IMU_FIELDS, imu: samples('imu', doc.imu, IMU_CHECKS), pose_fields: POSE_FIELDS, pose: samples('pose', doc.pose, POSE_CHECKS),
  };
  for (const k of ['walk', 'gain', 'wheels', 'dropped_imu', 'dropped_pose']) {
    if (row[k] !== undefined) continue;
    delete row[k];
    if (h[k] !== undefined && h[k] !== null) drop(k); // the page writes gain null when none was asked
  }
  return row;
}

// Each value that is not the shape the page writes (soul.js:403, :658-679) is dropped and counted; each key
// the filter does not keep is counted.
function snapshotRow(doc, counts) {
  const drop = (field) => bumpIn(counts.dropped_values, 'snapshot', field);
  const row = { type: 'snapshot', steps: [], fun: [] };
  dropKeys(counts, 'snapshot', doc, ['soul_format', 't', 'goals'], KEY_LIST.snapshot);
  const g = doc.goals;
  if (!isObj(g)) { drop('goals'); return row; }
  dropKeys(counts, 'snapshot_goals', g, ['wants', 'ladder', 'funLog', 'longing'], KEY_LIST.snapshot_goals);
  const ladder = g.ladder;
  if (isObj(ladder)) {
    dropKeys(counts, 'snapshot_ladder', ladder, ['for', 'rungs'], KEY_LIST.snapshot_ladder);
    // As the page does it: each step's family from the keyword lists, and for a done step, a family means
    // a sensor passed (next.html:13445-13447). The page keeps at most 3.
    if (!Array.isArray(ladder.rungs)) drop('rungs');
    for (const r of Array.isArray(ladder.rungs) ? ladder.rungs : []) {
      if (typeof r?.step !== 'string' || typeof r.done !== 'boolean') { drop('rungs'); continue; }
      dropKeys(counts, 'snapshot_rung', r, ['step', 'done']);
      const fam = stepFamily(r.step);
      row.steps.push(r.done ? { family: fam, done: 1, proof: fam ? 'sensor' : 'claim' } : { family: fam, done: 0 });
    }
    // The plan's want by exact match (next.html:13450). The page keeps four wants, but an imported soul is
    // taken whole (soul.js:872).
    const wi = Array.isArray(g.wants) ? num(-1, 3)(g.wants.indexOf(ladder.for)) : undefined;
    if (wi === undefined) drop('wants');
    else row.wi = wi;
  } else drop('ladder');
  if (!Array.isArray(g.funLog)) drop('funLog');
  for (const f of Array.isArray(g.funLog) ? g.funLog : []) {
    const v = num(0, 1)(f?.fun);
    if (v === undefined) { drop('funLog'); continue; }
    dropKeys(counts, 'snapshot_fun', f, ['fun'], KEY_LIST.snapshot_fun);
    row.fun.push(v);
  }
  const longing = num(0, 1)(g.longing);
  if (longing === undefined) drop('longing');
  else row.longing = longing;
  return row;
}

// What a parsed raw file is. Anything that is not exactly one of these is an unknown file.
export function classify(doc) {
  const h = isObj(doc) && isObj(doc.header) && doc.header.format === 'growbot-imulog-1' ? doc.header : null;
  if (h && (h.gait === 'act' || h.gait === 'still')) return h.gait;
  if (h && isObj(h.anchor) && finite(h.anchor.wall_ms) && pageMs(h.anchor.perf_ms) !== undefined) return 'walk';
  if (isObj(doc) && finite(doc.soul_format) && finite(doc.t)) return 'snapshot';
  if (Array.isArray(doc)) return 'journal';
  return 'unknown';
}

// ---- The whole raw folder to sessions ----

// docs: the parsed raw files (undefined for one that did not parse). state: the page loads (wall ms) seen on
// earlier runs, in session order, so a session keeps its number, and the sessions already kept as they are.
// old: the docs past their days, read once more before they are deleted.
//
// A session is one page load: a walk file's load is its anchor's wall time less its page time, and walk
// files within SAME_LOAD_MS of one load share it. Times are seconds from that load. A snapshot or journal
// row goes to the latest load before it within KEEP_DAYS, which may be an earlier load than its own, since a
// load with no walk file is never seen; with none, it goes to `unanchored`, with no time.
//
// A session is written for the last time in the run where one of its raw files is old, while all its raw
// files are still there, and kept as it is after: its rows that are read again are counted as late. One
// clock decides both, the raw files' times, so no session is rewritten from part of its files.
export function filterAll(docs, state = { loads: [], frozen: [] }, old = new Set()) {
  const counts = {
    files: { walk: 0, snapshot: 0, journal: 0, unknown: 0 }, refused: { act: 0, still: 0 },
    rows: 0, late_rows: 0, dropped_rows: {}, dropped_listed: {}, dropped_unlisted: {}, dropped_values: {}, other: {},
  };
  const loads = [...state.loads];
  const frozen = new Set(state.frozen);
  const arrived = new Map(); // the walk files by walk number and start: one sent twice is one walk
  const timed = []; // [wall ms, row, its doc], for snapshots and journal rows
  for (const doc of docs) {
    const kind = classify(doc);
    if (kind === 'act' || kind === 'still') { counts.refused[kind]++; continue; }
    counts.files[kind]++;
    if (kind === 'walk') arrived.set(`${doc.header.walk} ${doc.header.anchor.wall_ms}`, doc);
    if (kind === 'snapshot') timed.push([doc.t, snapshotRow(doc, counts), doc]);
    if (kind !== 'journal') continue;
    for (const row of doc) {
      const type = Object.keys(ROWS).find((k) => k === row?.e) ?? 'unknown';
      if (type === 'unknown' || !finite(row.t)) { bump(counts.dropped_rows, type); continue; }
      const out = { type, ...keepFields(type, row, counts) };
      if (WALK_ROWS.includes(type) && Object.hasOwn(row, 'sha')) {
        out.walk = walkName(row);
        if (out.walk === 'other') bumpIn(counts.other, type, 'walk');
      }
      if (type === 'recover_end' && !Object.hasOwn(row, 'adapter')) out.adapter = 'lab';
      timed.push([row.t, out, doc]);
    }
  }

  const walks = [...arrived.values()];
  const loadOf = (doc) => doc.header.anchor.wall_ms - doc.header.anchor.perf_ms;
  const findLoad = (ms) => loads.findIndex((l) => Math.abs(l - ms) <= SAME_LOAD_MS);
  for (const ms of walks.map(loadOf).sort((a, b) => a - b)) if (findLoad(ms) < 0) loads.push(ms);

  const sessions = new Map(); // session number -> its rows
  const lastRun = new Set(); // sessions written for the last time
  const rowsOf = (n, doc) => {
    if (old.has(doc)) lastRun.add(n);
    return sessions.get(n) ?? sessions.set(n, []).get(n);
  };
  for (const doc of walks) rowsOf(findLoad(loadOf(doc)) + 1, doc).push(walkRow(doc, counts));
  const unanchored = [];
  for (const [ms, row, doc] of timed) {
    const before = loads.map((l, i) => [l, i + 1]).filter(([l]) => l <= ms && ms - l <= KEEP_DAYS * 864e5).sort((a, b) => b[0] - a[0])[0];
    if (before) rowsOf(before[1], doc).push({ type: row.type, t_s: toS(ms - before[0]), ...row });
    else unanchored.push(row);
  }
  for (const [n, rows] of sessions) {
    if (frozen.has(n)) {
      counts.late_rows += rows.length;
      sessions.delete(n);
      continue;
    }
    const walkRows = rows.filter((r) => r.type === 'walk');
    const nums = new Set(walkRows.map((r) => r.walk).filter((w) => w !== undefined));
    const last = Math.max(0, ...nums);
    rows.sort((a, b) => a.t_s - b.t_s);
    // A gap is a walk number below the last one seen with no file: a walk that never arrived.
    rows.unshift({ type: 'session', t_s: 0, session: n, tables: TABLES, walk_files: walkRows.length, walk_first: Math.min(last, ...nums), walk_last: last, walk_gaps: last - nums.size });
  }
  counts.rows = [...sessions.values(), unanchored].reduce((n, rows) => n + rows.length, 0);
  return { sessions, unanchored, state: { loads, frozen: [...frozen, ...lastRun].sort((a, b) => a - b) }, summary: { type: 'summary', tables: TABLES, sessions: sessions.size, ...counts } };
}

// ---- I/O: the folders ----

const jsonl = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');

// One run: filter every raw file, rewrite each session's file that is not kept as it is, append the
// summary line to runs.jsonl, then delete the raw files past KEEP_DAYS. The output folder must exist: a
// wrong path fails instead of writing where nothing reads it.
export function runFilter(rawDir, outDir, now = Date.now()) {
  const statePath = path.join(rawDir, STATE);
  let state = { loads: [], frozen: [] }; // no state yet: every load is new
  try {
    state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  // Without them, sessions would be numbered again from 1, or rewritten from part of their files.
  if (!Array.isArray(state.loads) || !Array.isArray(state.frozen)) throw new Error('state');

  const docs = [];
  const oldFiles = [];
  const oldDocs = new Set();
  for (const entry of fs.readdirSync(rawDir, { withFileTypes: true })) {
    const name = entry.name;
    if (name.startsWith(STATE)) continue; // the state, and the copy a cut-off run left
    // A folder or link is counted as an unknown file and left as it is: deleting it would stop the run.
    if (!entry.isFile()) { docs.push(undefined); continue; }
    const file = path.join(rawDir, name);
    let doc;
    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {} // never logged: a parse error quotes its input
    docs.push(doc);
    if (now - fs.statSync(file).mtimeMs > KEEP_DAYS * 864e5) { oldFiles.push(file); oldDocs.add(doc); }
  }

  const result = filterAll(docs, state, oldDocs);
  for (const [n, rows] of result.sessions) fs.writeFileSync(path.join(outDir, `session-${String(n).padStart(4, '0')}.jsonl`), jsonl(rows));
  fs.writeFileSync(path.join(outDir, 'unanchored.jsonl'), jsonl(result.unanchored));
  // Written aside and moved over: a run cut off here leaves the last state whole.
  fs.writeFileSync(`${statePath}.tmp`, JSON.stringify(result.state));
  fs.renameSync(`${statePath}.tmp`, statePath);
  const line = JSON.stringify(result.summary);
  fs.appendFileSync(path.join(outDir, 'runs.jsonl'), `${line}\n`);
  for (const file of oldFiles) fs.rmSync(file);
  return line;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(runFilter(process.argv[2], process.argv[3]));
  } catch {
    console.error('watch filter failed'); // fixed text: an error's message can carry a raw file's words
    process.exitCode = 1;
  }
}
