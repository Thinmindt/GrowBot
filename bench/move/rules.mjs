// Which of the page's stored keys go with Sprout from growbot.dev to the creature origin, and what both snippets
// share. paste.mjs puts this file into each snippet, so it uses only what a browser console has.

// Never written to the move file, neither name nor value. A pattern ends in * for a family of keys.
export const HELD = [
  ['pb_byok', 'credential'],
  ['pb_llm_key', 'credential'],
  ['gb_dream_orkey', 'credential'],
  ['gb_fish_api', 'credential'],
  ['pb_device', 'credential'],
  ['pb_did', 'credential'],
  ['gb_travel_cards_v1', 'credential'], // the password of the body's own setup network
  ['gb_pending_code', 'redeem code'],
  ['gb_fm_code', 'redeem code'],
  ['gb_fm', 'redeem code'],
  ['gb_cs_repair*', 'redeem code'],
  ['gb_nx_watch', 'watch link'],
  ['pb_energy_out', 'credits lane'],
  ['pb_lb_wall', 'credits lane'],
  ['gb_wall_*', 'credits lane'],
  ['gb_free_*', 'credits lane'],
  ['gb_seen_g', 'credits lane'], // holds the device id
  ['gb_sg_persist', 'this address'], // the page asked the browser to keep this address's storage; it must ask again
  ['gb_sg_nudge', 'this address'],
];

// Named in the dry run, then written.
export const REPORTED = ['gb_brain_bak', 'gb_brain_drop', 'gb_fastear', 'gb_gu_off', 'gb_upreflex', 'gb_nx_log'];

export const STORES = ['meta', 'refs', 'runs'];

export const matches = (pattern, name) => (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern);

// `list` is allowlist.json.
export function classify(name, value, list) {
  const held = HELD.find(([pattern]) => matches(pattern, name));
  if (held) return held[1];
  if (name === 'gb_stt' && value === 'di') return 'credits lane';
  if (name === 'pb2_voicetest' && JSON.parse(value).fish?.key) return 'credential'; // the voice pick, with a Fish key
  if (name === 'pb2_erase') return 'pending erase';
  if (REPORTED.includes(name)) return 'reported';
  return list.some((pattern) => matches(pattern, name)) ? 'allowed' : 'unknown';
}

export const crosses = (kind) => kind === 'allowed' || kind === 'reported';

// The long tokens, device ids and redeem codes inside a held key's name or value. A body's id (gb-...) is no secret:
// a saved travel card holds it, and so does gb_walk_id, which crosses.
export const secretsIn = (text) => text.match(/(?<![\w-])(?!gb-)[\w-]{16,}|GB[A-Z0-9]{8}/g) ?? [];

// The owner tag on the creature's picture rows, as the page's vmNs makes it. `get` reads one key.
export function namespace(get) {
  const base = get('pb2_sid') || get('gb_vm_ns') || get('gb_nx_sid') || '';
  const gen = base && get('gb_vm_gen');
  return gen ? `${base}~${gen}` : base;
}

// What the operator settles on growbot.dev before the export will save a file, and the import refuses in one.
export function decisions(names, ns) {
  const open = [];
  if (names.includes(`gb_vismem_replace/${ns}`)) open.push("an earlier creature's pictures wait to be deleted under Sprout's own tag");
  if (names.some((name) => name.startsWith('pb_llm_'))) open.push('Sprout is set to think on a local brain');
  return open;
}

export const originLists = (slug, brainMap) => Object.hasOwn(brainMap, slug);

// The get-up arm growbot.dev's fleet switch gave Sprout; the origin has no such switch, so the address carries it.
export function bookmarkQuery(get) {
  const getUp = get('gb_gufleet') === '1' && get('gb_gu_off') !== '1' && get('gb_upreflex') !== '0';
  return `?vmcompare=same${getUp ? '&getupauto=1&getupreflex=1' : ''}`;
}

// Whether JSON gives a value back as it was. The file and its hashes are JSON, so they cannot show a value it changes,
// such as binary data or a date. A field left undefined is only left out.
export function survivesJson(value) {
  if (Array.isArray(value)) return Object.keys(value).length === value.length && value.every(survivesJson);
  if (Object.prototype.toString.call(value) === '[object Object]') {
    return Object.values(value).every((field) => field === undefined || survivesJson(field));
  }
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  return value === null || typeof value === 'string' || typeof value === 'boolean';
}

// Of the value as JSON, which keeps a string cut through an emoji apart from any other.
export async function sha256(value) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export const tag = async (text) => `#${(await sha256(text)).slice(0, 8)}`;

// What follows a key's first separator can be a redeem code, the journal sid or the body's id, so it is shown hashed.
export async function shown(name) {
  const [, head, rest] = name.match(/^([^:./]*[:./]?)(.*)$/s);
  return rest ? head + (await tag(rest)) : name;
}

// The hashes and counts of a set of keys and rows. The export's are the manifest.
export async function describe({ keys, rows }) {
  const out = { keys: {}, rows: {} };
  for (const [name, value] of Object.entries(keys)) out.keys[name] = await sha256(value);
  for (const store of STORES) {
    const owners = {};
    const hashes = [];
    for (const row of rows[store]) {
      owners[row.ns] = (owners[row.ns] ?? 0) + 1;
      hashes.push(await sha256(row));
    }
    out.rows[store] = { count: rows[store].length, owners, sha256: hashes };
  }
  return out;
}

// One [what, same] pair per key and per store figure, for two descriptions.
export function compare(found, wanted) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const names = new Set([...Object.keys(wanted.keys), ...Object.keys(found.keys)]);
  return [
    ...[...names].map((name) => [name, same(found.keys[name], wanted.keys[name])]),
    ...STORES.flatMap((store) =>
      ['count', 'owners', 'sha256'].map((part) => [`${store} ${part}`, same(found.rows[store][part], wanted.rows[store][part])]),
    ),
  ];
}

export function stop(why) {
  throw new Error(`STOP: ${why}`);
}

export function readKeys() {
  const names = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).sort();
  return Object.fromEntries(names.map((name) => [name, localStorage.getItem(name)]));
}

export const settled = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

export async function readRows(db) {
  const rows = {};
  for (const store of STORES) rows[store] = await settled(db.transaction(store).objectStore(store).getAll());
  return rows;
}

export async function printRows(described, ns) {
  for (const store of STORES) {
    console.log(`${store}: ${described.rows[store].count} rows`);
    for (const [owner, count] of Object.entries(described.rows[store].owners)) {
      console.log(`  owner ${await tag(owner)}${owner === ns ? ' (Sprout)' : ''}: ${count}`);
    }
  }
}
