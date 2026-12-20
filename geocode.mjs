// Coordinates for stores, with a permanent cache (geo/cache.json) so each store is looked up once.
//
//   node geocode.mjs <out-dir> [--max 1500]
//
// Reads <out-dir>/stores-to-locate.json (written by build.mjs). Uses OpenStreetMap's Nominatim:
// at most one request per second, as its usage policy asks. City names come from the official
// list of localities (data.gov.il), because the chains write the city as its official code.
import fs from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const args = process.argv.slice(2);
const outRoot = args[0];
const maxArg = args.indexOf('--max') >= 0 ? Number(args[args.indexOf('--max') + 1]) : NaN;
const max = Number.isFinite(maxArg) && maxArg >= 0 ? maxArg : 1500; // --max 0: only apply the cache to stores.json
const GEO = path.join(here, 'geo');
const cacheFile = path.join(GEO, 'cache.json');
const citiesFile = path.join(GEO, 'cities.json');
fs.mkdirSync(GEO, { recursive: true });
const cache = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
const UA = 'sal-habayit-prices/1.0 (family grocery list; price-law data)';
// One entry per line, sorted – small, readable diffs when the daily job commits it.
const save = () =>
  fs.writeFileSync(
    cacheFile,
    '{\n' +
      Object.keys(cache)
        .sort()
        .map((k) => `${JSON.stringify(k)}:${JSON.stringify(cache[k])}`)
        .join(',\n') +
      '\n}\n'
  );

// ── official localities: code → name ──
let cities = fs.existsSync(citiesFile) ? JSON.parse(fs.readFileSync(citiesFile, 'utf8')) : {};
if (Object.keys(cities).length < 1000) {
  const r = await fetch('https://data.gov.il/api/3/action/datastore_search?resource_id=5c78e9fa-c2e2-4771-93ff-7f400a12f7ba&limit=5000');
  const j = await r.json();
  cities = {};
  for (const x of j.result.records) cities[String(parseInt(x['סמל_ישוב'], 10))] = { n: String(x['שם_ישוב']).trim().replace(/\s+/g, ' ') };
  fs.writeFileSync(citiesFile, JSON.stringify(cities));
  console.log('localities:', Object.keys(cities).length);
}

