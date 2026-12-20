// Exports the app's built-in generic items (no barcode: "עגבניות", "חלב 3%|תנובה") to prices/generic.json,
// so build.mjs can find each one's closest real product in every chain. Re-run when src/data/catalog.ts changes.
//   node dev/export-generic.mjs ../src/data/catalog.ts generic.json
import fs from 'node:fs';

const [src, out] = process.argv.slice(2);
const text = fs.readFileSync(src, 'utf8');
const raw = text.slice(text.indexOf('const RAW'), text.indexOf('function hash'));
// Same id as the app: 'p_' + FNV-1a of "name|brand" (src/data/catalog.ts)
const hash = (s) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
};
const items = [];
const seen = new Set();
let category = '';
for (const line of raw.split('\n')) {
  const cat = /^\s*(\w+):\s*\[/.exec(line);
  if (cat) category = cat[1];
  for (const m of line.matchAll(/'([^']+)'/g)) {
    const [name, brand = '', , unit = ''] = m[1].split('|');
    const id = 'p_' + hash(`${name}|${brand}`);
    if (seen.has(id)) continue;
    seen.add(id);
    items.push([id, name, brand, category, unit]);
  }
}
fs.writeFileSync(out, JSON.stringify(items));
console.log(`generic items: ${items.length}`);
