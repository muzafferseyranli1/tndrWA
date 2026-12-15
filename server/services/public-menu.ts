import type { PrismaClient } from "@prisma/client";
import { PRINTED_MENUS } from "../../shared/printed-menu";
import type { PublicMenuDto } from "../../shared/types";

/**
 * Herkese açık, salt okunur menü (QR sayfasındaki "Menü"). İçerik basılı menüdür (shared/printed-menu.ts): fiyatlar
 * hızlı satış (salon) fiyatlarıdır, dış kaynak fiyatlarından farklıdır. Basılı menüsü tanımlı olmayan marka boş döner.
 */
export async function publicMenu(db: PrismaClient, code: string): Promise<PublicMenuDto | null> {
  const brand = await db.brand.findUnique({ where: { code } });
  if (!brand) return null;
  const printed = PRINTED_MENUS[brand.code];
  if (!printed) return { code: brand.code, name: brand.name, categories: [], notes: [] };
  return {
    code: brand.code,
    name: brand.name,
    notes: printed.notes,
    categories: printed.categories.map((c) => ({
      name: c.name,
      group: c.group ?? null,
      items: c.items.map((i) => ({
        name: i.name,
        description: i.desc ?? "",
        badge: i.badge ?? null,
        variants: (typeof i.price === "number" ? [{ label: null, price: i.price }] : i.price).map((v) => ({ label: v.label, priceKurus: Math.round(v.price * 100) })),
      })),
    })),
  };
}
