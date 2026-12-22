import { installDnsCache } from "./lib/dns-cache";
// Docker DNS ara ara yanıt vermiyor (EAI_AGAIN): son bilinen adres yedeği + IPv4 öncelik
installDnsCache();
import express from "express";
import next from "next";
import { EnvError, loadEnv } from "./lib/env";
import { logger } from "./lib/logger";
import { db } from "./lib/db";
import { requireAuth } from "./middleware/require-auth";
import { authRouter } from "./routes/auth";
import { catalogThumbRouter } from "./routes/catalog-thumb";
import { reportsRouter } from "./routes/reports";
import { menuSyncRouter } from "./routes/menu-sync";
import { posAdminRouter, posExtRouter } from "./routes/pos";
import { SuitableSync } from "./services/suitable-sync";
import { setApiDiscountProvider } from "./services/discount";
import { staffRouter } from "./routes/staff";
import { categoriesRouter, productsRouter } from "./routes/products";
import { imagesRouter } from "./routes/images";
import { metaRouter } from "./routes/meta";
import { brandsRouter } from "./routes/brands";
import { purgeOldWebhookEvents, webhooksRouter } from "./routes/webhooks";
import { whatsappRouter } from "./routes/whatsapp";
import { ordersRouter } from "./routes/orders";
import { soundRouter } from "./routes/sound";
import { messagesRouter } from "./routes/messages";
import { chatRouter } from "./routes/chat";
import { publicRouter } from "./routes/public";
import { channelsRouter } from "./routes/channels";
import { paymentsRouter } from "./routes/payments";
import { ratingsRouter } from "./routes/ratings";
import { createImportRunner, customersRouter, robotRouter } from "./routes/customers";
import { businessRouter } from "./routes/business";
import { hoursRouter } from "./routes/hours";
import { backupsRouter } from "./routes/backups";
import { optionsRouter } from "./routes/options";
import { BackupService, backupDue } from "./services/backup";
import { purgeExpired } from "./services/business";
import { configureNotice } from "./services/notice";
import { ensureDefaultChannels } from "./services/channels";
import { handleOrderReply, offerMergeOrStart, setCustomerLookup, setLoyaltyProvider } from "./services/order-flow";
import { sendClosedNotice, sendMinBasketNotice, sendPreorderNoticeIfNeeded } from "./services/hours";
import { applyBundledImages } from "./services/bundled-images";
import { startOrderTimeouts } from "./services/order-timeouts";
import { startDeliveryFallback } from "./services/pos-tracking";
import { TelegramClient } from "./services/telegram";
import { telegramAppRouter } from "./routes/telegram-app";
import { webOrderRouter } from "./routes/web-order";
import { configureWebOrder } from "./services/web-order";
import { Gateway } from "./services/messenger";
import { configureTelegramBots } from "./services/telegram-bot";
import { repeatOrderIfAsked } from "./services/repeat-order";
import { ensureDefaultPaymentTypes } from "./services/payment";
import { sendWelcomeIfNeeded } from "./services/chat";
import { cancelMoreCategories, handleMenuReply } from "./services/menu-message";
import { setCartChangedHook } from "./services/order-edit";
import { handleRegistration, hasOpenRegistration, offerRegistration, runRegistrationTimeouts, setRegistrationDeps } from "./services/registration";
import { signupRouter } from "./routes/signup";
import { handleReminderOptOut, setOptOutHook, startPointsReminders } from "./services/points-reminder";
import { pointsReminderRouter } from "./routes/points-reminder";
import { setDeliveryPointsProvider } from "./services/order-messages";
import { handlePointsInquiry, setNotFoundOffer, setWalletLookup } from "./services/points-inquiry";
import { WahaClient } from "./services/waha";
import { WhatsappCloudClient } from "./services/whatsapp-cloud";
import { bootstrapBrands } from "./services/brands";
import { SyncCoordinator, handlePublicUrlChange, refreshExpiredSoldOut } from "./services/meta-sync";
import path from "node:path";

