import type { Brand, Customer, Message, PrismaClient, Registration } from "@prisma/client";
import { logger } from "../lib/logger";
import type { SignupSettings } from "../../shared/types";
import { rememberAddress } from "./addresses";
import { areaFromAddress, findAreaInText, guessByStreet, loadAreaIndex, plainTr, type Area } from "./area-guess";
import { markNoticeSent, policyUrl } from "./notice";
import { recordFailedOutbound, recordOutbound } from "./outbound";
import { addrOf, type Buttons, type Messenger } from "./messenger";
import { isPointsQuestion, walletText, type WalletLookup } from "./points-inquiry";

/**
 * Masadaki QR ile WhatsApp'tan müşteri kaydı: KVKK onayı → ad soyad → adres → mahalle/ilçe → özet → kampanya izni.
 * Telefon sorulmaz (WhatsApp'ta doğrulanmıştır). Tamamlanan kayıt POS'a yazılmak üzere bekler (SuitableSync.sendRegistrations).
 * Panelden açılana kadar (POS kayıt ucu gelene kadar) hiçbir şey yapmaz.
 */

export const SETTINGS_KEY = "signup.settings";
export const CONSENT_VERSION = "kayit-2026-12";
export const DEFAULT_DONE_TEXT = "Kaydınız tamamlandı 🎉\nFırsatlardan faydalanmak için servis görevlisine ve kasada telefonunuzu söylemeniz yeterli.";
export const DEFAULTS: SignupSettings = { enabled: false, brandCode: "tandir", doneText: DEFAULT_DONE_TEXT };
export const ACTIVE_STEPS = ["OFFER", "CONSENT", "NAME", "ADDRESS", "AREA", "AREA_CONFIRM", "SUMMARY", "MARKETING"];

/** Mahalle/ilçe, özet ve kampanya izni sorusuna yanıt gelmezse bu süre sonra kayıt kendiliğinden ilerler */
export const IDLE_MS = Number(process.env.SIGNUP_IDLE_MS) || 5 * 60_000;
/** Daha erken adımlarda yarım kalan kayıt bu süre sonra düşer */
const DROP_MS = 24 * 3600_000;

export function normalizeSettings(v: Partial<SignupSettings> | null | undefined): SignupSettings {
  const code = typeof v?.brandCode === "string" && /^[a-z0-9-]{1,30}$/.test(v.brandCode) ? v.brandCode : DEFAULTS.brandCode;
  const done = typeof v?.doneText === "string" && v.doneText.trim() ? v.doneText.trim().slice(0, 700) : DEFAULT_DONE_TEXT;
  return { enabled: v?.enabled === true, brandCode: code, doneText: done };
}

export async function getSignupSettings(db: PrismaClient): Promise<SignupSettings> {
  const row = await db.setting.findUnique({ where: { key: SETTINGS_KEY } });
  try {
    return normalizeSettings(row ? (JSON.parse(row.value) as Partial<SignupSettings>) : null);
  } catch {
    return { ...DEFAULTS };
  }
}

export async function saveSignupSettings(db: PrismaClient, v: Partial<SignupSettings>): Promise<SignupSettings> {
  const next = normalizeSettings(v);
  const value = JSON.stringify(next);
  await db.setting.upsert({ where: { key: SETTINGS_KEY }, create: { key: SETTINGS_KEY, value }, update: { value } });
  return next;
}

export function isSignupRequest(text: string): boolean {
  const t = plainTr(text);
  return t.length <= 80 && (/\bkayit (ol|olmak|olayim|olabilir|yaptir|yaptirmak|ac|acmak|acin)/.test(t) || /\b(uye ol|uyelik)/.test(t) || /^(kayit|yeni kayit)$/.test(t));
}

const isCancel = (t: string) => /^(iptal|vazgec|vazgectim|vazgeciyorum|istemiyorum)$/.test(t);
const isYes = (t: string) => /^(evet|e|olur|tamam|onayliyorum|onaylyorum|onaylyiorum|dogru|dogrudur|ok|kabul|kabul ediyorum)$/.test(t);
const isNo = (t: string) => /^(hayir|h|yok|olmaz|yanlis|degil|istemiyorum)$/.test(t);
const isSkip = (t: string) => /^(gec|atla|bilmiyorum|bilmiyom|yok|emin degilim)$/.test(t) || t === "";

export interface RegistrationDeps {
  wallet: WalletLookup;
}
let deps: RegistrationDeps | null = null;
export function setRegistrationDeps(d: RegistrationDeps | null): void {
  deps = d;
}

