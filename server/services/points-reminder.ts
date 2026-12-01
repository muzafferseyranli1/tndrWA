import type { Brand, Customer, Message, PrismaClient } from "@prisma/client";
import { logger } from "../lib/logger";
import { formatTRY } from "../../shared/money";
import type { PointsReminderSettings } from "../../shared/types";
import { recordFailedOutbound, recordOutbound } from "./outbound";
import { addrOf, type Messenger } from "./messenger";
import type { WalletLookup } from "./points-inquiry";

/**
 * Teslim edilen siparişten sonra puan hatırlatması: müşterinin SON mesajından ayarlanan saat kadar sonra (WhatsApp'ın 24 saatlik ücretsiz
 * penceresi kapanmadan) "kullanabileceğiniz puanınız var" mesajı. Panelden açılır/kapanır (varsayılan kapalı); aylık giden WhatsApp mesajı
 * sınırı aşılınca hatırlatmalar durur (sipariş mesajları etkilenmez). 24 saat dolduysa hiç gönderilmez (ücretli şablona geçilmez).
 */

export const SETTINGS_KEY = "pointsReminder.settings";
export const DEFAULT_TEXT =
  "Merhaba {ad}, dünkü siparişinizden memnun kaldığınızı umuyoruz. Bir sonraki siparişinizde kullanabileceğiniz {puan} puanınız ({tutar}) olduğunu hatırlatmak isteriz. İyi günler dileriz.\n\nHatırlatma istemiyorsanız \"istemiyorum\" yazabilirsiniz.";
export const DEFAULTS: PointsReminderSettings = { enabled: false, hours: 23, monthlyLimit: 800, text: DEFAULT_TEXT };
export const MIN_HOURS = 1;
export const MAX_HOURS = 23.5;

const HOUR = 3600_000;
const WINDOW_MS = 24 * HOUR;
/** Pencere kapanmadan bu kadar önce artık gönderilmez (gecikmeli teslimat ücretli ya da başarısız olmasın) */
const SAFETY_MS = 10 * 60_000;

export function normalizeSettings(v: Partial<PointsReminderSettings> | null | undefined): PointsReminderSettings {
  const hours = Number(v?.hours);
  const limit = Number(v?.monthlyLimit);
  const text = typeof v?.text === "string" && v.text.trim() ? v.text.trim().slice(0, 900) : DEFAULT_TEXT;
  return {
    enabled: v?.enabled === true,
    hours: Number.isFinite(hours) ? Math.min(MAX_HOURS, Math.max(MIN_HOURS, hours)) : DEFAULTS.hours,
    monthlyLimit: Number.isInteger(limit) && limit >= 0 && limit <= 1_000_000 ? limit : DEFAULTS.monthlyLimit,
    text,
  };
}

export async function getReminderSettings(db: PrismaClient): Promise<PointsReminderSettings> {
  const row = await db.setting.findUnique({ where: { key: SETTINGS_KEY } });
  try {
    return normalizeSettings(row ? (JSON.parse(row.value) as Partial<PointsReminderSettings>) : null);
  } catch {
    return { ...DEFAULTS };
  }
}

export async function saveReminderSettings(db: PrismaClient, v: Partial<PointsReminderSettings>): Promise<PointsReminderSettings> {
  const next = normalizeSettings(v);
  const value = JSON.stringify(next);
  await db.setting.upsert({ where: { key: SETTINGS_KEY }, create: { key: SETTINGS_KEY, value }, update: { value } });
  return next;
}

/** Türkiye saatiyle (UTC+3) içinde bulunulan ayın başlangıcı */
export function monthStart(now: Date): Date {
  const local = new Date(now.getTime() + 3 * HOUR);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - 3 * HOUR);
}

/** Markanın bu ay gönderdiği WhatsApp mesajı sayısı (panelin kayıtları; kesin ücretlendirme Meta'dadır) */
export function sentThisMonth(db: PrismaClient, brandId: number, now: Date): Promise<number> {
  return db.message.count({ where: { brandId, direction: "OUT", channel: "whatsapp", status: { not: "FAILED" }, createdAt: { gte: monthStart(now) } } });
}

