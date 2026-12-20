// The catalog: one row per barcode sold in any chain, named, priced and sorted into departments.
//
// Two files, so phones start fast:
//   catalog.json       – products in 3+ chains, and every product the app already had (lists point at them)
//   catalog-more.json  – everything else (a chain's own items, pharmacy, general goods); the app loads it
//                        only when it's needed (a search that found little, a store's full list, a receipt…)
import { codeKey } from './decode.mjs';
import { classify, SUB_NAMES } from './categories.mjs';

export const CATALOG_COLS = ['barcode', 'name', 'brand', 'category', 'sub', 'unit', 'price', 'min', 'max', 'stores', 'chains', 'img'];

const num = (s) => {
  const n = parseFloat(String(s || '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};
const tallyBest = (list, ok = () => true) => {
  const t = new Map();
  for (const x of list) if (x && ok(x)) t.set(x, (t.get(x) || 0) + 1);
  let best = '';
  let bn = 0;
  for (const [x, c] of t) if (c > bn || (c === bn && x.length > best.length)) [best, bn] = [x, c];
  return best;
};
const BAD_BRAND = /^(לא ידוע|לא מוגדר|כללי|unknown|none|null|-+|\.+|\d+|ללא|שונות|יבואן|ספק כללי|ספק|יצרן|כל היצרנים)$/i;
const cleanManu = (m) =>
  String(m || '')
    .replace(/\s*בע"?מ\.?|\s*בעמ(?=\s|$)|\s*\(\d+\)|\s*לא לשימוש/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s,.\-–_'"]+|[\s,.\-–_'"]+$/g, '')
    .replace(/^(?!.*\p{L}).*$/u, ''); // no letters, no brand
// Lines in the price files that aren't products: coupons, deposits, delivery fees, gift cards.
const NOT_A_PRODUCT = /^(קופון|שובר|פיקדון|פקדון|דמי |משלוח|הנחה |זיכוי|כרטיס מתנה|גיפט קארד|תו קנייה|שקית קני|שקית ניילון|שקית לקופה|עמלת|תשלום)/;
const UNIT = [
  [/^(גרם|גרמים|גר'?|ג'?|gr?)$/i, 'גרם'],
  [/^(ליטר|ליטרים|ל'?|lt?)$/i, 'ליטר'],
  [/^(מ"?ל|מיליליטר|מיליליטרים|מל|ml)$/i, 'מ"ל'],
  [/^(ק"?ג|קילו|קילוגרם|קילוגרמים|קג|kg)$/i, 'ק"ג'],
  [/^(יחידה|יחידות|יח'?|unit)$/i, 'יח׳'],
  [/^(מטר|מטרים|מ'?)$/i, 'מטר'],
];
const unitOf = (e) => {
  if (e.w) return 'ק"ג';
  const q = num(e.q);
  const raw = String(e.u || '').trim();
  const u = UNIT.find(([re]) => re.test(raw))?.[1];
  if (!(q > 0) || !u || (u === 'יח׳' && q <= 1)) return '';
  return `${+q.toFixed(2)} ${u}`;
};
const lowMedian = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[(s.length - 1) >> 1] : 0;
};
const sh = (agorot) => +(agorot / 100).toFixed(2);

/** Rows of a catalog file (old v1 layout or v2) → Map(codeKey → hint) */
function hintsOf(file, into, core) {
  if (!file?.cols || !file.rows) return;
  const oc = Object.fromEntries(file.cols.map((k, i) => [k, i]));
  for (const r of file.rows) {
    const bc = String(r[oc.barcode]);
    const k = codeKey(bc);
    if (!k || into.has(k)) continue;
    into.set(k, { bc, name: r[oc.name], brand: r[oc.brand], cat: r[oc.category], sub: oc.sub !== undefined ? r[oc.sub] : '', img: oc.img !== undefined ? r[oc.img] : '', unit: r[oc.unit], price: num(r[oc.price]) });
    if (core) core.add(k);
  }
}

/**
 * acc: Map(key → { n: [names], m: [manufacturers], q, u, raw, p: [chain base prices, agorot], st, w, ch })
 * known: catalog files whose names / photos / departments stay ([file, isCore]) – the old catalog, the previous run
 */
export function buildCatalog(acc, known) {
  const hints = new Map();
  const wasCore = new Set();
  for (const [file, isCore] of known) hintsOf(file, hints, isCore ? wasCore : null);

  const out = [];
  const seen = new Set();
  const byCat = {};
  for (const [k, e] of acc) {
    const h = hints.get(k);
    const name = h?.name || tallyBest(e.n, (n) => /\p{L}/u.test(n)).slice(0, 70);
    if (!name || (!h && NOT_A_PRODUCT.test(name))) continue;
    const brand = h?.brand || tallyBest(e.m.map(cleanManu), (m) => m.length <= 30 && !BAD_BRAND.test(m));
    const got = classify(name, brand, h?.cat && h.cat !== 'other' ? h.cat : '') || ['other', ''];
    byCat[got[0]] = (byCat[got[0]] || 0) + 1;
    const p = e.p.filter((x) => x > 0);
    out.push([h?.bc || e.raw || k, name, brand, got[0], got[1], h?.unit || unitOf(e), sh(lowMedian(p)), sh(p.length ? Math.min(...p) : 0), sh(p.length ? Math.max(...p) : 0), e.st, e.ch, h?.img || '']);
    seen.add(k);
  }
  // Products the app already knows but no chain lists today stay (families' lists point at them), unstocked.
  let kept = 0;
  for (const [k, h] of hints) {
    if (seen.has(k) || !h.name) continue;
    const got = classify(h.name, h.brand || '', h.cat && h.cat !== 'other' ? h.cat : '') || ['other', ''];
    out.push([h.bc, h.name, h.brand || '', got[0], h.sub || got[1], h.unit || '', h.price || 0, 0, 0, 0, 0, h.img || '']);
    kept++;
  }
  out.sort((a, b) => b[9] - a[9] || b[10] - a[10]); // widely stocked first (search ranks by this too)
  const core = [];
  const more = [];
  for (const r of out) (r[10] >= 3 || wasCore.has(codeKey(String(r[0]))) ? core : more).push(r);
  return { core, more, kept, byCat, subs: SUB_NAMES };
}
