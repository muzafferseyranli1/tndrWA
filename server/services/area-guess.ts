import type { PrismaClient } from "@prisma/client";

/**
 * Sokak adından mahalle ve ilçe tahmini: kendi müşteri adres kayıtlarımızdan ("SUADİYE MAHALLESİ / KADIKÖY / İSTANBUL, Şemsettin Günaltay Cd. No:1").
 * Dışarıya veri gönderilmez. Bir sokak birden çok mahalleden geçebildiği için tahmin müşteriye onaylatılır; yanıt yoksa "doğrulanmadı" diye kaydedilir.
 */

export interface Area {
  neighborhood: string;
  district: string;
}

/** Türkçe harfleri sadeleştirilmiş küçük harf, harf/rakam dışı boşluk */
export const plainTr = (s: string) =>
  s
    .toLocaleLowerCase("tr")
    .replace(/ı/g, "i")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ö/g, "o")
    .replace(/ş/g, "s")
    .replace(/ü/g, "u")
    .replace(/[â]/g, "a")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

const titleTr = (s: string) =>
  s
    .toLocaleLowerCase("tr")
    .split(/\s+/)
    .map((w) => (w ? w.charAt(0).toLocaleUpperCase("tr") + w.slice(1) : w))
    .join(" ");

/** "SUADİYE MAHALLESİ / KADIKÖY / İSTANBUL" biçimindeki mahalle/ilçe etiketi */
const AREA_TAG = /([^,;/:\n]{2,60}?)\s+MAHALLES[İI]\s*\/\s*([^,;/\n]{2,40}?)\s*\/\s*[İI]STANBUL/iu;
const STREET_WORD = /^(sokak|sokagi|sok|sk|cadde|caddesi|cad|cd|bulvari|bulvar|blv)$/;
const NOISE = /^(no|numara|daire|d|kat|k|apt|apartmani|apartman|blok|site|sitesi|mah|mahalle|mahallesi)$/;

/** Adres metnindeki sokak/cadde adları: tür sözcüğünden önceki en çok 3 sözcük (hem uzun hem kısa biçimi anahtar olur) */
export function streetKeys(address: string): string[] {
  const words = plainTr(address).split(" ");
  const keys: string[] = [];
  for (let i = 0; i < words.length; i++) {
    if (!STREET_WORD.test(words[i])) continue;
    const name: string[] = [];
    for (let j = i - 1; j >= 0 && name.length < 3; j--) {
      if (STREET_WORD.test(words[j]) || NOISE.test(words[j])) break;
      name.unshift(words[j]);
      const k = name.join(" ");
      // tek başına sayı ya da çok kısa sözcük sokak adı sayılmaz
      if (!/^\d+$/.test(k) && k.length >= 3) keys.push(k);
    }
  }
  return keys;
}

export interface AreaIndex {
  streets: Map<string, Map<string, number>>;
  areas: Map<string, Area>;
}

export function buildAreaIndex(texts: string[]): AreaIndex {
  const streets = new Map<string, Map<string, number>>();
  const areas = new Map<string, Area>();
  for (const text of texts) {
    const m = AREA_TAG.exec(text);
    if (!m) continue;
    const area: Area = { neighborhood: titleTr(m[1].trim()), district: titleTr(m[2].trim()) };
    const id = `${plainTr(area.neighborhood)}|${plainTr(area.district)}`;
    if (!areas.has(id)) areas.set(id, area);
    for (const key of new Set(streetKeys(text.replace(m[0], " ")))) {
      const counts = streets.get(key) ?? streets.set(key, new Map()).get(key)!;
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  return { streets, areas };
}

/** Sokaktan tahmin: en uzun eşleşen sokak adında, en az 3 kayıt ve kayıtların en az %60'ı aynı mahalledeyse. */
export function guessByStreet(index: AreaIndex, address: string): Area | null {
  const keys = streetKeys(address).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    const counts = index.streets.get(key);
    if (!counts) continue;
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    const [id, n] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (total >= 3 && n / total >= 0.6) return index.areas.get(id) ?? null;
    return null; // en belirgin sokak adı kararsızsa daha kısa (belirsiz) adla tahmin yürütülmez
  }
  return null;
}

/** Metinde bildiğimiz bir mahalle adı geçiyorsa o alan (aynı adlı mahalle birkaç ilçede varsa ilçe de yazılmış olmalı). */
export function findAreaInText(index: AreaIndex, text: string): Area | null {
  const t = ` ${plainTr(text)} `;
  const hits = [...index.areas.values()].filter((a) => t.includes(` ${plainTr(a.neighborhood)} `));
  if (!hits.length) return null;
  const withDistrict = hits.filter((a) => t.includes(` ${plainTr(a.district)} `));
  const pool = withDistrict.length ? withDistrict : hits;
  pool.sort((a, b) => b.neighborhood.length - a.neighborhood.length);
  const best = pool[0];
  return pool.some((a) => a !== best && plainTr(a.neighborhood) === plainTr(best.neighborhood)) ? null : best;
}

/** Mahalle adı sokak adıyla aynı olabildiğinden ("Bağdat Caddesi"), adres satırında yalnız "mah" sözcüğüyle yazılmışsa mahalle sayılır. */
export function areaFromAddress(index: AreaIndex, address: string): Area | null {
  const t = plainTr(address);
  if (!/\b(mah|mahalle|mahallesi)\b/.test(t)) return null;
  return findAreaInText(index, address);
}

const TTL_MS = 6 * 3600_000;
let cache: { at: number; db: PrismaClient; index: AreaIndex } | null = null;

export async function loadAreaIndex(db: PrismaClient, now = Date.now()): Promise<AreaIndex> {
  if (cache && cache.db === db && now - cache.at < TTL_MS) return cache.index;
  const rows = await db.customerAddress.findMany({ select: { text: true } });
  const index = buildAreaIndex(rows.map((r) => r.text));
  cache = { at: now, db, index };
  return index;
}
