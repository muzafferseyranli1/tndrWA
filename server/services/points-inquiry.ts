import type { Brand, Customer, Message, PrismaClient } from "@prisma/client";
import { logger } from "../lib/logger";
import { formatTRY } from "../../shared/money";
import { recordFailedOutbound, recordOutbound } from "./outbound";
import { addrOf, type Messenger } from "./messenger";
import type { ApiCustomer } from "./suitable-api";

/**
 * Müşteri "puanım", "ne kadar puanım var" diye yazınca kendi numarasının sadakat durumunu (Suitable GET /v1/customers) yanıtlar.
 * Yalnız soran numaranın bilgisi gösterilir (WhatsApp numarası platformca doğrulanır; Telegram'da numara müşterinin kendi kişi kartından gelir).
 */

export type WalletResult = { kind: "off" } | { kind: "no_phone" } | { kind: "none" } | { kind: "unavailable" } | { kind: "found"; customer: ApiCustomer };
export type WalletLookup = (brandId: number, waId: string | null) => Promise<WalletResult>;

let walletLookup: WalletLookup | null = null;
export function setWalletLookup(fn: WalletLookup | null): void {
  walletLookup = fn;
}

type NotFoundOffer = (db: PrismaClient, cloud: Messenger, brand: Brand, customer: Customer) => Promise<boolean>;
let notFoundOffer: NotFoundOffer | null = null;
/** Kaydı olmayan müşteri puan sorunca (yalnız WhatsApp) kayıt teklifi gönderir; teklif gitmediyse (kayıt kapalı) bilgi mesajı gider. */
export function setNotFoundOffer(fn: NotFoundOffer | null): void {
  notFoundOffer = fn;
}

/** Türkçe harfler sadeleştirilmiş küçük harf, noktalama boşluk */
const plain = (s: string) =>
  s
    .toLocaleLowerCase("tr")
    .replace(/ı/g, "i")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ö/g, "o")
    .replace(/ş/g, "s")
    .replace(/ü/g, "u")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** Puan sorusu mu? İçinde "puan" geçen her mesaj (işletme kararı); ayrıca "ne kadar panım var" gibi yazım hatası. */
export function isPointsQuestion(text: string): boolean {
  const t = plain(text);
  return t.includes("puan") || /\b(kac|ne kadar)( tane)? pan(im|larim)\b/.test(t);
}

const num = (n: number) => n.toLocaleString("tr-TR", { maximumFractionDigits: 2 });
const money = (tl: number) => formatTRY(Math.round(tl * 100));

/** Müşteriye gidecek yanıt metni. */
export function walletText(c: ApiCustomer, name?: string | null): string {
  const l = c.loyalty;
  const who = (name?.trim() || c.name?.trim() || "").split(/\s+/)[0] ?? "";
  const points = l?.points ?? 0;
  const coupons = l?.coupons ?? [];
  const gifts = l?.giftRights ?? [];
  const cards = l?.stampCards ?? [];
  if (!l || (!points && !coupons.length && !gifts.length && !cards.length)) return `${who ? `${who}, ş` : "Ş"}u an hesabınızda puan görünmüyor. Siparişlerinizle puan kazandıkça buradan sorabilirsiniz. 🙂`;

  const lines = [`${who ? `${who}, g` : "G"}üncel durumunuz:`, `⭐ Puanınız: ${num(points)}${l.tier ? ` (${l.tier})` : ""}`];
  const redeemable = l.redeemablePoints ?? 0;
  const value = l.pointValue ?? 0;
  if (value > 0) lines.push(redeemable > 0 ? `💳 Siparişte kullanabileceğiniz: ${num(redeemable)} puan = ${money(redeemable * value)}` : "💳 Siparişte şu an kullanabileceğiniz puan yok.");
  if (coupons.length) lines.push(`🎟️ Kuponlarınız: ${coupons.slice(0, 5).map((k) => k.name).join(", ")}${coupons.length > 5 ? ` (+${coupons.length - 5})` : ""}`);
  if (gifts.length) lines.push(`🎁 Hediye haklarınız: ${gifts.slice(0, 5).map((g) => g.name).join(", ")}`);
  for (const s of cards.slice(0, 5)) lines.push(`☕ ${s.name}: ${s.progress}/${s.target}`);
  const usable = (redeemable > 0 && value > 0) || coupons.some((k) => k.selectable) || gifts.some((g) => g.selectable);
  if (usable) lines.push("", "Sipariş verirken adresinizden sonra kullanmak isteyip istemediğinizi sorarız.");
  return lines.join("\n");
}

