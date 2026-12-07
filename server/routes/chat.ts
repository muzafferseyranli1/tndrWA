import express, { Router } from "express";
import { sendMenu } from "../services/menu-message";
import { z } from "zod";
import type { Customer, Message, PrismaClient } from "@prisma/client";
import type { ChatConversationDto, ChatMessageDto, ChatThreadDto } from "../../shared/types";
import { logger } from "../lib/logger";
import { resolveBrand } from "../services/brands";
import { SESSION_WINDOW_MS, sendFailureText } from "../services/chat";
import { recordOutbound } from "../services/outbound";
import { CloudApiError } from "../services/whatsapp-cloud";
import { TelegramApiError } from "../services/telegram";
import { addrOf, type Messenger } from "../services/messenger";
import { MAX_NOTE, joinNotes, notifyCartChanged } from "../services/order-edit";
import { MERGE_TARGET_STATUSES, MERGE_WINDOW_MS } from "../services/order-merge";

const MAX_TEXT = 1000;
const CATALOG_TEXT = "Menümüzü görmek için aşağıdaki düğmeye dokunabilirsiniz.";

const asChannel = (c: string | null | undefined): "whatsapp" | "telegram" => (c === "telegram" ? "telegram" : "whatsapp");

const toMessageDto = (m: Message): ChatMessageDto => ({
  id: m.id,
  channel: asChannel(m.channel),
  direction: m.direction === "IN" ? "IN" : "OUT",
  type: m.type,
  body: m.body,
  status: m.status,
  error: m.error,
  orderId: m.orderId,
  createdAt: m.createdAt.toISOString(),
});

/** Yanıtın gideceği kanal: müşterinin son gelen mesajının kanalı; hiç mesajı yoksa elindeki kimliğe göre. */
async function replyChannel(db: PrismaClient, brandId: number, customer: Pick<Customer, "id" | "waId" | "tgId">): Promise<"whatsapp" | "telegram"> {
  const lastIn = await db.message.findFirst({ where: { brandId, customerId: customer.id, direction: "IN" }, orderBy: { createdAt: "desc" }, select: { channel: true } });
  if (lastIn) return asChannel(lastIn.channel);
  return customer.waId ? "whatsapp" : customer.tgId ? "telegram" : "whatsapp";
}

/** Müşterinin son mesajından itibaren 24 saat: WhatsApp'ta serbest metin yalnızca bu pencerede gönderilebilir. Telegram'da pencere yoktur. */
async function windowOf(db: PrismaClient, brandId: number, customerId: number, now = new Date()): Promise<{ open: boolean; endsAt: string | null }> {
  const lastIn = await db.message.findFirst({ where: { brandId, customerId, direction: "IN" }, orderBy: { createdAt: "desc" } });
  if (!lastIn) return { open: false, endsAt: null };
  if (lastIn.channel === "telegram") return { open: true, endsAt: null };
  const end = new Date(lastIn.createdAt.getTime() + SESSION_WINDOW_MS);
  return { open: end.getTime() > now.getTime(), endsAt: end.toISOString() };
}

/** Okunmamış: personelin henüz açmadığı gelen mesaj. Okunma bilgisi mesajda tutulur (marka başına); readAt yalnız eski kayıtlar için sınırdır. */
const unreadWhere = (brandId: number, c: Pick<Customer, "id" | "readAt">) => ({ brandId, customerId: c.id, direction: "IN", status: "RECEIVED", ...(c.readAt ? { createdAt: { gt: c.readAt } } : {}) });

/** Sipariş verildikten biraz önce yazılmış istek de ("soğan olmasın") nota eklenebilsin */
const NOTE_LOOKBACK_MS = 15 * 60 * 1000;

const openOrder = (db: PrismaClient, brandId: number, customerId: number, now = new Date()) =>
  db.order.findFirst({ where: { brandId, customerId, status: { in: MERGE_TARGET_STATUSES }, createdAt: { gte: new Date(now.getTime() - MERGE_WINDOW_MS) } }, orderBy: { createdAt: "desc" } });