interface Ctx {
  db: PrismaClient;
  cloud: Messenger;
  brand: Brand;
  customer: Customer;
}

async function say(c: Ctx, body: string, buttons?: Buttons): Promise<void> {
  const to = addrOf(c.brand, c.customer, "whatsapp");
  if (!to || !(c.cloud.can?.(to[0]) ?? true)) return;
  try {
    const id = buttons ? await c.cloud.sendButtons(to[0], to[1], body, buttons) : await c.cloud.sendText(to[0], to[1], body);
    await recordOutbound(c.db, { brandId: c.brand.id, customerId: c.customer.id, type: "text", body, waMessageId: id });
  } catch (err) {
    await recordFailedOutbound(c.db, { brandId: c.brand.id, customerId: c.customer.id, type: "text", body, waMessageId: null }, (err as Error).message).catch(() => undefined);
  }
}

const btn = (id: string, title: string) => ({ id: `reg:${id}`, title });

const areaText = (r: Pick<Registration, "neighborhood" | "district">) => [r.neighborhood, r.district].filter(Boolean).join(", ");

export function summaryText(r: Pick<Registration, "name" | "address" | "neighborhood" | "district">): string {
  return `Bilgilerinizi kontrol edin:\n👤 ${r.name}\n🏠 ${r.address}\n📍 ${areaText(r) || "(mahalle/ilçe belirtilmedi)"}\n\nDoğru mu?`;
}

/** Adımın sorusunu gönderir (ilk soruşta ya da anlaşılmayan yanıttan sonra yeniden). */
async function ask(c: Ctx, r: Registration, prefix = ""): Promise<void> {
  const p = prefix ? `${prefix}\n\n` : "";
  switch (r.step) {
    case "OFFER":
      return say(c, `${p}Bu telefon numarasıyla herhangi bir kayıt bulunmuyor. Dilerseniz bu telefon numarasıyla kaydınızı açabiliriz.`, [btn("start", "Evet, kayıt aç"), btn("cancel", "Hayır")]);
    case "CONSENT": {
      const url = policyUrl();
      return say(c, `${p}Kaydınızı açabilmemiz için adınız, telefon numaranız ve adresiniz sadakat programı ve hizmet amacıyla işlenir.${url ? `\nAydınlatma metni: ${url}` : ""}\n\nKişisel verilerinizin bu amaçla işlenmesini onaylıyor musunuz?`, [btn("ok", "Onaylıyorum"), btn("cancel", "Vazgeç")]);
    }
    case "NAME":
      return say(c, `${p}Adınız ve soyadınız nedir?`);
    case "ADDRESS":
      return say(c, `${p}Adresinizi yazar mısınız? (cadde/sokak, bina ve daire numarası)`);
    case "AREA":
      return say(c, `${p}Mahalle ve ilçeniz nedir? Bilmiyorsanız "geç" yazabilirsiniz.`);
    case "AREA_CONFIRM":
      return say(c, `${p}Adresinize göre mahalleniz *${r.neighborhood}*, ilçeniz *${r.district}* görünüyor. Doğru mu?`, [btn("areayes", "Evet, doğru"), btn("areano", "Hayır, yazacağım")]);
    case "SUMMARY":
      return say(c, `${p}${summaryText(r)}`, [btn("confirm", "Evet, doğru"), btn("redo", "Düzelteceğim")]);
    case "MARKETING":
      return say(c, `${p}Son soru: Kampanya ve fırsatlardan haberdar olmanız için size mesaj göndermemizi onaylıyor musunuz? Onay vermeseniz de kaydınız açılır.`, [btn("mkyes", "Evet, onaylıyorum"), btn("mkno", "Hayır")]);
  }
}

async function move(c: Ctx, r: Registration, step: string, data: Partial<Registration> = {}, prefix = ""): Promise<Registration> {
  const next = await c.db.registration.update({ where: { id: r.id }, data: { ...data, step, promptedAt: new Date() } });
  await ask(c, next, prefix);
  return next;
}

async function cancel(c: Ctx, r: Registration, message = "Peki, kayıt işlemini iptal ettim. İstediğiniz zaman \"kayıt olmak istiyorum\" yazabilirsiniz."): Promise<void> {
  await c.db.registration.update({ where: { id: r.id }, data: { step: "CANCELLED" } });
  await say(c, message);
}

