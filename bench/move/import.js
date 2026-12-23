// The import, for the console of a static page on the creature origin, never / or /move, which start a creature. It
// asks for the file and prints what it would write; go() then writes it and reads it back. paste.mjs puts ALLOWED,
// BRAIN_MAP and rules.mjs above it.
if (location.port !== '8443') stop(`this is ${location.host}, not the address that ends in :8443`);
if (localStorage.length > 0) stop('this address already has stored keys: do step 7 again, then paste this again');
if ((await indexedDB.databases()).some((db) => db.name === 'gb_vismem')) stop('gb_vismem already exists here: do step 7 again, then paste this again');

async function load(file) {
  window.go = undefined; // of a file picked before this one
  const { keys, rows, manifest } = JSON.parse(await file.text());
  const described = await describe({ keys, rows });
  const wrong = compare(described, manifest).filter(([, same]) => !same);
  if (wrong.length > 0) stop(`the file does not match its own manifest in ${wrong.length} places`);
  if (manifest.decisions.length > 0) stop(`decide first, on growbot.dev, then export again: ${manifest.decisions.join('; ')}`);
  const ns = namespace((name) => keys[name]);
  if (!rows.refs.some((row) => row.ns === ns)) stop("no picture is under Sprout's own tag, so none would show");

  console.log(`the file was made ${manifest.made}`);
  const write = {};
  for (const [name, value] of Object.entries(keys)) {
    const kind = classify(name, value, ALLOWED);
    if (!crosses(kind)) console.log(`held back     ${await shown(name)}: ${kind}`);
    else if (name === 'gb_brain' && !originLists(value, BRAIN_MAP)) console.log(`held back     gb_brain: the origin does not list ${value}`);
    else {
      write[name] = value;
      console.log(`${kind.padEnd(13)} ${await shown(name)}`);
    }
  }
  console.log(`brain pick: ${write.gb_brain ? `${write.gb_brain}, which the origin lists` : "none, so the origin's default"}`);
  await printRows(described, ns);

  window.go = async () => {
    for (const [name, value] of Object.entries(write)) localStorage.setItem(name, value);
    const opening = indexedDB.open('gb_vismem', 2);
    opening.onupgradeneeded = () => {
      for (const store of STORES) opening.result.createObjectStore(store, { keyPath: 'key' }).createIndex('ns', 'ns', { unique: false });
    };
    const db = await settled(opening);
    const tx = db.transaction(STORES, 'readwrite');
    for (const store of STORES) for (const row of rows[store]) tx.objectStore(store).put(row);
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });

    const found = await describe({ keys: readKeys(), rows: await readRows(db) });
    db.close();
    const checks = compare(found, await describe({ keys: write, rows }));
    for (const [what, same] of checks) console.log(`${same ? 'ok  ' : 'FAIL'} ${await shown(what)}`);
    const failed = checks.filter(([, same]) => !same).length;
    console.log(failed ? `${failed} FAILED: do step 7 again, then import again` : `all ${checks.length} checks ok`);
  };
  console.log(`Nothing is written yet. go() writes ${Object.keys(write).length} keys and every row, then reads them back.`);
}

const pick = document.createElement('input');
pick.type = 'file';
pick.style.fontSize = '2em';
pick.onchange = () => load(pick.files[0]);
document.body.prepend(pick);
console.log('Tap the file button at the top of the page and pick sprout-move-<date>.json.');
