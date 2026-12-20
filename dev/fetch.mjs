// Dev / fallback downloader for two portals (the daily job uses il-supermarket-scraper for all chains).
//   node dev/fetch.mjs <dumps-dir> [shufersal] [pp:RamiLevi pp:yohananof …] [--stores 20]
// Downloads the newest Stores, PriceFull and PromoFull file of every store.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const out = args[0];
const maxStores = +(args[args.indexOf('--stores') + 1] || 0) || Infinity;
const sources = args.slice(1).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--stores');
fs.mkdirSync(out, { recursive: true });

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const it = items[i++];
        try {
          await fn(it);
        } catch (e) {
          console.warn('failed', it.name || it, e.message);
        }
      }
    })
  );
}
const stampOf = (name) => { const m = [...name.replace(/\d{13}/, "").matchAll(/(20\d{2}[01]\d[0-3]\d)[-_]?(\d{4,6})?/g)].pop(); return m ? (m[1] + (m[2] || "")).padEnd(14, "0").slice(0, 14) : ""; };
const recent = (name) => {
  const s = stampOf(name);
  const t = Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T00:00:00Z`);
  return t > Date.now() - 3 * 86400000;
};
/** "PriceFull7290803800003-000-001-20261216-004100.gz" → "pricefull7290803800003-000-001" (type + chain + store) */
const groupOf = (name) => name.replace(/\.[a-z]+$/i, '').replace(/[-_]\d{8,}.*$/, '').toLowerCase();
/** newest recent file per (type, chain, store) */
function newest(names, re) {
  const best = new Map();
  for (const n of names) {
    if (!re.test(n) || !recent(n)) continue;
    const k = groupOf(n);
    if (!best.has(k) || stampOf(n) > stampOf(best.get(k))) best.set(k, n);
  }
  return [...best.values()];
}
/** the store part of a group: "pricefull7290803800003-000-001" → "7290803800003-000-001" */
const storeOf = (n) => groupOf(n).replace(/^[a-z]+/, '');

async function shufersal() {
  const dir = path.join(out, 'shufersal');
  fs.mkdirSync(dir, { recursive: true });
  const links = [];
  for (const cat of [5, 2, 4]) {
    for (let page = 1; page < 200; page++) {
      const h = await (await fetch(`https://prices.shufersal.co.il/FileObject/UpdateCategory?catID=${cat}&storeId=0&page=${page}`)).text();
      const found = [...h.matchAll(/href="(https:\/\/pricesprodpublic[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
      if (!found.length) break;
      links.push(...found);
      if (!/>&gt;<\/a>|>&gt;&gt;<\/a>/.test(h)) break;
    }
  }
  const byName = new Map(links.map((l) => [/\/([^/?]+)\?/.exec(l)[1], l]));
  let names = newest([...byName.keys()], /^(PriceFull|PromoFull|Stores)\d{13}/i);
  const storeIds = new Set([...new Set(names.filter((n) => /^PriceFull/i.test(n)).map(storeOf))].slice(0, maxStores));
  names = names.filter((n) => /^Stores/i.test(n) || storeIds.has(storeOf(n)));
  console.log(`shufersal: ${names.length} files`);
  await pool(names, 8, async (n) => {
    const r = await fetch(byName.get(n));
    fs.writeFileSync(path.join(dir, n), Buffer.from(await r.arrayBuffer()));
  });
}

