import type { PrismaClient } from "@prisma/client";
import { formatTRY } from "../../shared/money";
import { slugify } from "../../shared/slug";
import { findPosProduct, latestSnapshot, portionNorm, type PosProduct } from "./pos-map";

/**
 * POS'ta tanımlı olup panelde olmayan porsiyonları panele ekler (yarım porsiyonlar hariç).
 * Web sipariş sayfasında porsiyonlar ürünün içinde seçildiği için katalogdaki "her porsiyon ayrı ürün" zorluğu yoktur.
 * Yeni porsiyon, aynı ürünün mevcut kaydından kopyalanır (kategori, açıklama, görsel, kasa adı, seçenek grupları); fiyat POS'tan gelir.
 * dryRun: hiçbir şey yazılmaz, yalnızca rapor döner.
 */

/** Yarım porsiyon POS'ta tanımlı olsa da eklenmez (işletme kararı). */
export const isHalfPortion = (posName: string) => /yar[ıi]m/.test(portionNorm(posName));

const STANDARD = new Set(["", "standart", "tek", "normal"]);

/** POS porsiyon adının panelde gösterilecek hali: "Standart" → "1 Porsiyon", "1,5 Pors." → "1,5 Porsiyon"; diğerleri olduğu gibi. */
export function panelPortionLabel(posName: string): string {
  const n = portionNorm(posName);
  if (STANDARD.has(n) || n === "1p") return "1 Porsiyon";
  if (n === "15p") return "1,5 Porsiyon";
  if (n === "2p") return "2 Porsiyon";
  return posName.trim();
}

export interface PortionAddReport {
  dryRun: boolean;
  snapshotAt: string | null;
  added: { product: string; label: string; price: string; reactivated?: boolean }[];
  /** POS'ta fiyatı 0 ya da pasif olduğu için eklenmeyenler */
  skipped: { product: string; label: string; reason: string }[];
  /** Panel ürününün POS'ta karşılığı bulunamadı */
  unmatched: string[];
}

async function uniqueRetailerId(db: PrismaClient, brandId: number, base: string): Promise<string> {
  const root = base || "urun";
  let candidate = root;
  for (let n = 2; await db.product.findUnique({ where: { brandId_retailerId: { brandId, retailerId: candidate } } }); n++) candidate = `${root}-${n}`;
  return candidate;
}

export async function addMissingPosPortions(db: PrismaClient, brandId: number, dryRun: boolean): Promise<PortionAddReport> {
  const snap = await latestSnapshot(db, brandId);
  const report: PortionAddReport = { dryRun, snapshotAt: snap?.createdAt.toISOString() ?? null, added: [], skipped: [], unmatched: [] };
  if (!snap) return report;
  const all = await db.product.findMany({
    where: { brandId },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    include: { optionGroups: true },
  });
  const rows = all.filter((r) => r.status === "ACTIVE");
  // Daha önce pasife alınmış porsiyon varsa yenisi açılmaz, o kayıt yeniden açılır (Meta kimliği, görseli korunur)
  const passiveOf = (groupKey: string | null, label: string) => (groupKey ? all.find((r) => r.status !== "ACTIVE" && r.groupKey === groupKey && portionNorm(r.variantLabel) === portionNorm(label)) : undefined);
  // Aynı yemeğin porsiyonları (groupKey) bir arada; porsiyonsuz ürün tek başına
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = r.groupKey ? `g:${r.groupKey}` : `p:${r.id}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const seenPos = new Set<string>(); // aynı POS ürünü iki panel grubuna eşleşirse bir kez eklenir

  for (const members of groups.values()) {
    const base = members.find((m) => !m.variantLabel || portionNorm(m.variantLabel) === "1p") ?? members[0];
    let pos: PosProduct | undefined;
    const have = new Set<string>();
    for (const m of members) {
      const f = findPosProduct(snap.data.products, m);
      if ("error" in f) {
        if (f.product) pos ??= f.product;
        continue;
      }
      pos ??= f.product;
      if (f.variant !== null) have.add(portionNorm(f.variant));
    }
    if (!pos) {
      report.unmatched.push(base.variantLabel ? `${base.name} (${base.variantLabel})` : base.name);
      continue;
    }
    if (pos.variants.length <= 1 || seenPos.has(pos.id)) continue;
    seenPos.add(pos.id);
    const panelLabels = new Set(members.map((m) => portionNorm(m.variantLabel)));

    for (const v of pos.variants) {
      const n = portionNorm(v.name);
      if (have.has(n) || isHalfPortion(v.name)) continue;
      const label = panelPortionLabel(v.name);
      if (panelLabels.has(portionNorm(label))) continue; // panelde aynı adla var (eşleşmesi başka sorundan bozuk olabilir; dokunulmaz)
      const priceKurus = Math.round(v.price * 100);
      if (!pos.active || priceKurus <= 0) {
        report.skipped.push({ product: base.name, label, reason: !pos.active ? "POS'ta pasif" : "POS'ta fiyatı yok" });
        continue;
      }
      const old = passiveOf(base.groupKey, label);
      report.added.push({ product: base.name, label, price: formatTRY(priceKurus), ...(old ? { reactivated: true } : {}) });
      panelLabels.add(portionNorm(label));
      if (dryRun) continue;
      if (old) {
        await db.product.update({ where: { id: old.id }, data: { status: "ACTIVE", priceKurus, metaSyncState: "PENDING" } });
        continue;
      }
      await db.$transaction(async (tx) => {
        let groupKey = base.groupKey;
        if (!groupKey) {
          groupKey = `g-${base.retailerId}`;
          // Tek porsiyonlu ürün porsiyonlu olur: mevcut kayıt POS'taki karşılığının adını alır (çoğunlukla "1 Porsiyon")
          const own = findPosProduct(snap.data.products, base);
          const ownLabel = !("error" in own) && own.variant !== null ? panelPortionLabel(own.variant) : "1 Porsiyon";
          await tx.product.update({ where: { id: base.id }, data: { groupKey, variantLabel: base.variantLabel ?? ownLabel, metaSyncState: "PENDING" } });
          base.groupKey = groupKey;
          base.variantLabel ??= ownLabel;
        }
        await tx.product.create({
          data: {
            brandId,
            retailerId: await uniqueRetailerId(tx as PrismaClient, brandId, slugify(`${base.name} ${label}`)),
            name: base.name,
            groupKey,
            variantLabel: label,
            description: base.description,
            priceKurus,
            categoryId: base.categoryId,
            imagePath: base.imagePath,
            status: "ACTIVE",
            sortOrder: base.sortOrder,
            sourceKey: base.sourceKey,
            optionGroups: { create: base.optionGroups.map((g) => ({ groupId: g.groupId })) },
          },
        });
      });
    }
  }
  return report;
}
