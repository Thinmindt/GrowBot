// The export, for the console of a growbot.dev page that does not start the creature. It reads and prints; go() then
// saves the file. paste.mjs puts ALLOWED and rules.mjs above it.
const EXPECTED_BUILD = '5JmzhCaJ7ask'; // the build app/ was copied from (app/README.md)

const databases = await indexedDB.databases();
console.log(`databases: ${databases.map((db) => `${db.name} version ${db.version}`).join(', ')}`);
if (databases.length !== 1 || databases[0].name !== 'gb_vismem' || databases[0].version !== 2) {
  stop('expected one database, gb_vismem at version 2');
}
const db = await settled(indexedDB.open('gb_vismem'));
if ([...db.objectStoreNames].join() !== STORES.join()) stop(`gb_vismem holds other stores: ${[...db.objectStoreNames]}`);
const rows = await readRows(db);
db.close();
for (const store of STORES) {
  for (const row of rows[store]) {
    for (const [field, value] of Object.entries(row)) {
      if (!survivesJson({ [field]: value })) stop(`a ${store} row's ${field} holds a value the file would change`);
    }
  }
}

const stored = readKeys();
const get = (name) => stored[name];
const ns = namespace(get);
const keys = {};
const secrets = [];
const unknown = [];
let repairKeys = 0;
for (const [name, value] of Object.entries(stored)) {
  const kind = classify(name, value, ALLOWED);
  if (crosses(kind)) keys[name] = value;
  if (kind === 'credential' || kind === 'redeem code') secrets.push(...secretsIn(name), ...secretsIn(value));
  if (kind === 'unknown') unknown.push(await shown(name));
  if (name.startsWith('gb_cs_repair')) repairKeys += 1;
  else console.log(`${kind.padEnd(13)} ${await shown(name)}  length ${value.length}  sha256 ${await sha256(value)}`);
}
console.log(`redeem code   gb_cs_repair.<code>: ${repairKeys} keys`);
const described = await describe({ keys, rows });
await printRows(described, ns);

const texts = [...Object.entries(keys), ...Object.values(rows).flat().map((row) => ['a picture row', JSON.stringify(row)])];
for (const [what, text] of texts) {
  if (secrets.some((secret) => text.includes(secret))) stop(`${await shown(what)} repeats part of a credential or a redeem code`);
}

const build = (await (await fetch('/api/config')).json()).bld;
console.log(`growbot.dev runs build ${build}; app/ is a copy of ${EXPECTED_BUILD}`);
console.log(`the origin's bookmark ends in /${bookmarkQuery(get)}`);
console.log(`unknown keys, left behind: ${unknown.length}`);
for (const name of unknown) console.log(`  ${name}`);
const open = decisions(Object.keys(stored), ns);
for (const why of open) console.log(`DECIDE FIRST: ${why}`);
if (open.length > 0) stop('settle that on growbot.dev, then start the export again');

const made = new Date().toISOString();
const file = `sprout-move-${made.slice(0, 10)}.json`;
const text = JSON.stringify({ keys, rows, manifest: { made, build, decisions: open, ...described } });
window.go = () => {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  link.download = file;
  link.click();
  console.log(`saved ${file}: ${Object.keys(keys).length} keys, ${text.length} characters`);
};
console.log(`Nothing is saved yet. go() saves ${file}: the allowed and reported keys, and every row.`);