/**
 * Teslim mesajına eklenecek puan satırı: siparişin kazandırdığı puan (Suitable `earnedPoints`) ve güncel bakiye.
 * Kazanılan bilinmiyorsa yalnız bakiye; ikisi de yoksa boş (satır eklenmez).
 */
export function deliveryPointsLine(earned: number | null | undefined, loyalty: ApiCustomer["loyalty"]): string {
  const value = loyalty?.pointValue ?? 0;
  const balance = loyalty?.points ?? 0;
  const withTl = (n: number) => (value > 0 ? `${num(n)} puan (${money(n * value)})` : `${num(n)} puan`);
  const canUse = value > 0 && (loyalty?.redeemablePoints ?? 0) > 0;
  const lines: string[] = [];
  if (earned && earned > 0) lines.push(`🎁 Bu siparişinizden ${withTl(earned)} kazandınız.`);
  if (balance > 0) lines.push(`⭐ Toplam puanınız: ${withTl(balance)}.`);
  if (lines.length && canUse) lines.push("Bir sonraki siparişinizde kullanabilirsiniz.");
  return lines.join("\n");
}

export const NOT_FOUND_TEXT = "Bu numarayla henüz bir müşteri kaydınız görünmüyor. İlk siparişinizden sonra puanınızı buradan sorabilirsiniz. 🙂";
export const UNAVAILABLE_TEXT = "Puan bilginize şu an ulaşamıyorum. Biraz sonra tekrar yazar mısınız?";

/**
 * Mesaj puan sorusuysa yanıtlar ve true döner (sipariş akışına girmez). Puan sorgusu kapalıysa (Suitable API yöntemi yok) ya da
 * müşterinin numarası yoksa (Telegram'da paylaşmadı: çağıran numara ister) false döner. Hata fırlatmaz.
 */
export async function handlePointsInquiry(db: PrismaClient, cloud: Messenger | null, brand: Brand, customer: Customer, message: Message): Promise<boolean> {
  try {
    if (!walletLookup || !cloud || message.type !== "text" || !isPointsQuestion(message.body)) return false;
    const to = addrOf(brand, customer, message.channel);
    if (!to || !(cloud.can?.(to[0]) ?? true)) return false;
    const res = await walletLookup(brand.id, customer.waId);
    if (res.kind === "off" || res.kind === "no_phone") return false;
    if (res.kind === "none" && message.channel === "whatsapp" && notFoundOffer && (await notFoundOffer(db, cloud, brand, customer))) return true;
    const body = res.kind === "found" ? walletText(res.customer, customer.name) : res.kind === "none" ? NOT_FOUND_TEXT : UNAVAILABLE_TEXT;
    try {
      const id = await cloud.sendText(...to, body);
      await recordOutbound(db, { brandId: brand.id, customerId: customer.id, type: "text", body, waMessageId: id, channel: message.channel });
    } catch (err) {
      await recordFailedOutbound(db, { brandId: brand.id, customerId: customer.id, type: "text", body, waMessageId: null, channel: message.channel }, (err as Error).message);
    }
    return true;
  } catch (err) {
    logger.warn({ err: (err as Error).message, messageId: message.id }, "Puan sorusu yanıtlanamadı");
    return false;
  }
}

/** Telegram'da numara paylaşılmadan puan sorulursa numara istemek gerekir mi? */
export async function needsPhoneForPoints(brandId: number, customer: Customer, text: string): Promise<boolean> {
  if (!walletLookup || customer.waId || !isPointsQuestion(text)) return false;
  return (await walletLookup(brandId, null)).kind === "no_phone";
}
