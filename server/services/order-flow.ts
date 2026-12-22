import type { Brand, Customer, Message, Order, PrismaClient } from "@prisma/client";
import { logger } from "../lib/logger";
import { formatTRY } from "../../shared/money";
import { markNoticeSent, noticeLine, policyUrl } from "./notice";
import { rememberAddress } from "./addresses";
import { applyAnswer, applyGate, needsOptions, nextQuestion, parseChoiceText, type Question } from "./options";
import { orderVars, renderTemplate, templateFor, type MessageKey, type TemplateVars } from "./order-messages";
import { recordFailedOutbound, recordOutbound } from "./outbound";
import { apiDiscountsActive, orderCampaignAvailable, orderDiscount, paymentPercent } from "./discount";
import { ET_TANDIR_CAMPAIGN } from "../../shared/campaigns";
import { getMinBasket, sendMinBasketNotice } from "./hours";
import { itemLines } from "./order-edit";
import { findMergeTarget, mergeOrderInto } from "./order-merge";
import { requestPosLookup } from "./pos-bridge";
import { addrOf, type Address, type Messenger } from "./messenger";
import { hasSelection, introText, parseLoyalty, remainingChoices, selectionSummary, serializeLoyalty, type LoyaltyOffer, type LoyaltyState } from "./loyalty";
import type { ApiSelection } from "./suitable-api";

/** Müşteri bu süreden sonra yazarsa eski yarım sipariş artık beklemede sayılmaz (personel elle tamamlar). */
export const OPEN_ORDER_WINDOW_MS = 3 * 60 * 60 * 1000;
const ADDRESS_MIN_LENGTH = 8;

type FullOrder = Order & { brand: Brand; customer: Customer };

/** Düğme/liste yanıtlarının kimlikleri: kimlik hangi siparişe ait olduğunu da taşır, böylece eski mesajdaki düğme yanlış siparişe işlemez. */
export const payId = (orderId: number, paymentTypeId: number) => `pay:${orderId}:${paymentTypeId}`;
export const addrId = (orderId: number, choice: number | "new") => `addr:${orderId}:${choice}`;
export const optId = (orderId: number, itemId: number, groupId: number, choiceId: number) => `opt:${orderId}:${itemId}:${groupId}:${choiceId}`;
/** "Olduğu gibi" / "Seçenekleri göster" düğmeleri */
export const gateId = (orderId: number, itemId: number, wanted: boolean) => `optg:${orderId}:${itemId}:${wanted ? "yes" : "no"}`;
export const kvkkId = (orderId: number, choice: "ok" | "text") => `kvkk:${orderId}:${choice}`;
/** "Siparişime ekle" / "Ayrı sipariş" düğmeleri (yeni sepet, yola çıkmamış açık sipariş varken) */
export const mergeId = (orderId: number, choice: "yes" | "no") => `merge:${orderId}:${choice}`;

/** Müşteriden yanıt beklenen aşamalar (açık siparişe ekleme, KVKK bilgilendirme onayı, seçenek, ödeme, adres). */
export const WAITING_STAGES = ["AWAITING_MERGE", "AWAITING_NOTICE", "AWAITING_OPTIONS", "AWAITING_PAYMENT", "AWAITING_ADDRESS", "AWAITING_LOYALTY"];
/** Müşteri "ekle" dedi ama sipariş bu arada yola çıktı */
const MERGE_LATE_TEXT = "Önceki siparişiniz yola çıktığı için bu ürünleri ona ekleyemedik; ayrı sipariş olarak devam ediyoruz.";
/** "Okudum, devam" butonu yerine yazıyla onay */
const ACK_TEXT = /^(okudum|tamam|onay(l[ıi]yorum)?|devam|evet|ok)\b/i;
const NOTICE_STEP_KEY = "kvkk.noticeStep";

/** İlk siparişte KVKK bilgilendirme onayı sorulsun mu (İşletme/KVKK sayfasından kapatılabilir; varsayılan açık). */
export async function noticeStepEnabled(db: PrismaClient): Promise<boolean> {
  return (await db.setting.findUnique({ where: { key: NOTICE_STEP_KEY } }))?.value !== "off";
}

export async function setNoticeStep(db: PrismaClient, enabled: boolean): Promise<void> {
  await db.setting.upsert({ where: { key: NOTICE_STEP_KEY }, create: { key: NOTICE_STEP_KEY, value: enabled ? "on" : "off" }, update: { value: enabled ? "on" : "off" } });
}

export { addressKey, rememberAddress } from "./addresses";

async function load(db: PrismaClient, orderId: number): Promise<FullOrder | null> {
  return db.order.findUnique({ where: { id: orderId }, include: { brand: true, customer: true } });
}

/** Siparişin geldiği kanalda müşteriye ulaşacak adres (WhatsApp: [numara kimliği, telefon]; Telegram: ["tg:<marka>", sohbet]). */
const addr = (o: FullOrder): Address => addrOf(o.brand, o.customer, o.channel)!;

function canSend(cloud: Messenger | null, o: FullOrder): cloud is Messenger {
  const a = addrOf(o.brand, o.customer, o.channel);
  return !!cloud && !!a && (cloud.can?.(a[0]) ?? true);
}

async function render(db: PrismaClient, o: FullOrder, key: MessageKey, extra: TemplateVars = {}): Promise<string> {
  return renderTemplate(await templateFor(db, o.brand.code, key), { ...orderVars(o, o.customer), ...extra });
}

async function log(db: PrismaClient, o: FullOrder, type: "text" | "catalog", body: string, id: string | null) {
  await recordOutbound(db, { brandId: o.brandId, customerId: o.customerId, type, body, waMessageId: id, orderId: o.id, channel: o.channel });
  // Müşteriye soru gitti: yanıt bekleme süresi buradan başlar (yanıt gelmezse hatırlatma, sonra iptal; bkz. order-timeouts)
  await db.order.update({ where: { id: o.id }, data: { promptedAt: new Date(), reminderSentAt: null } });
}

/** Müşterinin yanıt vermediği soruyu (seçenek, ödeme ya da adres) yeniden gönderir. */
export async function resendPendingQuestion(db: PrismaClient, cloud: Messenger | null, orderId: number): Promise<void> {
  const order = await load(db, orderId);
  if (!order || order.status !== "NEW") return;
  if (order.stage === "AWAITING_MERGE" || order.stage === "AWAITING_NOTICE" || order.stage === "AWAITING_OPTIONS" || order.stage === "AWAITING_PAYMENT") return startOrderConversation(db, cloud, orderId);
  if (order.stage === "AWAITING_ADDRESS") return askAddress(db, cloud, order);
  if (order.stage === "AWAITING_LOYALTY") return resendLoyalty(db, cloud, order);
}

/**
 * Siparişin bir sonraki adımını müşteriye sorar: önce (varsa) seçenek soruları, sonra ödeme şekli (kayıtlı ödeme şekli yoksa doğrudan adres).
 * Aynı adımı tekrar sormak güvenlidir (müşteri yazı yazarsa ya da eski bir düğmeye basarsa çağrılır).
 */
