import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isHalfPortion, panelPortionLabel } from "../server/services/pos-portions";

describe("POS porsiyonları", () => {
  it("yarım porsiyon tanınır", () => {
    assert.equal(isHalfPortion("Yarım"), true);
    assert.equal(isHalfPortion("Yarım Pors."), true);
    assert.equal(isHalfPortion("1,5 Pors."), false);
    assert.equal(isHalfPortion("Standart"), false);
  });
  it("POS porsiyon adı panelde okunur hale gelir", () => {
    assert.equal(panelPortionLabel("Standart"), "1 Porsiyon");
    assert.equal(panelPortionLabel("1 Pors."), "1 Porsiyon");
    assert.equal(panelPortionLabel("1,5 Pors."), "1,5 Porsiyon");
    assert.equal(panelPortionLabel("15P"), "1,5 Porsiyon");
    assert.equal(panelPortionLabel("500 gr"), "500 gr");
  });
});
