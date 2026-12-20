// Every locality and street in Israel, for the app's address autocomplete.
//
//   node places.mjs <out-dir>
//
// Source: the official lists on data.gov.il (localities: 5c78e9fa…, streets: 9ad3862c…), refreshed weekly
// into geo/streets.json. City coordinates come from geo/cache.json (geocode.mjs --cities).
// Output, small enough for phones:
//   <out>/v1/places/cities.json  { v, c: [[code, name, lat, lon], …] }   (~40KB gz)
//   <out>/v1/places/s/<code>.json  ["street", …]                         (one small file per locality)
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const outRoot = process.argv[2];
const GEO = path.join(here, 'geo');
const streetsFile = path.join(GEO, 'streets.json');
const read = (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : d);
const cities = read(path.join(GEO, 'cities.json'), {});
const cache = read(path.join(GEO, 'cache.json'), {});

async function allRecords(resource) {
  const rows = [];
  for (let offset = 0; ; offset += 5000) {
    const r = await fetch(`https://data.gov.il/api/3/action/datastore_search?resource_id=${resource}&limit=5000&offset=${offset}`);
    if (!r.ok) throw new Error('data.gov.il ' + r.status);
    const j = await r.json();
    rows.push(...j.result.records);
    if (rows.length >= j.result.total || !j.result.records.length) break;
  }
  return rows;
}

// Streets: refreshed when older than a week (the list changes slowly; one run a week is plenty).
let streets = read(streetsFile, null);
if (!streets || Date.now() - (streets.t || 0) > 7 * 86400000) {
  try {
    const rows = await allRecords('9ad3862c-8391-4b2f-84a4-2d4c68625f4b');
    const by = {};
    for (const r of rows) {
      const code = String(parseInt(r['סמל_ישוב'], 10));
      const name = String(r['שם_רחוב'] || '').trim().replace(/\s+/g, ' ');
      const city = String(r['שם_ישוב'] || '').trim().replace(/\s+/g, ' ');
      // code 9000+ rows repeat the locality's own name (no streets) – not a street
      if (!name || name === city || +r['סמל_רחוב'] >= 9000) continue;
      (by[code] ||= new Set()).add(name);
    }
    streets = { t: Date.now(), s: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, [...v].sort((a, b) => a.localeCompare(b, 'he'))])) };
    fs.writeFileSync(streetsFile, JSON.stringify(streets));
    console.log(`streets: ${rows.length} rows → ${Object.keys(streets.s).length} localities`);
  } catch (e) {
    console.warn('streets not refreshed:', e.message);
    streets ||= { t: 0, s: {} };
  }
}

const out = path.join(outRoot, 'v1', 'places');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 's'), { recursive: true });
const tidy = (n) => n.replace(/\s*\(שבט\)\s*/, ' (שבט)').replace(/\s+/g, ' ').trim();
const rows = Object.entries(cities)
  .map(([code, c]) => {
    const g = cache['cc:' + code];
    return [+code, tidy(c.n), g?.lat || 0, g?.lon || 0];
  })
  .filter((r) => r[1])
  .sort((a, b) => (streets.s[b[0]]?.length || 0) - (streets.s[a[0]]?.length || 0)); // big cities first in suggestions
fs.writeFileSync(path.join(out, 'cities.json'), JSON.stringify({ v: 1, t: new Date().toISOString(), c: rows }));
let files = 0;
for (const [code, list] of Object.entries(streets.s)) {
  fs.writeFileSync(path.join(out, 's', `${code}.json`), JSON.stringify(list));
  files++;
}
console.log(`places: ${rows.length} localities (${rows.filter((r) => r[2]).length} with coordinates), ${files} street lists`);
