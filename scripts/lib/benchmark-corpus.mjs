/**
 * Shared corpus helpers for the benchmark scripts.
 *
 * The splitting and search benchmarks both parse the same Zefania/OSIS XML
 * and both need a deterministic PRNG. Keeping one copy means a format fix or
 * a parser correction cannot silently apply to only one benchmark.
 */

export function decodeXml(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseAttrs(source) {
  const attrs = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*"([^"]*)"/g;
  let match;
  while ((match = re.exec(source)) !== null) attrs[match[1]] = decodeXml(match[2]);
  return attrs;
}

function plainText(inner) {
  return decodeXml(String(inner || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/**
 * Parse Zefania (`<XMLBIBLE>`) or OSIS (`<verse osisID=...>`) into rows:
 * { t, b, bn, c, v, text }.
 */
export function parseBibleXml(xml, label) {
  const rows = [];
  if (/<XMLBIBLE\b/i.test(xml)) {
    const bookRe = /<BIBLEBOOK\b([^>]*)>([\s\S]*?)<\/BIBLEBOOK>/gi;
    let book;
    while ((book = bookRe.exec(xml)) !== null) {
      const ba = parseAttrs(book[1]);
      const chapterRe = /<CHAPTER\b([^>]*)>([\s\S]*?)<\/CHAPTER>/gi;
      let chapter;
      while ((chapter = chapterRe.exec(book[2])) !== null) {
        const ca = parseAttrs(chapter[1]);
        const verseRe = /<VERS\b([^>]*)>([\s\S]*?)<\/VERS>/gi;
        let verse;
        while ((verse = verseRe.exec(chapter[2])) !== null) {
          const va = parseAttrs(verse[1]);
          const text = plainText(verse[2]);
          if (!text) continue;
          rows.push({
            t: label,
            b: ba.bname || ba.bsname || '',
            bn: Number(ba.bnumber) || 0,
            c: Number(ca.cnumber) || 0,
            v: Number(va.vnumber) || 0,
            text,
          });
        }
      }
    }
    return rows;
  }

  const verseRe = /<verse\b([^>]*)>([\s\S]*?)<\/verse>/gi;
  let verse;
  while ((verse = verseRe.exec(xml)) !== null) {
    const va = parseAttrs(verse[1]);
    const text = plainText(verse[2]);
    if (!text) continue;
    const parts = String(va.osisID || va.osisid || '').split('.');
    rows.push({
      t: label,
      b: parts[0] || '',
      bn: 0,
      c: Number(parts[1]) || 0,
      v: Number(parts[2]) || 0,
      text,
    });
  }
  return rows;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
