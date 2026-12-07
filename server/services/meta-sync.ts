import type { Brand, PrismaClient } from "@prisma/client";
import { availabilityOf, type ProductStatus } from "../../shared/availability";
import type { SyncSummaryDto } from "../../shared/types";
import type { MetaEnv } from "../lib/env";
import { logger } from "../lib/logger";
import { MetaCatalogClient, buildItemData, type BatchItemError, type BatchRequest, type FetchFn } from "./meta-catalog";

const CHUNK = 100;

export interface SyncOptions {
  /** Yalnızca bu ürünler; verilmezse markanın bekleyen/hatalı tüm ürünleri. */
  ids?: number[];
}

/** Süresi dolan "bugün tükendi" işaretlerini temizler. Marka başına geri açılan ürünleri döndürür. */
export async function refreshExpiredSoldOut(db: PrismaClient, now: Date): Promise<{ brandId: number; ids: number[] }[]> {
  const expired = await db.product.findMany({ where: { soldOutUntil: { lte: now } }, select: { id: true, brandId: true } });
  if (!expired.length) return [];
  await db.product.updateMany({ where: { id: { in: expired.map((e) => e.id) } }, data: { soldOutUntil: null, metaSyncState: "PENDING" } });
  const byBrand = new Map<number, number[]>();
  for (const e of expired) byBrand.set(e.brandId, [...(byBrand.get(e.brandId) ?? []), e.id]);
  return [...byBrand].map(([brandId, ids]) => ({ brandId, ids }));
}

/** Bir markanın ürünlerini o markanın kataloğuna eşitler. Başka markaya ait ürüne dokunmaz. */
export async function syncProducts(
  db: PrismaClient,
  client: MetaCatalogClient,
  brand: Brand,
  publicBaseUrl: string,
  options: SyncOptions = {},
  now: Date = new Date(),
): Promise<SyncSummaryDto> {
  const products = await db.product.findMany({
    where: { brandId: brand.id, ...(options.ids ? { id: { in: options.ids } } : { metaSyncState: { in: ["PENDING", "ERROR"] } }) },
    include: { category: true },
    orderBy: { id: "asc" },
  });

  const summary: SyncSummaryDto = { sent: 0, synced: 0, failed: 0, skipped: 0, errors: [] };
  const fail = async (id: number, retailerId: string, message: string) => {
    await db.product.update({ where: { id }, data: { metaSyncState: "ERROR", metaError: message } });
    summary.failed++;
    summary.errors.push({ retailerId, message });
  };

  interface Pending {
    id: number;
    retailerId: string;
    request: BatchRequest;
    putOnMeta: boolean;
  }
  const queue: Pending[] = [];

  for (const p of products) {
    const availability = availabilityOf({ status: p.status as ProductStatus, soldOutUntil: p.soldOutUntil }, now);

    if (availability === "HIDDEN") {
      if (!p.onMeta) {
        // Katalogda zaten yok, yapılacak bir şey yok
        await db.product.update({ where: { id: p.id }, data: { metaSyncState: "SYNCED", metaError: null } });
        summary.skipped++;
        continue;
      }
      queue.push({ id: p.id, retailerId: p.retailerId, request: { method: "DELETE", data: { id: p.retailerId } }, putOnMeta: false });
      continue;
    }

    const data = buildItemData({ ...p, brandName: brand.name }, availability === "IN_STOCK", publicBaseUrl);
    if (!data) {
      await fail(p.id, p.retailerId, "Görsel yüklenmemiş. Meta, ürünler için görsel ister.");
      continue;
    }
    queue.push({ id: p.id, retailerId: p.retailerId, request: { method: "CREATE", data }, putOnMeta: true });
  }

  for (let i = 0; i < queue.length; i += CHUNK) {
    const chunk = queue.slice(i, i + CHUNK);
    summary.sent += chunk.length;

    let errors: BatchItemError[];
    try {
      const handle = await client.submitBatch(chunk.map((c) => c.request));
      errors = (await client.waitForBatch(handle)).errors;
    } catch (err) {
      // Bu grup Meta'ya ulaşmadı/bitmedi: durumları değiştirme (bekliyor kalsın), hatayı yukarı bildir
      logger.warn({ err: (err as Error).message, brand: brand.code }, "Meta batch başarısız");
      throw err;
    }

    const byId = new Map<string, string>();
    let generic: string | null = null;
    for (const e of errors) {
      if (e.id) byId.set(e.id, e.message);
      else generic = e.message;
    }

    for (const item of chunk) {
      const message = byId.get(item.retailerId) ?? (byId.size === 0 ? generic : null);
      if (message) {
        await fail(item.id, item.retailerId, message);
        continue;
      }
      await db.product.update({
        where: { id: item.id },
        data: { metaSyncState: "SYNCED", metaError: null, metaSyncedAt: now, onMeta: item.putOnMeta },
      });
      summary.synced++;
    }
  }

  return summary;
}