async function complete(c: Ctx, r: Registration, marketing: boolean | null): Promise<void> {
  const done = await c.db.registration.update({
    where: { id: r.id },
    data: { step: "DONE", completedAt: new Date(), marketingConsent: marketing, marketingAt: marketing === null ? null : new Date(), posStatus: "PENDING", posNextAt: null },
  });
  // Panelde de müşteri bilgisi hazır olsun (boş adı doldurur, adresi listeye ekler)
  if (!c.customer.name?.trim()) await c.db.customer.update({ where: { id: c.customer.id }, data: { name: done.name } });
  const full = [areaText(done) && !plainTr(done.address).includes(plainTr(done.neighborhood || " ")) ? areaText(done) : "", done.address].filter(Boolean).join(", ");
  await rememberAddress(c.db, c.customer.id, full, done.lat, done.lng);
  // Kampanya mesajı istemeyene puan hatırlatması da gitmez
  if (marketing === false) await c.db.customer.update({ where: { id: c.customer.id }, data: { pointsReminderOptOut: true } });
  const settings = await getSignupSettings(c.db);
  await say(c, settings.doneText);
}

async function active(db: PrismaClient, brandId: number, customerId: number, now = new Date()): Promise<Registration | null> {
  return db.registration.findFirst({ where: { brandId, customerId, step: { in: ACTIVE_STEPS }, updatedAt: { gte: new Date(now.getTime() - DROP_MS) } }, orderBy: { id: "desc" } });
}

export async function hasOpenRegistration(db: PrismaClient, brandId: number, customerId: number): Promise<boolean> {
  return !!(await active(db, brandId, customerId));
}

async function create(c: Ctx, step: string): Promise<Registration> {
  await c.db.registration.updateMany({ where: { brandId: c.brand.id, customerId: c.customer.id, step: { in: ACTIVE_STEPS } }, data: { step: "CANCELLED" } });
  return c.db.registration.create({ data: { brandId: c.brand.id, customerId: c.customer.id, step } });
}

/** Kayıt isteği: zaten kayıtlıysa söylenir ve puanı gösterilir; değilse KVKK onayıyla başlar. */
async function start(c: Ctx): Promise<void> {
  const found = deps ? await deps.wallet(c.brand.id, c.customer.waId) : null;
  if (found?.kind === "found") {
    await c.db.registration.updateMany({ where: { brandId: c.brand.id, customerId: c.customer.id, step: { in: ACTIVE_STEPS } }, data: { step: "CANCELLED" } });
    return say(c, `Bu telefon numarasıyla zaten kaydınız var. 🙂\n\n${walletText(found.customer, c.customer.name)}`);
  }
  // Bizde tamamlanmış ama POS'a henüz yazılmamış kayıt: tekrar sorulmaz
  const waiting = await c.db.registration.findFirst({ where: { brandId: c.brand.id, customerId: c.customer.id, step: "DONE", posStatus: { in: ["PENDING", "FAILED"] } } });
  if (waiting) return say(c, "Kayıt bilgileriniz elimizde, hesabınız hazırlanıyor. 🙂");
  const r = await create(c, "CONSENT");
  await ask(c, r);
  await markNoticeSent(c.db, c.customer.id);
}

/** Puan sorusunda kayıt bulunamadıysa kayıt teklif eder (kayıt açıksa). Teklif gittiyse true. */
export async function offerRegistration(db: PrismaClient, cloud: Messenger, brand: Brand, customer: Customer): Promise<boolean> {
  if (!(await getSignupSettings(db)).enabled) return false;
  const c = { db, cloud, brand, customer };
  const waiting = await db.registration.findFirst({ where: { brandId: brand.id, customerId: customer.id, step: "DONE", posStatus: { in: ["PENDING", "FAILED"] } } });
  if (waiting) {
    await say(c, "Kayıt bilgileriniz elimizde, hesabınız hazırlanıyor. Puanınızı biraz sonra tekrar sorabilirsiniz. 🙂");
    return true;
  }
  await ask(c, await create(c, "OFFER"));
  return true;
}

async function areaStep(c: Ctx, r: Registration, text: string): Promise<void> {
  const index = await loadAreaIndex(c.db);
  if (isSkip(plainTr(text))) {
    const guess = guessByStreet(index, r.address);
    if (guess) return void (await move(c, r, "AREA_CONFIRM", { neighborhood: guess.neighborhood, district: guess.district, areaVerified: false }));
    return void (await move(c, r, "SUMMARY", { neighborhood: "", district: "", city: "İstanbul", areaVerified: false }));
  }
  const known = findAreaInText(index, text);
  const data = known ? { neighborhood: known.neighborhood, district: known.district } : splitArea(text);
  await move(c, r, "SUMMARY", { ...data, city: "İstanbul", areaVerified: true });
}

