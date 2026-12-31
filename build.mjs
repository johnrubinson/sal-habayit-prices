// Turns the chains' raw price-law files into small files the app downloads.
//
//   node build.mjs <dumps-dir> <out-dir> [--prev <previous-out-dir>] [--geo <geo-cache.json>]
//
// Output (out-dir/v1):
//   manifest.json            – when each chain was updated, counts, sizes
//   stores.json              – every store: chain, sub-chain, name, city, address, coordinates
//   c/<chain>.json           – the chain's prices: one base price per item, per sub-chain differences and
//                              typical range, price changes of the last 30 days, promotions (numbers only)
//   c/<chain>.d.json         – promotion descriptions (only the promotions screen needs them)
//   s/<chain>_<store>.json   – the store's own differences from its sub-chain: other prices, items it
//                              has / lacks beyond the typical range, which promotions run there
//
// Why: stores of a chain (and even more of a sub-chain – Shufersal Deal / Sheli / Express) share the same
// price and range for most items. Publishing only the differences turns gigabytes of XML into a few MB,
// and the app downloads just the chains and stores near the user.
import fs from 'node:fs';
import path from 'node:path';
import { allOf, codeKey, fields, openDoc } from './lib/decode.mjs';
import { buildCatalog, CATALOG_COLS } from './lib/catalog.mjs';

const args = process.argv.slice(2);
const opt = (n) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const positional = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--'));
const [dumpsDir, outRoot] = positional;
if (!dumpsDir || !outRoot) {
  console.error('usage: node build.mjs <dumps-dir> <out-dir> [--prev <dir>] [--geo <file>]');
  process.exit(1);
}
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const prevRoot = opt('--prev');
const geoFile = opt('--geo') || path.join(here, 'geo', 'cache.json');
const OUT = path.join(outRoot, 'v1');
const NOW = Date.now();
const DAY = 86400000;
const KEEP_DAYS = 4; // downloaded files older than this are ignored
const CARRY_DAYS = 14; // a chain that can't be downloaded keeps its last prices this long (the app shows their age)
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);

