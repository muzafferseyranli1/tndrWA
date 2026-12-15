import test from "node:test";
import assert from "node:assert/strict";
import { PRINTED_MENUS } from "../shared/printed-menu";

test("basılı menü: her ürünün fiyatı pozitif, kategori adları benzersiz, kahvaltı alt grupları var", () => {
  const pide = PRINTED_MENUS.pide;
  assert.ok(pide.categories.length > 8);
  const names = pide.categories.map((c) => c.name);
  assert.equal(new Set(names).size, names.length);
  for (const c of pide.categories) {
    assert.ok(c.items.length > 0, c.name);
    for (const i of c.items) {
      const prices = typeof i.price === "number" ? [i.price] : i.price.map((p) => p.price);
      assert.ok(prices.length > 0 && prices.every((p) => p > 0), i.name);
    }
  }
  assert.ok(names.includes("Sebzeli Pideler") && !names.includes("Yöresel Pideler"));
  assert.deepEqual(pide.categories.filter((c) => c.group?.startsWith("Kahvaltı")).map((c) => c.name), ["Kahvaltı Tabakları", "Sıcaklar", "Soğuklar"]);
});
