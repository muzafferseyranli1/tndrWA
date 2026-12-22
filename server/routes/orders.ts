import type { SuitableSync } from "../services/suitable-sync";
import express, { Router } from "express";
import { z } from "zod";
import type { Brand, Customer, Order, OrderChange, OrderItem, OrderItemOption, PrismaClient } from "@prisma/client";
import { formatTRY } from "../../shared/money";
import { describeOptions } from "../services/option-format";
import type { OrderDto } from "../../shared/types";
import { logger } from "../lib/logger";
import { resolveBrand } from "../services/brands";
import { notifyOrderStatus } from "../services/order-messages";
import { EDITABLE_STATUSES, EditError, addItem, editDetails, removeItem, sendUpdateNotice, setQuantity } from "../services/order-edit";
import { ORDER_STATUSES, type OrderStatus } from "../services/orders";
import { orderDiscount, paymentPercent } from "../services/discount";
import { newRatingToken } from "../services/ratings";
import type { Messenger } from "../services/messenger";

type OrderRow = Order & { items: (OrderItem & { options?: OrderItemOption[] })[]; customer: Customer; changes?: OrderChange[] };

const INCLUDE = { items: { orderBy: { id: "asc" as const }, include: { options: { orderBy: { id: "asc" as const } } } }, customer: true, changes: { orderBy: { createdAt: "desc" as const }, take: 10 } };