/**
 * Marka başına eşitlemeleri sıraya koyar (bir markada aynı anda tek eşitleme) ve panel
 * değişikliklerinden sonra gecikmeli otomatik çalıştırır. Her markanın kendi katalog kimliği
 * ve (varsa) kendi jetonu vardır.
 */
export class SyncCoordinator {
  private running = new Set<number>();
  private timers = new Map<number, NodeJS.Timeout>();
  private availability = new Map<number, { ids: Set<number>; timer: NodeJS.Timeout }>();

  constructor(
    private readonly db: PrismaClient,
    private readonly meta: MetaEnv | null,
    private readonly publicBaseUrl: string | null,
    private readonly autoSync: boolean,
    private readonly fetchFn?: FetchFn,
    private readonly debounceMs = 3000,
  ) {}

  /** O marka için eksik ayarlar; boşsa eşitleme yapılabilir. */
  blockers(brand: Brand): string[] {
    const list: string[] = [];
    if (!this.meta) list.push("Meta ayarları eksik (META_GRAPH_VERSION, META_ACCESS_TOKEN)");
    if (!brand.metaCatalogId) list.push(`${brand.name} için Meta katalog kimliği girilmemiş (Markalar sayfası)`);
    if (!this.publicBaseUrl) list.push("PUBLIC_BASE_URL tanımlı değil (Meta görselleri bu adresten çeker)");
    return list;
  }

  isAutoSync(): boolean {
    return this.autoSync;
  }

  publicUrl(): string | null {
    return this.publicBaseUrl;
  }

  private clientFor(brand: Brand): MetaCatalogClient {
    const meta = this.meta!;
    return new MetaCatalogClient(
      { version: meta.version, catalogId: brand.metaCatalogId!, token: meta.brandTokens[brand.code] ?? meta.token, baseUrl: meta.baseUrl },
      this.fetchFn,
    );
  }

  async run(brandId: number, options: SyncOptions = {}): Promise<SyncSummaryDto> {
    const brand = await this.db.brand.findUnique({ where: { id: brandId } });
    if (!brand) throw new Error("Marka bulunamadı.");
    const blockers = this.blockers(brand);
    if (blockers.length) throw new Error(blockers.join("; "));
    if (this.running.has(brand.id)) throw new Error("Bu marka için bir eşitleme zaten sürüyor, bitmesini bekleyin.");
    this.running.add(brand.id);
    try {
      const client = this.clientFor(brand);
      const summary = await syncProducts(this.db, client, brand, this.publicBaseUrl!, options);
      for (const message of await syncCollections(this.db, client, brand)) summary.errors.push({ retailerId: "koleksiyon", message });
      return summary;
    } finally {
      this.running.delete(brand.id);
    }
  }

  /** Bir markada değişiklik olduğunda çağrılır; otomatik eşitleme açıksa kısa gecikmeyle çalıştırır. */
  trigger(brandId: number): void {
    if (!this.autoSync) return;
    const existing = this.timers.get(brandId);
    if (existing) clearTimeout(existing);
    this.timers.set(
      brandId,
      setTimeout(() => {
        this.timers.delete(brandId);
        this.run(brandId).catch((err: Error) => logger.warn({ err: err.message, brandId }, "otomatik eşitleme başarısız"));
      }, this.debounceMs),
    );
  }

  /**
   * "Bugün tükendi" ve geri açılma: yalnız bu ürünlerin stok durumunu hemen kataloğa gönderir.
   * Genel otomatik eşitleme kapalıyken de çalışır; mutfak tükendi dediğinde müşteri WhatsApp'ta sepete ekleyemesin.
   * Katalog bağlı değilse sessizce atlar (ürün "bekliyor" kalır, yönetici sonra "Meta'ya gönder"le yollar).
   */
  pushAvailability(brandId: number, ids: number[]): void {
    const entry = this.availability.get(brandId);
    if (entry) clearTimeout(entry.timer);
    const all = new Set([...(entry?.ids ?? []), ...ids]);
    this.availability.set(brandId, { ids: all, timer: setTimeout(() => void this.flushAvailability(brandId), this.debounceMs) });
  }

  /**
   * POS menü eşitlemesinden sonra: markanın "bekliyor" durumundaki ürünlerini (POS'tan gelen fiyat/stok değişikliği ya da
   * daha önce gönderilememiş olan) kataloğa gönderir; genel otomatik eşitleme kapalıyken de çalışır. Gönderim başarısız olursa
   * ürün "bekliyor" kalır ve sonraki eşitlemede yeniden denenir; "hata" durumundakiler (ör. görselsiz) tekrar tekrar gönderilmez.
   */
  async pushPending(brandId: number): Promise<void> {
    const pending = await this.db.product.findMany({ where: { brandId, metaSyncState: "PENDING" }, select: { id: true } });
    if (pending.length) this.pushAvailability(brandId, pending.map((p) => p.id));
  }

