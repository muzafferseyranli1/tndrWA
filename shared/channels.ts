export const CHANNEL_KINDS = ["CALL", "WHATSAPP", "TELEGRAM", "YEMEKSEPETI", "TRENDYOLGO", "GETIR", "MAPS", "REVIEW"] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export interface ChannelSpec {
  kind: ChannelKind;
  /** Butonda görünen varsayılan yazı */
  label: string;
  /** Panelde değer alanının ne beklediği */
  valueHint: string;
  valueType: "phone" | "url" | "place";
}

/** Açılış sayfasındaki varsayılan buton sırası. */
export const CHANNEL_SPECS: ChannelSpec[] = [
  { kind: "WHATSAPP", label: "WhatsApp'tan sipariş ver", valueHint: "WhatsApp numarası (örn. 0533 123 45 67)", valueType: "phone" },
  { kind: "TELEGRAM", label: "Telegram'dan sipariş ver", valueHint: "Telegram bot bağlantısı (@botadi ya da https://t.me/botadi). Boş bırakıp açarsanız sayfada \"Çok yakında\" olarak görünür", valueType: "url" },
  { kind: "CALL", label: "Telefonla sipariş ver", valueHint: "Telefon numarası (örn. 0212 123 45 67)", valueType: "phone" },
  { kind: "YEMEKSEPETI", label: "Yemeksepeti", valueHint: "Restoran sayfasının https bağlantısı", valueType: "url" },
  { kind: "TRENDYOLGO", label: "Uber Eats", valueHint: "Restoran sayfasının https bağlantısı (Trendyol Go bağlantısı; Türkiye'de Uber Eats adına geçti)", valueType: "url" },
  { kind: "GETIR", label: "Getir", valueHint: "Restoran sayfasının https bağlantısı", valueType: "url" },
  { kind: "MAPS", label: "Yol tarifi al", valueHint: "Koordinat (örn. 40.96494, 29.08781), adres ya da harita bağlantısı. Koordinat ya da adres girilirse sayfada Google ve Yandex Haritalar seçenekleri çıkar", valueType: "place" },
  { kind: "REVIEW", label: "Bizi değerlendirin", valueHint: "Google yorum bağlantısı (https://g.page/r/…); değerlendirme sonrası herkese gösterilir, boşsa gösterilmez", valueType: "url" },
];

export const isChannelKind = (v: unknown): v is ChannelKind => typeof v === "string" && (CHANNEL_KINDS as readonly string[]).includes(v);

/**
 * Telefon numarasını uluslararası rakam dizisine çevirir (örn. "0533 123 45 67" -> "905331234567").
 * Geçersizse null. Türkiye numarası varsayılır: baştaki 0 atılıp 90 eklenir.
 */
export function normalizePhone(input: string): string | null {
  let digits = input.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) digits = digits.slice(1);
  else if (digits.startsWith("00")) digits = digits.slice(2);
  else if (digits.startsWith("0")) digits = "90" + digits.slice(1);
  else if (digits.length === 10) digits = "90" + digits;
  digits = digits.replace(/\D/g, "");
  if (digits.length < 10 || digits.length > 15) return null;
  if (digits.startsWith("90") && digits.length !== 12) return null;
  return digits;
}

/** Yalnızca https bağlantıları kabul edilir (javascript:, http: vb. reddedilir). */
export function normalizeUrl(input: string): string | null {
  try {
    const u = new URL(input.trim());
    if (u.protocol !== "https:" || !u.hostname.includes(".")) return null;
    return u.toString();
  } catch {
    return null;
  }
}

export type ValueResult = { ok: true; value: string } | { ok: false; error: string };

/** Panelde girilen değeri türüne göre doğrular ve saklanacak biçime çevirir. Boş değer geçerlidir (kanal kapalı kalır). */
export function validateChannelValue(kind: ChannelKind, raw: string): ValueResult {
  const text = raw.trim();
  if (!text) return { ok: true, value: "" };
  const spec = CHANNEL_SPECS.find((s) => s.kind === kind)!;
  if (spec.valueType === "phone") {
    const phone = normalizePhone(text);
    return phone ? { ok: true, value: phone } : { ok: false, error: "Geçerli bir telefon numarası girin (örn. 0212 123 45 67)." };
  }
  if (kind === "TELEGRAM") {
    // "@botadi", "t.me/botadi" ya da tam bağlantı kabul edilir
    const handle = text.match(/^@([A-Za-z0-9_]{4,32})$/)?.[1] ?? text.match(/^(?:https?:\/\/)?t\.me\/([A-Za-z0-9_]{4,32})\/?$/i)?.[1];
    if (handle) return { ok: true, value: `https://t.me/${handle}` };
  }
  if (spec.valueType === "url") {
    const url = normalizeUrl(text);
    return url ? { ok: true, value: url } : { ok: false, error: "https:// ile başlayan geçerli bir bağlantı girin." };
  }
  // place: https bağlantı ya da serbest adres metni
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) {
    const url = normalizeUrl(text);
    return url ? { ok: true, value: url } : { ok: false, error: "Harita için https:// bağlantısı ya da adres metni girin." };
  }
  if (text.length > 300) return { ok: false, error: "Adres en fazla 300 karakter olabilir." };
  return { ok: true, value: text };
}

/** "40.96494, 29.08781" biçimli koordinatı çözer (enlem, boylam); geçersizse null. */
export function parseCoords(value: string): { lat: number; lng: number } | null {
  const m = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,;]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(value);
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

/** Yol tarifi seçenekleri: https bağlantı tek seçenektir; adres ya da koordinat için Google ve Yandex Haritalar ayrı ayrı verilir. */
export function mapsOptions(value: string): { label: string; href: string }[] {
  const v = value.trim();
  if (!v) return [];
  if (/^https:\/\//i.test(v)) return [{ label: "Yol tarifi al", href: v }];
  const c = parseCoords(v);
  const dest = c ? `${c.lat},${c.lng}` : v;
  return [
    { label: "Google Haritalar", href: `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}` },
    { label: "Yandex Haritalar", href: `https://yandex.com.tr/harita/?rtext=~${encodeURIComponent(dest)}&rtt=auto` },
  ];
}

/** Butonun gideceği adres; değer boşsa ya da türüne uymuyorsa null. */
export function channelHref(kind: ChannelKind, value: string, whatsappText = "Merhaba, sipariş vermek istiyorum."): string | null {
  const v = value.trim();
  if (!v) return null;
  if (kind === "CALL") return /^\d{10,15}$/.test(v) ? `tel:+${v}` : null;
  if (kind === "WHATSAPP") return /^\d{10,15}$/.test(v) ? `https://wa.me/${v}?text=${encodeURIComponent(whatsappText)}` : null;
  if (kind === "MAPS") return mapsOptions(v)[0]?.href ?? null;
  return /^https:\/\//i.test(v) ? v : null;
}