export function reminderText(template: string, name: string | null | undefined, points: number, tl: number): string {
  const first = (name ?? "").trim().split(/\s+/)[0] ?? "";
  return template
    .replace(/\{ad\}/g, first)
    .replace(/\{puan\}/g, points.toLocaleString("tr-TR", { maximumFractionDigits: 2 }))
    .replace(/\{tutar\}/g, formatTRY(Math.round(tl * 100)))
    .replace(/ +,/g, ",")
    .replace(/ {2,}/g, " ");
}

/** Bir tur: zamanı gelen teslim siparişlerinin müşterisine hatırlatma gönderir. Hata fırlatmaz. Dönen: gönderilen sayısı. */
export async function runPointsReminders(db: PrismaClient, cloud: Messenger | null, wallet: WalletLookup, now = new Date()): Promise<number> {
  if (!cloud) return 0;
  const cfg = await getReminderSettings(db);
  if (!cfg.enabled) return 0;
  const delayMs = cfg.hours * HOUR;
  const orders = await db.order.findMany({
    where: { status: "DELIVERED", pointsReminderAt: null, createdAt: { gte: new Date(now.getTime() - 2 * WINDOW_MS) } },
    include: { brand: true, customer: true },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  let sent = 0;
  for (const order of orders) {
    try {
      const done = () => db.order.update({ where: { id: order.id }, data: { pointsReminderAt: now } });
      if (order.customer.pointsReminderOptOut) {
        await done();
        continue;
      }
      // 24 saatlik pencere müşterinin SON mesajından başlar (teslimattan ya da bizim mesajımızdan değil)
      const last = await db.message.findFirst({ where: { brandId: order.brandId, customerId: order.customerId, channel: order.channel, direction: "IN" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
      if (!last) {
        await done();
        continue;
      }
      const age = now.getTime() - last.createdAt.getTime();
      if (age >= WINDOW_MS - SAFETY_MS) {
        await done(); // pencere kapandı: hiç gönderilmez
        continue;
      }
      if (age < delayMs) continue; // henüz erken
      // Bu arada yeni sipariş verdiyse hatırlatmaya gerek yok
      if (await db.order.count({ where: { brandId: order.brandId, customerId: order.customerId, id: { not: order.id }, status: { not: "CANCELLED" }, createdAt: { gt: order.createdAt } } })) {
        await done();
        continue;
      }
      const a = addrOf(order.brand, order.customer, order.channel);
      if (!a || !(cloud.can?.(a[0]) ?? true)) continue;
      if (order.channel === "whatsapp" && (await sentThisMonth(db, order.brandId, now)) >= cfg.monthlyLimit) continue; // sınır doldu (sınır artırılırsa pencere içindekiler gider)
      const res = await wallet(order.brandId, order.customer.waId);
      if (res.kind === "off" || res.kind === "unavailable") continue; // sonraki turda yeniden denenir
      // Yeni siparişe teşvik eden mesaj ticari iletidir: yalnız Suitable'da pazarlama izni "granted" olan müşteriye, gönderimden hemen önce sorgulanarak gönderilir
      // (izin yok ya da bilgi yok = gönderilmez; izin sonradan verilirse bu sipariş için tekrar bakılmaz)
      if (!(res.kind === "found" && res.customer.consents?.marketing?.status === "granted")) {
        await done();
        continue;
      }
      const loyalty = res.kind === "found" ? res.customer.loyalty : null;
      const points = loyalty?.redeemablePoints ?? 0;
      const value = loyalty?.pointValue ?? 0;
      if (!(points > 0 && value > 0)) {
        await done(); // kullanılabilir puanı yok
        continue;
      }
      await done(); // önce işaretlenir: gönderim yarım kalsa da müşteriye iki kez gitmez
      const body = reminderText(cfg.text, order.customer.name, points, points * value);
      try {
        const id = await cloud.sendText(...a, body);
        await recordOutbound(db, { brandId: order.brandId, customerId: order.customerId, type: "text", body, waMessageId: id, orderId: order.id, channel: order.channel });
        sent++;
      } catch (err) {
        await recordFailedOutbound(db, { brandId: order.brandId, customerId: order.customerId, type: "text", body, waMessageId: null, orderId: order.id, channel: order.channel }, (err as Error).message);
      }
    } catch (err) {
      logger.warn({ orderId: order.id, err: (err as Error).message }, "Puan hatırlatması işlenemedi");
    }
  }
  if (sent) logger.info({ sent }, "Puan hatırlatmaları gönderildi");
  return sent;
}

let optOutHook: ((customerId: number, channel: string) => Promise<void>) | null = null;
/** Müşteri hatırlatmayı reddedince çağrılır (Suitable'a pazarlama izni geri çekmesi yazmak için). */
export function setOptOutHook(fn: ((customerId: number, channel: string) => Promise<void>) | null): void {
  optOutHook = fn;
}

/** "istemiyorum", "hatırlatma göndermeyin" gibi kısa ret yanıtı mı? */
export function isOptOutReply(text: string): boolean {
  const t = text
    .toLocaleLowerCase("tr")
    .replace(/ı/g, "i")
    .replace(/ü/g, "u")
    .replace(/ö/g, "o")
    .replace(/[^a-z0-9ç şğ]+/g, " ")
    .trim();
  if (t.length > 60) return false;
  return /^istemiyorum$/.test(t) || /hatirlatma.*(istemiyorum|gonderme|gondermeyin|iptal|kapat)/.test(t);
}

/**
 * Müşteri hatırlatmaya "istemiyorum" derse bir daha gönderilmez. Yalnız yakın zamanda (3 gün) hatırlatma gitmiş müşteride devreye girer
 * (başka bir şeye verilen "istemiyorum" yanlış anlaşılmasın); "hatırlatma ... istemiyorum" gibi açık ifade her zaman geçerlidir. İşlendiyse true.
 */
export async function handleReminderOptOut(db: PrismaClient, cloud: Messenger | null, brand: Brand, customer: Customer, message: Message, now = new Date()): Promise<boolean> {
  try {
    if (message.type !== "text" || !isOptOutReply(message.body)) return false;
    const explicit = /hat[ıi]rlatma/i.test(message.body);
    const recent = await db.order.count({ where: { customerId: customer.id, brandId: brand.id, pointsReminderAt: { gte: new Date(now.getTime() - 3 * WINDOW_MS) } } });
    if (!explicit && !recent) return false;
    await db.customer.update({ where: { id: customer.id }, data: { pointsReminderOptOut: true } });
    // Kampanya mesajı izni Suitable'da da geri çekilir (kuyruğa alınır; yazılamazsa tekrar denenir)
    try {
      await optOutHook?.(customer.id, message.channel);
    } catch (err) {
      logger.warn({ err: (err as Error).message }, "İzin geri çekmesi kuyruğa alınamadı");
    }
    const to = addrOf(brand, customer, message.channel);
    if (cloud && to && (cloud.can?.(to[0]) ?? true)) {
      const body = "Tamam, puan hatırlatması göndermeyeceğiz. Puanınızı istediğiniz zaman \"puanım\" yazarak öğrenebilirsiniz. 🙂";
      const id = await cloud.sendText(...to, body);
      await recordOutbound(db, { brandId: brand.id, customerId: customer.id, type: "text", body, waMessageId: id, channel: message.channel });
    }
    return true;
  } catch (err) {
    logger.warn({ err: (err as Error).message }, "Hatırlatma reddi işlenemedi");
    return false;
  }
}

/** Arka planda düzenli çalıştırır (aynı anda tek tur). */
export function startPointsReminders(db: PrismaClient, cloud: Messenger | null, wallet: WalletLookup, everyMs = 5 * 60_000): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    runPointsReminders(db, cloud, wallet)
      .catch((err: Error) => logger.warn({ err: err.message }, "Puan hatırlatma turu çalışmadı"))
      .finally(() => {
        running = false;
      });
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