export async function startOrderConversation(db: PrismaClient, cloud: Messenger | null, orderId: number): Promise<void> {
  try {
    let order = await load(db, orderId);
    if (!order || order.stage === "READY") return;
    // Müşterinin POS'taki kaydı (adresleri) arka planda istenir; adres sorusuna gelene kadar eklenti getirir
    // (Suitable API yönteminde eklenti çalışmaz; müşteri adresleri API'den alınır, boşuna sorgu kuyruğu oluşturulmaz)
    if ((await db.setting.findUnique({ where: { key: "pos.writeMode" } }))?.value !== "api") await requestPosLookup(db, order.customer.waId).catch(() => undefined);
    if (order.stage === "AWAITING_MERGE") return await askMerge(db, cloud, order);

    // İlk siparişte KVKK bilgilendirmesi: müşteri "Okudum, devam" deyince sipariş adımları başlar (bir kez sorulur)
    if (order.stage !== "AWAITING_ADDRESS" && !order.customer.noticeAckAt && policyUrl() && (await noticeStepEnabled(db))) {
      if (order.stage !== "AWAITING_NOTICE") await db.order.update({ where: { id: order.id }, data: { stage: "AWAITING_NOTICE" } });
      return await askNotice(db, cloud, (await load(db, orderId))!);
    }
    if (order.stage === "AWAITING_NOTICE") {
      await db.order.update({ where: { id: order.id }, data: { stage: await firstStage(db, order.id) } });
      order = (await load(db, orderId))!;
    }

    if (order.stage === "AWAITING_OPTIONS") {
      const question = await nextQuestion(db, order.id);
      if (question) return await askOption(db, cloud, order, question);
      if (order.mergeIntoId) return await completeMerge(db, cloud, order); // "Siparişime ekle": seçenekler bitti, ürünler açık siparişe taşınır
      await db.order.update({ where: { id: order.id }, data: { stage: "AWAITING_PAYMENT" } }); // soru kalmadı
      order = (await load(db, orderId))!;
    }

    const types = await db.paymentType.findMany({ where: { brandId: order.brandId, enabled: true }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }], take: 10 });
    if (!types.length) {
      await db.order.update({ where: { id: order.id }, data: { stage: "AWAITING_ADDRESS" } });
      return askAddress(db, cloud, (await load(db, orderId))!);
    }
    await db.order.update({ where: { id: order.id }, data: { stage: "AWAITING_PAYMENT" } });
    if (!canSend(cloud, order)) return;
    const kvkk = await noticeLine(db, order.customer); // ilk temasta aydınlatma metni bağlantısı
    const apiOn = await apiDiscountsActive(db); // POS kampanyaları kullanılırken ödeme şekline bağlı indirim yazılmaz
    const base = await render(db, order, "NEW", { kvkk });
    // Kampanya bu sepete uygunsa ödeme sorusunda söylenir (nakit/kart seçilirse uygulanır)
    const body = (await orderCampaignAvailable(db, order.id)) ? `${base}

🎉 ${ET_TANDIR_CAMPAIGN.name}: nakit veya kapıda kredi kartıyla ödemede siparişinizdeki ${ET_TANDIR_CAMPAIGN.category} ürünlerine %${ET_TANDIR_CAMPAIGN.percent} indirim uygulanır.` : base;
    const id = await cloud.sendList(...addr(order), {
      body,
      buttonText: "Ödeme şekli seç",
      rows: types.map((t) => ({ id: payId(order.id, t.id), title: t.name, description: t.discountPercent > 0 && !apiOn ? `%${t.discountPercent} indirimli` : undefined })),
    });
    await log(db, order, "text", body, id);
    if (kvkk) await markNoticeSent(db, order.customerId);
  } catch (err) {
    const o = await load(db, orderId).catch(() => null);
    if (o) await reportFailure(db, o, "Ödeme şekli sorusu", "", err);
    else logger.warn({ err: (err as Error).message, orderId }, "Ödeme sorusu gönderilemedi");
  }
}

/** Sepetin ilk adımı: ürünlerden birine seçenek grubu bağlıysa seçenek soruları, yoksa ödeme şekli. */
async function firstStage(db: PrismaClient, orderId: number): Promise<"AWAITING_OPTIONS" | "AWAITING_PAYMENT"> {
  const items = await db.orderItem.findMany({ where: { orderId }, select: { productId: true } });
  return (await needsOptions(db, items.map((i) => i.productId).filter((id): id is number => id !== null))) ? "AWAITING_OPTIONS" : "AWAITING_PAYMENT";
}

/**
 * Yeni sepet geldi: müşterinin yola çıkmamış açık siparişi varsa önce "Bu ürünleri siparişinize ekleyelim mi?" sorulur,
 * yoksa normal akış (seçenek, ödeme, adres) başlar.
 */
export async function offerMergeOrStart(db: PrismaClient, cloud: Messenger | null, orderId: number): Promise<void> {
  try {
    const order = await load(db, orderId);
    if (!order || order.status !== "NEW" || order.stage === "READY") return;
    if (canSend(cloud, order) && (await findMergeTarget(db, order.brandId, order.customerId, order.id, new Date(), order.channel))) {
      await db.order.update({ where: { id: order.id }, data: { stage: "AWAITING_MERGE" } });
      return await askMerge(db, cloud, (await load(db, orderId))!);
    }
  } catch (err) {
    logger.warn({ err: (err as Error).message, orderId }, "Siparişe ekleme denetlenemedi");
  }
  await startOrderConversation(db, cloud, orderId);
}

/** "Siparişime ekle" / "Ayrı sipariş" sorusu. Açık sipariş kalmadıysa (yola çıktı) ya da düğme gönderilemezse ayrı sipariş olarak devam edilir. */
async function askMerge(db: PrismaClient, cloud: Messenger | null, order: FullOrder): Promise<void> {
  const target = await findMergeTarget(db, order.brandId, order.customerId, order.id, new Date(), order.channel);
  if (!target) return continueSeparately(db, cloud, order);
  if (!canSend(cloud, order)) return;
  const items = await db.orderItem.findMany({ where: { orderId: order.id }, orderBy: { id: "asc" }, include: { options: { orderBy: { id: "asc" } } } });
  const body = renderTemplate(await templateFor(db, order.brand.code, "MERGE_ASK"), { ...orderVars(order, order.customer), no: target.id, urunler: itemLines(items) });
  try {
    const id = await cloud.sendButtons(...addr(order), body, [
      { id: mergeId(order.id, "yes"), title: "Siparişime ekle ➕" },
      { id: mergeId(order.id, "no"), title: "Ayrı sipariş" },
    ]);
    await log(db, order, "text", body, id);
  } catch (err) {
    await reportFailure(db, order, "Siparişe ekleme sorusu", body, err);
    await continueSeparately(db, cloud, order);
  }
}

async function tell(db: PrismaClient, cloud: Messenger | null, order: FullOrder, text: string): Promise<void> {
  if (!canSend(cloud, order)) return;
  try {
    const id = await cloud.sendText(...addr(order), text);
    await log(db, order, "text", text, id);
  } catch (err) {
    await reportFailure(db, order, "Bilgi mesajı", text, err);
  }
}

/** Ayrı sipariş: normal akış. Sepet tek başına minimum tutarın altındaysa (ekleme için kabul edilmişti) sipariş açılmaz. */
async function continueSeparately(db: PrismaClient, cloud: Messenger | null, order: FullOrder): Promise<void> {
  const minKurus = await getMinBasket(db, order.brand.code);
  if (minKurus > 0 && order.totalKurus < minKurus) {
    await db.order.update({ where: { id: order.id }, data: { status: "CANCELLED", mergeIntoId: null } });
    await db.orderChange.create({ data: { orderId: order.id, text: "Ayrı sipariş minimum sepet tutarının altında kaldı, otomatik iptal edildi" } });
    return sendMinBasketNotice(db, cloud, order.brand, order.customer, order.totalKurus, minKurus);
  }
  await db.order.update({ where: { id: order.id }, data: { stage: await firstStage(db, order.id), mergeIntoId: null } });
  await startOrderConversation(db, cloud, order.id);
}

