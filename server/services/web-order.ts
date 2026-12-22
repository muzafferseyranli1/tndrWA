import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * WhatsApp web siparişi: müşteriye sohbette imzalı bir bağlantı gider; bağlantıyı açan kişi o müşteri sayılır
 * (kimlik doğrulaması WhatsApp'tan gelir, ayrı giriş yoktur). Bağlantı süreli ve müşteriye/markaya özeldir.
 */
export const WEB_ORDER_TTL_MS = 12 * 60 * 60 * 1000;

let config: { secret: string; baseUrl: string } | null = null;

/** Sunucu açılışında bir kez çağrılır (menü mesajı gönderilen yerler ortam bilgisine erişemez). */
export function configureWebOrder(c: { secret: string; baseUrl: string | null } | null): void {
  config = c && c.baseUrl ? { secret: c.secret, baseUrl: c.baseUrl.replace(/\/+$/, "") } : null;
}

export const webOrderConfigured = (): boolean => config !== null;

const b64 = (s: string) => Buffer.from(s).toString("base64url");
const sign = (secret: string, payload: string) => createHmac("sha256", secret).update(`web-order:${payload}`).digest("base64url");

export interface WebOrderToken {
  brandId: number;
  customerId: number;
}

export function makeWebOrderToken(secret: string, t: WebOrderToken, now = Date.now()): string {
  const payload = b64(JSON.stringify({ b: t.brandId, c: t.customerId, e: now + WEB_ORDER_TTL_MS }));
  return `${payload}.${sign(secret, payload)}`;
}

export type TokenResult = { ok: true; token: WebOrderToken } | { ok: false; reason: "invalid" | "expired" };

export function verifyWebOrderToken(secret: string, raw: string, now = Date.now()): TokenResult {
  const [payload, sig, extra] = raw.split(".");
  if (!payload || !sig || extra !== undefined) return { ok: false, reason: "invalid" };
  const expected = Buffer.from(sign(secret, payload));
  const given = Buffer.from(sig);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "invalid" };
  try {
    const d = JSON.parse(Buffer.from(payload, "base64url").toString()) as { b?: unknown; c?: unknown; e?: unknown };
    if (!Number.isInteger(d.b) || !Number.isInteger(d.c) || typeof d.e !== "number") return { ok: false, reason: "invalid" };
    if (d.e < now) return { ok: false, reason: "expired" };
    return { ok: true, token: { brandId: d.b as number, customerId: d.c as number } };
  } catch {
    return { ok: false, reason: "invalid" };
  }
}

/** Müşteriye gidecek sipariş bağlantısı; ortam yapılandırılmamışsa null (çağıran kataloğa düşer). */
export function webOrderLink(brandCode: string, t: WebOrderToken): string | null {
  if (!config) return null;
  return `${config.baseUrl}/s/${encodeURIComponent(brandCode)}?t=${makeWebOrderToken(config.secret, t)}`;
}

export function webOrderSecret(): string | null {
  return config?.secret ?? null;
}