async function main() {
  let env;
  try {
    env = loadEnv();
  } catch (err) {
    // Eksik yapılandırmada sessizce devam etme: açık hata ile dur.
    console.error(err instanceof EnvError ? err.message : err);
    process.exit(1);
  }

  const dev = env.nodeEnv !== "production";
  const nextApp = next({ dev, dir: process.cwd() });
  const handle = nextApp.getRequestHandler();
  await nextApp.prepare();

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // Traefik arkasında gerçek istemci IP'si

  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    // Telegram Mini App, Telegram'ın web istemcisinde çerçeve içinde açılır: yalnız /tg/ için Telegram'a izin verilir, diğer her yer çerçevelenemez
    if (req.path.startsWith("/tg/")) res.setHeader("Content-Security-Policy", "frame-ancestors https://web.telegram.org https://*.telegram.org");
    else res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "same-origin");
    next();
  });

  app.get("/api/health", async (_req, res) => {
    try {
      await db.$queryRaw`SELECT 1`;
      res.json({ ok: true });
    } catch (err) {
      logger.error({ err }, "sağlık kontrolü: veritabanı yanıt vermedi");
      res.status(503).json({ ok: false });
    }
  });

  // Yüklenen ürün görselleri herkese açık (Meta çeker). Dosya adları rastgele ek içerir, listeleme kapalı.
  app.use("/uploads", express.static(path.resolve(env.uploadDir), { index: false, dotfiles: "deny", maxAge: "30d", immutable: true }));

  // WAHA webhook: oturum çerezi yok, HMAC imzasıyla doğrulanır (auth'tan ÖNCE bağlanmalı)
  // Yeni siparişte müşteriye "siparişinizi aldık" mesajı (hata sipariş kaydını etkilemez)
  // Müşteriye mesaj gönderen tek geçit: sipariş WhatsApp'tan mı Telegram'dan mı geldiyse oradan gider
  const whatsappClient = env.whatsappCloud?.token ? new WhatsappCloudClient(env.whatsappCloud) : null;
  const telegramClients = Object.fromEntries(Object.entries(env.telegram?.bots ?? {}).map(([code, token]) => [code, new TelegramClient(token, env.telegram!.apiBase)]));
  const gateway = new Gateway(whatsappClient, telegramClients);
  const cloudForAck = gateway;
  // Suitable Dış Kaynak API (env tanımlıysa): yazma yöntemi "api" iken siparişleri POS'a sunucu yazar
  const suitableSync = new SuitableSync(db, env.suitable, cloudForAck, env.publicBaseUrl);
  // API yönteminde kampanya/indirimi POS belirler (evaluate); yöntem eklentiyken sağlayıcı kullanılmaz
  setApiDiscountProvider((orderId) => suitableSync.evaluateOrder(orderId));
  setCustomerLookup((orderId) => suitableSync.lookupCustomer(orderId));
  setWalletLookup((brandId, waId) => suitableSync.customerWallet(brandId, waId));
  setDeliveryPointsProvider((orderId) => suitableSync.deliveryPointsText(orderId));
  setRegistrationDeps({ wallet: (brandId, waId) => suitableSync.customerWallet(brandId, waId) });
  setNotFoundOffer(offerRegistration);
  setOptOutHook((customerId, channel) => suitableSync.queueMarketingWithdrawal(customerId, channel));
  // Sepet değişince (ürün ekleme/çıkarma, ek sepet) POS'a yazılmış sipariş PATCH ile güncellenir
  setCartChangedHook((orderId) => suitableSync.scheduleOrderUpdate(orderId));
  // Kupon/puan/hediye hakkı (loyalty:redeem): numara platform tarafından doğrulanmış müşterilere (WhatsApp; Telegram'da kişi kartı gönderenle aynı) sipariş sonunda sorulur
  setLoyaltyProvider({ options: (orderId) => suitableSync.loyaltyOptions(orderId), preview: (orderId, sel) => suitableSync.loyaltyPreview(orderId, sel) });
  suitableSync.onMenuSynced = (brandId) => posPriceChange(brandId);
  await suitableSync.reload();
  app.use(
    "/api/webhooks",
    webhooksRouter(db, env, {
      gateway,
      suitable: suitableSync ?? undefined,
      // Yeni sepet: ödeme şeklini sor (hata sipariş kaydını etkilemez)
      onOrderCreated: (orderId) => {
        // Sepet geldi: bekleyen "başka kategoriden ekleyin" mesajı gönderilmez
        void db.order
          .findUnique({ where: { id: orderId }, select: { brandId: true, customerId: true } })
          .then((o) => o?.customerId && cancelMoreCategories(o.brandId, o.customerId))
          .catch(() => undefined);
        void sendPreorderNoticeIfNeeded(db, cloudForAck, orderId).then(() => offerMergeOrStart(db, cloudForAck, orderId));
      },
      onRejected: (r) => {
        cancelMoreCategories(r.brand.id, r.customer.id);
        void (r.reason === "closed" ? sendClosedNotice(db, cloudForAck, r.brand, r.customer) : sendMinBasketNotice(db, cloudForAck, r.brand, r.customer, r.totalKurus, r.minKurus));
      },
      // Müşteri yazdı: bekleyen siparişin ödeme/adres adımını işle, yoksa uzun süre sonra ilk mesajsa hoş geldin gönder
      onInbound: (i) =>
        void (async () => {
          cancelMoreCategories(i.brand.id, i.customer.id); // müşteri yazdı: bekleyen "başka kategoriden ekleyin" mesajı gönderilmez
          // QR ile kayıt akışı (açıksa): kayıt isteği, düğmeler ve adım yanıtları diğer akışlardan önce
          if (await handleRegistration(db, cloudForAck, i.brand, i.customer, i.message, i.raw)) return;
          // "Hatırlatma istemiyorum" yanıtı puan sorusundan önce işlenir (içinde "puan" geçebilir)
          if (await handleReminderOptOut(db, cloudForAck, i.brand, i.customer, i.message)) return;
          // "Puanım?" sorusu sipariş akışından önce yanıtlanır (adres bekleyen siparişte adres sanılmasın)
          if (await handlePointsInquiry(db, cloudForAck, i.brand, i.customer, i.message)) {
            // İlk kez (ya da uzun aradan sonra) yazan müşteri puan cevabının ardından karşılamayı, menüyü ve KVKK bilgilendirmesini de alır
            // Kayıt teklif edildiyse ya da kayıt sürüyorsa menü araya girmez
            if (!(await hasOpenRegistration(db, i.brand.id, i.customer.id))) await sendWelcomeIfNeeded(db, cloudForAck, i.brand, i.customer, i.message);
            return;
          }
          if (await repeatOrderIfAsked(db, cloudForAck, i.brand, i.customer, i.message)) return; // "1" = son siparişi tekrarla
          if (await handleMenuReply(db, cloudForAck, i.brand, i.customer, i.raw)) return; // kategori listesinden seçim
          await handleOrderReply(db, cloudForAck, i.brand, i.customer, i.message, i.raw);
          await sendWelcomeIfNeeded(db, cloudForAck, i.brand, i.customer, i.message);
        })(),
    }),
  );

  app.use("/api/public", publicRouter(db));
  app.use("/api/tg", telegramAppRouter(db, env, gateway));
  configureWebOrder({ secret: env.sessionSecret, baseUrl: env.publicBaseUrl });
  app.use("/api/wo", webOrderRouter(db, gateway));
  // POS eklentisi: oturum çerezi yok, kendi anahtarıyla doğrulanır (auth'tan ÖNCE bağlanmalı)
  // Katalog eşitleyici aşağıda kurulur; POS menüsünden gelen fiyat değişiklikleri ona sonradan bağlanır
  let posPriceChange: (brandId: number) => void = () => undefined;
  app.use("/api/pos-ext", posExtRouter(db, (brandId) => posPriceChange(brandId), cloudForAck, env.publicBaseUrl, suitableSync));

  // VPS'teki müşteri robotu: oturum çerezi yok, X-Robot-Token ile doğrulanır (IMPORT_TOKEN yoksa kapalı)
  const importRunner = createImportRunner(db);
  app.use("/api/robot", robotRouter(db, importRunner, process.env.IMPORT_TOKEN));

  app.use(
    requireAuth(env.sessionSecret, {
      adminUsername: env.adminUsername,
      lookup: async (name) => {
        const u = await db.staffUser.findUnique({ where: { username: name } });
        return u?.active ? { role: u.role === "ADMIN" ? "ADMIN" : "USER" } : null;
      },
      secureCookie: env.nodeEnv === "production",
    }),
  );
  app.use("/api/auth", authRouter(env, db));
  app.use("/api/staff", staffRouter(db, env));
  app.use("/api/catalog-thumbnail", (req, res, next) => (res.locals.role === "ADMIN" ? next() : void res.status(403).json({ error: "Bu işlem için yönetici olmalısınız." })), catalogThumbRouter(db));
  app.use("/api/reports", (req, res, next) => (res.locals.role === "ADMIN" ? next() : void res.status(403).json({ error: "Bu işlem için yönetici olmalısınız." })), reportsRouter(db));
  app.use("/api/pos", (req, res, next) => (res.locals.role === "ADMIN" ? next() : void res.status(403).json({ error: "Bu işlem için yönetici olmalısınız." })), posAdminRouter(db, suitableSync));

  await bootstrapBrands(db, env);
  await ensureDefaultChannels(db);
  await ensureDefaultPaymentTypes(db);
  await applyBundledImages(db, "pide", env.uploadDir);
  configureNotice(env.publicBaseUrl);
  const coordinator = new SyncCoordinator(db, env.meta, env.publicBaseUrl, env.metaAutoSync);
  const onChange = (brandId: number) => coordinator.trigger(brandId);
  // POS'tan gelen fiyat ve stok değişiklikleri otomatik eşitleme kapalıyken de kataloğa gider
  posPriceChange = (brandId) => void coordinator.pushPending(brandId).catch((err: Error) => logger.warn({ err: err.message, brandId }, "POS değişiklikleri kataloğa gönderilemedi"));
  // Alan adı değiştiyse katalogdaki görsel adresleri yenilenir (arka planda, açılışı geciktirmez)
  void handlePublicUrlChange(db, env.publicBaseUrl)
    .then((brandIds) => {
      for (const id of brandIds) {
        logger.info({ brandId: id }, "Herkese açık adres değişti: katalog yeniden gönderiliyor");
        coordinator.run(id).catch((err: Error) => logger.warn({ err: err.message, brandId: id }, "adres değişimi sonrası katalog gönderimi başarısız (Ürünler sayfasından 'Meta'ya gönder')"));
      }
    })
    .catch((err) => logger.error({ err }, "adres değişimi denetlenemedi"));
  app.use("/api/brands", brandsRouter(db));
  app.use("/api/products", imagesRouter(db, env.uploadDir, onChange));
  app.use("/api/products", productsRouter(db, onChange, (brandId, id) => coordinator.pushAvailability(brandId, [id])));
  app.use("/api/categories", categoriesRouter(db, onChange));
  app.use("/api/menu-sync", (req, res, next) => (res.locals.role === "ADMIN" ? next() : void res.status(403).json({ error: "Bu işlem için yönetici olmalısınız." })), menuSyncRouter(db, onChange));
  app.use("/api/meta", metaRouter(db, coordinator));
  app.use("/api/whatsapp", whatsappRouter(db, env, env.waha ? new WahaClient(env.waha) : null, whatsappClient));
  app.use("/api/orders", ordersRouter(db, gateway, env.publicBaseUrl, suitableSync));
  app.use("/api/sound", soundRouter(db, env.uploadDir));
  app.use("/api/messages", messagesRouter(db));
  app.use("/api/chat", chatRouter(db, gateway));
  app.use("/api/channels", channelsRouter(db, env.publicBaseUrl));
  app.use("/api/payments", paymentsRouter(db));
  app.use("/api/options", optionsRouter(db));
  app.use("/api/ratings", ratingsRouter(db));
  app.use("/api/customers", customersRouter(db, importRunner));
  app.use("/api/hours", hoursRouter(db));
  app.use("/api/business", businessRouter(db, env.publicBaseUrl));
  // Yedekler kalıcı diskte (yükleme klasörünün yanında): üretimde /data/backups
  // Yanıt vermeyen müşteri: 5 dk sonra soru tekrarı + hatırlatma, 5 dk daha yanıt yoksa otomatik iptal
  startOrderTimeouts(db, cloudForAck, Number(process.env.ORDER_TIMEOUT_TICK_MS) || 20_000);
  startDeliveryFallback(db, cloudForAck, env.publicBaseUrl);
  suitableSync.start(Number(process.env.SUITABLE_TICK_MS) || 5_000, Number(process.env.SUITABLE_POLL_MS) || 60_000);
  // QR ile müşteri kaydı (panelden açılır; varsayılan kapalı): yanıtsız kayıtlar ilerletilir, tamamlananlar POS'a yazılır
  app.use("/api/signup", signupRouter(db, env.publicBaseUrl));
  const registrationTimer = setInterval(() => {
    void runRegistrationTimeouts(db, cloudForAck)
      .then(() => suitableSync.sendRegistrations())
      .catch((err: Error) => logger.warn({ err: err.message }, "Kayıt zamanlayıcısı çalışmadı"));
  }, Number(process.env.SIGNUP_TICK_MS) || 60_000);
  registrationTimer.unref();
  // Teslim sonrası puan hatırlatması (panelden açılır; varsayılan kapalı)
  app.use("/api/points-reminder", pointsReminderRouter(db));
  startPointsReminders(db, cloudForAck, (brandId, waId) => suitableSync.customerWallet(brandId, waId), Number(process.env.POINTS_REMINDER_TICK_MS) || 5 * 60_000);
  // Telegram: yalnız canlıda (TELEGRAM_SET_WEBHOOK=1) webhook ve bot açıklaması yazılır; arka planda, açılışı geciktirmez
  if (env.telegram?.configureOnStart && env.publicBaseUrl?.startsWith("https://")) {
    void configureTelegramBots(db, telegramClients, env.publicBaseUrl);
  }
  const backups = new BackupService(db, process.env.BACKUP_DIR?.trim() || path.join(path.dirname(path.resolve(env.uploadDir)), "backups"), env.uploadDir);
  app.use("/api/backups", backupsRouter(backups));
  // Günlük otomatik yedek: her 10 dakikada bugünkü yedek var mı bakılır (sabah 04:00'ten sonra, Türkiye saatiyle)
  const backupCheck = () =>
    backups
      .list()
      .then((files) => (backupDue(files, new Date()) ? backups.run().then((f) => logger.info({ dosyalar: f.map((x) => x.name) }, "Günlük yedek alındı")) : undefined))
      .catch((err) => logger.error({ err: (err as Error).message }, "günlük yedek alınamadı"));
  const backupTimer = setInterval(backupCheck, 10 * 60 * 1000);
  setTimeout(backupCheck, 60_000);

  // Süresi dolan "bugün tükendi" işaretlerini temizle (sabah ürünler otomatik geri açılır)
  const expiryTimer = setInterval(() => {
    refreshExpiredSoldOut(db, new Date())
      .then((reopened) => {
        if (reopened.length > 0) {
          logger.info(`"Bugün tükendi" işaretleri kaldırıldı (marka: ${reopened.map((r) => r.brandId).join(", ")})`);
          for (const r of reopened) coordinator.pushAvailability(r.brandId, r.ids);
        }
      })
      .catch((err) => logger.error({ err }, "tükendi işareti temizlenemedi"));
  }, 60_000);
  // Kişisel veri içeren ham webhook olaylarını 14 gün sonra sil (açılışta ve saatte bir)
  const purge = () =>
    purgeOldWebhookEvents(db)
      .then((n) => n > 0 && logger.info(`${n} eski webhook olayı silindi`))
      .then(() => purgeExpired(db))
      .then((r) => (r.messages || r.orders || r.ratings) && logger.info(r, "Saklama süresi dolan kayıtlar silindi"))
      .catch((err) => logger.error({ err }, "eski olaylar silinemedi"));
  void purge();
  const purgeTimer = setInterval(purge, 60 * 60 * 1000);
  logger.info(`WhatsApp (WAHA): ${env.waha ? "ayarlı" : "kapalı (WAHA ayarları eksik)"} | Cloud API: ${env.whatsappCloud ? (env.whatsappCloud.token ? "webhook + gönderim" : "yalnızca webhook (jeton yok)") : "kapalı"}`);
  logger.info(`Meta eşitleme: ${env.meta ? (env.metaAutoSync ? "açık, otomatik" : "açık, elle") : "kapalı (Meta ayarları eksik)"}`);

  app.all("*", (req, res) => handle(req, res));

  const server = app.listen(env.port, () => {
    logger.info(`yrndWA http://localhost:${env.port} (${env.nodeEnv}) üzerinde çalışıyor`);
  });

  const shutdown = () => {
    clearInterval(expiryTimer);
    clearInterval(purgeTimer);
    clearInterval(backupTimer);
    coordinator.stop();
    server.close(() => {
      db.$disconnect().finally(() => process.exit(0));
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