/* ───────── helpers ───────── */

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}
const kindOf = (name) => {
  const n = name.toLowerCase();
  if (n.includes('pricefull')) return 'price';
  if (n.includes('promofull')) return 'promo';
  if (/^stores?(\d|[-_]|full)/.test(n)) return 'stores';
  return null;
};
/** "…-20261216-030111" / "…-202612160530" → "20261216030111" (the 13-digit chain number is skipped). */
const stampOf = (name) => {
  const m = [...name.replace(/\d{13}/, '').matchAll(/(20\d{2}[01]\d[0-3]\d)[-_]?(\d{4,6})?/g)].pop();
  return m ? (m[1] + (m[2] || '')).padEnd(14, '0').slice(0, 14) : '';
};
const stampTime = (s) => (s ? Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10) || '00'}:${s.slice(10, 12) || '00'}:00+02:00`) || 0 : 0);
const isoTime = (s) => (s && s.length >= 12 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}` : '');
/** "PriceFull7290027600007-001-002-2026…" → "7290027600007-001-002" (chain + sub + store as in the name) */
const groupOf = (name) => name.replace(/\.[a-z0-9]+$/i, '').replace(/[-_]\d{8,}.*$/, '').replace(/^[a-z]+/i, '').toLowerCase();
const num = (s) => {
  const n = parseFloat(String(s || '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};
const headTag = (head, ...tags) => {
  for (const t of tags) {
    const m = new RegExp(`<${t}(?:\\s[^>]*)?>([^<]*)</${t}>`, 'i').exec(head);
    if (m && m[1].trim()) return m[1].trim();
  }
  return '';
};
const open = (f) => {
  try {
    return openDoc(fs.readFileSync(f));
  } catch (e) {
    console.warn('cannot open', path.basename(f), e.message);
    return null;
  }
};
/**
 * A fresh copy of a string. Strings cut out of a decoded file (names, codes, descriptions) are slices that keep
 * the whole file – often 50-100 MB of XML – in memory for as long as they live.
 */
const own = (s) => (s ? Buffer.from(String(s), 'utf8').toString('utf8') : '');
const intStr = (s) => {
  const n = parseInt(String(s || '').replace(/\D/g, ''), 10);
  return Number.isFinite(n) ? String(n) : '';
};
/** Item code → key. Full barcodes are compared across chains; short internal codes stay in their chain ("L"). */
const keyOf = (raw) => {
  const digits = String(raw || '').replace(/\D/g, '').replace(/^0+/, '');
  if (!digits) return '';
  return digits.length >= 7 ? codeKey(digits) : 'L' + digits;
};

/* ───────── 1. files: newest of each (type, store), by name ───────── */

const files = fs.existsSync(dumpsDir) ? walk(dumpsDir) : [];
const pick = { price: new Map(), promo: new Map(), stores: new Map() };
for (const f of files) {
  const name = path.basename(f);
  const k = kindOf(name);
  if (!k) continue;
  const st = stampOf(name);
  if (st && stampTime(st) < NOW - KEEP_DAYS * DAY) continue; // an old file some portals still list
  const g = groupOf(name) || name;
  const cur = pick[k].get(g);
  if (!cur || st > cur.st) pick[k].set(g, { f, st });
}
log(`files: ${files.length} → newest ${pick.price.size} price, ${pick.promo.size} promo, ${pick.stores.size} stores`);

/* ───────── 2. stores ───────── */

const chains = new Map(); // chainId → { name, stores: Map(id → info), subs: Map(id → name) }
const chainOf = (id) => {
  if (!chains.has(id)) chains.set(id, { id, name: '', stores: new Map(), subs: new Map() });
  return chains.get(id);
};
for (const { f } of [...pick.stores.values()].sort((a, b) => a.st.localeCompare(b.st))) {
  const doc = open(f);
  if (!doc) continue;
  const chainId = own(headTag(doc.head, 'ChainId', 'ChainID'));
  if (!chainId) continue;
  const c = chainOf(chainId);
  c.name = own(headTag(doc.head, 'ChainName')) || c.name;
  // Stores inside <SubChain> blocks get the sub-chain from there.
  let sawSub = false;
  for (const sb of doc.blocks(['SubChain'])) {
    sawSub = true;
    const sid = intStr(/<SubChainId>([^<]*)</i.exec(sb)?.[1]);
    const sname = own((/<SubChainName>([^<]*)</i.exec(sb)?.[1] || '').trim());
    if (sid) c.subs.set(sid, sname);
    for (const b of blocksOfString(sb, ['Store'])) addStore(c, fields(b), sid, sname);
  }
  if (!sawSub) for (const b of doc.blocks(['Store', 'Branch'])) addStore(c, fields(b), '', '');
}
function* blocksOfString(xml, tags) {
  const re = new RegExp(`<(${tags.join('|')})(?:\\s[^>]*)?>([\\s\\S]*?)</\\1>`, 'gi');
  let m;
  while ((m = re.exec(xml))) yield m[2];
}
// Some chains fill missing fields with a placeholder ("unknown", "0", "-", "לא ידוע").
function realText(v) {
  const t = String(v || '').trim();
  return /^(unknown|null|none|n\/?a|לא ידוע|אין|0|-+|\.+)$/i.test(t) ? '' : t;
}
function addStore(c, s, sid, sname) {
  const id = intStr(s.storeid || s.storeno || s.branchid);
  if (!id) return;
  const sub = intStr(s.subchainid) || sid;
  if (sub && (s.subchainname || sname)) c.subs.set(sub, s.subchainname || sname);
  c.stores.set(id, {
    id,
    name: own((s.storename || s.branchname || '').trim()),
    address: own(realText(s.address || s.storeaddress)),
    city: own(realText(s.city || s.cityname)),
    sub,
  });
}
log(`stores: ${[...chains.values()].reduce((n, c) => n + c.stores.size, 0)} in ${chains.size} chains`);

/* ───────── 3. prices ───────── */

// Memory: ~3,000 stores × ~10,000 items. Each store keeps two typed arrays (item id, price*2+weighted)
// instead of a Map of small arrays – a few hundred MB instead of many GB.
const keyIds = new Map(); // item key → id
const keyList = [];
const idOf = (k) => {
  let id = keyIds.get(k);
  if (id === undefined) {
    id = keyList.length;
    const fk = own(k);
    keyIds.set(fk, id);
    keyList.push(fk);
  }
  return id;
};
/** The one shared copy of an item key. */
const keyStr = (k) => keyList[idOf(k)];
/** [key, price, weighted] of every item of a store row */
function* itemsOf(s) {
  for (let j = 0; j < s.ids.length; j++) yield [keyList[s.ids[j]], s.pw[j] >> 1, s.pw[j] & 1];
}
const BUILD = NOW.toString(36);
const perChain = new Map(); // chainId → [{ store, sub, stamp, ids: Int32Array, pw: Int32Array }]
const namesPerChain = new Map(); // chainId → Map(key → [name, manufacturer]) – for matching generic items
let priceCount = 0;
for (const { f, st } of pick.price.values()) {
  const doc = open(f);
  if (!doc) continue;
  const chain = own(headTag(doc.head, 'ChainId', 'ChainID'));
  const store = intStr(headTag(doc.head, 'StoreId', 'StoreID', 'StoreNo'));
  const sub = intStr(headTag(doc.head, 'SubChainId', 'SubChainID'));
  if (!chain || !store) continue;
  const items = new Map(); // id → price*2+weighted (a Map only while reading: the file may list an item twice)
  if (!namesPerChain.has(chain)) namesPerChain.set(chain, new Map());
  const names = namesPerChain.get(chain);
  for (const b of doc.blocks(['Item', 'Product'])) {
    const r = fields(b);
    const rawKey = keyOf(r.itemcode || r.itemid);
    if (!rawKey) continue;
    const key = keyStr(rawKey);
    if (!names.has(key))
      names.set(key, [
        own(r.itemname || r.itemnm || r.manufactureritemdescription || ''),
        own(r.manufacturername || r.manufacturename || ''),
        own(r.quantity || ''),
        own(r.unitqty || ''),
        own(String(r.itemcode || r.itemid || '').replace(/\D/g, '')),
      ]);
    const price = Math.round(num(r.itemprice) * 100);
    if (!(price > 0 && price < 1000000)) continue;
    const w = r.bisweighted === '1' || r.biweighted === '1' || (r.bisweighted === undefined && /ק"?ג|קילו/.test(r.unitofmeasure || '')) ? 1 : 0;
    items.set(idOf(key), price * 2 + w);
  }
  if (!items.size) continue;
  if (!perChain.has(chain)) perChain.set(chain, []);
  const list = perChain.get(chain);
  const dup = list.findIndex((x) => x.store === store);
  if (dup >= 0 && list[dup].stamp >= st) continue;
  const row = { store, sub: sub || chainOf(chain).stores.get(store)?.sub || '', stamp: st, ids: Int32Array.from(items.keys()), pw: Int32Array.from(items.values()) };
  if (dup >= 0) list[dup] = row;
  else list.push(row);
  priceCount++;
}
log(`price files read: ${priceCount}`);

/* ───────── 4. promotions ───────── */

const dateOf = (d, h) => {
  const s = (d || '').trim().replace(' ', 'T');
  if (!s) return 0;
  const full = s.includes('T') ? s : `${s}T${(h || '').trim() || '00:00:00'}`;
  const t = Date.parse(full.slice(0, 19) + '+02:00');
  return Number.isFinite(t) ? t : 0;
};
const promosPerChain = new Map(); // chainId → { list: Map(key → promo), stores: Map(store → Set(key)) }
const promoKeys = new Map(); // one shared copy of each promotion key (every store's set points to it)
const promoKey = (k) => {
  let v = promoKeys.get(k);
  if (v === undefined) promoKeys.set((v = own(k)), v);
  return v;
};
for (const { f } of pick.promo.values()) {
  const doc = open(f);
  if (!doc) continue;
  const chain = own(headTag(doc.head, 'ChainId', 'ChainID'));
  const store = intStr(headTag(doc.head, 'StoreId', 'StoreID', 'StoreNo'));
  if (!chain || !store) continue;
  if (!promosPerChain.has(chain)) promosPerChain.set(chain, { list: new Map(), stores: new Map() });
  const pc = promosPerChain.get(chain);
  const mine = new Set();
  for (const b of doc.blocks(['Promotion', 'Sale'])) {
    const r = fields(b);
    const id = r.promotionid || '';
    if (!id) continue;
    const end = dateOf(r.promotionenddatetime || r.promotionenddate, r.promotionendhour);
    const start = dateOf(r.promotionstartdatetime || r.promotionstartdate, r.promotionstarthour);
    if (end && end < NOW) continue;
    if (start && start > NOW + 7 * DAY) continue;
    const desc = (r.promotiondescription || '').replace(/\s+/g, ' ').trim();
    if (!desc || /טסט|test/i.test(desc)) continue;
    const k = promoKey(id + '|' + desc);
    if (!pc.list.has(k)) {
      const codes = [...new Set(allOf(b, 'ItemCode').map(keyOf).filter(Boolean).map(keyStr))];
      if (!codes.length || codes.length > 5000) continue;
      const ids = allOf(b, 'ClubId').concat(allOf(b, 'ClubID')).map((x) => parseInt(x, 10)).filter((x) => !isNaN(x));
      let flags = 0;
      if (ids.length && !ids.includes(0)) flags |= ids.includes(2) && !ids.includes(1) ? 4 : 1; // 1 club, 4 credit card
      if (r.additionaliscoupon === '1') flags |= 2; // coupon
      // Some chains leave ClubId at 0 and only say it in the text ("מועדון 55 פלטינה", "בהצגת קופון").
      if (!(flags & 5) && /מועדון|לחברי|חברי/.test(desc)) flags |= 1;
      if (/קופון/.test(desc)) flags |= 2;
      const minQty = num(r.minqty) || 1;
      const total = num(r.discountedprice);
      const perUnit = num(r.discountedpricepermida);
      let rate = num(r.discountrate);
      if (rate > 100) rate /= 100;
      // DiscountedPrice is the price of the whole set ("5 ב-22" → 22). DiscountedPricePerMida is per 100g / per liter, not per item,
      // so it's only a fallback.
      // Weighed items: MinQty is a token amount (0.01 kg) and DiscountedPrice is already the price per kg.
      const unit = minQty < 1 ? perUnit || total : total > 0 ? total / minQty : perUnit;
      pc.list.set(k, { desc: own(desc), start, end, flags, minQty, unit: Math.round(unit * 100), rate: unit > 0 ? 0 : Math.round(rate), minPurchase: Math.round(num(r.minpurchaseamount)), codes });
    }
    if (pc.list.has(k)) mine.add(k);
  }
  pc.stores.set(store, mine);
}
log(`promotions: ${[...promosPerChain.values()].reduce((n, p) => n + p.list.size, 0)}`);

/* ───────── generic items ("עגבניות", "חלב 3%|תנובה") → the closest real product of each chain ───────── */

const generic = readJsonSafe(opt('--generic') || path.join(here, 'generic.json')) || [];
function readJsonSafe(p) {
  try {
    return p && fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
  } catch {
    return null;
  }
}
const FINALS = { ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' };
const normName = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[ךםןףץ]/g, (c) => FINALS[c])
    .replace(/["'`׳״]/g, '')
    .replace(/[^\p{L}\p{N}%.]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
/** Hebrew plural / feminine endings off: "עגבניות" → "עגבני", matches "עגבניה". */
const stem = (t) => (t.length > 4 && /(ות|ימ)$/.test(t) ? t.slice(0, -2) : t.length > 3 && /[הי]$/.test(t) ? t.slice(0, -1) : t);
const STOP = new Set(['של', 'עמ', 'ו', 'ב', 'ל', 'מ']);
const tokensOf = (s) => normName(s).split(' ').filter((t) => t && !STOP.has(t));

/** { genericId: [itemIndex, itemName] } for one chain. */
function matchGeneric(keys, names, carried, base, weighted, nStores) {
  if (!generic.length) return {};
  // Items by the first 2 letters of each word, for speed.
  const items = keys.map((k, i) => {
    const [n, m] = names.get(k) || ['', ''];
    return { i, n, toks: tokensOf(n), manu: normName(m) };
  });
  const byPrefix = new Map();
  for (const it of items)
    for (const t of new Set(it.toks.map((x) => x.slice(0, 2)))) {
      if (!byPrefix.has(t)) byPrefix.set(t, []);
      byPrefix.get(t).push(it);
    }
  const out = {};
  for (const [id, name, brand, , unit] of generic) {
    const want = tokensOf(name).map(stem);
    if (!want.length) continue;
    const brandTok = brand ? stem(tokensOf(brand)[0] || '') : '';
    const kg = /ק"?ג|קילו/.test(unit || '');
    let best = null;
    let bestScore = Infinity;
    for (const it of byPrefix.get(want[0].slice(0, 2)) || []) {
      // short words must match whole ("שום" is not "שומר"), longer ones by their start ("עגבני" → "עגבניה")
      if (!want.every((w) => it.toks.some((t) => (w.length <= 3 ? t === w || stem(t) === w : t.startsWith(w) || stem(t) === w)))) continue;
      if (brandTok && !it.manu.includes(brandTok) && !it.toks.some((t) => t.startsWith(brandTok))) continue;
      const extra = it.toks.length - want.length;
      if (extra > 6) continue;
      // fewest extra words, sold in most stores, by weight when the generic item is, then cheapest
      const first = it.toks[0] && (it.toks[0].startsWith(want[0]) || stem(it.toks[0]) === want[0]) ? 0 : 3; // starts with the same word
      const score = first + extra * 3 - (carried[it.i] / nStores) * 4 + (kg && !weighted[it.i] ? 4 : 0) + (!kg && weighted[it.i] ? 2 : 0) + base[it.i] / 1e6;
      if (score < bestScore) {
        bestScore = score;
        best = it;
      }
    }
    if (best) out[id] = [best.i, best.n.slice(0, 40)];
  }
  return out;
}

/* ───────── 5. per chain ───────── */

const prevPath = (...p) => (prevRoot ? path.join(prevRoot, 'v1', ...p) : null);
const readJson = (p) => {
  try {
    return p && fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
  } catch {
    return null;
  }
};
const delta = (arr) => arr.map((v, i) => (i ? v - arr[i - 1] : v));
const undelta = (arr = []) => {
  let acc = 0;
  return arr.map((v) => (acc += v));
};
const keysOf = (cf) => [...undelta(cf.k).map(String), ...(cf.l || []).map((x) => 'L' + x)];
const ymd = (t) => +new Date(t + 2 * 3600000).toISOString().slice(0, 10).replace(/-/g, '');
/** The most common value (ties → the lower). */
const modeOf = (tally) => {
  let best = 0;
  let bn = -1;
  for (const [p, n] of tally) if (n > bn || (n === bn && p < best)) [best, bn] = [p, n];
  return best;
};

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, 'c'), { recursive: true });
fs.mkdirSync(path.join(OUT, 's'), { recursive: true });
const write = (rel, obj) => {
  const s = JSON.stringify(obj);
  fs.writeFileSync(path.join(OUT, rel), s);
  return s.length;
};

const manifest = { v: 1, generated: new Date().toISOString(), chains: {} };
const storeRows = [];
let bytes = 0;

/* The catalog: every barcode sold anywhere, with what the chains call it and what it costs. */
const catAcc = new Map(); // key → { n: [names], m: [manufacturers], q, u, raw, p: [chain base prices], st, w, ch }
function foldIntoCatalog(chainId, numericKeys, names, base, weighted, count) {
  for (let i = 0; i < numericKeys.length; i++) {
    const k = numericKeys[i];
    const [n, m, q, u, raw] = names.get(k) || [];
    let e = catAcc.get(k);
    if (!e) catAcc.set(k, (e = { n: [], m: [], q: '', u: '', raw: '', p: [], st: 0, w: 0, ch: 0 }));
    if (n) e.n.push(String(n).replace(/\s+/g, ' ').trim());
    if (m) e.m.push(String(m).replace(/\s+/g, ' ').trim());
    if (!e.q && num(q) > 0) [e.q, e.u] = [q, u];
    if (raw && raw.replace(/^0+/, '').length > e.raw.length) e.raw = raw.replace(/^0+/, '');
    if (base[i]) e.p.push(base[i]);
    e.st += count.get(k) || 0;
    if (weighted[i]) e.w = 1;
    e.ch++;
  }
}

// Chains whose files leave the name out.
const KNOWN_CHAINS = { '7290700100008': 'חצי חינם', '7290058160839': 'נתיב החסד', '5144744100002': 'משנת יוסף', '7291056200008': 'קופיקס', '7290103152017': 'אושר עד' };
for (const [chainId, stores] of perChain) {
  const c = chainOf(chainId);
  if (!c.name || /^\d+$/.test(c.name)) c.name = KNOWN_CHAINS[chainId] || c.name;
  const count = new Map();
  for (const s of stores) for (const id of s.ids) count.set(keyList[id], (count.get(keyList[id]) || 0) + 1);
  const numeric = [...count.keys()].filter((k) => k[0] !== 'L').sort((a, b) => (a.length - b.length) || (a < b ? -1 : a > b ? 1 : 0));
  const local = [...count.keys()].filter((k) => k[0] === 'L').sort();
  const keys = [...numeric, ...local];
  const idx = new Map(keys.map((k, i) => [k, i]));
  const N = keys.length;

  // Sub-chains with their own pricing (stores without one form sub "").
  const subsOf = new Map();
  for (const s of stores) {
    const k = s.sub || '';
    if (!subsOf.has(k)) subsOf.set(k, []);
    subsOf.get(k).push(s);
  }
  // Base price per sub-chain, then the chain base = most common among all stores.
  const chainTally = Array.from({ length: N }, () => new Map());
  const weighted = new Uint8Array(N);
  const subData = new Map(); // sub → { base: Int32Array, has: Uint8Array (typical range) }
  for (const [sub, list] of subsOf) {
    const tally = Array.from({ length: N }, () => new Map());
    const carried = new Uint16Array(N);
    for (const s of list)
      for (const [k, p, w] of itemsOf(s)) {
        const i = idx.get(k);
        tally[i].set(p, (tally[i].get(p) || 0) + 1);
        chainTally[i].set(p, (chainTally[i].get(p) || 0) + 1);
        carried[i]++;
        if (w) weighted[i] = 1;
      }
    const base = new Int32Array(N);
    const has = new Uint8Array(N);
    for (let i = 0; i < N; i++) {
      base[i] = tally[i].size ? modeOf(tally[i]) : 0;
      has[i] = carried[i] * 2 >= list.length ? 1 : 0; // carried by at least half of the sub-chain's stores
    }
    subData.set(sub, { base, has, n: list.length });
  }
  const base = chainTally.map(modeOf);
  const singleSub = subsOf.size === 1;

  // Per sub-chain: price differences from the chain base + its typical range.
  const subsOut = {};
  for (const [sub, d] of subData) {
    const diff = [];
    let last = 0;
    for (let i = 0; i < N; i++)
      if (d.base[i] && d.base[i] !== base[i]) {
        diff.push(i - last, d.base[i]);
        last = i;
      }
    const range = [];
    for (let i = 0; i < N; i++) if (d.has[i]) range.push(i);
    subsOut[sub || '0'] = { d: singleSub ? [] : diff, a: delta(range), n: d.n };
  }

  // Price changes against the previous run (kept 30 days).
  const prev = readJson(prevPath('c', chainId + '.json'));
  const changes = [];
  const today = ymd(NOW);
  if (prev && prev.k) {
    const pk = keysOf(prev);
    const pBase = new Map(pk.map((k, i) => [k, prev.p[i]]));
    const oldCh = new Map((prev.ch || []).map(([i, was, d]) => [pk[i], [was, d]]));
    for (let i = 0; i < N; i++) {
      const was = pBase.get(keys[i]);
      if (was && was !== base[i]) changes.push([i, was, today]);
      else if (oldCh.has(keys[i])) {
        const [w0, d0] = oldCh.get(keys[i]);
        const dt = Date.parse(`${String(d0).slice(0, 4)}-${String(d0).slice(4, 6)}-${String(d0).slice(6, 8)}`) || 0;
        if (dt + 30 * DAY > NOW && w0 !== base[i]) changes.push([i, w0, d0]);
      }
    }
  }

  // Promotions: numbers here, descriptions in a separate small file.
  const pc = promosPerChain.get(chainId);
  const promoNums = [];
  const promoDesc = [];
  const promoIndex = new Map();
  if (pc)
    for (const [k, p] of pc.list) {
      const items = [...new Set(p.codes.map((code) => idx.get(code)).filter((i) => i !== undefined))].sort((a, b) => a - b);
      if (!items.length) continue;
      promoIndex.set(k, promoNums.length);
      promoNums.push([p.end ? Math.round(p.end / 60000) : 0, p.flags, p.minQty, p.unit, p.rate, delta(items), p.start && p.start > NOW ? Math.round(p.start / 60000) : 0, p.minPurchase]);
      promoDesc.push(p.desc);
    }

  // Names of the chain's own codes (fresh produce by weight, in-store items): they have no barcode, so no catalog
  // can name them – the app finds "כרוב אדום" among them by name.
  const localNames = local.map((k) => String((namesPerChain.get(chainId)?.get(k) || [''])[0]).replace(/\s+/g, ' ').trim().slice(0, 40));
  const carriedAll = keys.map((k) => count.get(k) || 0);
  const genericMap = matchGeneric(keys, namesPerChain.get(chainId) || new Map(), carriedAll, base, weighted, stores.length);
  foldIntoCatalog(chainId, numeric, namesPerChain.get(chainId) || new Map(), base, weighted, count);
  namesPerChain.delete(chainId);

  const newest = stores.reduce((m, s) => (s.stamp > m ? s.stamp : m), '');
  const chainFile = {
    g: genericMap,
    v: 2,
    b: BUILD, // the same in the chain file and its store files: they only make sense together
    id: chainId,
    name: c.name,
    t: isoTime(newest),
    k: delta(numeric.map(Number)),
    l: local.map((k) => k.slice(1)),
    ln: localNames,
    p: base,
    w: [...weighted.keys()].filter((i) => weighted[i]),
    sb: subsOut,
    ch: changes,
    pr: promoNums,
  };
  const cb = write(`c/${chainId}.json`, chainFile) + write(`c/${chainId}.d.json`, promoDesc);

  // Per store: only its own differences from its sub-chain.
  let sb = 0;
  for (const s of stores) {
    const d = subData.get(s.sub || '');
    const over = [];
    const add = [];
    const rem = [];
    const mine = new Uint8Array(N);
    for (const [k, p] of itemsOf(s)) {
      const i = idx.get(k);
      mine[i] = 1;
      if (p !== (d.base[i] || base[i])) over.push([i, p]);
    }
    for (let i = 0; i < N; i++) {
      if (mine[i] && !d.has[i]) add.push(i);
      else if (!mine[i] && d.has[i]) rem.push(i);
    }
    over.sort((a, b) => a[0] - b[0]);
    const myPromos = [...(pc?.stores.get(s.store) || [])].map((k) => promoIndex.get(k)).filter((i) => i !== undefined).sort((a, b) => a - b);
    sb += write(`s/${chainId}_${s.store}.json`, {
      v: 2,
      b: BUILD,
      t: isoTime(s.stamp),
      sb: s.sub || '0',
      n: s.ids.length,
      a: delta(add),
      r: delta(rem),
      o: over.flatMap(([i, p], j) => [j ? i - over[j - 1][0] : i, p]),
      pr: delta(myPromos),
    });
    const info = c.stores.get(s.store) || { id: s.store, name: '', address: '', city: '', sub: s.sub };
    storeRows.push({ chainId, info: { ...info, sub: s.sub || info.sub }, t: isoTime(s.stamp) });
  }
  bytes += cb + sb;
  manifest.chains[chainId] = { name: c.name, t: chainFile.t, stores: stores.length, items: N, promos: promoNums.length, kb: Math.round((cb + sb) / 1024) };
  log(`${c.name || chainId}: ${stores.length} stores, ${subsOf.size} sub-chains, ${N} items, ${promoNums.length} promos, ${Object.keys(genericMap).length} generic · chain ${Math.round(cb / 1024)}KB, stores ${Math.round(sb / 1024)}KB`);
  subData.clear();
}

/* ───────── 6. carry over chains missing from this run (a site that was down today) ───────── */

/** A carried-over chain still counts in the catalog (how many stores and chains sell a product, its price range). */
function foldCarried(chainId, storeIds) {
  const cf = readJson(prevPath('c', chainId + '.json'));
  if (!cf?.k) return;
  const un = (a = []) => {
    let acc = 0;
    return a.map((v) => (acc += v));
  };
  const keys = un(cf.k).map(String);
  const ranges = Object.fromEntries(Object.entries(cf.sb || {}).map(([id, s]) => [id, un(s.a)]));
  const count = new Map();
  for (const id of storeIds) {
    const s = readJson(prevPath('s', `${chainId}_${id}.json`));
    if (!s?.a) continue;
    const has = new Set(ranges[s.sb || '0'] || Object.values(ranges)[0] || []);
    for (const i of un(s.a)) has.add(i);
    for (const i of un(s.r)) has.delete(i);
    for (const i of has) if (i < keys.length) count.set(keys[i], (count.get(keys[i]) || 0) + 1);
  }
  const weighted = {};
  for (const i of cf.w || []) weighted[i] = 1;
  foldIntoCatalog(chainId, keys, new Map(), cf.p, weighted, count); // names come from the previous catalog
}

const prevManifest = readJson(prevPath('manifest.json'));
const prevStores = readJson(prevPath('stores.json'));
if (prevManifest && prevStores) {
  for (const [chainId, m] of Object.entries(prevManifest.chains)) {
    if (manifest.chains[chainId]) continue;
    if (!m.t || Date.parse(m.t + ':00+02:00') < NOW - CARRY_DAYS * DAY) continue;
    const cf = prevPath('c', chainId + '.json');
    if (!fs.existsSync(cf)) continue;
    fs.copyFileSync(cf, path.join(OUT, 'c', chainId + '.json'));
    const df = prevPath('c', chainId + '.d.json');
    if (fs.existsSync(df)) fs.copyFileSync(df, path.join(OUT, 'c', chainId + '.d.json'));
    let kept = 0;
    const keptIds = [];
    for (const row of prevStores.s.filter((r) => prevStores.c[r[0]] === chainId)) {
      const f = prevPath('s', `${chainId}_${row[1]}.json`);
      if (!fs.existsSync(f)) continue;
      fs.copyFileSync(f, path.join(OUT, 's', `${chainId}_${row[1]}.json`));
      storeRows.push({ chainId, info: { id: String(row[1]), sub: row[2] ? String(row[2]) : '', name: row[3], city: row[4], address: row[5], lat: row[6], lon: row[7], p: row[9] }, t: row[8] });
      kept++;
      keptIds.push(row[1]);
    }
    foldCarried(chainId, keptIds);
    manifest.chains[chainId] = { ...m, carried: true };
    if (!chainOf(chainId).name) chainOf(chainId).name = m.name;
    const sn = prevStores.sub || {};
    const ci = prevStores.c.indexOf(chainId);
    for (const [k, v] of Object.entries(sn)) if (k.startsWith(ci + '_')) chainOf(chainId).subs.set(k.split('_')[1], v);
    log(`carried over ${m.name || chainId} from ${m.t} (${kept} stores)`);
  }
}

/* ───────── 7. stores.json ───────── */

const geo = readJson(geoFile) || {};
const cityNames = readJson(path.join(path.dirname(geoFile), 'cities.json')) || {};
const cityName = (c) => (/^\d+$/.test(c) ? cityNames[String(parseInt(c, 10))]?.n || '' : c);
const cityPoint = (c) => (/^\d+$/.test(c) ? geo['cc:' + String(parseInt(c, 10))] : geo['cn:' + c]) || null;
const chainIds = [...new Set(storeRows.map((r) => r.chainId))];
const chainIdx = new Map(chainIds.map((c, i) => [c, i]));
const subNames = {};
let located = 0;
const rows = storeRows.map(({ chainId, info, t }) => {
  const c = chainOf(chainId);
  const own = geo[`${chainId}_${info.id}`];
  const city = cityName(info.city || '') || own?.c || ''; // some chains leave the city out; geocode.mjs finds it in the store's name
  const g = (own?.lat ? own : null) || (info.lat ? { lat: info.lat, lon: info.lon } : null) || cityPoint(info.city || '');
  if (g?.lat) located++;
  if (info.sub && c.subs.get(info.sub)) subNames[`${chainIdx.get(chainId)}_${info.sub}`] = c.subs.get(info.sub);
  // [chain#, store, sub, name, city, address, lat, lon, updated, precision: 1 street / 2 city only]
  return [chainIdx.get(chainId), +info.id || info.id, info.sub ? +info.sub : 0, info.name || '', city, info.address || '', g?.lat ? +(+g.lat).toFixed(5) : 0, g?.lon ? +(+g.lon).toFixed(5) : 0, t, own?.p === 1 || info.p === 1 ? 1 : g?.lat ? 2 : 0];
});
bytes += write('stores.json', { v: 2, t: manifest.generated, c: chainIds, cn: chainIds.map((id) => chainOf(id).name || manifest.chains[id]?.name || ''), sub: subNames, s: rows });
/* ───────── 8. catalog.json + catalog-more.json: one row per barcode, from every chain ───────── */

{
  // Names, photos and departments people already know stay: the old catalog (--catalog), the previous run.
  const known = [
    [readJson(opt('--catalog')), true],
    [readJson(prevPath('catalog.json')), true],
    [readJson(prevPath('catalog-more.json')), false],
  ];
  if (args.includes('--keep-acc')) fs.writeFileSync(path.join(outRoot, 'catalog-acc.json'), JSON.stringify([...catAcc]));
  const { core, more, kept, byCat, subs } = buildCatalog(catAcc, known);
  const meta = { v: 2, built: manifest.generated, stores: rows.length, chains: chainIds.length };
  const cb = write('catalog.json', { ...meta, more: more.length, subs, cols: CATALOG_COLS, rows: core });
  const mb = write('catalog-more.json', { ...meta, cols: CATALOG_COLS, rows: more });
  bytes += cb + mb;
  manifest.catalog = { items: core.length + more.length, core: core.length, kb: Math.round(cb / 1024), moreKb: Math.round(mb / 1024) };
  log(`catalog: ${core.length} main (${Math.round(cb / 1024)}KB) + ${more.length} more (${Math.round(mb / 1024)}KB), ${kept} kept from before · ${JSON.stringify(byCat)}`);
}
manifest.stores = rows.length;
manifest.located = located;
manifest.mb = +(bytes / 1048576).toFixed(1);
write('manifest.json', manifest);

fs.writeFileSync(
  path.join(outRoot, 'stores-to-locate.json'),
  JSON.stringify(
    storeRows
      // new stores, moved stores, and ones not yet found by street (geocode.mjs decides whether another try is due)
      .filter(({ chainId, info }) => {
        const g = geo[`${chainId}_${info.id}`];
        return !g || g.p !== 1 || (g.a || '') !== (info.address || '');
      })
      .map(({ chainId, info }) => ({ key: `${chainId}_${info.id}`, chain: chainOf(chainId).name, name: info.name, address: info.address, city: cityName(info.city || ''), cityCode: /^\d+$/.test(info.city || '') ? String(parseInt(info.city, 10)) : '' }))
  )
);
log(`done: ${rows.length} stores (${located} located), ${Object.keys(manifest.chains).length} chains, ${manifest.mb} MB`);