let last = 0;
async function nominatim(params) {
  const wait = last + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  last = Date.now();
  const u = 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams({ format: 'jsonv2', countrycodes: 'il', limit: '1', 'accept-language': 'he', ...params });
  for (let tries = 0; tries < 3; tries++) {
    try {
      const r = await fetch(u, { headers: { 'User-Agent': UA, Referer: 'https://github.com/' } });
      if (r.status === 429 || r.status >= 500) {
        await new Promise((res) => setTimeout(res, 5000 * (tries + 1)));
        continue;
      }
      const j = await r.json();
      return j[0] ? { lat: +(+j[0].lat).toFixed(5), lon: +(+j[0].lon).toFixed(5) } : null;
    } catch {
      await new Promise((res) => setTimeout(res, 3000));
    }
  }
  return null;
}
const dist = (a, b) => {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos((a.lat * Math.PI) / 180) * Math.cos((b.lat * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
};
// The chains abbreviate and misspell. JS \b doesn't see Hebrew letters as word characters, so boundaries are spelled out.
const B = '(^|[\\s,.-])';
const cleanAddr = (a, cityName = '') => {
  let s = String(a || '')
    .replace(/&#x0?d;|&#13;|\r|\n/gi, ' ')
    .replace(/&quot;|["'`׳״]/g, '')
    .trim();
  if (!s || /^(unknown|null|none|-)$/i.test(s)) return '';
  s = s
    .replace(new RegExp(B + '(רח\\.?|רחוב)\\s*', 'g'), '$1')
    .replace(new RegExp(B + '(שד\\.?|שדרות)\\s*', 'g'), '$1שדרות ')
    .replace(new RegExp(B + 'פינת.*$'), '')
    .replace(/מרכז מסחרי|מ\.מסחרי|מרכז מסחר|קניון|אזור תעשייה|א\.ת\.?|א\.תעשיה/g, ' ')
    .replace(/([א-ת])(\d)/g, '$1 $2'); // "שניאור1" → "שניאור 1"
  // The city inside the address ("דב פרמר 14,חיפה") confuses a structured search.
  for (const part of String(cityName).split(/\s*-\s*|\s+/).filter((x) => x.length > 2)) s = s.replace(new RegExp(B + part + '(?=$|[\\s,])', 'g'), '$1');
  s = s.replace(/[,]+/g, ' ').replace(/\s+/g, ' ').trim();
  // "שלום 75 שכונה ג" → "שלום 75": the street and its number are what OpenStreetMap knows.
  const m = /^(.*?[א-תa-z].*?)\s(\d{1,4})(?:\s|$)/i.exec(s);
  return m ? `${m[1]} ${m[2]}` : s;
};
// "תל אביב - יפו" (CBS) → "תל אביב-יפו" (OpenStreetMap)
const osmCity = (n) => String(n || '').replace(/\s*-\s*/g, '-').trim();
const RETRY = 2; // bump to look again at stores that so far got only their city's center
const RETRY_NONE = 3; // … and at stores with no place at all

// Some chains leave the city out; it's usually in the store's name ("אשדוד", "יוחננוף נהריה") or the address.
const ALIASES = {
  // neighbourhoods and short names the official list doesn't have
  'קרית חיים': 'חיפה', 'קריית חיים': 'חיפה', 'קרית אליעזר': 'חיפה', 'קריית אליעזר': 'חיפה', 'חוצות המפרץ': 'חיפה', 'גבעת רם': 'ירושלים', 'תלפיות': 'ירושלים',
  יוקנעם: 'יקנעם עילית', 'פרדס חנה': 'פרדס חנה-כרכור', כרכור: 'פרדס חנה-כרכור', עקרון: 'מזכרת בתיה', מודיעין: 'מודיעין-מכבים-רעות', פולג: 'נתניה',
  'ת"א': 'תל אביב - יפו', תא: 'תל אביב - יפו', 'תל אביב': 'תל אביב - יפו', 'ב"ש': 'באר שבע', 'פ"ת': 'פתח תקווה', 'ר"ג': 'רמת גן', 'ראשל"צ': 'ראשון לציון',
  'ק.': 'קרית', 'מודיעין כרמים': 'מודיעין-מכבים-רעות',
};
// localities whose name is also an everyday word in addresses
const NOT_CITY = new Set(['רחוב', 'מרכז', 'צומת']);
const norm = (x) =>
  String(x || '')
    .replace(/קריית/g, 'קרית') // the official list and the chains spell it both ways
   .replace(/([a-z])([א-ת])|([א-ת])([a-z])/gi, '$1$3 $2$4').replace(/["'`׳״]/g, '').replace(/\s*-\s*/g, ' ').replace(/\s+/g, ' ').trim();
let cityList = null;
function cityFromText(text) {
  if (!cityList) {
    cityList = [...new Set(Object.values(cities).map((c) => c.n))]
      .map((n) => ({ n, k: norm(n) }))
      .filter((c) => c.k.length > 2)
      .sort((a, b) => b.k.length - a.k.length); // longest first: "קריית ביאליק" before "ביאליק"
  }
  let s = ' ' + norm(text) + ' ';
  for (const [a, full] of Object.entries(ALIASES).sort((x, y) => y[0].length - x[0].length)) s = s.replace(new RegExp(`(\\s)${norm(a).replace(/[.]/g, '\\.')}(?=\\s)`, 'g'), `$1${norm(full)}`);
  // The last city mentioned wins ("אח"י אילת חיפה" is in Haifa); one right after "דרך" / "שדרות" is a street ("דרך ירושלים").
  let best = null;
  for (const c of cityList) {
    const at = s.lastIndexOf(` ${c.k} `);
    if (at < 0 || NOT_CITY.has(c.k) || /(דרך|שד|שדרות|רח|רחוב|כביש)\s*$/.test(s.slice(0, at))) continue;
    // "תל אביב 11" in Haifa is a street; "אזור התעשייה" is not the town of Azor
    if (/^\s*(\d|התעשי|תעשי)/.test(s.slice(at + c.k.length + 1))) continue;
    const end = at + c.k.length;
    if (!best || end > best.end || (end === best.end && c.k.length > best.len)) best = { n: c.n, end, len: c.k.length };
  }
  return best ? best.n : '';
}
const shortChainName = (n) => String(n || '').replace(/^מ\.\s*/, '').replace(/\s*(בע"?מ|ובניו|שיווק השקמה|שיווק)\s*/g, ' ').trim();

/** Raw results (several), for picking the one that is a town and not a street of the same name. */
async function nominatimAll(params) {
  const wait = last + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  last = Date.now();
  const u = 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams({ format: 'jsonv2', limit: '5', 'accept-language': 'he', ...params });
  for (let tries = 0; tries < 3; tries++) {
    try {
      const r = await fetch(u, { headers: { 'User-Agent': UA, Referer: 'https://github.com/' } });
      if (r.status === 429 || r.status >= 500) {
        await new Promise((res) => setTimeout(res, 5000 * (tries + 1)));
        continue;
      }
      return await r.json();
    } catch {
      await new Promise((res) => setTimeout(res, 3000));
    }
  }
  return [];
}
const SETTLEMENT = /^(city|town|village|hamlet|suburb|neighbourhood|quarter|isolated_dwelling|municipality|locality|farm|residential)$/;
const CITY_V = 2; // v2: towns only (a street named חשמונאים in Ramat Gan is not the town), Israel + West Bank

async function cityPoint(code, name) {
  const key = code ? 'cc:' + code : 'cn:' + name;
  if (cache[key] !== undefined && (cache[key] === null ? cache[key + ':v'] === CITY_V : cache[key].v === CITY_V || !args.includes('--recheck'))) return cache[key];
  const n = code ? cities[code]?.n || name : name;
  if (!n) return (cache[key] = null);
  const variants = [...new Set([n, n.replace(/\s*\(.*?\)\s*/g, ' ').trim(), n.replace(/-/g, ' ').replace(/\s+/g, ' ')])];
  let g = null;
  search: for (const v of variants)
    for (const p of [{ city: v }, { q: v }]) {
      const res = await nominatimAll({ ...p, countrycodes: 'il,ps', featureType: 'settlement' });
      const hit = res.find((x) => SETTLEMENT.test(x.addresstype || '') || SETTLEMENT.test(x.type || '') || x.category === 'place' || (x.category === 'boundary' && x.type === 'administrative'));
      if (hit) {
        g = { lat: +(+hit.lat).toFixed(5), lon: +(+hit.lon).toFixed(5) };
        break search;
      }
    }
  cache[key] = g ? { ...g, n, v: CITY_V } : null;
  if (!g) cache[key + ':v'] = CITY_V;
  return cache[key];
}

// --cities: a point for every locality in the country (for the app's "where are you" search), not only
// those with stores. Each is looked up once; up to --max per run.
if (args.includes('--cities')) {
  let n = 0;
  for (const [code, c] of Object.entries(cities)) {
    if (n >= max) break;
    const had = cache['cc:' + code];
    if (had !== undefined && (!args.includes('--recheck') || (had ? had.v === CITY_V : cache['cc:' + code + ':v'] === CITY_V))) continue;
    await cityPoint(code, c.n);
    if (++n % 50 === 0) {
      save();
      console.log(`cities: ${n}`);
    }
  }
  save();
  console.log(`cities: ${n} looked up, ${Object.keys(cities).filter((k) => cache['cc:' + k] === undefined).length} left`);
}

const todo = args.includes('--cities') ? [] : fs.existsSync(path.join(outRoot, 'stores-to-locate.json')) ? JSON.parse(fs.readFileSync(path.join(outRoot, 'stores-to-locate.json'), 'utf8')) : [];
let done = 0;
let exact = 0;
let moved = 0;
for (const s of todo) {
  const prev = cache[s.key];
  // Placed at its city's center, and that center was corrected since (a town, not a street of the same name): move it.
  const cp = s.cityCode ? cache['cc:' + s.cityCode] : null;
  if (prev?.p === 2 && cp?.v === CITY_V && (cp.lat !== prev.lat || cp.lon !== prev.lon)) {
    prev.lat = cp.lat;
    prev.lon = cp.lon;
    moved++;
  }
  if (done >= max) continue;
  if (prev && (prev.a || '') === (s.address || '') && (prev.p === 1 || (prev.r || 0) >= (prev.p === 0 ? RETRY_NONE : RETRY))) continue;
  const official = s.cityCode ? cities[s.cityCode]?.n || s.city : s.city;
  const found = official ? '' : cityFromText(s.name) || cityFromText(s.address);
  const cname = official || found;
  const city = official ? await cityPoint(s.cityCode, official) : found ? await cityPoint('', found) : null;
  let g = null;
  const street = cleanAddr(s.address, cname);
  // Too far from the city → a wrong match; the city's center is better than a wrong street.
  const near = (x) => (x && (!city || dist(x, city) <= 12) ? x : null);
  if (street && cname) {
    g = near(await nominatim({ street, city: osmCity(cname) }));
    if (!g) g = near(await nominatim({ q: `${street}, ${osmCity(cname)}` }));
    // without the house number: the right street is still far better than the city's center
    const noNum = street.replace(/\s\d+$/, '');
    if (!g && noNum !== street && noNum.length > 2) g = near(await nominatim({ street: noNum, city: osmCity(cname) }));
  }
  // No city anywhere: the store itself may be on the map ("יוחננוף בילו").
  if (!g && !cname && s.name) g = await nominatim({ q: `${shortChainName(s.chain)} ${s.name}` });
  if (g) exact++;
  const c = found ? { c: found } : {};
  cache[s.key] = g
    ? { ...g, p: 1, a: s.address, ...c }
    : city
      ? { lat: city.lat, lon: city.lon, p: 2, a: s.address, r: RETRY, ...c }
      : { p: 0, a: s.address, r: RETRY_NONE };
  done++;
  if (done % 25 === 0) {
    save();
    console.log(`located ${done}/${Math.min(todo.length, max)} (exact ${exact})`);
  }
}
save();
console.log(`geocode: ${done} looked up (${exact} by street), ${todo.length - done} left for the next run, ${moved} moved to a corrected city center`);

// Put the new coordinates straight into the published stores.json (row: [chain#, store, sub, name, city, address, lat, lon, t, precision]).
const storesFile = path.join(outRoot, 'v1', 'stores.json');
if (fs.existsSync(storesFile)) {
  const st = JSON.parse(fs.readFileSync(storesFile, 'utf8'));
  let fixed = 0;
  for (const r of st.s) {
    const g = cache[`${st.c[r[0]]}_${r[1]}`];
    if (!r[4] && g?.c) r[4] = g.c;
    if (r[9] === 1) continue;
    if (g?.lat && (g.p === 1 || !r[6] || r[9] === 2)) {
      r[6] = g.lat;
      r[7] = g.lon;
      r[9] = g.p === 1 ? 1 : 2;
      fixed++;
    }
  }
  fs.writeFileSync(storesFile, JSON.stringify(st));
  const man = path.join(outRoot, 'v1', 'manifest.json');
  if (fs.existsSync(man)) {
    const m = JSON.parse(fs.readFileSync(man, 'utf8'));
    m.located = st.s.filter((r) => r[6]).length;
    fs.writeFileSync(man, JSON.stringify(m));
  }
  console.log(`stores.json: ${fixed} stores got coordinates`);
}
