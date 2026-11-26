import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deliveryPointsLine, isPointsQuestion, walletText } from "../server/services/points-inquiry";

describe("puan sorusu algılama", () => {
  it("müşterinin puan soruları tanınır", () => {
    for (const t of ["puanım", "Puanim", "PUANIM NE KADAR?", "ne kadar puanım var", "ne kadar panım var", "kaç puanım var", "Kaç puan birikti", "puan durumu", "puan durumum nedir", "puan sorgulama", "puan bakiyem", "puan", "puanlarım", "merhaba puanımı öğrenebilir miyim"]) {
      assert.ok(isPointsQuestion(t), t);
    }
  });
  it("içinde 'puan' geçen her mesaj puan sorusudur (uzun ya da farklı yazılmış olsa da)", () => {
    for (const t of ["puan bakiyesi ne kadar", "ne kadar puanim var acaba bakabilir misiniz", "PUAN???", "puanlarimi ogrenmek istiyorum", "siparişim için puan veremedim ama yemek çok güzeldi, elinize sağlık, tekrar sipariş vereceğiz"]) {
      assert.ok(isPointsQuestion(t), t);
    }
  });
  it("'puan' geçmeyen adres, sipariş ve diğer mesajlar puan sorusu sayılmaz", () => {
    for (const t of ["Atatürk Cad. No 55 Kadıköy", "1", "merhaba", "2 pide istiyorum", "ne kadar tuttu", "kaç dakikada gelir", "Panorama Evleri B blok daire 4", "tamam", ""]) {
      assert.ok(!isPointsQuestion(t), t);
    }
  });
});

describe("puan yanıtı metni", () => {
  const customer = {
    name: "Ayşe Yılmaz",
    loyalty: {
      points: 1250,
      redeemablePoints: 1200,
      pointValue: 1,
      tier: "Altın",
      coupons: [{ id: "k1", name: "%20 İndirim", type: "percent", selectable: true }],
      giftRights: [{ id: "g1", name: "10. ziyaret", selectable: true }],
      stampCards: [{ campaignId: "c", name: "Pide kartı", type: "product", target: 10, progress: 4 }],
    },
  };

  it("puan, seviye, TL karşılığı, kupon, hediye ve damga kartı gösterilir", () => {
    const t = walletText(customer, null);
    assert.match(t, /^Ayşe, güncel durumunuz:/);
    assert.match(t, /Puanınız: 1\.250 \(Altın\)/);
    assert.match(t, /kullanabileceğiniz: 1\.200 puan = 1\.200,00/);
    assert.match(t, /%20 İndirim/);
    assert.match(t, /10\. ziyaret/);
    assert.match(t, /Pide kartı: 4\/10/);
    assert.match(t, /adresinizden sonra kullanmak/);
  });

  it("puan dönüşümü tanımlı değilse TL karşılığı ve kullanım notu yazılmaz", () => {
    const t = walletText({ loyalty: { points: 300, redeemablePoints: 0, pointValue: 0 } }, "Ali");
    assert.match(t, /Puanınız: 300/);
    assert.doesNotMatch(t, /Kullanılabilir|kullanmak isteyip/);
  });

  it("puanı ve hakkı olmayan ya da sadakat kaydı olmayan müşteriye bilgi mesajı", () => {
    assert.match(walletText({ loyalty: null }, "Ali"), /^Ali, şu an hesabınızda puan görünmüyor/);
    assert.match(walletText({ loyalty: { points: 0 } }, null), /^Şu an hesabınızda puan görünmüyor/);
  });
});

describe("teslim mesajındaki puan satırı", () => {
  const wallet = { points: 17, redeemablePoints: 17, pointValue: 1 };
  it("kazanılan puan ve güncel bakiye TL karşılığıyla yazılır", () => {
    const t = deliveryPointsLine(12, wallet);
    assert.match(t, /Bu siparişinizden 12 puan \(.*12,00.*\) kazandınız/);
    assert.match(t, /Toplam puanınız: 17 puan \(.*17,00.*\)/);
    assert.match(t, /Bir sonraki siparişinizde kullanabilirsiniz/);
  });
  it("kazanılan bilinmiyorsa yalnız bakiye; puan yoksa satır hiç eklenmez", () => {
    assert.doesNotMatch(deliveryPointsLine(null, wallet), /kazandınız/);
    assert.match(deliveryPointsLine(0, wallet), /^⭐ Toplam puanınız: 17/);
    assert.equal(deliveryPointsLine(null, null), "");
    assert.equal(deliveryPointsLine(0, { points: 0 }), "");
  });
  it("puan kullanılamıyorsa 'kullanabilirsiniz' denmez", () => {
    assert.doesNotMatch(deliveryPointsLine(5, { points: 5, redeemablePoints: 0, pointValue: 0 }), /kullanabilirsiniz|TL/);
  });
});
