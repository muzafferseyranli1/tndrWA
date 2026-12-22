import express, { Router } from "express";
import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import { channelHref } from "../../shared/channels";
import { logger } from "../lib/logger";
import { sendClosedNotice, sendMinBasketNotice, sendPreorderNoticeIfNeeded } from "../services/hours";
import type { Gateway } from "../services/messenger";
import { cancelStaleWebDrafts, offerMergeOrStart, WEB_STAGE, webCheckoutInfo, webCheckoutSubmit, webLoyaltyConfirm, webLoyaltyPreview } from "../services/order-flow";
import { findMergeTarget } from "../services/order-merge";
import { buildMenu, createTelegramOrder, MAX_LINES } from "../services/telegram-app";
import { verifyWebOrderToken, webOrderSecret } from "../services/web-order";

const WINDOW_MS = 60_000;
const MAX_ORDERS_PER_CUSTOMER = 12;
const MAX_REQUESTS_PER_IP = 90;

const orderBody = z.object({
  brand: z.string().min(1).max(40),
  token: z.string().min(20).max(600),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  note: z.string().max(400).optional(),
  items: z
    .array(
      z.object({
        productId: z.number().int(),
        quantity: z.number().int(),
        options: z.array(z.object({ groupId: z.number().int(), choiceIds: z.array(z.number().int()).max(20) })).max(20).default([]),
      }),
    )
    .max(MAX_LINES),
});

/**
 * WhatsApp web sipariş uçları (/api/wo, oturum çerezi yok): müşteri, sohbette kendisine gönderilen imzalı bağlantıyla gelir.
 * Bağlantıdaki imza müşteriyi ve markayı belirler; başkası adına sipariş verilemez. Sipariş sonrası akış (adres, ödeme, puan) WhatsApp'ta sürer.
 */