export function chatRouter(db: PrismaClient, cloud: Messenger | null): Router {
  const router = Router();
  router.use(express.json({ limit: "5kb" }));

  // Konuşma listesi: son mesaja göre yeniden eskiye, okunmamış sayısıyla
  router.get("/conversations", async (req, res) => {
    // brandId=all: tüm markaların konuşmaları tek listede
    const brand = req.query.brandId === "all" ? null : await resolveBrand(db, req.query.brandId);
    if (!brand && req.query.brandId !== "all") return res.status(404).json({ error: "Marka bulunamadı." });
    const brandNames = new Map((await db.brand.findMany({ select: { id: true, name: true } })).map((b) => [b.id, b.name]));
    const groups = await db.message.groupBy({ by: ["brandId", "customerId"], where: brand ? { brandId: brand.id } : {}, _max: { createdAt: true }, orderBy: { _max: { createdAt: "desc" } }, take: 100 });
    const customers = await db.customer.findMany({ where: { id: { in: groups.map((g) => g.customerId) } } });
    const byId = new Map<number, Customer>(customers.map((c) => [c.id, c]));
    const now = new Date();

    const out: ChatConversationDto[] = [];
    for (const g of groups) {
      const c = byId.get(g.customerId);
      if (!c) continue;
      const last = await db.message.findFirst({ where: { brandId: g.brandId, customerId: c.id }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
      if (!last) continue;
      const unread = await db.message.count({ where: unreadWhere(g.brandId, c) });
      const win = await windowOf(db, g.brandId, c.id, now);
      out.push({
        brandId: g.brandId,
        brandName: brandNames.get(g.brandId) ?? "",
        customerId: c.id,
        name: c.name,
        phone: c.waId,
        lastBody: last.body,
        lastType: last.type,
        lastDirection: last.direction === "IN" ? "IN" : "OUT",
        lastAt: last.createdAt.toISOString(),
        unread,
        windowOpen: win.open,
        channel: asChannel(last.direction === "IN" ? last.channel : await replyChannel(db, g.brandId, c)),
      });
    }
    res.json(out);
  });

  router.get("/unread", async (req, res) => {
    const brand = await resolveBrand(db, req.query.brandId);
    if (!brand) return res.status(404).json({ error: "Marka bulunamadı." });
    const customers = await db.customer.findMany({ where: { messages: { some: { brandId: brand.id, direction: "IN" } } } });
    let count = 0;
    for (const c of customers) count += await db.message.count({ where: unreadWhere(brand.id, c) });
    res.json({ count });
  });

  router.get("/:customerId", async (req, res) => {
    const brand = await resolveBrand(db, req.query.brandId);
    if (!brand) return res.status(404).json({ error: "Marka bulunamadı." });
    const customerId = Number(req.params.customerId);
    const customer = Number.isInteger(customerId) ? await db.customer.findUnique({ where: { id: customerId } }) : null;
    if (!customer) return res.status(404).json({ error: "Müşteri bulunamadı." });

    const recent = await db.message.findMany({ where: { brandId: brand.id, customerId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 200 });
    if (req.query.read === "1") await db.message.updateMany({ where: { brandId: brand.id, customerId, direction: "IN", status: "RECEIVED" }, data: { status: "SEEN" } });
    const win = await windowOf(db, brand.id, customerId);
    const order = await openOrder(db, brand.id, customerId);
    const dto: ChatThreadDto = {
      noteOrder: order ? { id: order.id, note: order.note, since: new Date(order.createdAt.getTime() - NOTE_LOOKBACK_MS).toISOString() } : null,
      customer: { id: customer.id, name: customer.name, phone: customer.waId },
      channel: await replyChannel(db, brand.id, customer),
      messages: recent.reverse().map(toMessageDto),
      windowOpen: win.open,
      windowEndsAt: win.endsAt,
    };
    res.json(dto);
  });

  async function send(req: express.Request, res: express.Response, kind: "text" | "catalog") {
    const parsed = z
      .object({ brandId: z.number().int().optional(), text: z.string().trim().min(1, "Mesaj boş olamaz.").max(MAX_TEXT, `Mesaj en fazla ${MAX_TEXT} karakter olabilir.`).optional() })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Geçersiz istek." });
    if (kind === "text" && !parsed.data.text) return res.status(400).json({ error: "Mesaj boş olamaz." });
    const brand = await resolveBrand(db, parsed.data.brandId === undefined ? undefined : String(parsed.data.brandId));
    if (!brand) return res.status(404).json({ error: "Marka bulunamadı." });
    const customerId = Number(req.params.customerId);
    const customer = Number.isInteger(customerId) ? await db.customer.findUnique({ where: { id: customerId } }) : null;
    if (!customer) return res.status(404).json({ error: "Müşteri bulunamadı." });

    const channel = await replyChannel(db, brand.id, customer);
    if (!cloud) return res.status(503).json({ error: "Mesaj gönderim kanalı tanımlı değil." });
    if (channel === "telegram") {
      const a = addrOf(brand, customer, "telegram");
      if (!a) return res.status(409).json({ error: "Bu müşterinin Telegram sohbeti yok, mesaj gönderilemez." });
      if (!(cloud.can?.(a[0]) ?? true)) return res.status(503).json({ error: `${brand.name} için Telegram botu tanımlı değil.` });
      if (kind === "catalog") return res.status(409).json({ error: "Menü düğmesi yalnız WhatsApp yazışmalarında gönderilir; Telegram'da menü botun menü düğmesindedir." });
      try {
        const text = parsed.data.text!;
        const id = await cloud.sendText(...a, text);
        res.json(toMessageDto(await recordOutbound(db, { brandId: brand.id, customerId, type: "text", body: text, waMessageId: id, channel: "telegram" })));
      } catch (err) {
        logger.warn({ err: (err as Error).message }, "panelden Telegram mesajı gönderilemedi");
        res.status(err instanceof TelegramApiError ? 502 : 500).json({ error: `Telegram mesajı gönderilemedi: ${(err as Error).message}` });
      }
      return;
    }
    if (!brand.waPhoneNumberId) return res.status(503).json({ error: `${brand.name} için Cloud API telefon numarası kimliği girilmemiş (Markalar sayfası).` });
    if (!customer.waId) return res.status(409).json({ error: "Bu müşterinin telefon numarası yok (yalnızca Meta kullanıcı kimliği var), mesaj gönderilemez." });
    const win = await windowOf(db, brand.id, customerId);
    if (!win.open) return res.status(409).json({ error: sendFailureText("re-engagement") });

    try {
      const text = kind === "catalog" ? parsed.data.text ?? CATALOG_TEXT : parsed.data.text!;
      const id = kind === "catalog" ? await sendMenu(db, cloud, brand, customer.waId, text) : await cloud.sendText(brand.waPhoneNumberId, customer.waId, text);
      const saved = await recordOutbound(db, { brandId: brand.id, customerId, type: kind, body: text, waMessageId: id });
      res.json(toMessageDto(saved));
    } catch (err) {
      const e = err as CloudApiError;
      logger.warn({ code: e.code, err: e.message }, "panelden mesaj gönderilemedi");
      res.status(err instanceof CloudApiError ? 502 : 500).json({ error: sendFailureText(e.message, e.code) });
    }
  }

  // Müşterinin yazdığı mesajı açık siparişinin notuna ekler; POS'a yazılmış sipariş de güncellenir
  router.post("/:customerId/note", async (req, res) => {
    const parsed = z.object({ brandId: z.number().int().optional(), messageId: z.number().int() }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Geçersiz istek." });
    const brand = await resolveBrand(db, parsed.data.brandId === undefined ? undefined : String(parsed.data.brandId));
    if (!brand) return res.status(404).json({ error: "Marka bulunamadı." });
    const customerId = Number(req.params.customerId);
    const message = Number.isInteger(customerId) ? await db.message.findFirst({ where: { id: parsed.data.messageId, brandId: brand.id, customerId, direction: "IN", type: "text" } }) : null;
    if (!message) return res.status(404).json({ error: "Mesaj bulunamadı." });
    const order = await openOrder(db, brand.id, customerId);
    if (!order) return res.status(409).json({ error: "Notun ekleneceği açık sipariş yok (yola çıkmış ya da kapanmış olabilir)." });
    const text = message.body.replace(/\s+/g, " ").trim();
    const note = joinNotes(order.note, text);
    if (note !== order.note) {
      if (order.note && note.length >= MAX_NOTE && !note.endsWith(text)) return res.status(409).json({ error: "Sipariş notu dolu; notu sipariş ekranından kısaltın." });
      await db.order.update({ where: { id: order.id }, data: { note } });
      await db.orderChange.create({ data: { orderId: order.id, text: `Yazışmadan nota eklendi: ${text}`.slice(0, 300) } });
      notifyCartChanged(order.id);
    }
    res.json({ orderId: order.id, note });
  });

  router.post("/:customerId/send", (req, res) => void send(req, res, "text"));
  router.post("/:customerId/catalog", (req, res) => void send(req, res, "catalog"));

  return router;
}
