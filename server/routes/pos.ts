import express, { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { addMissingPosPortions } from "../services/pos-portions";
import type { PrismaClient } from "@prisma/client";
import { logger } from "../lib/logger";
import { resolveBrand } from "../services/brands";
import { applyPosGroup, importPosCustomers, newPosToken, PosApplyError, pendingPosLookups, posTokenSet, resolvePosLookups, storeSnapshot, syncPricesFromPos, verifyPosToken } from "../services/pos-bridge";
import { latestSnapshot, mapReport, orderPayload, posNorm, posSnapshotSchema } from "../services/pos-map";
import { applyPosEvents, markPosEntered, readPosAlerts, setPosAlert, trackingList } from "../services/pos-tracking";
import type { Messenger } from "../services/messenger";
import { DEFAULT_BASE_URL, getWriteMode, setTestOrders, setWriteMode, storeIdOf, testOrdersOn, type SuitableSync } from "../services/suitable-sync";

/** POS siparişi sayılan pencere: bundan eski HAZIR sipariş eklentiye verilmez (personel elle girmiştir). */
const ORDER_WINDOW_MS = 24 * 60 * 60 * 1000;
const customersKey = (brandCode: string) => `pos.customers.${brandCode}`;

/**
 * Eklenti uçları (/api/pos-ext): oturum çerezi yok, "X-Pos-Token" başlığındaki anahtarla doğrulanır.
 * POS şubesi (cafeId) bir markaya bağlanır; menü, müşteri ve siparişler o marka için işlenir.
 */
export function posExtRouter(db: PrismaClient, onChange: (brandId: number) => void = () => undefined, cloud: Messenger | null = null, publicBaseUrl: string | null = null, sync: SuitableSync | null = null): Router {
  const router = Router();
  // Chrome eklentisinden gelen istekler (chrome-extension:// kökeni): CORS izni; doğrulama yine anahtarla
  router.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.get("origin");
    if (origin && /^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Pos-Token");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Max-Age", "600");
    }
    if (req.method === "OPTIONS") return void res.status(204).end();
    next();
  });
  router.use(express.json({ limit: "6mb" }));
  router.use(async (req: Request, res: Response, next: NextFunction) => {
    if (!(await verifyPosToken(db, req.get("x-pos-token") ?? undefined))) return void res.status(401).json({ error: "Eklenti anahtarı geçersiz. Panelde POS sayfasından yeni anahtar oluşturup eklentiye girin." });
    next();
  });

  const brandOfCafe = async (cafeId: unknown, res: Response) => {
    const brand = typeof cafeId === "string" && cafeId ? await db.brand.findUnique({ where: { posCafeId: cafeId } }) : null;
    if (!brand) res.status(409).json({ error: "Bu POS şubesi henüz bir markaya bağlı değil. Eklentide markayı seçip menüyü gönderin." });
    return brand;
  };

  router.get("/brands", async (_req, res) => {
    const brands = await db.brand.findMany({ orderBy: { sortOrder: "asc" }, select: { id: true, code: true, name: true, posCafeId: true } });
    res.json(brands);
  });

  // POS menüsü: şube bir markaya bağlıysa ona, değilse gönderilen brandId'ye bağlanıp kaydedilir
  router.post("/snapshot", async (req, res) => {
    const parsed = posSnapshotSchema.extend({ brandId: z.number().int().optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: `Menü verisi okunamadı: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}` });
    const { brandId, ...data } = parsed.data;
    let brand = await db.brand.findUnique({ where: { posCafeId: data.cafeId } });
    if (!brand) {
      if (brandId === undefined) return res.status(409).json({ error: "Bu POS şubesi henüz bir markaya bağlı değil. Eklentide markayı seçin." });
      const target = await db.brand.findUnique({ where: { id: brandId } });
      if (!target) return res.status(404).json({ error: "Marka bulunamadı." });
      if (target.posCafeId && target.posCafeId !== data.cafeId) return res.status(409).json({ error: `${target.name} başka bir POS şubesine bağlı. Panelde POS sayfasından bağlantıyı kaldırın.` });
      brand = await db.brand.update({ where: { id: target.id }, data: { posCafeId: data.cafeId } });
    }
    await storeSnapshot(db, brand.id, data);
    // Çelişkide POS esas: panel fiyatları ve seçenek ücretleri POS'un paket fiyatına eşitlenir, katalog eşitlemesi tetiklenir
    const prices = await syncPricesFromPos(db, brand.id, data);
    if (prices.products.length || prices.choices) onChange(brand.id);
    const report = await mapReport(db, brand.id);
    logger.info({ brand: brand.code, products: data.products.length, issues: report.issues.length, pricesUpdated: prices.products.length, choicesUpdated: prices.choices }, "POS menüsü alındı");
    res.json({ brandId: brand.id, brandName: brand.name, products: data.products.length, ok: report.ok, checked: report.checked, issues: report.issues.length, requiredMissing: report.issues.filter((i) => i.kind === "requiredMissing").length, pricesUpdated: prices.products, choicesUpdated: prices.choices });
  });

  const customersBody = z.object({
    cafeId: z.string().min(1).max(100),
    batch: z.number().int().min(0).default(0),
    of: z.number().int().min(1).default(1),
    customers: z.array(z.object({ name: z.string().max(200).nullable().default(null), phones: z.array(z.string().max(40)).max(5), addresses: z.array(z.string().max(500)).max(30).default([]) })).max(3000),
  });
  router.post("/customers", async (req, res) => {
    const parsed = customersBody.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Müşteri verisi okunamadı." });
    const brand = await brandOfCafe(parsed.data.cafeId, res);
    if (!brand) return;
    const stats = await importPosCustomers(db, parsed.data.customers);
    // Parça parça gelir: ilk parçada sıfırlanır, sonrakilerde toplanır
    const key = customersKey(brand.code);
    const prev = parsed.data.batch > 0 ? JSON.parse((await db.setting.findUnique({ where: { key } }))?.value ?? "{}") : {};
    const sum = Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, (prev[k] ?? 0) + v]));
    await db.setting.upsert({ where: { key }, create: { key, value: JSON.stringify({ ...sum, at: new Date().toISOString(), batch: parsed.data.batch + 1, of: parsed.data.of }) }, update: { value: JSON.stringify({ ...sum, at: new Date().toISOString(), batch: parsed.data.batch + 1, of: parsed.data.of }) } });
    res.json(stats);
  });

  // POS'a yazılmayı bekleyen siparişler: müşteri adımları bitmiş, yola çıkmamış, son 24 saat.
  // Aynı POS şubesinde birden çok işletme (ör. Yerinde Pide, Yerinde Tandır) olabildiği için POS'a bağlı TÜM markaların siparişleri,
  // yazılacakları işletmeyle (POS şube kimliği + adı) birlikte döner; eklenti doğru işletmenin sipariş ekranını açar.
  router.get("/orders", async (_req, res) => {
    // API yazma yönteminde siparişleri sunucu kendisi Suitable'a yazar; eklentiye sipariş verilmez (çift kayıt olmasın)
    if ((await getWriteMode(db, sync?.cfg ?? null)) === "api") return void res.json({ brands: [], orders: [], lookups: await pendingPosLookups(db), writeMode: "api" });
    const brands = await db.brand.findMany({ where: { posCafeId: { not: null } }, orderBy: { sortOrder: "asc" } });
    const out = [];
    for (const brand of brands) {
      const orders = await db.order.findMany({
        where: { brandId: brand.id, status: { in: ["NEW", "PREPARING"] }, stage: "READY", posRef: null, createdAt: { gte: new Date(Date.now() - ORDER_WINDOW_MS) } },
        orderBy: { createdAt: "asc" },
        take: 30,
        include: { customer: true, items: { orderBy: { id: "asc" }, include: { options: { orderBy: { id: "asc" } } } } },
      });
      const snap = await latestSnapshot(db, brand.id);
      for (const o of orders) out.push({ ...(await orderPayload(db, o, snap?.data ?? null)), brand: { id: brand.id, name: brand.name, posCafeId: brand.posCafeId!, posCafeName: snap?.data.cafeName ?? "" } });
    }
    out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    res.json({ brands: brands.map((b) => ({ id: b.id, name: b.name, posCafeId: b.posCafeId })), orders: out, lookups: await pendingPosLookups(db) });
  });

  // Otomatik müşteri sorgusu sonucu: eklenti bekleyen telefonları POS'a bağlı işletmelerde aradı, bulduklarını gönderir
  router.post("/lookups", async (req, res) => {
    const parsed = z
      .object({
        phones: z.array(z.string().max(40)).max(50),
        customers: customersBody.shape.customers,
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Sorgu sonucu okunamadı." });
    const stats = await resolvePosLookups(db, parsed.data.phones, parsed.data.customers);
    if (parsed.data.customers.length) logger.info({ phones: parsed.data.phones.length, found: parsed.data.customers.length, addressesAdded: stats.addressesAdded }, "POS müşteri sorgusu işlendi");
    res.json(stats);
  });

  // Eklenti siparişi POS'ta oluşturdu: POS numarası kaydedilir, bir daha listelenmez
  router.post("/orders/:id/done", async (req, res) => {
    const parsed = z.object({ cafeId: z.string().min(1).max(100), posRef: z.string().trim().min(1).max(40) }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Geçersiz istek." });
    const brand = await brandOfCafe(parsed.data.cafeId, res);
    if (!brand) return;
    const id = Number(req.params.id);
    const order = Number.isInteger(id) ? await db.order.findFirst({ where: { id, brandId: brand.id } }) : null;
    if (!order) return res.status(404).json({ error: "Sipariş bulunamadı." });
    await db.order.update({ where: { id }, data: { posRef: parsed.data.posRef, posAt: new Date() } });
    await db.orderChange.create({ data: { orderId: id, text: `POS'a yazıldı: ${parsed.data.posRef}` } });
    // Müşteriye anında "siparişiniz alındı" (sipariş Hazırlanıyor olur)
    await markPosEntered(db, cloud, publicBaseUrl, id).catch((err: Error) => logger.warn({ orderId: id, err: err.message }, "POS girişi bildirilemedi"));
    res.json({ ok: true });
  });

  // Eklentinin kendi kendine kontrolü: POS arayüzünde beklenen parça bulunamazsa ya da otomatik mod art arda hata verirse uyarı bırakır
  router.post("/alert", async (req, res) => {
    const parsed = z.object({ kind: z.enum(["ui", "auto"]), text: z.string().trim().max(400).optional(), clear: z.boolean().optional() }).safeParse(req.body ?? {});
    if (!parsed.success || (!parsed.data.clear && !parsed.data.text)) return res.status(400).json({ error: "Geçersiz istek." });
    await setPosAlert(db, parsed.data.kind, parsed.data.clear ? null : parsed.data.text!);
    if (!parsed.data.clear) logger.warn({ kind: parsed.data.kind, text: parsed.data.text }, "POS eklentisi uyarı bıraktı");
    res.json({ ok: true });
  });

  // Durum takibi: eklenti POS'a girilmiş, bitmemiş siparişleri alır; POS'ta gördüğü değişiklikleri gönderir
  router.get("/tracking", async (_req, res) => {
    res.json({ orders: await trackingList(db) });
  });
  router.post("/tracking", async (req, res) => {
    const parsed = z.object({ updates: z.array(z.object({ id: z.number().int(), event: z.enum(["ON_THE_WAY", "DELIVERED", "CANCELLED"]) })).max(100) }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Geçersiz istek." });
    const changed = await applyPosEvents(db, cloud, publicBaseUrl, parsed.data.updates);
    if (changed) logger.info({ changed }, "POS durumları işlendi");
    res.json({ changed });
  });

  return router;
}

/** Panel (yönetici): eklenti anahtarı, şube bağlantısı, eşleşme raporu, eksik zorunlu seçeneği WhatsApp'a ekleme. */
export function posAdminRouter(db: PrismaClient, sync: SuitableSync | null = null): Router {
  const router = Router();
  router.use(express.json({ limit: "5kb" }));

  const suitableInfo = (brand: { code: string; posCafeId: string | null }) => {
    const c = sync?.cfg ?? null;
    return c
      ? { configured: true, source: c.source, baseUrl: c.baseUrl, keyHint: c.apiKey.length > 8 ? c.apiKey.slice(0, 4) + "…" + c.apiKey.slice(-4) : "…", priceMode: sync!.priceMode(), store: storeIdOf(c, brand), webhookSecretSet: !!c.webhookSecret, webhookUrl: sync?.webhookUrl() ?? null }
      : { configured: false, source: null, baseUrl: DEFAULT_BASE_URL, keyHint: null, priceMode: "auto", store: null, webhookSecretSet: false, webhookUrl: sync?.webhookUrl() ?? null };
  };

  router.get("/", async (req, res) => {
    const brand = await resolveBrand(db, req.query.brandId);
    if (!brand) return res.status(404).json({ error: "Marka bulunamadı." });
    const customers = (await db.setting.findUnique({ where: { key: customersKey(brand.code) } }))?.value;
    res.json({ writeMode: await getWriteMode(db, sync?.cfg ?? null), testOrders: await testOrdersOn(db), evaluatePayment: (await sync?.evaluatePaymentOn()) ?? false, suitable: suitableInfo(brand), tokenSet: await posTokenSet(db), posCafeId: brand.posCafeId, customers: customers ? JSON.parse(customers) : null, report: await mapReport(db, brand.id), alerts: await readPosAlerts(db) });
  });

  router.delete("/alerts/:kind", async (req, res) => {
    const kind = req.params.kind;
    if (kind !== "ui" && kind !== "auto" && kind !== "api") return res.status(400).json({ error: "Geçersiz uyarı türü." });
    await setPosAlert(db, kind, null);
    res.json({ ok: true });
  });

  // Hafif sorgu: panel sayfaları (ödeme şekilleri, ürün formu) API yönteminde hangi ayarların işlevsiz olduğunu göstermek için kullanır
  router.get("/mode", async (_req, res) => {
    res.json({ writeMode: await getWriteMode(db, sync?.cfg ?? null) });
  });

  // POS'a yazma yöntemi: "api" (Suitable Dış Kaynak API'si) ya da "extension" (Chrome eklentisi)
  router.put("/mode", async (req, res) => {
    const parsed = z.object({ mode: z.enum(["api", "extension"]) }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Geçersiz yöntem." });
    if (parsed.data.mode === "api" && !sync?.configured()) return res.status(409).json({ error: "Önce Suitable API anahtarını girin." });
    await setWriteMode(db, parsed.data.mode);
    res.json({ writeMode: parsed.data.mode });
  });

  // Test siparişi: açıkken siparişler test:true ile gönderilir (sayaçlar etkilenmez; fiş ve satış raporunda görünür, iptal edilmeli)
  router.put("/suitable-test", async (req, res) => {
    const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Geçersiz istek." });
    await setTestOrders(db, parsed.data.enabled);
    res.json({ testOrders: parsed.data.enabled });
  });

  // Suitable işletme durumu (anahtarın kanalında teslimat/gel-al açık mı, kapalıysa nedeni)
  router.get("/suitable-status", async (_req, res) => {
    if (!sync?.configured()) return res.status(409).json({ error: "Suitable API anahtarı tanımlı değil." });
    try {
      const { stores } = await sync.http.listStores();
      const brands = await db.brand.findMany({ orderBy: { sortOrder: "asc" } });
      res.json({
        stores: stores.map((s) => ({ id: s.id, name: s.name, brand: brands.find((b) => sync.cfg && storeIdOf(sync.cfg, b) === s.id)?.name ?? null, delivery: s.availability?.delivery ?? null, pickup: s.availability?.pickup ?? null })),
      });
    } catch (err) {
      res.status(502).json({ error: `Suitable'a ulaşılamadı: ${(err as Error).message}` });
    }
  });

  // Bağlantı ayarı: anahtar (işletme POS'tan üretir: Ayarlar > Entegrasyonlar > Dış Kaynak API), adres, fiyat modu. Anahtar boşsa değişmez; geri gösterilmez.
  router.put("/suitable-config", async (req, res) => {
    const parsed = z
      .object({
        baseUrl: z.string().trim().max(200).optional(),
        apiKey: z.string().trim().max(300).optional(),
        priceMode: z.enum(["platform", "server", "auto"]).optional(),
        evaluatePayment: z.boolean().optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Geçersiz ayar." });
    const { baseUrl, apiKey } = parsed.data;
    if (!sync) return res.status(409).json({ error: "Suitable API bu sunucuda kullanılamıyor." });
    if (apiKey && !/^swk_[A-Za-z0-9_-]{6,}$/.test(apiKey)) return res.status(400).json({ error: "Anahtar swk_ ile başlamalı (POS'ta Ayarlar > Entegrasyonlar > Dış Kaynak API'den üretilir)." });
    if (baseUrl && !/^https?:\/\/[^\s/]+/.test(baseUrl)) return res.status(400).json({ error: "Adres https:// ile başlamalı." });
    await sync.saveConfig({ baseUrl: baseUrl || undefined, apiKey: apiKey || undefined, priceMode: parsed.data.priceMode, evaluatePayment: parsed.data.evaluatePayment });
    res.json({ ok: true });
  });

  // Webhook: kur (bizim adresimize, gizli anahtar kaydedilir), dene (ping), kaldır, durumu oku
  router.post("/suitable-webhook", async (req, res) => {
    const parsed = z.object({ action: z.enum(["setup", "test", "remove", "status"]) }).safeParse(req.body ?? {});
    if (!parsed.success || !sync?.configured()) return res.status(409).json({ error: "Önce Suitable API anahtarını girin." });
    try {
      if (parsed.data.action === "setup") return res.json(await sync.setupWebhook());
      if (parsed.data.action === "remove") return res.json((await sync.removeWebhook(), { ok: true }));
      if (parsed.data.action === "test") return res.json(await sync.http.testWebhook());
      res.json(await sync.http.getWebhook());
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : "Suitable isteği başarısız." });
    }
  });

  // Menü ve fiyatları Suitable'dan şimdi eşitle (panel fiyatları POS'un Dış Kaynak kanal fiyatına çekilir)
  router.post("/suitable-sync", async (_req, res) => {
    if (!sync) return res.status(409).json({ error: "Suitable API kullanılmıyor." });
    res.json({ changed: await sync.syncMenus() });
  });

  // Suitable'a yazılamayan siparişi yeniden dene (sayaçlar sıfırlanır)
  router.post("/orders/:id/retry", async (req, res) => {
    const id = Number(req.params.id);
    if (!sync || !Number.isInteger(id)) return res.status(409).json({ error: "Suitable API kullanılmıyor." });
    if (!(await sync.retry(id))) return res.status(409).json({ error: "Sipariş yeniden denenemez (zaten POS'a yazılmış ya da bulunamadı)." });
    res.json({ ok: true });
  });

  router.post("/token", async (_req, res) => {
    res.json({ token: await newPosToken(db) });
  });

  router.delete("/link", async (req, res) => {
    const brand = await resolveBrand(db, req.query.brandId);
    if (!brand) return res.status(404).json({ error: "Marka bulunamadı." });
    await db.brand.update({ where: { id: brand.id }, data: { posCafeId: null } });
    res.json({ ok: true });
  });

  // Son POS menüsündeki ürün adları ve porsiyonları (panel ürününü POS adıyla eşleştirmek için)
  router.get("/pos-products", async (req, res) => {
    const brand = await resolveBrand(db, req.query.brandId);
    if (!brand) return res.status(404).json({ error: "Marka bulunamadı." });
    const snap = await latestSnapshot(db, brand.id);
    res.json({ snapshotAt: snap?.createdAt ?? null, products: (snap?.data.products ?? []).map((p) => ({ name: p.name, category: p.category, active: p.active, price: p.price, variants: p.variants.map((v) => ({ name: v.name, price: v.price })) })) });
  });

  // Panel ürününü (tüm porsiyonlarıyla) POS'taki ada bağlar: siparişte POS'a bu adla yazılır. Müşteriye görünen ad değişmez.
  router.post("/link-product", async (req, res) => {
    const parsed = z.object({ productId: z.number().int(), posName: z.string().trim().min(1).max(200) }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Geçersiz istek." });
    const p = await db.product.findUnique({ where: { id: parsed.data.productId } });
    if (!p) return res.status(404).json({ error: "Ürün bulunamadı." });
    const snap = await latestSnapshot(db, p.brandId);
    if (!snap?.data.products.some((x) => posNorm(x.name) === posNorm(parsed.data.posName))) return res.status(409).json({ error: "POS menüsünde bu adla ürün yok." });
    const where = p.groupKey ? { brandId: p.brandId, groupKey: p.groupKey } : { id: p.id };
    const { count } = await db.product.updateMany({ where, data: { sourceKey: `rms:${parsed.data.posName}` } });
    res.json({ updated: count, report: await mapReport(db, p.brandId) });
  });

  // POS'ta tanımlı olup panelde olmayan porsiyonları ekler (yarım hariç). dryRun (varsayılan) yalnızca rapor verir.
  router.post("/add-portions", async (req, res) => {
    const parsed = z.object({ brandId: z.number().int(), dryRun: z.boolean().default(true) }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Geçersiz istek." });
    res.json(await addMissingPosPortions(db, parsed.data.brandId, parsed.data.dryRun));
  });

  router.post("/apply-group", async (req, res) => {
    const parsed = z.object({ brandId: z.number().int(), productId: z.number().int(), posGroup: z.string().min(1).max(200) }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Geçersiz istek." });
    try {
      const out = await applyPosGroup(db, parsed.data.brandId, parsed.data.productId, parsed.data.posGroup);
      res.json({ ...out, report: await mapReport(db, parsed.data.brandId) });
    } catch (err) {
      if (err instanceof PosApplyError) return res.status(409).json({ error: err.message });
      throw err;
    }
  });

  return router;
}
