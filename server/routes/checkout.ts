import type express from "express";
import { z } from "zod";
import type { Brand, Customer, PrismaClient } from "@prisma/client";
import { logger } from "../lib/logger";
import { sendClosedNotice, sendMinBasketNotice, sendPreorderNoticeIfNeeded } from "../services/hours";
import type { Gateway } from "../services/messenger";
import { cancelStaleWebDrafts, offerMergeOrStart, WEB_STAGE, webCheckoutInfo, webCheckoutSubmit, webLoyaltyConfirm, webLoyaltyPreview } from "../services/order-flow";
import { findMergeTarget } from "../services/order-merge";
import { createTelegramOrder, type OrderLineInput, type TgOrderResult } from "../services/telegram-app";

/**
 * Menü sayfasından (WhatsApp web sayfası ve Telegram Mini App) gelen sepet ve ödeme sayfası adımları; iki kanalda aynı.
 * Kimlik doğrulama kanala özeldir (WhatsApp: imzalı bağlantı, Telegram: initData) ve çağıran tarafından verilir.
 */

export type Channel = "whatsapp" | "telegram";

/**
 * Sepet: müşterinin yola çıkmamış açık siparişi varsa "ekleyelim mi?" sorusu sohbette sorulur (eski akış);
 * yoksa sipariş taslak açılır ve ödeme sayfası bilgisi döner.
 */
export async function placeCart(
  db: PrismaClient,
  gateway: Gateway,
  input: { brand: Brand; customer: Customer; channel: Channel; requestId: string; lines: OrderLineInput[]; note?: string },
): Promise<{ status: number; body: Record<string, unknown>; result: TgOrderResult }> {
  const { brand, customer, channel } = input;
  const merge = await findMergeTarget(db, brand.id, customer.id, null, new Date(), channel);
  const result = await createTelegramOrder(db, { brand, customer, requestId: input.requestId, lines: input.lines, note: input.note, channel, draft: !merge });
  if (result.status === "duplicate") {
    const info = await webCheckoutInfo(db, result.orderId);
    const o = await db.order.findUnique({ where: { id: result.orderId }, select: { stage: true, status: true } });
    return { status: 200, result, body: { ok: true, orderId: result.orderId, duplicate: true, ...(o?.stage === WEB_STAGE && o.status === "NEW" && info ? { checkout: info } : { chat: true }) } };
  }
  if (result.status === "rejected") {
    if (result.reason === "closed") void sendClosedNotice(db, gateway, brand, customer, new Date(), channel);
    if (result.reason === "minBasket") void sendMinBasketNotice(db, gateway, brand, customer, result.totalKurus ?? 0, result.minKurus ?? 0, channel);
    return { status: 409, result, body: { code: result.reason, error: result.message, minKurus: result.minKurus } };
  }
  logger.info({ orderId: result.order.id, brand: brand.code, kanal: channel, toplamKurus: result.order.totalKurus, taslak: !merge }, "Menü sayfasından sipariş kaydedildi");
  if (merge) {
    void sendPreorderNoticeIfNeeded(db, gateway, result.order.id).then(() => offerMergeOrStart(db, gateway, result.order.id));
    return { status: 200, result, body: { ok: true, orderId: result.order.id, chat: true } };
  }
  await cancelStaleWebDrafts(db, new Date(), { brandId: brand.id, customerId: customer.id, exceptId: result.order.id }); // önceki yarım sepet
  return { status: 200, result, body: { ok: true, orderId: result.order.id, checkout: await webCheckoutInfo(db, result.order.id) } };
}

const orderId = z.object({ orderId: z.number().int() });
const checkoutBody = orderId.extend({
  noticeAck: z.boolean().default(false),
  paymentTypeId: z.number().int().nullable(),
  address: z.union([z.object({ savedId: z.number().int() }), z.object({ text: z.string().max(400), lat: z.number().nullable().optional(), lng: z.number().nullable().optional() })]),
});
const selectionBody = orderId.extend({
  selection: z.object({ couponIndex: z.number().int().min(0).max(50).nullable().optional(), usePoints: z.boolean().optional(), giftIndexes: z.array(z.number().int().min(0).max(50)).max(10).optional() }).default({}),
});

/** Kimlik doğrulama sonucu: müşteri ya da istemciye dönecek hata */
export type CheckoutAuth = { ok: true; customerId: number } | { ok: false; status: number; body: Record<string, unknown> };

/** Ödeme sayfası uçları: POST /checkout, /loyalty/preview, /loyalty/confirm */
export function mountCheckout(router: express.Router, db: PrismaClient, gateway: Gateway, authenticate: (req: express.Request) => Promise<CheckoutAuth>): void {
  const guard = async <T extends z.ZodTypeAny>(req: express.Request, res: express.Response, schema: T): Promise<{ data: z.infer<T>; customerId: number } | null> => {
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) return void res.status(400).json({ code: "invalid", error: "Bilgiler okunamadı." }), null;
    const who = await authenticate(req);
    if (!who.ok) return void res.status(who.status).json(who.body), null;
    return { data: parsed.data, customerId: who.customerId };
  };
  const send = (res: express.Response, r: { ok: boolean; code?: string }) => res.status(r.ok ? 200 : r.code === "state" ? 409 : 422).json(r);
  const afterDone = (id: number) => void sendPreorderNoticeIfNeeded(db, gateway, id);

  router.post("/checkout", async (req, res) => {
    const g = await guard(req, res, checkoutBody);
    if (!g) return;
    const d = g.data;
    const r = await webCheckoutSubmit(db, gateway, d.orderId, g.customerId, { noticeAck: d.noticeAck, paymentTypeId: d.paymentTypeId, address: d.address });
    send(res, r);
    if (r.ok && r.done) afterDone(d.orderId);
  });

  router.post("/loyalty/preview", async (req, res) => {
    const g = await guard(req, res, selectionBody);
    if (!g) return;
    send(res, await webLoyaltyPreview(db, g.data.orderId, g.customerId, g.data.selection));
  });

  router.post("/loyalty/confirm", async (req, res) => {
    const g = await guard(req, res, selectionBody);
    if (!g) return;
    const r = await webLoyaltyConfirm(db, gateway, g.data.orderId, g.customerId, g.data.selection);
    send(res, r);
    if (r.ok) afterDone(g.data.orderId);
  });
}