async function answerMerge(db: PrismaClient, cloud: Messenger | null, order: FullOrder, add: boolean): Promise<void> {
  if (!add) return continueSeparately(db, cloud, order);
  const target = await findMergeTarget(db, order.brandId, order.customerId, order.id, new Date(), order.channel);
  if (!target) {
    await tell(db, cloud, order, MERGE_LATE_TEXT);
    return continueSeparately(db, cloud, order);
  }
  // Seçenekli ürün varsa önce sorular (sepette zaten mesaj olduğu için ilk soru "siparişinizi aldık" demez), bitince taşınır
  const options = (await firstStage(db, order.id)) === "AWAITING_OPTIONS";
  await db.order.update({ where: { id: order.id }, data: { mergeIntoId: target.id, ...(options ? { stage: "AWAITING_OPTIONS" } : {}) } });
  if (options) return startOrderConversation(db, cloud, order.id);
  return completeMerge(db, cloud, (await load(db, order.id))!);
}

/** Ürünleri açık siparişe taşır, müşteriye güncel özeti gönderir. Sipariş bu arada yola çıktıysa ayrı sipariş olarak devam eder. */
async function completeMerge(db: PrismaClient, cloud: Messenger | null, order: FullOrder): Promise<void> {
  const targetId = order.mergeIntoId;
  const merged = targetId ? await mergeOrderInto(db, order.id, targetId) : null;
  if (!targetId || !merged) {
    await tell(db, cloud, order, MERGE_LATE_TEXT);
    return continueSeparately(db, cloud, (await load(db, order.id))!);
  }
  const target = await db.order.findUnique({ where: { id: targetId }, include: { brand: true, customer: true, items: { orderBy: { id: "asc" }, include: { options: { orderBy: { id: "asc" } } } } } });
  if (!target || !canSend(cloud, target)) return;
  const body = renderTemplate(await templateFor(db, target.brand.code, "MERGE_DONE"), { ...orderVars(target, target.customer), urunler: itemLines(target.items) });
  try {
    const id = await cloud.sendText(...addr(target), body);
    await recordOutbound(db, { brandId: target.brandId, customerId: target.customerId, type: "text", body, waMessageId: id, orderId: target.id });
  } catch (err) {
    await reportFailure(db, target, "Ekleme onayı", body, err);
  }
}

/** KVKK bilgilendirmesi: aydınlatma metni bağlantısı + "Okudum, devam" / "KVKK Metni" düğmeleri (düğme gönderilemezse yazıyla onay istenir). */
async function askNotice(db: PrismaClient, cloud: Messenger | null, order: FullOrder): Promise<void> {
  if (!canSend(cloud, order)) return;
  const [phoneId, to] = addr(order);
  const body = await render(db, order, "KVKK_NOTICE", { link: policyUrl() ?? "" });
  try {
    const id = await cloud.sendButtons(phoneId, to, body, [
      { id: kvkkId(order.id, "ok"), title: "Okudum, devam ✅" },
      { id: kvkkId(order.id, "text"), title: "KVKK Metni 📄" },
    ]);
    await log(db, order, "text", body, id);
    await markNoticeSent(db, order.customerId);
  } catch (err) {
    await reportFailure(db, order, "KVKK bilgilendirmesi (düğme)", body, err);
    const text = `${body}\n\nDevam etmek için "okudum" yazmanız yeterli.`;
    try {
      const id = await cloud.sendText(phoneId, to, text);
      await log(db, order, "text", text, id);
      await markNoticeSent(db, order.customerId);
    } catch (err2) {
      await reportFailure(db, order, "KVKK bilgilendirmesi", text, err2);
    }
  }
}

/** "Okudum, devam": müşterinin bilgilendirmeyi okuduğu kaydedilir, sipariş adımlarına geçilir. */
async function acknowledgeNotice(db: PrismaClient, cloud: Messenger | null, order: FullOrder): Promise<void> {
  const now = new Date();
  await db.customer.update({ where: { id: order.customerId }, data: { noticeAckAt: now, noticeSentAt: order.customer.noticeSentAt ?? now } });
  await startOrderConversation(db, cloud, order.id);
}

/**
 * Bir seçenek sorusunu gönderir. İlk soruda "siparişinizi aldık" karşılaması ve (ilk temasta) aydınlatma bağlantısı eklenir.
 * - gate: "Olduğu gibi" / "Seçenekleri göster" düğmeleri (isteğe bağlı seçenekler yalnız istenirse sorulur)
 * - tek seçim: liste (+ isteğe bağlıysa "Hiçbiri")
 * - çoklu seçim: seçilmemişlerin listesi + "Bitti" (ilk seçimden önce isteğe bağlıysa "Hiçbiri"); her seçimde yeniden gelir
 */
async function askOption(db: PrismaClient, cloud: Messenger | null, order: FullOrder, question: Question): Promise<void> {
  if (!canSend(cloud, order)) return;
  const first = (await db.message.count({ where: { orderId: order.id, direction: "OUT" } })) === 0;
  const kvkk = first ? await noticeLine(db, order.customer) : "";
  const { item } = question;
  const what = `${item.name}${item.quantity > 1 ? ` (${item.quantity} adet)` : ""}`;
  const opening = first ? `Siparişinizi aldık (No: ${order.id}).` : "";
  const [phoneId, to] = addr(order);

  if (question.kind === "gate") {
    const body = [opening, `${what} için değişiklik ister misiniz?\n(${question.groups.map((g) => g.name).join(", ")})`, kvkk].filter(Boolean).join("\n\n");
    try {
      const id = await cloud.sendButtons(phoneId, to, body, [
        { id: gateId(order.id, item.id, false), title: "Olduğu gibi ✅" },
        { id: gateId(order.id, item.id, true), title: "Seçenekleri göster" },
      ]);
      await log(db, order, "text", body, id);
      if (kvkk) await markNoticeSent(db, order.customerId);
    } catch (err) {
      await reportFailure(db, order, "Seçenek sorusu", body, err);
    }
    return;
  }

  const { group, picked } = question;
  const multi = group.maxSelect > 1;
  const ask = multi ? `${what} için "${group.name}" seçin (en fazla ${group.maxSelect}):` : `${what} için "${group.name}" seçin:`;
  // Numaralı liste: müşteri listeden tek tek seçebilir ya da tek mesajla yazabilir ("1 3 5" / "mantar sucuk")
  const numbered = group.choices.map((c, i) => `${i + 1}. ${c.name}${c.extraKurus > 0 ? ` (+${formatTRY(c.extraKurus)})` : ""}`).join("\n");
  const how = multi ? `Birden fazlasını tek mesajla yazabilirsiniz: örn. "1 3" ya da "${group.choices.slice(0, 2).map((c) => c.name.toLocaleLowerCase("tr")).join(" ")}".` : "";
  const so = picked.length ? `Seçilenler: ${picked.join(", ")}` : !group.required ? "İstemiyorsanız \"yok\" yazın ya da listeden \"Eklemeden devam\" seçin." : "";
  const body = [opening, ask, numbered, how, so, kvkk].filter(Boolean).join("\n\n");
  const rows: { id: string; title: string; description?: string }[] = group.choices
    .filter((c) => !picked.includes(c.name))
    .map((c) => ({ id: optId(order.id, item.id, group.id, c.id), title: c.name, description: c.extraKurus > 0 ? `+${formatTRY(c.extraKurus)}` : undefined }));
  if (multi && picked.length) rows.push({ id: optId(order.id, item.id, group.id, 0), title: "Bitti ✅" });
  else if (!group.required) rows.push({ id: optId(order.id, item.id, group.id, 0), title: "Eklemeden devam ➡", description: "Bu gruptan bir şey seçmeden geç" });
  try {
    const id = await cloud.sendList(phoneId, to, { body, buttonText: "Seçim yap", rows });
    await log(db, order, "text", body, id);
    if (kvkk) await markNoticeSent(db, order.customerId);
  } catch (err) {
    await reportFailure(db, order, "Seçenek sorusu", body, err);
  }
}

