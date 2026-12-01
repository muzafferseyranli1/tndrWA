import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PrismaClient } from "@prisma/client";
import { DEFAULTS, DEFAULT_TEXT, isOptOutReply, monthStart, normalizeSettings, reminderText, runPointsReminders, SETTINGS_KEY } from "../server/services/points-reminder";
import type { Messenger } from "../server/services/messenger";
import type { WalletLookup } from "../server/services/points-inquiry";

const HOUR = 3600_000;
const now = new Date("2026-11-27T16:00:00Z");

describe("hatırlatma ayarları ve metin", () => {
  it("varsayılan kapalıdır; saat 1–23,5 aralığına sıkıştırılır, bozuk değerler varsayılana döner", () => {
    assert.deepEqual(normalizeSettings(null), DEFAULTS);
    assert.equal(normalizeSettings({ enabled: true, hours: 30 }).hours, 23.5);
    assert.equal(normalizeSettings({ hours: 0 }).hours, 1);
    assert.equal(normalizeSettings({ monthlyLimit: -5 }).monthlyLimit, 800);
    assert.equal(normalizeSettings({ text: "   " }).text, DEFAULT_TEXT);
  });
  it("yer tutucular doldurulur; ad yoksa fazladan boşluk kalmaz", () => {
    assert.match(reminderText(DEFAULT_TEXT, "Ayşe Yılmaz", 517, 517), /^Merhaba Ayşe, .*517 puanınız \(.*517,00/);
    assert.match(reminderText(DEFAULT_TEXT, null, 5, 5), /^Merhaba, /);
  });
  it("ay başlangıcı Türkiye saatine göredir", () => {
    assert.equal(monthStart(new Date("2026-11-30T22:30:00Z")).toISOString(), "2026-11-30T21:00:00.000Z"); // Türkiye'de 1 Aralık
    assert.equal(monthStart(now).toISOString(), "2026-10-31T21:00:00.000Z");
  });
  it("ret yanıtı tanınır, ilgisiz mesajlar tanınmaz", () => {
    for (const t of ["istemiyorum", "İstemiyorum.", "hatırlatma istemiyorum", "puan hatırlatması göndermeyin", "bu hatırlatmayı kapat"]) assert.ok(isOptOutReply(t), t);
    for (const t of ["soğan istemiyorum", "puanım", "merhaba", "istemiyorum ama bir daha söylüyorum çok geç geldi sipariş ve soğuktu gerçekten"]) assert.ok(!isOptOutReply(t), t);
  });
});

describe("hatırlatma turu", () => {
  interface Opts {
    enabled?: boolean;
    lastInboundHoursAgo?: number | null;
    newerOrders?: number;
    optOut?: boolean;
    monthCount?: number;
    points?: number;
    kind?: "found" | "unavailable";
    /** Suitable'daki pazarlama izni: granted (varsayılan) | withdrawn | none (kayıt yok) */
    consent?: "granted" | "withdrawn" | "none";
  }
  function setup(o: Opts) {
    const marked: number[] = [];
    const sent: string[] = [];
    const db = {
      setting: { findUnique: async ({ where }: { where: { key: string } }) => (where.key === SETTINGS_KEY ? { value: JSON.stringify({ ...DEFAULTS, enabled: o.enabled ?? true, monthlyLimit: 800 }) } : null) },
      order: {
        findMany: async () => [{ id: 9, brandId: 1, customerId: 3, channel: "whatsapp", createdAt: new Date(now.getTime() - 24 * HOUR), brand: { id: 1, code: "tandir", waPhoneNumberId: "P1" }, customer: { id: 3, name: "Ayşe", waId: "905551112233", pointsReminderOptOut: !!o.optOut } }],
        update: async ({ where }: { where: { id: number } }) => void marked.push(where.id),
        count: async () => o.newerOrders ?? 0,
      },
      message: {
        findFirst: async () => (o.lastInboundHoursAgo === null ? null : { createdAt: new Date(now.getTime() - (o.lastInboundHoursAgo ?? 23.2) * HOUR) }),
        count: async () => o.monthCount ?? 10,
        create: async () => ({}),
      },
    } as unknown as PrismaClient;
    const cloud = { sendText: async (_a: string, _b: string, body: string) => (sent.push(body), "wamid.X") } as unknown as Messenger;
    const at = "2026-11-20T10:00:00.000Z";
    const marketing = o.consent === "none" ? null : { status: o.consent ?? "granted", at, version: "iys-v1", channel: "whatsapp" };
    const wallet: WalletLookup = async () =>
      o.kind === "unavailable"
        ? { kind: "unavailable" }
        : { kind: "found", customer: { loyalty: { points: o.points ?? 517, redeemablePoints: o.points ?? 517, pointValue: 1 }, consents: { kvkk: null, marketing: marketing as never } } };
    return { run: () => runPointsReminders(db, cloud, wallet, now), marked, sent };
  }

  it("son mesajdan 23 saat geçmiş, puanı olan müşteriye bir kez gönderilir ve sipariş işaretlenir", async () => {
    const s = setup({});
    assert.equal(await s.run(), 1);
    assert.match(s.sent[0], /517 puanınız/);
    assert.deepEqual(s.marked, [9]);
  });
  it("kapalıyken hiçbir şey yapılmaz", async () => {
    const s = setup({ enabled: false });
    assert.equal(await s.run(), 0);
    assert.deepEqual([s.sent.length, s.marked.length], [0, 0]);
  });
  it("süre dolmadıysa bekler; işaretlenmez", async () => {
    const s = setup({ lastInboundHoursAgo: 10 });
    assert.equal(await s.run(), 0);
    assert.deepEqual([s.sent.length, s.marked.length], [0, 0]);
  });
  it("24 saat penceresi kapandıysa (ya da kapanmak üzereyse) hiç gönderilmez, işaretlenir", async () => {
    for (const h of [23.9, 30]) {
      const s = setup({ lastInboundHoursAgo: h });
      assert.equal(await s.run(), 0);
      assert.deepEqual([s.sent.length, s.marked.length], [0, 1], String(h));
    }
  });
  it("yeni sipariş verdiyse, ret etmişse, puanı yoksa gönderilmez", async () => {
    for (const o of [{ newerOrders: 1 }, { optOut: true }, { points: 0 }] as Opts[]) {
      const s = setup(o);
      assert.equal(await s.run(), 0);
      assert.deepEqual([s.sent.length, s.marked.length], [0, 1], JSON.stringify(o));
    }
  });
  it("Suitable'da pazarlama izni yoksa (geri çekilmiş ya da hiç kaydedilmemiş) gönderilmez", async () => {
    for (const consent of ["withdrawn", "none"] as const) {
      const s = setup({ consent });
      assert.equal(await s.run(), 0);
      assert.deepEqual([s.sent.length, s.marked.length], [0, 1], consent);
    }
  });
  it("aylık sınır dolduysa gönderilmez (sınır artırılırsa pencere içinde gidebilsin diye işaretlenmez)", async () => {
    const s = setup({ monthCount: 800 });
    assert.equal(await s.run(), 0);
    assert.deepEqual([s.sent.length, s.marked.length], [0, 0]);
  });
  it("puan sorgusu yapılamazsa sonraki turda yeniden denenir", async () => {
    const s = setup({ kind: "unavailable" });
    assert.equal(await s.run(), 0);
    assert.deepEqual([s.sent.length, s.marked.length], [0, 0]);
  });
});
