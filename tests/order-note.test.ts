import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_NOTE, joinNotes } from "../server/services/order-edit";

describe("sipariş notu birleştirme", () => {
  it("eski not korunur, yenisi ayraçla eklenir", () => {
    assert.equal(joinNotes("", " soğan olmasın "), "soğan olmasın");
    assert.equal(joinNotes("Zili çalmayın", "soğan olmasın"), "Zili çalmayın | soğan olmasın");
    assert.equal(joinNotes("Zili çalmayın", ""), "Zili çalmayın");
  });
  it("aynı not iki kez yazılmaz ve uzunluk sınırı aşılmaz", () => {
    assert.equal(joinNotes("a | b", "b"), "a | b");
    assert.equal(joinNotes("x".repeat(490), "y".repeat(50)).length, MAX_NOTE);
  });
});
