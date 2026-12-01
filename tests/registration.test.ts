import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { areaFromAddress, buildAreaIndex, findAreaInText, guessByStreet, streetKeys } from "../server/services/area-guess";
import { isSignupRequest, normalizeSettings, splitArea, summaryText } from "../server/services/registration";

const rows = [
  "SUADİYE MAHALLESİ / KADIKÖY / İSTANBUL, Şemsettin Günaltay Cd. No:1",
  "SUADİYE MAHALLESİ / KADIKÖY / İSTANBUL, şemsettin günaltay caddesi 45 daire 3",
  "SUADİYE MAHALLESİ / KADIKÖY / İSTANBUL, Semsettin Gunaltay cad no 7",
  "BOSTANCI MAHALLESİ / KADIKÖY / İSTANBUL, Şemsettin Günaltay Cd. 200",
  "KOZYATAĞI MAHALLESİ / KADIKÖY / İSTANBUL, Gül Sokak No 5",
  "KOZYATAĞI MAHALLESİ / KADIKÖY / İSTANBUL, Gül Sok. 9",
  "BOSTANCI MAHALLESİ / KADIKÖY / İSTANBUL, Gül Sokak 11",
  "SUADİYE MAHALLESİ / KADIKÖY / İSTANBUL, Gül Sk. 3",
  "ERENKÖY MAHALLESİ / KADIKÖY / İSTANBUL, Tek Kayıt Sokak 2",
  "adres biçimi farklı bir kayıt, Gül Sokak 1",
];
const index = buildAreaIndex(rows);

describe("sokaktan mahalle tahmini", () => {
  it("sokak adı anahtarları farklı yazımlarda aynıdır", () => {
    assert.ok(streetKeys("Şemsettin Günaltay Cd. No:1").includes("semsettin gunaltay"));
    assert.ok(streetKeys("semsettin gunaltay caddesi").includes("semsettin gunaltay"));
    assert.deepEqual(streetKeys("daire 5 kat 2"), []);
  });
  it("kayıtların çoğu (en az %60, en az 3 kayıt) aynı mahalledeyse tahmin edilir", () => {
    assert.deepEqual(guessByStreet(index, "Şemsettin Günaltay Caddesi No 12 D 4"), { neighborhood: "Suadiye", district: "Kadıköy" });
  });
  it("sokak birden çok mahalleye dağılıyorsa, kayıt azsa ya da sokak bilinmiyorsa tahmin yapılmaz", () => {
    assert.equal(guessByStreet(index, "Gül Sokak 20"), null);
    assert.equal(guessByStreet(index, "Tek Kayıt Sokak 8"), null);
    assert.equal(guessByStreet(index, "Bilinmeyen Sokak 1"), null);
    assert.equal(guessByStreet(index, "kapı numarası 5"), null);
  });
  it("yazılan metinde bilinen mahalle bulunur; adreste yalnız 'mah' yazılıysa mahalle sayılır", () => {
    assert.deepEqual(findAreaInText(index, "suadiye kadıköy"), { neighborhood: "Suadiye", district: "Kadıköy" });
    assert.deepEqual(areaFromAddress(index, "Kozyatağı Mah. Gül Sk. 4"), { neighborhood: "Kozyatağı", district: "Kadıköy" });
    assert.equal(areaFromAddress(index, "Suadiye Caddesi 4"), null);
    assert.equal(findAreaInText(index, "Moda"), null);
  });
});

describe("kayıt akışı yardımcıları", () => {
  it("kayıt isteği tanınır, diğer mesajlar tanınmaz", () => {
    for (const t of ["Kayıt olmak istiyorum.", "kayit ol", "yeni kayıt", "üye olmak istiyorum", "KAYIT"]) assert.ok(isSignupRequest(t), t);
    for (const t of ["merhaba", "puanım", "siparişimin kaydı var mı acaba", "adresim kayıtlı mı"]) assert.ok(!isSignupRequest(t), t);
  });
  it("tanınmayan mahalle yazımı mahalle ve ilçeye ayrılır", () => {
    assert.deepEqual(splitArea("Moda, Kadıköy"), { neighborhood: "Moda", district: "Kadıköy" });
    assert.deepEqual(splitArea("Moda mah. Kadıköy"), { neighborhood: "Moda mah.", district: "Kadıköy" });
    assert.deepEqual(splitArea("Moda"), { neighborhood: "Moda", district: "" });
  });
  it("özet metni ve ayarlar: varsayılan kapalı", () => {
    assert.match(summaryText({ name: "Ali Can", address: "Gül Sk 1", neighborhood: "", district: "" }), /belirtilmedi/);
    assert.equal(normalizeSettings(null).enabled, false);
    assert.equal(normalizeSettings({ brandCode: "../x" }).brandCode, "tandir");
  });
});