export function webOrderRouter(db: PrismaClient, gateway: Gateway): Router {
  const router = Router();
  router.use(express.json({ limit: "64kb" }));

  const buckets = new Map<string, { count: number; resetAt: number }>();
  const allowed = (key: string, max: number, now = Date.now()) => {
    const b = buckets.get(key);
    if (!b || b.resetAt <= now) {
      buckets.set(key, { count: 1, resetAt: now + WINDOW_MS });
      if (buckets.size > 5000) for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
      return true;
    }
    return ++b.count <= max;
  };

  /** Bağlantıdaki imzayı doğrular; marka ve müşteriyi döndürür */
  const identify = async (brandCode: unknown, tokenRaw: unknown) => {
    const secret = webOrderSecret();
    if (!secret || typeof tokenRaw !== "string") return { ok: false as const, error: 404, code: "invalid", message: "Bu bağlantı geçerli değil. WhatsApp'tan menüyü yeniden isteyin." };
    const v = verifyWebOrderToken(secret, tokenRaw);
    if (!v.ok) return { ok: false as const, error: v.reason === "expired" ? 410 : 401, code: v.reason, message: v.reason === "expired" ? "Bu bağlantının süresi dolmuş. WhatsApp'a yazıp menüyü yeniden isteyin." : "Bu bağlantı geçerli değil. WhatsApp'tan menüyü yeniden isteyin." };
    const code = typeof brandCode === "string" ? brandCode.toLowerCase() : "";
    const [brand, customer] = await Promise.all([db.brand.findUnique({ where: { id: v.token.brandId } }), db.customer.findUnique({ where: { id: v.token.customerId } })]);
    if (!brand || !customer || brand.code !== code || !customer.waId) return { ok: false as const, error: 404, code: "invalid", message: "Bu bağlantı geçerli değil. WhatsApp'tan menüyü yeniden isteyin." };
    return { ok: true as const, brand, customer };
  };

  router.get("/menu", async (req, res) => {
    if (!allowed(`ip:${req.ip ?? "?"}`, MAX_REQUESTS_PER_IP)) return res.status(429).json({ error: "Çok fazla deneme. Lütfen biraz sonra tekrar deneyin." });
    const who = await identify(req.query.brand, req.header("x-order-token"));
    if (!who.ok) return res.status(who.error).json({ code: who.code, error: who.message });
    const menu = await buildMenu(db, who.brand);
    // Sipariş sonrası "WhatsApp'a dön" düğmesi: markanın WhatsApp kanalı (Kanallar sayfasındaki numara)
    const wa = await db.brandChannel.findFirst({ where: { brandId: who.brand.id, kind: "WHATSAPP", enabled: true } });
    const waUrl = wa ? channelHref("WHATSAPP", wa.value, "Merhaba") : null;
    res.set("Cache-Control", "no-store").json({ ...menu, me: { needsPhone: false, name: who.customer.name }, waUrl });
  });

  router.post("/order", async (req, res) => {
    if (!allowed(`ip:${req.ip ?? "?"}`, MAX_REQUESTS_PER_IP)) return res.status(429).json({ error: "Çok fazla deneme. Lütfen biraz sonra tekrar deneyin." });
    const parsed = orderBody.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ code: "invalid", error: "Sipariş bilgisi okunamadı." });
    const who = await identify(parsed.data.brand, parsed.data.token);
    if (!who.ok) return res.status(who.error).json({ code: who.code, error: who.message });
    const { brand, customer } = who;
    if (!allowed(`cust:${brand.code}:${customer.id}`, MAX_ORDERS_PER_CUSTOMER)) return res.status(429).json({ code: "rate", error: "Çok fazla deneme. Lütfen biraz sonra tekrar deneyin." });

    // Yola çıkmamış açık siparişi varsa "ekleyelim mi?" sorusu WhatsApp'ta sorulur (eski akış); yoksa ödeme/adres web sayfasında
    const merge = await findMergeTarget(db, brand.id, customer.id, null, new Date(), "whatsapp");
    const result = await createTelegramOrder(db, { brand, customer, requestId: parsed.data.requestId, lines: parsed.data.items, note: parsed.data.note, channel: "whatsapp", draft: !merge });
    if (result.status === "duplicate") {
      const info = await webCheckoutInfo(db, result.orderId);
      const o = await db.order.findUnique({ where: { id: result.orderId }, select: { stage: true, status: true } });
      return res.json({ ok: true, orderId: result.orderId, duplicate: true, ...(o?.stage === WEB_STAGE && o.status === "NEW" && info ? { checkout: info } : { chat: true }) });
    }
    if (result.status === "rejected") {
      if (result.reason === "closed") void sendClosedNotice(db, gateway, brand, customer, new Date(), "whatsapp");
      if (result.reason === "minBasket") void sendMinBasketNotice(db, gateway, brand, customer, result.totalKurus ?? 0, result.minKurus ?? 0, "whatsapp");
      return res.status(409).json({ code: result.reason, error: result.message, minKurus: result.minKurus });
    }

    logger.info({ orderId: result.order.id, brand: brand.code, toplamKurus: result.order.totalKurus, taslak: !merge }, "WhatsApp web siparişi kaydedildi");
    if (merge) {
      res.json({ ok: true, orderId: result.order.id, chat: true });
      void sendPreorderNoticeIfNeeded(db, gateway, result.order.id).then(() => offerMergeOrStart(db, gateway, result.order.id));
      return;
    }
    await cancelStaleWebDrafts(db, new Date(), { brandId: brand.id, customerId: customer.id, exceptId: result.order.id }); // önceki yarım sepet
    res.json({ ok: true, orderId: result.order.id, checkout: await webCheckoutInfo(db, result.order.id) });
  });

  // ---- Ödeme sayfası: KVKK onayı, ödeme şekli, adres; sonra (varsa) kupon/puan ----
  const authBody = z.object({ brand: z.string().min(1).max(40), token: z.string().min(20).max(600), orderId: z.number().int() });
  const checkoutBody = authBody.extend({
    noticeAck: z.boolean().default(false),
    paymentTypeId: z.number().int().nullable(),
    address: z.union([z.object({ savedId: z.number().int() }), z.object({ text: z.string().max(400), lat: z.number().nullable().optional(), lng: z.number().nullable().optional() })]),
  });
  const selectionBody = authBody.extend({
    selection: z.object({ couponIndex: z.number().int().min(0).max(50).nullable().optional(), usePoints: z.boolean().optional(), giftIndexes: z.array(z.number().int().min(0).max(50)).max(10).optional() }).default({}),
  });

  /** Ortak: istek gövdesini ve bağlantı anahtarını doğrular */
  const guard = async <T extends z.ZodType<{ brand: string; token: string; orderId: number }>>(req: express.Request, res: express.Response, schema: T): Promise<{ data: z.infer<T>; brandId: number; customerId: number } | null> => {
    if (!allowed(`ip:${req.ip ?? "?"}`, MAX_REQUESTS_PER_IP)) return void res.status(429).json({ error: "Çok fazla deneme. Lütfen biraz sonra tekrar deneyin." }), null;
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) return void res.status(400).json({ code: "invalid", error: "Bilgiler okunamadı." }), null;
    const who = await identify(parsed.data.brand, parsed.data.token);
    if (!who.ok) return void res.status(who.error).json({ code: who.code, error: who.message }), null;
    if (!allowed(`cust:${who.brand.code}:${who.customer.id}`, MAX_ORDERS_PER_CUSTOMER * 4)) return void res.status(429).json({ code: "rate", error: "Çok fazla deneme. Lütfen biraz sonra tekrar deneyin." }), null;
    return { data: parsed.data, brandId: who.brand.id, customerId: who.customer.id };
  };
  const send = (res: express.Response, r: { ok: boolean; code?: string }) => res.status(r.ok ? 200 : r.code === "state" ? 409 : 422).json(r);
  const afterDone = (orderId: number) => void sendPreorderNoticeIfNeeded(db, gateway, orderId);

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

  return router;
}
