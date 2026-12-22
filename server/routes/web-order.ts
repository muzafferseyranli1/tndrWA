import express, { Router } from "express";
import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import { channelHref } from "../../shared/channels";
import type { Gateway } from "../services/messenger";
import { buildMenu, MAX_LINES } from "../services/telegram-app";
import { mountCheckout, placeCart } from "./checkout";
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

    const placed = await placeCart(db, gateway, { brand, customer, channel: "whatsapp", requestId: parsed.data.requestId, lines: parsed.data.items, note: parsed.data.note });
    res.status(placed.status).json(placed.body);
  });

  // ---- Ödeme sayfası: KVKK onayı, ödeme şekli, adres; sonra (varsa) kupon/puan ----
  const authBody = z.object({ brand: z.string().min(1).max(40), token: z.string().min(20).max(600) });
  mountCheckout(router, db, gateway, async (req) => {
    if (!allowed(`ip:${req.ip ?? "?"}`, MAX_REQUESTS_PER_IP)) return { ok: false, status: 429, body: { error: "Çok fazla deneme. Lütfen biraz sonra tekrar deneyin." } };
    const a = authBody.safeParse(req.body ?? {});
    if (!a.success) return { ok: false, status: 400, body: { code: "invalid", error: "Bilgiler okunamadı." } };
    const who = await identify(a.data.brand, a.data.token);
    if (!who.ok) return { ok: false, status: who.error, body: { code: who.code, error: who.message } };
    if (!allowed(`cust:${who.brand.code}:${who.customer.id}`, MAX_ORDERS_PER_CUSTOMER * 4)) return { ok: false, status: 429, body: { code: "rate", error: "Çok fazla deneme. Lütfen biraz sonra tekrar deneyin." } };
    return { ok: true, customerId: who.customer.id };
  });

  return router;
}