  private async flushAvailability(brandId: number): Promise<void> {
    const entry = this.availability.get(brandId);
    if (!entry) return;
    this.availability.delete(brandId);
    const ids = [...entry.ids];
    const brand = await this.db.brand.findUnique({ where: { id: brandId } });
    if (!brand || this.blockers(brand).length) return;
    // Aynı markada başka eşitleme sürüyorsa biraz sonra yeniden dene
    if (this.running.has(brandId)) return this.pushAvailability(brandId, ids);
    this.running.add(brandId);
    try {
      const summary = await syncProducts(this.db, this.clientFor(brand), brand, this.publicBaseUrl!, { ids });
      if (summary.failed) logger.warn({ brand: brand.code, errors: summary.errors }, "stok durumu kataloğa gönderilemedi");
    } catch (err) {
      logger.warn({ err: (err as Error).message, brand: brand.code }, "stok durumu kataloğa gönderilemedi");
    } finally {
      this.running.delete(brandId);
    }
  }

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const a of this.availability.values()) clearTimeout(a.timer);
    this.availability.clear();
  }
}

/**
 * Kategorileri Meta'da koleksiyon (ürün seti) olarak eşitler; WhatsApp kataloğunda bölümler olarak görünür.
 * Koleksiyonlar panel sırasında görünsün diye ters sırayla oluşturulur; sıra değişirse hepsi yeniden sırayla kurulur.
 * Katalogda ürünü kalmayan kategorinin koleksiyonu silinir. Hataları dizi olarak döndürür.
 */
export async function syncCollections(db: PrismaClient, client: MetaCatalogClient, brand: Brand): Promise<string[]> {
  const cats = await db.category.findMany({
    where: { brandId: brand.id },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    include: { products: { where: { onMeta: true }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }], select: { retailerId: true } } },
  });
  const errors: string[] = [];
  const wanted = cats.filter((c) => c.products.length > 0);
  const positionChanged = wanted.some((c, i) => c.metaSetId && c.metaSetSig?.split("|")[0] !== `o${i}`);

  const drop = async (c: (typeof cats)[number]) => {
    if (!c.metaSetId) return;
    try {
      await client.deleteProductSet(c.metaSetId);
    } catch (err) {
      logger.warn({ err: (err as Error).message, category: c.name }, "koleksiyon silinemedi (zaten silinmiş olabilir)");
    }
    await db.category.update({ where: { id: c.id }, data: { metaSetId: null, metaSetSig: null } });
    c.metaSetId = null;
    c.metaSetSig = null;
  };

  for (const c of cats) if (c.products.length === 0 || positionChanged) await drop(c);

  // Meta koleksiyonları en son oluşturulan başta listeler; panel sırası görünsün diye sondan başa oluşturulur
  for (const [i, c] of [...wanted.entries()].reverse()) {
    const ids = c.products.map((p) => p.retailerId);
    const sig = `o${i}|${ids.join(",")}`;
    if (c.metaSetId && c.metaSetSig === sig) continue;
    try {
      let setId = c.metaSetId;
      if (setId) {
        try {
          await client.updateProductSet(setId, c.name, ids);
        } catch {
          setId = null; // Meta tarafında silinmiş: yeniden oluştur
        }
      }
      if (!setId) setId = await client.createProductSet(c.name, ids);
      await db.category.update({ where: { id: c.id }, data: { metaSetId: setId, metaSetSig: sig } });
    } catch (err) {
      errors.push(`Koleksiyon "${c.name}": ${(err as Error).message}`);
    }
  }
  return errors;
}

/**
 * Herkese açık adres (PUBLIC_BASE_URL) değiştiyse katalogdaki görsel adresleri eskimiştir:
 * katalogdaki ürünleri yeniden gönderilecek olarak işaretler ve etkilenen markaların kimliklerini döndürür.
 * Adres Ayarlar tablosunda saklanır; kayıt yoksa (ilk çalıştırma) da yeniden gönderilir, bu zararsızdır.
 */
export async function handlePublicUrlChange(db: PrismaClient, url: string | null): Promise<number[]> {
  if (!url) return [];
  const row = await db.setting.findUnique({ where: { key: "publicBaseUrl" } });
  if (row?.value === url) return [];
  await db.setting.upsert({ where: { key: "publicBaseUrl" }, create: { key: "publicBaseUrl", value: url }, update: { value: url } });
  const brands = await db.product.findMany({ where: { onMeta: true }, select: { brandId: true }, distinct: ["brandId"] });
  if (!brands.length) return [];
  await db.product.updateMany({ where: { onMeta: true }, data: { metaSyncState: "PENDING" } });
  return brands.map((b) => b.brandId);
}