async function publishedPrices(user) {
  const base = 'https://url.publishedprices.co.il';
  let cookie = '';
  const keep = (r) => {
    for (const c of r.headers.getSetCookie?.() || []) {
      const kv = c.split(';')[0];
      cookie = cookie.split('; ').filter((x) => x && !x.startsWith(kv.split('=')[0] + '=')).concat(kv).join('; ');
    }
  };
  const get = async (u, o = {}) => {
    const r = await fetch(base + u, { ...o, redirect: 'manual', headers: { cookie, ...(o.headers || {}) } });
    keep(r);
    return r;
  };
  const csrfOf = (h) => /name="csrftoken"[^>]*content="([^"]+)"/.exec(h)?.[1] || '';
  let csrf = csrfOf(await (await get('/login')).text());
  const lr = await get('/login/user', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ username: user, password: '', csrftoken: csrf }) });
  if (!/\/file/.test(lr.headers.get('location') || '')) throw new Error('login refused for ' + user);
  csrf = csrfOf(await (await get('/file')).text()) || csrf;
  const j = await (await get('/file/json/dir', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ sEcho: '1', iDisplayStart: '0', iDisplayLength: '100000', sSearch: '', cd: '/', csrftoken: csrf }) })).json();
  const all = (j.aaData || []).map((x) => x.fname);
  let names = newest(all, /^(pricefull|promofull|stores)\d{13}/i);
  const storeIds = new Set([...new Set(names.filter((n) => /^pricefull/i.test(n)).map(storeOf))].slice(0, maxStores));
  names = names.filter((n) => /^stores/i.test(n) || storeIds.has(storeOf(n)));
  const dir = path.join(out, 'pp-' + user);
  fs.mkdirSync(dir, { recursive: true });
  console.log(`${user}: ${names.length} files (of ${all.length} listed)`);
  await pool(names, 4, async (n) => {
    const r = await get('/file/d/' + encodeURIComponent(n));
    if (r.status !== 200) throw new Error('HTTP ' + r.status);
    fs.writeFileSync(path.join(dir, n), Buffer.from(await r.arrayBuffer()));
  });
}

/* ───────── the other portals (same files, different listing pages) ───────── */

