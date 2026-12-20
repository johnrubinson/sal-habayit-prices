// Downloads the currently published data (the previous run) so build.mjs can
// keep chains that failed today and track price changes.
//   node prev.mjs <published-base-url> <dir>
import fs from 'node:fs';
import path from 'node:path';

const [base, dir] = process.argv.slice(2);
const get = async (rel) => {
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
const save = (rel, buf) => {
  const p = path.join(dir, 'v1', rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, buf);
};

const man = await get('manifest.json');
const st = await get('stores.json');
if (!man || !st) {
  console.log('no previous data (first run)');
  process.exit(0);
}
save('manifest.json', man);
save('stores.json', st);
const stores = JSON.parse(st.toString());
const list = [
  'catalog.json',
  'catalog-more.json',
  ...Object.keys(JSON.parse(man.toString()).chains).flatMap((c) => [`c/${c}.json`, `c/${c}.d.json`]),
  ...stores.s.map((r) => `s/${stores.c[r[0]]}_${r[1]}.json`),
];
let i = 0;
let ok = 0;
await Promise.all(
  Array.from({ length: 16 }, async () => {
    while (i < list.length) {
      const rel = list[i++];
      const b = await get(rel);
      if (b) {
        save(rel, b);
        ok++;
      }
    }
  })
);
console.log(`previous data: ${ok}/${list.length} files`);