/** Tanımadığımız mahalle yazımı: "X mahallesi, Y" ya da "X / Y" ise ikiye ayrılır, değilse tümü mahalle alanına yazılır. */
export function splitArea(text: string): Area {
  const clean = text.trim().replace(/\s+/g, " ").slice(0, 120);
  const parts = clean.split(/\s*[,/-]\s*/).filter(Boolean);
  if (parts.length >= 2) return { neighborhood: parts[0], district: parts[1] };
  const m = /^(.*?\bmah(?:\.|alle(?:si)?)?)\s+(.+)$/i.exec(clean);
  return m ? { neighborhood: m[1], district: m[2] } : { neighborhood: clean, district: "" };
}

async function addressStep(c: Ctx, r: Registration, address: string, loc?: { lat: number; lng: number }): Promise<void> {
  const index = await loadAreaIndex(c.db);
  const found = areaFromAddress(index, address);
  const base = { address: address.slice(0, 300), lat: loc?.lat ?? null, lng: loc?.lng ?? null };
  if (found) return void (await move(c, r, "SUMMARY", { ...base, neighborhood: found.neighborhood, district: found.district, city: "İstanbul", areaVerified: true }));
  await move(c, r, "AREA", base);
}

interface Raw {
  type?: string;
  text?: { body?: string };
  interactive?: { button_reply?: { id?: string }; list_reply?: { id?: string } };
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
}

/**
 * Gelen WhatsApp mesajı kayıt akışına aitse işler ve true döner. Kayıt kapalıysa, WhatsApp değilse ya da mesaj akışla ilgisizse false.
 * Hata fırlatmaz.
 */
export async function handleRegistration(db: PrismaClient, cloud: Messenger | null, brand: Brand, customer: Customer, message: Message, raw: unknown): Promise<boolean> {
  try {
    if (!cloud || message.channel !== "whatsapp" || !customer.waId) return false;
    const m = (raw ?? {}) as Raw;
    const reply = m.interactive?.button_reply?.id ?? m.interactive?.list_reply?.id ?? "";
    const isRegReply = reply.startsWith("reg:");
    if (!isRegReply && !(await getSignupSettings(db)).enabled) return false;
    const c: Ctx = { db, cloud, brand, customer };
    const text = message.type === "text" ? (m.text?.body ?? message.body ?? "").trim() : "";
    const t = plainTr(text);
    const r = await active(db, brand.id, customer.id);

    if (isRegReply) {
      if (!(await getSignupSettings(db)).enabled) return true;
      const action = reply.slice(4);
      if (!r) {
        if (action === "start") await start(c);
        return true;
      }
      if (action === "cancel") await cancel(c, r);
      else if (action === "start" && r.step === "OFFER") await start(c);
      else if (action === "ok" && r.step === "CONSENT") await move(c, r, "NAME", { consentAt: new Date(), consentVersion: CONSENT_VERSION }, "Teşekkürler ✅");
      else if (action === "areayes" && r.step === "AREA_CONFIRM") await move(c, r, "SUMMARY", { city: "İstanbul", areaVerified: true });
      else if (action === "areano" && r.step === "AREA_CONFIRM") await move(c, r, "AREA", { neighborhood: "", district: "" });
      else if (action === "confirm" && r.step === "SUMMARY") await move(c, r, "MARKETING");
      else if (action === "redo" && r.step === "SUMMARY") await move(c, r, "NAME", { name: "", address: "", neighborhood: "", district: "" }, "Baştan alalım.");
      else if ((action === "mkyes" || action === "mkno") && r.step === "MARKETING") await complete(c, r, action === "mkyes");
      else await ask(c, r); // eski mesajdaki düğme: sıradaki soru yeniden gösterilir
      return true;
    }

    if (message.type === "text" && isSignupRequest(text)) {
      if (r && !["OFFER", "CONSENT"].includes(r.step)) await ask(c, r, "Kaydınız yarım kalmıştı, kaldığımız yerden devam edelim.");
      else await start(c);
      return true;
    }
    if (!r) return false;
    if (message.type === "order") return false;

    if (r.step === "OFFER") {
      // Teklife yazıyla yanıt: evet/hayır dışındaki mesajlar normal akışa gider
      if (message.type === "text" && isYes(t)) await start(c);
      else if (message.type === "text" && isNo(t)) await cancel(c, r);
      else return false;
      return true;
    }
    if (message.type === "text" && isCancel(t) && r.step !== "MARKETING") {
      await cancel(c, r);
      return true;
    }
    // Kayıt sürerken puan sorusu normal yanıtını alır (kayıt adımı beklemede kalır)
    if (message.type === "text" && isPointsQuestion(text)) return false;

    if (r.step === "CONSENT") {
      if (isYes(t)) await move(c, r, "NAME", { consentAt: new Date(), consentVersion: CONSENT_VERSION }, "Teşekkürler ✅");
      else if (isNo(t)) await cancel(c, r);
      else await ask(c, r);
    } else if (r.step === "NAME") {
      const name = text.replace(/\s+/g, " ");
      if (name.length < 3 || name.length > 80 || !/\p{L}{2}/u.test(name) || /^(merhaba|selam|evet|hayir|hayır|tamam|ok)$/i.test(name)) await ask(c, r, "Adınızı ve soyadınızı yazar mısınız?");
      else await move(c, r, "ADDRESS", { name });
    } else if (r.step === "ADDRESS") {
      if (m.type === "location" && typeof m.location?.latitude === "number" && typeof m.location.longitude === "number") {
        const label = [m.location.name, m.location.address].filter(Boolean).join(", ") || `Konum: ${m.location.latitude.toFixed(5)}, ${m.location.longitude.toFixed(5)}`;
        await addressStep(c, r, label, { lat: m.location.latitude, lng: m.location.longitude });
      } else if (text.length >= 8) await addressStep(c, r, text);
      else await ask(c, r, "Adres çok kısa görünüyor.");
    } else if (r.step === "AREA") {
      if (message.type === "text") await areaStep(c, r, text);
      else await ask(c, r);
    } else if (r.step === "AREA_CONFIRM") {
      if (isYes(t)) await move(c, r, "SUMMARY", { city: "İstanbul", areaVerified: true });
      else if (isNo(t)) await move(c, r, "AREA", { neighborhood: "", district: "" });
      else if (message.type === "text") await areaStep(c, r, text); // doğrusunu yazdı
      else await ask(c, r);
    } else if (r.step === "SUMMARY") {
      if (isYes(t)) await move(c, r, "MARKETING");
      else if (isNo(t)) await move(c, r, "NAME", { name: "", address: "", neighborhood: "", district: "" }, "Baştan alalım.");
      else await ask(c, r);
    } else if (r.step === "MARKETING") {
      if (isYes(t)) await complete(c, r, true);
      else if (isNo(t)) await complete(c, r, false);
      else await ask(c, r);
    }
    return true;
  } catch (err) {
    logger.warn({ err: (err as Error).message, messageId: message.id }, "Kayıt akışı mesajı işlenemedi");
    return false;
  }
}

