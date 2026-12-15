import type { PrismaClient } from "@prisma/client";
import type { PublicMenuDto } from "../../shared/types";
import { availabilityOf, type ProductStatus } from "../../shared/availability";

/**
 * Herkese açık, salt okunur menü (masadaki QR sayfasındaki "Menü"): aktif ürünler, kategori sırasıyla.
 * Aynı yemeğin porsiyonları (groupKey) tek satırda toplanır. Bugün tükenen ürün listede kalır, "Tükendi" işaretiyle.
 */
export async function publicMenu(db: PrismaClient, code: string, now = new Date()): Promise<PublicMenuDto | null> {
  const brand = await db.brand.findUnique({ where: { code } });
  if (!brand) return null;
  const categories = await db.category.findMany({
    where: { brandId: brand.id },
    orderBy: [{ sortOrder: "asc" }, { id: "asc" }],
    include: { products: { where: { status: "ACTIVE" }, orderBy: [{ sortOrder: "asc" }, { id: "asc" }] } },
  });
  const out: PublicMenuDto["categories"] = [];
  for (const c of categories) {
    const byKey = new Map<string, PublicMenuDto["categories"][number]["items"][number]>();
    for (const p of c.products) {
      const soldOut = availabilityOf({ status: p.status as ProductStatus, soldOutUntil: p.soldOutUntil }, now) !== "IN_STOCK";
      const key = p.groupKey ? `g:${p.groupKey}` : `p:${p.id}`;
      const item = byKey.get(key) ?? { name: p.name, description: p.description, soldOut: true, variants: [] };
      item.soldOut = item.soldOut && soldOut;
      item.variants.push({ label: p.variantLabel, priceKurus: p.priceKurus });
      byKey.set(key, item);
    }
    const items = [...byKey.values()].map((i) => ({ ...i, variants: i.variants.sort((a, b) => a.priceKurus - b.priceKurus) }));
    if (items.length) out.push({ name: c.name, items });
  }
  return { code: brand.code, name: brand.name, categories: out };
}
