// Downloads already published data so build.mjs can keep chains that couldn't be downloaded in this run and
// track price changes. With several addresses, every chain comes from wherever it is newer: some chains only
// answer inside Israel, so their prices arrive through the snapshot that ships with the app.
//   node prev.mjs <dir> <published-base-url> [<another-base-url> …]
import fs from 'node:fs';
import path from 'node:path';

const [dir, ...bases] = process.argv.slice(2);
const get = async (base, rel) => {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`${base}/v1/${rel}`);
      if (r.status === 404) return null;
      if (r.ok) return Buffer.from(await r.arrayBuffer());
    } catch {}
    await new Promise((res) => setTimeout(res, 1500));
  }
  return null;
};
const json = async (base, rel) => {
  try {
    return JSON.parse((await get(base, rel)).toString());
  } catch {
    return null;
  }
};
const save = (rel, buf) => {
  const p = path.join(dir, 'v1', rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, buf);
};

const sources = [];
for (const base of bases) {
  const man = await json(base, 'manifest.json');
  const stores = await json(base, 'stores.json');
  if (man?.chains && stores?.s) sources.push({ base, man, stores });
  console.log(`source ${sources.length && sources.at(-1).base === base ? 'ok' : 'empty'}: ${base}`);
}
if (!sources.length) {
  console.log('no previous data (first run)');
  process.exit(0);
}

/** chain → the source with its newest files */
const pick = new Map();
for (const s of sources)
  for (const [id, m] of Object.entries(s.man.chains)) {
    const best = pick.get(id);
    if (!best || String(m.t) > String(best.man.chains[id].t)) pick.set(id, s);
  }

const manifest = { ...sources[0].man, chains: {} };
const merged = { ...sources[0].stores, c: [], cn: [], sub: {}, s: [] };
const list = []; // [base, file]
for (const [id, src] of pick) {
  const { base, man, stores } = src;
  const from = stores.c.indexOf(id);
  if (from < 0) continue;
  const to = merged.c.push(id) - 1;
  merged.cn.push(stores.cn[from]);
  manifest.chains[id] = man.chains[id];
  for (const [k, v] of Object.entries(stores.sub || {})) if (k.startsWith(from + '_')) merged.sub[to + k.slice(String(from).length)] = v;
  list.push([base, `c/${id}.json`], [base, `c/${id}.d.json`]);
  for (const r of stores.s)
    if (r[0] === from) {
      merged.s.push([to, ...r.slice(1)]);
      list.push([base, `s/${id}_${r[1]}.json`]);
    }
}
manifest.stores = merged.s.length;
save('manifest.json', JSON.stringify(manifest));
save('stores.json', JSON.stringify(merged));

// The catalog: names, photos and departments as last published.
const cat = sources.find((s) => s.man.catalog) || sources[0];
list.push([cat.base, 'catalog.json'], [cat.base, 'catalog-more.json']);

let i = 0;
let ok = 0;
await Promise.all(
  Array.from({ length: 16 }, async () => {
    while (i < list.length) {
      const [base, rel] = list[i++];
      const b = await get(base, rel);
      if (b) {
        save(rel, b);
        ok++;
      }
    }
  })
);
console.log(`previous data: ${ok}/${list.length} files, ${merged.c.length} chains, ${merged.s.length} stores`);