/**
 * Seçenek sorusuna liste yerine yazıyla cevap: "1 3 5", "kavurma mantar sucuk", "yok". Tanınanlar işlenir (çoklu seçimde grup tamamlanır),
 * müşteriye ne anlaşıldığı yazılır; hiçbir şey tanınmazsa soru yeniden sorulur.
 */
async function answerOptionText(db: PrismaClient, cloud: Messenger | null, order: FullOrder, text: string): Promise<void> {
  const q = await nextQuestion(db, order.id);
  if (!q || q.kind !== "group" || !text) return await startOrderConversation(db, cloud, order.id);
  const { item, group } = q;
  const parsed = parseChoiceText(text, group.choices);
  const multi = group.maxSelect > 1;
  let note = "";
  if (parsed.none) {
    if (group.required) note = `"${group.name}" seçimi gerekli; lütfen en az birini seçin.`;
    else {
      await applyAnswer(db, order.id, item.id, group.id, 0);
      note = `${group.name}: eklenmedi.`;
    }
  } else if (parsed.matched.length) {
    const room = multi ? Math.max(0, group.maxSelect - q.picked.length) : 1;
    const chosen = parsed.matched.filter((c) => !q.picked.includes(c.name)).slice(0, room);
    for (const c of chosen) await applyAnswer(db, order.id, item.id, group.id, c.id);
    if (multi) await applyAnswer(db, order.id, item.id, group.id, 0); // tek mesajla yazılan çoklu seçim grubu bitirir
    const skipped = parsed.matched.length - chosen.length;
    note = [
      `✅ ${group.name}: ${[...(multi ? q.picked : []), ...chosen.map((c) => c.name)].join(", ")}`,
      skipped > 0 ? (multi ? `En fazla ${group.maxSelect} seçilebildiği için ${skipped} tanesi eklenmedi.` : "Bu soruda tek seçim yapılabildiği için ilki alındı.") : "",
      parsed.unknown.length ? `Anlaşılamayan: ${parsed.unknown.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  } else {
    note = `Yazdığınızı seçeneklerle eşleştiremedim${parsed.unknown.length ? ` (${parsed.unknown.join(", ")})` : ""}. Listeden seçebilir ya da numarasını yazabilirsiniz.`;
  }
  if (note && canSend(cloud, order)) {
    try {
      const id = await cloud.sendText(...addr(order), note);
      await log(db, order, "text", note, id);
    } catch (err) {
      await reportFailure(db, order, "Seçenek onayı", note, err);
    }
  }
  await startOrderConversation(db, cloud, order.id);
}

/** Gönderilemeyen mesajı günlüğe ve yazışmaya (kırmızı "gitmedi" + sebep) kaydeder. */
async function reportFailure(db: PrismaClient, o: FullOrder, what: string, body: string, err: unknown): Promise<void> {
  const reason = (err as Error).message ?? String(err);
  logger.warn({ orderId: o.id, what, err: reason }, "Müşteriye mesaj gönderilemedi");
  await recordFailedOutbound(db, { brandId: o.brandId, customerId: o.customerId, type: "text", body, waMessageId: null, orderId: o.id, channel: o.channel }, `${what}: ${reason}`).catch(() => undefined);
}

let customerLookup: ((orderId: number) => Promise<unknown>) | null = null;
/** Adres sorulmadan önce çağrılır (Suitable müşteri sorgusu); API yöntemi kapalıysa ya da yetki yoksa kendisi atlar. */
export function setCustomerLookup(fn: ((orderId: number) => Promise<unknown>) | null): void {
  customerLookup = fn;
}

/** Adres soru mesajı: kayıtlı adres(ler)e göre düğme/liste; olmazsa ya da gönderilemezse düz metinle adres ister (akış asla susmaz). */
async function askAddress(db: PrismaClient, cloud: Messenger | null, order: FullOrder): Promise<void> {
  if (!canSend(cloud, order)) return;
  // Suitable'da kayıtlı adresleri (varsa) müşterinin listesine ekler; hata/yetki yoksa sessizce atlanır
  if (customerLookup) await customerLookup(order.id).catch(() => undefined);
  const [phoneId, to] = addr(order);
  const saved = await db.customerAddress.findMany({ where: { customerId: order.customerId }, orderBy: [{ lastUsedAt: "desc" }, { id: "desc" }], take: 9 });

  if (saved.length > 0) {
    let body = "";
    try {
      if (saved.length === 1) {
        body = renderTemplate(await templateFor(db, order.brand.code, "CONFIRM_ADDRESS"), { ...orderVars(order, order.customer), adres: saved[0].text });
        const id = await cloud.sendButtons(phoneId, to, body, [
          { id: addrId(order.id, saved[0].id), title: "Evet, bu adres" },
          { id: addrId(order.id, "new"), title: "Yeni adres" },
        ]);
        await log(db, order, "text", body, id);
      } else {
        body = await render(db, order, "CHOOSE_ADDRESS");
        const rows = [
          ...saved.map((a, i) => ({ id: addrId(order.id, a.id), title: `Adres ${i + 1}`, description: a.text })),
          { id: addrId(order.id, "new"), title: "Yeni adres" },
        ];
        const id = await cloud.sendList(phoneId, to, { body, buttonText: "Adres seç", rows });
        await log(db, order, "text", body, id);
      }
      return;
    } catch (err) {
      await reportFailure(db, order, "Kayıtlı adres sorusu (düğme/liste)", body, err);
      // aşağıda düz metinle adres istenir
    }
  }
  const body = await render(db, order, "ASK_ADDRESS");
  try {
    const id = await cloud.sendText(phoneId, to, body);
    await log(db, order, "text", body, id);
  } catch (err) {
    await reportFailure(db, order, "Adres isteme", body, err);
  }
}

/** Müşterinin kupon/puan/hediye haklarını sunan ve indirimini hesaplayan sağlayıcı (Suitable API yöntemi; yoksa ya da kullanılabilir hak yoksa akışa hiç girilmez). */
export interface LoyaltyProvider {
  options(orderId: number): Promise<LoyaltyOffer | null>;
  preview(orderId: number, sel: ApiSelection): Promise<{ ok: true; campaignKurus: number; loyaltyKurus: number; pointsUsed: number } | { ok: false; reason: string }>;
}
let loyaltyProvider: LoyaltyProvider | null = null;
export function setLoyaltyProvider(p: LoyaltyProvider | null): void {
  loyaltyProvider = p;
}
export const loyId = (orderId: number, choice: string) => `loy:${orderId}:${choice}`;

/** Ödeme ve adres tamam: kullanılabilir kupon/puan varsa önce onu sorar; yoksa sipariş hazır olur (panelde sesli uyarı), müşteriye onay gider, adres müşteriye kaydedilir. */
async function finish(db: PrismaClient, cloud: Messenger | null, orderId: number, address: { text: string; lat?: number | null; lng?: number | null }): Promise<void> {
  await db.order.update({ where: { id: orderId }, data: { address: address.text, lat: address.lat ?? null, lng: address.lng ?? null } });
  const order = (await load(db, orderId))!;
  await rememberAddress(db, order.customerId, address.text, address.lat, address.lng);
  if (await offerLoyalty(db, cloud, order)) return;
  await completeOrder(db, cloud, orderId);
}

async function completeOrder(db: PrismaClient, cloud: Messenger | null, orderId: number): Promise<void> {
  await db.order.update({ where: { id: orderId }, data: { stage: "READY" } });
  const order = (await load(db, orderId))!;
  if (!canSend(cloud, order)) return;
  const body = await render(db, order, "CONFIRMED");
  const id = await cloud.sendText(...addr(order), body);
  await log(db, order, "text", body, id);
}

/** Kullanılabilir hak varsa "kullanmak ister misiniz?" listesini gönderir ve true döner (sipariş AWAITING_LOYALTY'de bekler). */
async function offerLoyalty(db: PrismaClient, cloud: Messenger | null, order: FullOrder): Promise<boolean> {
  if (!loyaltyProvider || !canSend(cloud, order)) return false;
  try {
    const offer = await loyaltyProvider.options(order.id);
    if (!offer) return false;
    const state: LoyaltyState = { offer, sel: {}, discountKurus: 0 };
    await db.order.update({ where: { id: order.id }, data: { stage: "AWAITING_LOYALTY", loyaltyJson: serializeLoyalty(state) } });
    await askLoyalty(db, cloud, (await load(db, order.id))!, state, `${introText(state, order.customer.name)}\n\nSiparişinizde şu an ödenecek tutar: ${formatTRY(order.totalKurus - order.discountKurus)}`);
    return true;
  } catch (err) {
    logger.warn({ err: (err as Error).message, orderId: order.id }, "Kupon/puan sorusu gönderilemedi, sipariş indirimsiz tamamlanıyor");
    await db.order.update({ where: { id: order.id }, data: { stage: "READY", loyaltyJson: null } }).catch(() => undefined);
    return false;
  }
}

async function askLoyalty(db: PrismaClient, cloud: Messenger | null, order: FullOrder, state: LoyaltyState, body: string): Promise<void> {
  if (!canSend(cloud, order)) return;
  const rows = remainingChoices(state).map((r) => ({ id: loyId(order.id, r.id), title: r.title, description: r.description }));
  const id = await cloud.sendList(...addr(order), { body, buttonText: "Seçenekler", rows });
  await log(db, order, "text", body, id);
}

/** Soru yanıtsız kaldıysa yeniden sorar. */
async function resendLoyalty(db: PrismaClient, cloud: Messenger | null, order: FullOrder): Promise<void> {
  const state = parseLoyalty(order.loyaltyJson);
  if (!state) return void (await completeOrder(db, cloud, order.id));
  await askLoyalty(db, cloud, order, state, hasSelection(state.sel) ? "Başka bir hakkınızı kullanmak ister misiniz?" : introText(state, order.customer.name));
}

/** Müşteri kupon/puan sorusuna yanıt vermedi: sipariş indirimsiz tamamlanır (iptal edilmez; ödeme ve adres zaten tamam). */
export async function skipLoyalty(db: PrismaClient, cloud: Messenger | null, orderId: number): Promise<void> {
  const order = await load(db, orderId);
  if (!order || order.stage !== "AWAITING_LOYALTY") return;
  const state = parseLoyalty(order.loyaltyJson);
  // Seçim yapıldıysa (indirim uygulanmış) olduğu gibi tamamlanır; hiç seçim yoksa indirimsiz
  await db.orderChange.create({ data: { orderId, text: state && hasSelection(state.sel) ? "Müşteri kupon/puan sorusuna yanıt vermedi; seçtiği haklarla tamamlandı." : "Müşteri kupon/puan sorusuna yanıt vermedi; indirimsiz tamamlandı." } });
  await completeOrder(db, cloud, orderId);
}

async function answerLoyalty(db: PrismaClient, cloud: Messenger | null, order: FullOrder, choice: string): Promise<void> {
  const state = parseLoyalty(order.loyaltyJson);
  if (!state || choice === "done" || !loyaltyProvider) return void (await completeOrder(db, cloud, order.id));
  const sel: ApiSelection = { ...state.sel };
  if (choice === "pts" && state.offer.points) {
    // Önce seçilmiş kupon varsa onun indirimi de düşülür: gereğinden fazla puan istenmesin
    const payableKurus = Math.max(0, order.totalKurus - order.discountKurus);
    const needed = Math.ceil(payableKurus / 100 / state.offer.points.pointValue);
    sel.pointsToRedeem = Math.max(0, Math.min(state.offer.points.redeemable, needed));
  } else if (/^c\d+$/.test(choice)) {
    const c = state.offer.coupons[Number(choice.slice(1))];
    if (c) sel.couponId = c.id;
  } else if (/^g\d+$/.test(choice)) {
    const g = state.offer.gifts[Number(choice.slice(1))];
    if (g) sel.giftIds = [...new Set([...(sel.giftIds ?? []), g.id])];
  } else {
    return void (await resendLoyalty(db, cloud, order)); // eski/bilinmeyen seçenek: soru yeniden gösterilir
  }
  const res = await loyaltyProvider.preview(order.id, sel);
  if (!res.ok) {
    if (canSend(cloud, order)) await askLoyalty(db, cloud, order, state, `${res.reason} Başka bir seçenek deneyebilir ya da "${hasSelection(state.sel) ? "Hayır, tamamla" : "Kullanmayacağım"}" diyebilirsiniz.`);
    return;
  }
  const next: LoyaltyState = { ...state, sel, discountKurus: res.loyaltyKurus, pointsUsed: res.pointsUsed };
  const note = [await orderCampaignNote(db, order.id), selectionSummary(next)].filter(Boolean).join(" + ").slice(0, 120);
  await db.order.update({ where: { id: order.id }, data: { discountKurus: res.campaignKurus + res.loyaltyKurus, discountNote: note, loyaltyJson: serializeLoyalty(next) } });
  const fresh = (await load(db, order.id))!;
  const payable = formatTRY(fresh.totalKurus - fresh.discountKurus);
  const applied = `✅ ${selectionSummary(next)} uygulandı: -${formatTRY(res.loyaltyKurus)}\nÖdenecek tutar: ${payable}`;
  // Seçilecek başka bir şey kalmadıysa ya da tutar sıfırlandıysa doğrudan tamamlanır
  if (remainingChoices(next).length <= 1 || fresh.totalKurus - fresh.discountKurus <= 0) {
    if (canSend(cloud, fresh)) {
      const id = await cloud.sendText(...addr(fresh), applied);
      await log(db, fresh, "text", applied, id);
    }
    return void (await completeOrder(db, cloud, order.id));
  }
  await askLoyalty(db, cloud, fresh, next, `${applied}\n\nBaşka bir hakkınızı kullanmak ister misiniz?`);
}

/** İndirim notunun kampanya kısmı (kupon/puan eklenmeden önceki). */
async function orderCampaignNote(db: PrismaClient, orderId: number): Promise<string> {
  const o = await db.order.findUnique({ where: { id: orderId }, select: { discountNote: true, loyaltyJson: true } });
  const st = parseLoyalty(o?.loyaltyJson);
  const sumText = st && hasSelection(st.sel) ? selectionSummary(st) : "";
  const note = o?.discountNote ?? "";
  return sumText && note.endsWith(sumText) ? note.slice(0, note.length - sumText.length).replace(/\s*\+\s*$/, "") : sumText ? note : note;
}

const OPEN = { status: "NEW", stage: { in: WAITING_STAGES } };

/** Düğme/liste yanıtı: kimliğindeki siparişe işlenir (müşterinin başka yarım siparişi olsa da karışmaz). */
async function orderById(db: PrismaClient, brandId: number, customerId: number, orderId: number, now: Date, channel: string): Promise<FullOrder | null> {
  if (!Number.isInteger(orderId)) return null;
  return db.order.findFirst({ where: { id: orderId, brandId, customerId, channel, ...OPEN, createdAt: { gte: new Date(now.getTime() - OPEN_ORDER_WINDOW_MS) } }, include: { brand: true, customer: true } });
}

/** Yazı ve konum: önce ekleme sorusu, adres bekleyen en yeni sipariş, sonra seçenek, ödeme, KVKK bilgilendirmesi bekleyen. */
async function orderForFreeText(db: PrismaClient, brandId: number, customerId: number, now: Date, channel: string): Promise<FullOrder | null> {
  const where = { brandId, customerId, channel, status: "NEW", createdAt: { gte: new Date(now.getTime() - OPEN_ORDER_WINDOW_MS) } };
  return (
    (await db.order.findFirst({ where: { ...where, stage: "AWAITING_MERGE" }, orderBy: { createdAt: "desc" }, include: { brand: true, customer: true } })) ??
    (await db.order.findFirst({ where: { ...where, stage: "AWAITING_LOYALTY" }, orderBy: { createdAt: "desc" }, include: { brand: true, customer: true } })) ??
    (await db.order.findFirst({ where: { ...where, stage: "AWAITING_ADDRESS" }, orderBy: { createdAt: "desc" }, include: { brand: true, customer: true } })) ??
    (await db.order.findFirst({ where: { ...where, stage: "AWAITING_OPTIONS" }, orderBy: { createdAt: "desc" }, include: { brand: true, customer: true } })) ??
    (await db.order.findFirst({ where: { ...where, stage: "AWAITING_PAYMENT" }, orderBy: { createdAt: "desc" }, include: { brand: true, customer: true } })) ??
    (await db.order.findFirst({ where: { ...where, stage: "AWAITING_NOTICE" }, orderBy: { createdAt: "desc" }, include: { brand: true, customer: true } }))
  );
}

interface RawMessage {
  type?: string;
  text?: { body?: string };
  interactive?: { button_reply?: { id?: string }; list_reply?: { id?: string } };
  location?: { latitude?: number; longitude?: number; name?: string; address?: string };
}

/**
 * Müşteriden gelen bir mesajı bekleyen siparişin akışına işler: ödeme seçimi, adres onayı, yazılı adres, konum.
 * Beklemede sipariş yoksa hiçbir şey yapmaz. Hata fırlatmaz.
 */
export async function handleOrderReply(db: PrismaClient, cloud: Messenger | null, brand: Brand, customer: Customer, message: Message, raw: unknown, now = new Date()): Promise<void> {
  try {
    const m = (raw ?? {}) as RawMessage;
    const reply = m.interactive?.list_reply?.id ?? m.interactive?.button_reply?.id ?? null;
    if (reply) {
      const [kind, orderIdText, arg] = reply.split(":");
      const order = await orderById(db, brand.id, customer.id, Number(orderIdText), now, message.channel);
      if (!order) return; // bitmiş ya da başkasına ait eski bir mesajdaki düğme
      if (kind === "merge" && order.stage === "AWAITING_MERGE") return await answerMerge(db, cloud, order, arg === "yes");
      if (kind === "optg" && order.stage === "AWAITING_OPTIONS") {
        const [, , itemId, answer] = reply.split(":");
        await applyGate(db, order.id, Number(itemId), answer === "yes"); // eski düğme yok sayılır, sıradaki soru yeniden sorulur
        return await startOrderConversation(db, cloud, order.id);
      }
      if (kind === "opt" && order.stage === "AWAITING_OPTIONS") {
        const [, , itemId, groupId, choiceId] = reply.split(":");
        await applyAnswer(db, order.id, Number(itemId), Number(groupId), Number(choiceId)); // eski/geçersiz cevap yok sayılır, aşağıda mevcut soru yeniden sorulur
        return await startOrderConversation(db, cloud, order.id);
      }
      if (kind === "kvkk" && order.stage === "AWAITING_NOTICE") {
        if (arg === "ok") return await acknowledgeNotice(db, cloud, order);
        // "KVKK Metni": bağlantıyı ayrıca gönder, ardından düğmeleri yeniden göster
        if (canSend(cloud, order)) {
          const body = `Aydınlatma metnimiz: ${policyUrl() ?? ""}`;
          const id = await cloud.sendText(...addr(order), body);
          await log(db, order, "text", body, id);
        }
        return await askNotice(db, cloud, order);
      }
      if (kind === "pay" && order.stage === "AWAITING_PAYMENT") return await choosePayment(db, cloud, order, Number(arg));
      if (kind === "loy" && order.stage === "AWAITING_LOYALTY") return await answerLoyalty(db, cloud, order, arg);
      if (kind === "addr" && order.stage === "AWAITING_ADDRESS") {
        const chosen = arg === "new" ? null : await db.customerAddress.findFirst({ where: { id: Number(arg), customerId: customer.id } });
        if (chosen) return await finish(db, cloud, order.id, { text: chosen.text, lat: chosen.lat, lng: chosen.lng });
        if (arg === "new" && canSend(cloud, order)) {
          const body = await render(db, order, "ASK_ADDRESS");
          const id = await cloud.sendText(...addr(order), body);
          await log(db, order, "text", body, id);
        }
      }
      return;
    }

    const order = await orderForFreeText(db, brand.id, customer.id, now, message.channel);
    if (!order) return;

    if (order.stage === "AWAITING_NOTICE") {
      // Düğme yerine yazdı: "okudum/tamam" onay sayılır, başka bir şeyse bilgilendirme yeniden gönderilir
      if (message.type === "text" && ACK_TEXT.test((m.text?.body ?? "").trim())) return await acknowledgeNotice(db, cloud, order);
      if (message.type === "text") await askNotice(db, cloud, order);
      return;
    }

    if (order.stage === "AWAITING_LOYALTY") {
      // Liste yerine yazı yazdı: kupon/puan sorusu yeniden gösterilir
      if (message.type === "text") await resendLoyalty(db, cloud, order);
      return;
    }
    if (order.stage === "AWAITING_OPTIONS" && message.type === "text") return await answerOptionText(db, cloud, order, (m.text?.body ?? "").trim());
    if (order.stage === "AWAITING_MERGE" || order.stage === "AWAITING_PAYMENT" || order.stage === "AWAITING_OPTIONS") {
      // Liste/düğme yerine yazı yazdı: aynı soruyu (ekleme, seçenek ya da ödeme) yeniden gönder
      if (message.type === "text") await startOrderConversation(db, cloud, order.id);
      return;
    }

    if (order.stage === "AWAITING_ADDRESS") {
      if (m.type === "location" && typeof m.location?.latitude === "number" && typeof m.location.longitude === "number") {
        const label = [m.location.name, m.location.address].filter(Boolean).join(", ");
        return await finish(db, cloud, order.id, { text: label || `Konum: ${m.location.latitude.toFixed(5)}, ${m.location.longitude.toFixed(5)}`, lat: m.location.latitude, lng: m.location.longitude });
      }
      if (m.type === "text") {
        const text = (m.text?.body ?? "").trim();
        if (text.length >= ADDRESS_MIN_LENGTH) return await finish(db, cloud, order.id, { text });
        if (canSend(cloud, order)) {
          const body = "Adres çok kısa görünüyor. Lütfen mahalle, sokak ve kapı numarasıyla birlikte yazın ya da konumunuzu gönderin.";
          const id = await cloud.sendText(...addr(order), body);
          await log(db, order, "text", body, id);
        }
      }
    }
  } catch (err) {
    logger.warn({ err: (err as Error).message, messageId: message.id }, "Sipariş akışı yanıtı işlenemedi");
  }
}

async function choosePayment(db: PrismaClient, cloud: Messenger | null, order: FullOrder, paymentTypeId: number): Promise<void> {
  const type = await db.paymentType.findFirst({ where: { id: paymentTypeId, brandId: order.brandId, enabled: true } });
  if (!type) return;
  const percent = await paymentPercent(db, type);
  await db.order.update({ where: { id: order.id }, data: { paymentTypeId: type.id, paymentLabel: type.name, discountPercent: percent } });
  const { discountKurus, note } = await orderDiscount(db, order.id, percent);
  await db.order.update({ where: { id: order.id }, data: { stage: "AWAITING_ADDRESS", discountKurus, discountNote: note } });
  await askAddress(db, cloud, (await load(db, order.id))!);
}

// ---------------------------------------------------------------------------
// WhatsApp web siparişi: KVKK onayı, ödeme, adres ve kupon/puan adımları web sayfasında yapılır.
// Sepet gönderilince sipariş "AWAITING_WEB" taslağı olarak açılır (personel panelinde görünmez, POS'a gitmez);
// müşteri sayfada adımları bitirince sipariş hazır olur ve WhatsApp'a tek onay (özet) mesajı gider.
// ---------------------------------------------------------------------------
export const WEB_STAGE = "AWAITING_WEB";
/** Yarım bırakılan web taslağı bu süreden sonra sessizce iptal edilir (bağlantının geçerlilik süresiyle aynı). */
export const WEB_DRAFT_TTL_MS = 2 * 60 * 60 * 1000;

export interface WebCheckout {
  orderId: number;
  totalKurus: number;
  /** İlk siparişte aydınlatma metni onayı gerekiyor mu (bağlantısıyla) */
  notice: { url: string } | null;
  payments: { id: number; name: string; percent: number }[];
  /** Kayıtlı adresler (en son kullanılan önce) */
  addresses: { id: number; text: string }[];
}

export type WebSelection = { couponIndex?: number | null; usePoints?: boolean; giftIndexes?: number[] };
export type WebLoyalty = { offer: LoyaltyOffer; totalKurus: number; discountKurus: number; payableKurus: number };
export type WebResult<T> = ({ ok: true } & T) | { ok: false; code: "state" | "invalid" | "rejected"; error: string };

async function webDraft(db: PrismaClient, orderId: number, customerId: number): Promise<FullOrder | null> {
  const o = await load(db, orderId);
  return o && o.customerId === customerId && o.status === "NEW" && o.stage === WEB_STAGE ? o : null;
}

const STATE_ERROR = { ok: false as const, code: "state" as const, error: "Bu sipariş artık düzenlenemiyor. WhatsApp'tan menüyü yeniden isteyin." };

/** Taslak siparişin ödeme sayfası bilgileri: KVKK, ödeme şekilleri, kayıtlı adresler (POS'taki adresler de eklenir). */
export async function webCheckoutInfo(db: PrismaClient, orderId: number): Promise<WebCheckout | null> {
  const order = await load(db, orderId);
  if (!order) return null;
  if (customerLookup) await customerLookup(order.id).catch(() => undefined);
  const api = await apiDiscountsActive(db);
  const [types, saved, noticeOn] = await Promise.all([
    db.paymentType.findMany({ where: { brandId: order.brandId, enabled: true }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }], take: 10 }),
    db.customerAddress.findMany({ where: { customerId: order.customerId }, orderBy: [{ lastUsedAt: "desc" }, { id: "desc" }], take: 9 }),
    noticeStepEnabled(db),
  ]);
  const url = policyUrl();
  return {
    orderId: order.id,
    totalKurus: order.totalKurus,
    notice: !order.customer.noticeAckAt && url && noticeOn ? { url } : null,
    payments: types.map((t) => ({ id: t.id, name: t.name, percent: api ? 0 : t.discountPercent })),
    addresses: saved.map((a) => ({ id: a.id, text: a.text })),
  };
}

/**
 * Ödeme sayfası gönderildi: KVKK onayı, ödeme şekli ve adres kaydedilir; kampanya indirimi hesaplanır.
 * Kullanılabilir kupon/puan varsa seçenekler döner (sipariş taslak kalır), yoksa sipariş tamamlanır.
 */
export async function webCheckoutSubmit(
  db: PrismaClient,
  cloud: Messenger | null,
  orderId: number,
  customerId: number,
  input: { noticeAck: boolean; paymentTypeId: number | null; address: { savedId: number } | { text: string; lat?: number | null; lng?: number | null } },
): Promise<WebResult<{ done: true } | { done: false; loyalty: WebLoyalty }>> {
  const order = await webDraft(db, orderId, customerId);
  if (!order) return STATE_ERROR;
  const info = (await webCheckoutInfo(db, orderId))!;
  if (info.notice && !input.noticeAck) return { ok: false, code: "invalid", error: "Devam etmek için aydınlatma metnini okuduğunuzu onaylayın." };

  const type = input.paymentTypeId === null ? null : await db.paymentType.findFirst({ where: { id: input.paymentTypeId, brandId: order.brandId, enabled: true } });
  if (info.payments.length && !type) return { ok: false, code: "invalid", error: "Ödeme şeklini seçin." };

  let address: { text: string; lat: number | null; lng: number | null };
  if ("savedId" in input.address) {
    const a = await db.customerAddress.findFirst({ where: { id: input.address.savedId, customerId: order.customerId } });
    if (!a) return { ok: false, code: "invalid", error: "Adres bulunamadı, yeniden seçin." };
    address = { text: a.text, lat: a.lat, lng: a.lng };
  } else {
    const text = input.address.text.replace(/\s+/g, " ").trim().slice(0, 300);
    if (text.length < ADDRESS_MIN_LENGTH) return { ok: false, code: "invalid", error: "Adresi mahalle, sokak, bina ve daire numarasıyla yazın." };
    const ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
    address = { text, lat: ok(input.address.lat) ? input.address.lat : null, lng: ok(input.address.lng) ? input.address.lng : null };
  }

  const now = new Date();
  if (info.notice) await db.customer.update({ where: { id: order.customerId }, data: { noticeAckAt: now, noticeSentAt: order.customer.noticeSentAt ?? now } });
  if (type) {
    const percent = await paymentPercent(db, type);
    await db.order.update({ where: { id: order.id }, data: { paymentTypeId: type.id, paymentLabel: type.name, discountPercent: percent, loyaltyJson: null } });
    const { discountKurus, note } = await orderDiscount(db, order.id, percent);
    await db.order.update({ where: { id: order.id }, data: { discountKurus, discountNote: note } });
  }
  await db.order.update({ where: { id: order.id }, data: { address: address.text, lat: address.lat, lng: address.lng } });
  await rememberAddress(db, order.customerId, address.text, address.lat, address.lng);

  if (loyaltyProvider) {
    try {
      const offer = await loyaltyProvider.options(order.id);
      if (offer) {
        await db.order.update({ where: { id: order.id }, data: { loyaltyJson: serializeLoyalty({ offer, sel: {}, discountKurus: 0 }) } });
        const fresh = (await load(db, order.id))!;
        return { ok: true, done: false, loyalty: { offer, totalKurus: fresh.totalKurus, discountKurus: fresh.discountKurus, payableKurus: Math.max(0, fresh.totalKurus - fresh.discountKurus) } };
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message, orderId }, "Web siparişi: kupon/puan seçenekleri alınamadı, sipariş indirimsiz tamamlanıyor");
    }
  }
  await completeWebOrder(db, cloud, order.id);
  return { ok: true, done: true };
}

/** Web seçimini Suitable seçimine çevirir (seçenekler siparişte saklanan teklif listesinden; istemcinin gönderdiği kimliklere güvenilmez). */
function toApiSelection(order: FullOrder, offer: LoyaltyOffer, w: WebSelection, campaignFreeKurus: number): ApiSelection {
  const sel: ApiSelection = {};
  if (typeof w.couponIndex === "number" && offer.coupons[w.couponIndex]) sel.couponId = offer.coupons[w.couponIndex].id;
  const gifts = (w.giftIndexes ?? []).map((i) => offer.gifts[i]?.id).filter((x): x is string => !!x);
  if (gifts.length) sel.giftIds = [...new Set(gifts)];
  if (w.usePoints && offer.points) {
    const needed = Math.ceil(Math.max(0, order.totalKurus - campaignFreeKurus) / 100 / offer.points.pointValue);
    sel.pointsToRedeem = Math.max(0, Math.min(offer.points.redeemable, needed));
  }
  return sel;
}

/** Kupon/puan seçiminin indirimini hesaplar; kaydetmez (sayfada "ödenecek tutar" gösterilir). */
export async function webLoyaltyPreview(db: PrismaClient, orderId: number, customerId: number, w: WebSelection): Promise<WebResult<{ loyaltyKurus: number; campaignKurus: number; payableKurus: number; pointsUsed: number }>> {
  const order = await webDraft(db, orderId, customerId);
  const state = order ? parseLoyalty(order.loyaltyJson) : null;
  if (!order || !state || !loyaltyProvider) return STATE_ERROR;
  const sel = toApiSelection(order, state.offer, w, order.discountKurus);
  if (!hasSelection(sel)) return { ok: true, loyaltyKurus: 0, campaignKurus: order.discountKurus, payableKurus: Math.max(0, order.totalKurus - order.discountKurus), pointsUsed: 0 };
  const res = await loyaltyProvider.preview(order.id, sel);
  if (!res.ok) return { ok: false, code: "rejected", error: res.reason };
  return { ok: true, loyaltyKurus: res.loyaltyKurus, campaignKurus: res.campaignKurus, payableKurus: Math.max(0, order.totalKurus - res.campaignKurus - res.loyaltyKurus), pointsUsed: res.pointsUsed };
}

/** Kupon/puan seçimi onaylandı (ya da "kullanmayacağım"): indirim kaydedilir, sipariş tamamlanır. */
export async function webLoyaltyConfirm(db: PrismaClient, cloud: Messenger | null, orderId: number, customerId: number, w: WebSelection): Promise<WebResult<{ done: true }>> {
  const order = await webDraft(db, orderId, customerId);
  const state = order ? parseLoyalty(order.loyaltyJson) : null;
  if (!order || !state) return STATE_ERROR;
  const sel = toApiSelection(order, state.offer, w, order.discountKurus);
  if (hasSelection(sel) && loyaltyProvider) {
    const res = await loyaltyProvider.preview(order.id, sel);
    if (!res.ok) return { ok: false, code: "rejected", error: res.reason };
    const next: LoyaltyState = { ...state, sel, discountKurus: res.loyaltyKurus, pointsUsed: res.pointsUsed };
    const note = [order.discountNote, selectionSummary(next)].filter(Boolean).join(" + ").slice(0, 120);
    await db.order.update({ where: { id: order.id }, data: { discountKurus: res.campaignKurus + res.loyaltyKurus, discountNote: note, loyaltyJson: serializeLoyalty(next) } });
  } else {
    await db.order.update({ where: { id: order.id }, data: { loyaltyJson: null } });
  }
  await completeWebOrder(db, cloud, order.id);
  return { ok: true, done: true };
}

/** Web taslağı tamamlandı: sipariş hazır olur, yazışmaya sipariş kaydı düşer, müşteriye onay (özet) mesajı gider. */
async function completeWebOrder(db: PrismaClient, cloud: Messenger | null, orderId: number): Promise<void> {
  const order = (await load(db, orderId))!;
  await db.message.create({
    data: { brandId: order.brandId, customerId: order.customerId, direction: "IN", type: "order", body: `Sipariş #${order.id} · ${formatTRY(order.totalKurus)} (web)`, waMessageId: `${order.waMessageId}:msg`, status: "RECEIVED", orderId: order.id, channel: order.channel },
  }).catch(() => undefined); // aynı sipariş iki kez tamamlanmaya çalışılırsa kayıt tekrarlanmaz
  await db.orderChange.create({ data: { orderId, text: "Müşteri ödeme, adres ve kupon/puan adımlarını web sipariş sayfasında tamamladı." } });
  await db.order.update({ where: { id: orderId }, data: { stage: "READY" } });
  // Tek mesaj: onay + ürün listesi (müşteri sohbette siparişinin özetini görür; 24 saat içindeki yanıt mesajı ücretsizdir)
  const fresh = (await db.order.findUnique({ where: { id: orderId }, include: { brand: true, customer: true, items: { include: { options: true } } } }))!;
  if (!canSend(cloud, fresh)) return;
  const body = `${await render(db, fresh, "CONFIRMED")}\n\n${itemLines(fresh.items)}`;
  try {
    const id = await cloud.sendText(...addr(fresh), body);
    await log(db, fresh, "text", body, id);
  } catch (err) {
    await reportFailure(db, fresh, "Web siparişi onay mesajı", body, err);
  }
}

/** Yarım bırakılan web taslaklarını sessizce iptal eder (müşteriye mesaj gitmez; personel panelinde zaten görünmüyorlardı). */
export async function cancelStaleWebDrafts(db: PrismaClient, now = new Date(), customer?: { brandId: number; customerId: number; exceptId: number }): Promise<number> {
  const where = customer
    ? { status: "NEW", stage: WEB_STAGE, brandId: customer.brandId, customerId: customer.customerId, id: { not: customer.exceptId } }
    : { status: "NEW", stage: WEB_STAGE, createdAt: { lt: new Date(now.getTime() - WEB_DRAFT_TTL_MS) } };
  const stale = await db.order.findMany({ where, select: { id: true } });
  for (const o of stale) {
    await db.order.update({ where: { id: o.id }, data: { status: "CANCELLED" } });
    await db.orderChange.create({ data: { orderId: o.id, text: customer ? "Müşteri web sayfasında yeni sepet gönderdi; yarım kalan taslak iptal edildi." : "Web sipariş sayfasında yarım bırakıldı; taslak otomatik iptal edildi." } });
  }
  return stale.length;
}
