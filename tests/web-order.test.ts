import assert from "node:assert/strict";
import { test } from "node:test";
import { configureWebOrder, makeWebOrderToken, verifyWebOrderToken, webOrderLink, WEB_ORDER_TTL_MS } from "../server/services/web-order";
import { isPublicPath } from "../server/middleware/require-auth";

const SECRET = "x".repeat(40);
const T = { brandId: 1, customerId: 7 };

test("web sipariş bağlantısı: imzalı anahtar müşteri ve markayı taşır", () => {
  const raw = makeWebOrderToken(SECRET, T, 1_000);
  const v = verifyWebOrderToken(SECRET, raw, 2_000);
  assert.deepEqual(v, { ok: true, token: T });
});

test("web sipariş bağlantısı: süresi dolan, değiştirilen ve başka anahtarla imzalanan reddedilir", () => {
  const raw = makeWebOrderToken(SECRET, T, 1_000);
  assert.deepEqual(verifyWebOrderToken(SECRET, raw, 1_000 + WEB_ORDER_TTL_MS + 1), { ok: false, reason: "expired" });
  assert.deepEqual(verifyWebOrderToken("y".repeat(40), raw, 2_000), { ok: false, reason: "invalid" });
  // başka müşteriye çevirmek için içerik değiştirilirse imza tutmaz
  const [payload, sig] = raw.split(".");
  const forged = Buffer.from(JSON.stringify({ b: 1, c: 8, e: 1_000 + WEB_ORDER_TTL_MS })).toString("base64url");
  assert.notEqual(forged, payload);
  assert.deepEqual(verifyWebOrderToken(SECRET, `${forged}.${sig}`, 2_000), { ok: false, reason: "invalid" });
  for (const bad of ["", "abc", "a.b.c", `${payload}.`]) assert.equal(verifyWebOrderToken(SECRET, bad, 2_000).ok, false);
});

test("web sipariş bağlantısı: adres yapılandırılmadıysa üretilmez, sayfa ve uçlar oturumsuz açılır", () => {
  configureWebOrder(null);
  assert.equal(webOrderLink("tandir", T), null);
  configureWebOrder({ secret: SECRET, baseUrl: "https://yerinde.example.com/" });
  const link = webOrderLink("tandir", T)!;
  assert.match(link, /^https:\/\/yerinde\.example\.com\/s\/tandir\?t=[\w-]+\.[\w-]+$/);
  const token = new URL(link).searchParams.get("t")!;
  assert.equal(verifyWebOrderToken(SECRET, token).ok, true);
  configureWebOrder(null);
  assert.equal(isPublicPath("/s/tandir"), true);
  assert.equal(isPublicPath("/api/wo/order"), true);
});