const UA = { 'user-agent': 'Mozilla/5.0 (sal-habayit prices)' };
const getText = async (u, o = {}) => {
  const r = await fetch(u, { ...o, headers: { ...UA, ...(o.headers || {}) }, signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${u}`);
  return r.text();
};
const unhtml = (s) => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/&amp;/g, '&').replace(/<[^>]+>/g, '').trim();

/** entries: [{ name, url }] (url may be a function that resolves the real link) → newest Stores/PriceFull/PromoFull per store, downloaded */
async function downloadNewest(dirName, entries, conc = 6) {
  const byName = new Map(entries.map((e) => [e.name, e]));
  let names = newest([...byName.keys()], /^(pricefull|promofull|stores)/i);
  const storeIds = new Set([...new Set(names.filter((n) => /^pricefull/i.test(n)).map(storeOf))].slice(0, maxStores));
  names = names.filter((n) => /^stores/i.test(n) || storeIds.has(storeOf(n)));
  const dir = path.join(out, dirName);
  fs.mkdirSync(dir, { recursive: true });
  console.log(`${dirName}: ${names.length} files (of ${entries.length} listed)`);
  await pool(names, conc, async (n) => {
    const e = byName.get(n);
    const url = typeof e.url === 'function' ? await e.url() : e.url;
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(180000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    fs.writeFileSync(path.join(dir, n.replace(/[\\/:*?"<>|]/g, '_')), Buffer.from(await r.arrayBuffer()));
  });
}
const dmy = (d) => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
const isoDay = (d) => d.toISOString().slice(0, 10);
const days = (n) => Array.from({ length: n }, (_, i) => new Date(Date.now() - i * 86400000));

/** binaprojects.com (King Store, Zol Vebegadol, Good Pharm, Shuk Hair, Maayan 2000, Bareket…) – JSON listing, Download.aspx gives the real link */
async function bina(prefix, chainId) {
  const base = `http://${prefix}.binaprojects.com/`;
  const entries = [];
  for (const d of days(2))
    for (const type of [1, 4, 5]) {
      const q = new URLSearchParams({ _: chainId, wReshet: 'הכל', WFileType: String(type), WDate: dmy(d), WStore: '' });
      const list = JSON.parse(await getText(`${base}MainIO_Hok.aspx?${q}`));
      for (const x of list)
        entries.push({
          name: x.FileNm,
          url: async () => JSON.parse(await getText(`${base}Download.aspx?FileNm=${encodeURIComponent(x.FileNm)}`))[0].SPath.replace(/\\/g, '/'),
        });
    }
  await downloadNewest('bina-' + prefix, entries);
}

/** prices.<site>.co.il (Carrefour / Yeinot Bitan / Mega, Quik): the file list is a JSON array inside the page */
async function publishPrice(site) {
  const base = `https://prices.${site}.co.il`;
  const entries = [];
  // one folder per day; early in the morning today's folder holds only a few stores
  for (const d of days(2)) {
    const h = await getText(`${base}/?date=${isoDay(d).replace(/-/g, '')}`);
    const p = /const path = ['"]?([^'";\n]*)/.exec(h)?.[1] || '';
    const files = JSON.parse(/const files = (\[.*?\]);?\s*\n/s.exec(h)?.[1] || '[]');
    for (const f of files) if (!entries.some((e) => e.name === f.name)) entries.push({ name: f.name, url: `${base}/${p ? p + '/' : ''}${f.name}` });
  }
  await downloadNewest('pub-' + site, entries);
}

/** laibcatalog.co.il API (Victory, Mahsanei HaShuk, H. Cohen) */
async function laib(ids) {
  const entries = [];
  for (const id of ids.split(',')) {
    let list = [];
    try {
      list = JSON.parse(await getText(`https://laibcatalog.co.il/webapi/api/getfiles?edi=${id}`));
    } catch (e) {
      console.warn(`laib ${id}: ${e.message}`);
    }
    for (const f of list) if (f.fileName) entries.push({ name: f.fileName, url: `https://laibcatalog.co.il/webapi/${ids.split(',')[0]}/${f.fileName}` });
  }
  await downloadNewest('laib-' + ids.split(',')[0], entries);
}

/** shop.hazi-hinam.co.il/Prices – a table per day and type */
async function haziHinam() {
  const entries = [];
  // t=null lists every type (t=1 is only the small hourly Price files); 50 rows a page
  for (const d of days(2))
    for (let p = 1; p < 400; p++) {
      const h = await getText(`https://shop.hazi-hinam.co.il/Prices?d=${isoDay(d)}&t=null&f=null&p=${p}`);
      const found = [...h.matchAll(/href="(https:\/\/[^"]+\/regulatories\/([^"]+\.gz))"/g)].map((m) => ({ name: m[2], url: m[1] }));
      if (!found.length || found.every((f) => entries.some((e) => e.name === f.name))) break;
      entries.push(...found);
    }
  await downloadNewest('hazihinam', entries);
}

/** prices.super-pharm.co.il – paged grid, filtered by category */
async function superPharm() {
  const base = 'http://prices.super-pharm.co.il';
  const entries = [];
  for (const cat of ['Stores', 'PriceFull', 'PromoFull'])
    for (let page = 1; page < 80; page++) {
      const h = await getText(`${base}/?Category-equals=${cat}&page=${page}`);
      const found = [...h.matchAll(/href="(\/Download\/([^"?]+)[^"]*)"/g)].map((m) => ({ name: m[2], url: base + m[1].replace(/&amp;/g, '&') }));
      if (!found.length || found.every((f) => entries.some((e) => e.name === f.name))) break;
      entries.push(...found);
    }
  await downloadNewest('superpharm', entries);
}

/** Wolt Market: one page per day */
async function wolt() {
  const base = 'https://wm-gateway.wolt.com/isr-prices/public/v1/';
  const entries = [];
  for (const d of days(2)) {
    try {
      const h = await getText(`${base}${isoDay(d)}.html`);
      for (const m of h.matchAll(/href="([^"]+\/([^"/]+\.gz))"/g)) entries.push({ name: m[2], url: base + m[1] });
    } catch {}
  }
  await downloadNewest('wolt', entries);
}

/** Meshnat Yosef: a JSON list with direct links */
async function meshnat() {
  const j = JSON.parse(await getText('https://list-files.w5871031-kt.workers.dev/'));
  await downloadNewest('meshnat', (Array.isArray(j) ? j : j.data).map((f) => ({ name: f.name, url: f.url })));
}

for (const s of sources) {
  const t = Date.now();
  try {
    if (s === 'shufersal') await shufersal();
    else if (s.startsWith('pp:')) await publishedPrices(s.slice(3));
    else if (s.startsWith('bina:')) await bina(...s.slice(5).split(':'));
    else if (s.startsWith('pub:')) await publishPrice(s.slice(4));
    else if (s.startsWith('laib:')) await laib(s.slice(5));
    else if (s === 'hazihinam') await haziHinam();
    else if (s === 'superpharm') await superPharm();
    else if (s === 'wolt') await wolt();
    else if (s === 'meshnat') await meshnat();
    console.log(`${s} done in ${Math.round((Date.now() - t) / 1000)}s`);
  } catch (e) {
    console.warn(`${s} failed: ${e.message}`);
  }
}