/**
 * Yanıtsız kalan kayıtlar: mahalle/ilçe sorulurken yanıt yoksa sokaktan tahmin edilip (doğrulanmadı) kampanya sorusuna geçilir; özet yanıtsızsa
 * kampanya sorusuna geçilir; kampanya sorusu yanıtsızsa kayıt izinsiz tamamlanır. Daha erken adımlar 24 saat sonra sessizce düşer. Hata fırlatmaz.
 */
export async function runRegistrationTimeouts(db: PrismaClient, cloud: Messenger | null, now = new Date()): Promise<number> {
  if (!cloud || !(await getSignupSettings(db)).enabled) return 0;
  await db.registration.updateMany({ where: { step: { in: ["OFFER", "CONSENT", "NAME", "ADDRESS"] }, promptedAt: { lt: new Date(now.getTime() - DROP_MS) } }, data: { step: "CANCELLED" } });
  const idle = await db.registration.findMany({ where: { step: { in: ["AREA", "AREA_CONFIRM", "SUMMARY", "MARKETING"] }, promptedAt: { lt: new Date(now.getTime() - IDLE_MS) } }, include: { customer: true }, take: 50 });
  let n = 0;
  for (const row of idle) {
    try {
      const brand = await db.brand.findUnique({ where: { id: row.brandId } });
      if (!brand) continue;
      const { customer, ...r } = row;
      const c: Ctx = { db, cloud, brand, customer };
      if (r.step === "MARKETING") await complete(c, r, null);
      else {
        let data: Partial<Registration> = { city: "İstanbul" };
        if (r.step === "AREA") {
          const guess = guessByStreet(await loadAreaIndex(db), r.address);
          data = { ...data, neighborhood: guess?.neighborhood ?? "", district: guess?.district ?? "", areaVerified: false };
        }
        await move(c, r, "MARKETING", data);
      }
      n++;
    } catch (err) {
      logger.warn({ registrationId: row.id, err: (err as Error).message }, "Yanıtsız kayıt ilerletilemedi");
    }
  }
  return n;
}
