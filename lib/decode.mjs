// Opens any price-law file the chains publish: gzip, zip (even when named .gz), or plain XML,
// in UTF-8 / UTF-16 / Windows-1255. Returns the XML text.
import zlib from 'node:zlib';

function unzipFirst(buf) {
  // End of central directory → first entry. Enough for the chains' single-file archives.
  let e = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--)
    if (buf.readUInt32LE(i) === 0x06054b50) {
      e = i;
      break;
    }
  if (e < 0) {
    // Streamed zip without a directory – read the first local header directly.
    const method = buf.readUInt16LE(8);
    const start = 30 + buf.readUInt16LE(26) + buf.readUInt16LE(28);
    const body = buf.subarray(start);
    return method === 8 ? zlib.inflateRawSync(body, { finishFlush: zlib.constants.Z_SYNC_FLUSH }) : body;
  }
  const cd = buf.readUInt32LE(e + 16);
  const method = buf.readUInt16LE(cd + 10);
  const csize = buf.readUInt32LE(cd + 20);
  const lho = buf.readUInt32LE(cd + 42);
  const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
  const body = buf.subarray(start, start + csize);
  return method === 8 ? zlib.inflateRawSync(body) : body;
}

/**
 * Opens a file without turning it into one big string (some promotion files are over 500 MB of XML).
 * Returns { head: first ~16 KB as text, blocks(tags): iterator over elements }.
 */
export function openDoc(buf) {
  for (let round = 0; round < 3; round++) {
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    else if (buf[0] === 0x50 && buf[1] === 0x4b) buf = unzipFirst(buf);
    else break;
  }
  const utf16 = (buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff) || (buf[1] === 0 && buf[3] === 0);
  if (utf16 || buf.length < 64 * 1024 * 1024) {
    const xml = openFile(buf);
    return { size: buf.length, head: xml.slice(0, 16000), blocks: (tags) => blocks(xml, tags) };
  }
  // Big UTF-8 file: walk it in 48 MB windows, only ever yielding complete elements.
  return {
    size: buf.length,
    head: buf.toString('utf8', 0, 16000),
    *blocks(tags) {
      const W = 48 * 1024 * 1024;
      let pos = 0;
      while (pos < buf.length) {
        const end = Math.min(buf.length, pos + W);
        const s = buf.toString('utf8', pos, end);
        let last = 0;
        for (const b of blocksWithEnd(s, tags)) {
          last = b.end;
          yield b.body;
        }
        if (end >= buf.length) break;
        pos = last ? pos + Buffer.byteLength(s.slice(0, last), 'utf8') : end; // no whole element in a window → skip it
      }
    },
  };
}
function* blocksWithEnd(xml, tags) {
  const re = new RegExp(`<(${tags.join('|')})(?:\\s[^>]*)?>([\\s\\S]*?)</\\1>`, 'gi');
  let m;
  while ((m = re.exec(xml))) yield { body: m[2], end: re.lastIndex };
}

export function openFile(buf) {
  for (let round = 0; round < 3; round++) {
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    else if (buf[0] === 0x50 && buf[1] === 0x4b) buf = unzipFirst(buf);
    else break;
  }
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2)).swap16().toString('utf16le');
  // UTF-16 without a BOM: every other byte is zero in the "<?xml" start.
  if (buf[1] === 0 && buf[3] === 0) return buf.toString('utf16le');
  let s = buf.toString('utf8');
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  if (s.includes('�') && /encoding="(windows-1255|iso-8859-8)"/i.test(s.slice(0, 200))) s = new TextDecoder('windows-1255').decode(buf);
  return s;
}

/** Iterates elements named one of `tags` (case-insensitive) and returns each one's direct text fields, lowercased keys. */
export function* blocks(xml, tags) {
  const re = new RegExp(`<(${tags.join('|')})(?:\\s[^>]*)?>([\\s\\S]*?)</\\1>`, 'gi');
  let m;
  while ((m = re.exec(xml))) yield m[2];
}

const FIELD = /<([A-Za-z_][\w.-]*)(?:\s[^>]*)?>([^<]*)<\/\1>/g;
export function fields(block) {
  const o = {};
  let m;
  FIELD.lastIndex = 0;
  while ((m = FIELD.exec(block))) {
    const k = m[1].toLowerCase();
    if (!(k in o)) o[k] = decodeEntities(m[2].trim());
  }
  return o;
}

/** All values of one field inside a block (e.g. every ItemCode of a promotion). */
export function allOf(block, tag) {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(block))) out.push(m[1].trim());
  return out;
}

/** First value of a field at the top of the file (ChainId, StoreId…), any casing. */
export function head(xml, ...tags) {
  const top = xml.slice(0, 4000);
  for (const t of tags) {
    const m = new RegExp(`<${t}(?:\\s[^>]*)?>([^<]*)</${t}>`, 'i').exec(top);
    if (m && m[1].trim()) return decodeEntities(m[1].trim());
  }
  return '';
}

export function decodeEntities(s) {
  if (!s.includes('&')) return s;
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&amp;/g, '&');
}

/** Same rule as the app (src/lib/barcodes.ts codeKey): digits only, no leading zeros, 7290000000619 ≡ 619. */
export function codeKey(s) {
  const d = String(s || '').replace(/\D/g, '').replace(/^0+/, '');
  const m = /^7290{5,}(\d{1,5})$/.exec(d);
  return m ? m[1].replace(/^0+/, '') : d;
}
