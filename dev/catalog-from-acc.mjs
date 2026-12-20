// Rebuilds only the catalog files from what build.mjs --keep-acc saved, to tune names / departments
// without reading every price file again.
//   node dev/catalog-from-acc.mjs <out-dir> [--catalog <old products.json>]
import fs from 'node:fs';
import path from 'node:path';
import { buildCatalog, CATALOG_COLS } from '../lib/catalog.mjs';

const args = process.argv.slice(2);
const outRoot = args[0];
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
const read = (p) => (p && fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null);
const acc = new Map(read(path.join(outRoot, 'catalog-acc.json')));
const old = read(path.join(outRoot, 'v1', 'catalog.json'));
const { core, more, kept, byCat, subs } = buildCatalog(acc, [[read(opt('--catalog')), true]]);
const meta = { v: 2, built: old?.built || new Date().toISOString(), stores: old?.stores || 0, chains: old?.chains || 0 };
fs.writeFileSync(path.join(outRoot, 'v1', 'catalog.json'), JSON.stringify({ ...meta, more: more.length, subs, cols: CATALOG_COLS, rows: core }));
fs.writeFileSync(path.join(outRoot, 'v1', 'catalog-more.json'), JSON.stringify({ ...meta, cols: CATALOG_COLS, rows: more }));
const kb = (f) => Math.round(fs.statSync(path.join(outRoot, 'v1', f)).size / 1024);
console.log(`catalog: ${core.length} main (${kb('catalog.json')}KB) + ${more.length} more (${kb('catalog-more.json')}KB), ${kept} kept · ${JSON.stringify(byCat)}`);