export function toOrderDto(o: OrderRow): OrderDto {
  return {
    id: o.id,
    brandId: o.brandId,
    status: o.status as OrderStatus,
    note: o.note,
    totalKurus: o.totalKurus,
    totalText: formatTRY(o.totalKurus),
    stage: (["AWAITING_MERGE", "AWAITING_NOTICE", "AWAITING_OPTIONS", "AWAITING_PAYMENT", "AWAITING_ADDRESS", "AWAITING_LOYALTY"].includes(o.stage) ? o.stage : "READY") as OrderDto["stage"],
    paymentLabel: o.paymentLabel,
    discountPercent: o.discountPercent,
    discountText: o.discountKurus > 0 ? `-${formatTRY(o.discountKurus)}` : "",
    discountNote: o.discountNote,
    payableText: formatTRY(o.totalKurus - o.discountKurus),
    address: o.address,
    mapUrl: o.lat != null && o.lng != null ? `https://www.google.com/maps/search/?api=1&query=${o.lat},${o.lng}` : o.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(o.address)}` : null,
    createdAt: o.createdAt.toISOString(),
    paymentTypeId: o.paymentTypeId,
    customerId: o.customerId,
    canEdit: EDITABLE_STATUSES.includes(o.status) && o.stage === "READY",
    promptedAt: o.promptedAt?.toISOString() ?? null,
    reminderSentAt: o.reminderSentAt?.toISOString() ?? null,
    noticePending: o.noticePending,
    addedPending: o.addedPending,
    posRef: o.posRef,
    changes: (o.changes ?? []).map((c) => ({ text: c.text, createdAt: c.createdAt.toISOString() })),
    customer: { name: o.customer.name, phone: o.customer.waId },
    items: o.items.map((i) => ({ id: i.id, name: i.name, quantity: i.quantity, unitText: formatTRY(i.unitKurus + i.extraKurus), lineText: formatTRY((i.unitKurus + i.extraKurus) * i.quantity), options: describeOptions(i.options ?? []), added: i.addedAt !== null })),
  };
}

const ACTIVE: OrderStatus[] = ["NEW", "PREPARING", "ON_THE_WAY"];

export function ordersRouter(db: PrismaClient, cloud: Messenger | null, publicBaseUrl: string | null = null, suitable: SuitableSync | null = null): Router {
  const router = Router();
  router.use(express.json({ limit: "5kb" }));

  // scope=active: bekleyen ve yoldaki siparişler (eskiden yeniye); scope=history: tamamlanan/iptal son siparişler
  router.get("/", async (req, res) => {
    const brand = await resolveBrand(db, req.query.brandId);
    if (!brand) return res.status(404).json({ error: "Marka bulunamadı." });
    const history = req.query.scope === "history";
    const rows = await db.order.findMany({
      where: { brandId: brand.id, status: history ? { notIn: ACTIVE } : { in: ACTIVE }, stage: { not: "AWAITING_WEB" } }, // web taslakları (müşteri sayfada) personele görünmez
      include: INCLUDE,
      orderBy: { createdAt: history ? "desc" : "asc" },
      take: history ? 100 : 200,
    });
    res.json(rows.map(toOrderDto));
  });

  // Tüm markalarda işleme alınmayı bekleyen (müşteri adımları bitmiş) yeni sipariş + müşterinin ürün eklediği (görülmemiş) sipariş sayısı: tablet diğer markanın siparişinde de uyarsın
  router.get("/new-counts", async (_req, res) => {
    const rows = await db.order.groupBy({
      by: ["brandId"],
      where: { OR: [{ status: "NEW", stage: "READY" }, { addedPending: true, status: { in: EDITABLE_STATUSES } }] },
      _count: { _all: true },
    });
    res.json(rows.map((r) => ({ brandId: r.brandId, count: r._count._all })));
  });

  // Personel siparişi POS'a elle girdi (eklenti kullanılmadı): bir daha "POS'a yazılmadı" görünmez, eklentiye verilmez
  router.post("/:id/pos-manual", async (req, res) => {
    const id = Number(req.params.id);
    const existing = Number.isInteger(id) ? await db.order.findUnique({ where: { id } }) : null;
    if (!existing) return res.status(404).json({ error: "Sipariş bulunamadı." });
    const updated = await db.order.update({ where: { id }, data: { posRef: existing.posRef ?? "elle", posAt: existing.posAt ?? new Date() }, include: INCLUDE });
    if (!existing.posRef) await db.orderChange.create({ data: { orderId: id, text: "POS'a elle girildi" } });
    res.json(toOrderDto(updated));
  });

  // Personel müşterinin eklediği ürünleri gördü: uyarı ve ses durur
  router.post("/:id/ack-added", async (req, res) => {
    const id = Number(req.params.id);
    const existing = Number.isInteger(id) ? await db.order.findUnique({ where: { id } }) : null;
    if (!existing) return res.status(404).json({ error: "Sipariş bulunamadı." });
    const updated = await db.order.update({ where: { id }, data: { addedPending: false }, include: INCLUDE });
    res.json(toOrderDto(updated));
  });

  router.post("/:id/status", async (req, res) => {
    const id = Number(req.params.id);
    const parsed = z.object({ status: z.enum(ORDER_STATUSES), notify: z.boolean().default(true) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Geçerli bir durum (status) gerekli." });
    const existing = Number.isInteger(id) ? await db.order.findUnique({ where: { id } }) : null;
    if (!existing) return res.status(404).json({ error: "Sipariş bulunamadı." });
    const { status, notify } = parsed.data;
    if (existing.status === status) return res.status(409).json({ error: "Sipariş zaten bu durumda." });
    if (existing.stage !== "READY" && status !== "CANCELLED") return res.status(409).json({ error: "Müşteriden ödeme/adres bilgisi bekleniyor. Bilgiler tamamlanınca ya da \"Bilgiler tamam\" ile işleme alabilirsiniz." });

    if ((status === "ON_THE_WAY" || status === "DELIVERED") && !existing.address.trim()) return res.status(409).json({ error: "Teslimat adresi yok. Önce \"Düzenle\"den adres ekleyin, sonra yola çıkarın." });

    const updated = await db.order.update({
      where: { id },
      // Teslim edilince müşteriye gidecek değerlendirme bağlantısının anahtarı (bir kez üretilir)
      data: { status, ...(EDITABLE_STATUSES.includes(status) ? {} : { addedPending: false }), ...(status === "DELIVERED" && !existing.ratingToken ? { ratingToken: newRatingToken() } : {}) },
      include: { ...INCLUDE, brand: true },
    });
    const notice = notify ? await notifyOrderStatus(db, cloud, updated as OrderRow & { brand: Brand }, status, publicBaseUrl) : { sent: false };
    // Suitable API ile açılmış sipariş panelden iptal edilirse Suitable'ta da iptal edilir (kuryeye çıkmışsa mümkün değildir, siparişe not düşer)
    if (status === "CANCELLED" && existing.suitableId && suitable) void suitable.cancelOrder(id, "Panelden iptal edildi");
    res.json({ order: toOrderDto(updated), notice });
  });

  // Müşteri ödeme/adres adımını tamamlamadıysa personel (telefonla/yazışmayla öğrenip) siparişi elle işleme alır
  router.post("/:id/ready", async (req, res) => {
    const id = Number(req.params.id);
    const parsed = z.object({ address: z.string().trim().max(500).optional(), paymentTypeId: z.number().int().optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Geçersiz istek." });
    const existing = Number.isInteger(id) ? await db.order.findUnique({ where: { id } }) : null;
    if (!existing) return res.status(404).json({ error: "Sipariş bulunamadı." });
    if (existing.stage === "READY") return res.status(409).json({ error: "Sipariş zaten işleme hazır." });
    if (!existing.address.trim() && !parsed.data.address) return res.status(400).json({ error: "Teslimat adresi olmadan işleme alınamaz. Adresi yazın (müşteriden telefonla alabilirsiniz)." });
    // Ödeme şekli de seçilmeli: indirim ve kampanya ona göre hesaplanır
    if (existing.paymentTypeId === null && parsed.data.paymentTypeId === undefined && (await db.paymentType.count({ where: { brandId: existing.brandId, enabled: true } })) > 0) {
      return res.status(400).json({ error: "Ödeme şekli seçilmeden işleme alınamaz. Önce Düzenle'den ödeme şeklini seçin." });
    }
    const data: Record<string, unknown> = { stage: "READY" };
    if (parsed.data.address) data.address = parsed.data.address;
    if (parsed.data.paymentTypeId !== undefined) {
      const type = await db.paymentType.findFirst({ where: { id: parsed.data.paymentTypeId, brandId: existing.brandId } });
      if (!type) return res.status(400).json({ error: "Ödeme şekli bulunamadı." });
      const percent = await paymentPercent(db, type);
      const { discountKurus, note } = await orderDiscount(db, existing.id, percent);
      Object.assign(data, { paymentTypeId: type.id, paymentLabel: type.name, discountPercent: percent, discountKurus, discountNote: note });
    }
    const updated = await db.order.update({ where: { id }, data, include: INCLUDE });
    res.json(toOrderDto(updated));
  });

  // ---- Sipariş düzenleme (Yeni / Hazırlanıyor) ----
  const reload = async (id: number) => toOrderDto(await db.order.findUniqueOrThrow({ where: { id }, include: INCLUDE }));
  const run = (fn: (id: number, req: express.Request) => Promise<unknown>): express.RequestHandler => async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(404).json({ error: "Sipariş bulunamadı." });
    try {
      await fn(id, req);
      res.json(await reload(id));
    } catch (err) {
      if (err instanceof EditError) return res.status(err.status).json({ error: err.message });
      logger.error({ err }, "sipariş düzenleme hatası");
      return res.status(500).json({ error: "Beklenmeyen hata, lütfen tekrar deneyin." });
    }
  };

  router.patch(
    "/:id",
    run(async (id, req) => {
      const parsed = z.object({ note: z.string().max(500).optional(), address: z.string().max(500).optional(), addressId: z.number().int().optional(), paymentTypeId: z.number().int().optional() }).safeParse(req.body ?? {});
      if (!parsed.success) throw new EditError("Geçersiz istek.", 400);
      await editDetails(db, id, parsed.data);
    }),
  );

  router.post(
    "/:id/items",
    run(async (id, req) => {
      const parsed = z.object({ productId: z.number().int(), quantity: z.number().int().default(1) }).safeParse(req.body ?? {});
      if (!parsed.success) throw new EditError("productId gerekli.", 400);
      await addItem(db, id, parsed.data.productId, parsed.data.quantity);
    }),
  );

  router.patch(
    "/:id/items/:itemId",
    run(async (id, req) => {
      const parsed = z.object({ quantity: z.number().int() }).safeParse(req.body ?? {});
      if (!parsed.success) throw new EditError("quantity gerekli.", 400);
      await setQuantity(db, id, Number(req.params.itemId), parsed.data.quantity);
    }),
  );

  router.delete(
    "/:id/items/:itemId",
    run(async (id, req) => {
      await removeItem(db, id, Number(req.params.itemId));
    }),
  );

  // Düzenleme bitti: müşteriye güncel özeti gönder
  router.post("/:id/notify-update", async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(404).json({ error: "Sipariş bulunamadı." });
    try {
      const notice = await sendUpdateNotice(db, cloud, id);
      res.json({ order: await reload(id), notice });
    } catch (err) {
      if (err instanceof EditError) return res.status(err.status).json({ error: err.message });
      logger.error({ err }, "sipariş düzenleme hatası");
      return res.status(500).json({ error: "Beklenmeyen hata, lütfen tekrar deneyin." });
    }
  });

  return router;
}
