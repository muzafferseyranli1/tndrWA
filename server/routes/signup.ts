import express, { Router } from "express";
import QRCode from "qrcode";
import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import type { PublicSignupDto, SignupDto } from "../../shared/types";
import { ACTIVE_STEPS, DEFAULT_DONE_TEXT, getSignupSettings, saveSignupSettings } from "../services/registration";

const schema = z.object({ enabled: z.boolean(), brandCode: z.string().min(1).max(30), doneText: z.string().max(700) });

const digits = (v: string | null | undefined) => (v && /^\d{10,15}$/.test(v.trim()) ? v.trim() : null);

async function brandNumbers(db: PrismaClient) {
  const brands = await db.brand.findMany({ orderBy: { sortOrder: "asc" } });
  const channels = await db.brandChannel.findMany({ where: { kind: "WHATSAPP", enabled: true } });
  return brands.map((b) => ({ code: b.code, name: b.name, number: digits(channels.find((c) => c.brandId === b.id)?.value) })).filter((b) => b.number);
}

/** Herkese açık: /kayit sayfasının verisi */
export async function publicSignup(db: PrismaClient): Promise<PublicSignupDto> {
  const s = await getSignupSettings(db);
  const brand = (await brandNumbers(db)).find((b) => b.code === s.brandCode);
  return { enabled: s.enabled, whatsapp: brand ? `https://wa.me/${brand.number}` : null };
}

/** Panel: QR ile müşteri kaydı ayarları, QR görseli ve son kayıtlar. */
export function signupRouter(db: PrismaClient, publicBaseUrl: string | null): Router {
  const router = Router();
  router.use(express.json({ limit: "5kb" }));
  const url = () => `${publicBaseUrl ?? ""}/kayit`;

  const view = async (): Promise<SignupDto> => {
    const [settings, brands, rows, completed, inProgress, pendingPos, failedPos] = await Promise.all([
      getSignupSettings(db),
      brandNumbers(db),
      db.registration.findMany({ where: { step: "DONE" }, include: { customer: true }, orderBy: { completedAt: "desc" }, take: 30 }),
      db.registration.count({ where: { step: "DONE" } }),
      db.registration.count({ where: { step: { in: ACTIVE_STEPS.filter((x) => x !== "OFFER") }, updatedAt: { gte: new Date(Date.now() - 24 * 3600_000) } } }),
      db.registration.count({ where: { posStatus: "PENDING" } }),
      db.registration.count({ where: { posStatus: "FAILED" } }),
    ]);
    return {
      settings,
      defaultDoneText: DEFAULT_DONE_TEXT,
      url: url(),
      brands: brands.map(({ code, name }) => ({ code, name })),
      counts: { completed, inProgress, pendingPos, failedPos },
      recent: rows.map((r) => ({
        id: r.id,
        name: r.name,
        phone: r.customer.waId ?? "",
        address: r.address,
        area: [r.neighborhood, r.district].filter(Boolean).join(", "),
        areaVerified: r.areaVerified,
        marketing: r.marketingConsent,
        completedAt: (r.completedAt ?? r.createdAt).toISOString(),
        posStatus: r.posStatus,
        posError: r.posError,
      })),
    };
  };

  router.get("/", async (_req, res) => {
    res.json(await view());
  });

  router.put("/", async (req, res) => {
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Geçersiz ayar." });
    if (parsed.data.enabled && !(await brandNumbers(db)).some((b) => b.code === parsed.data.brandCode)) return res.status(409).json({ error: "Seçilen markanın WhatsApp numarası tanımlı değil (Kanallar sayfası)." });
    await saveSignupSettings(db, parsed.data);
    res.json(await view());
  });

  router.get("/qr.png", async (_req, res) => {
    if (!publicBaseUrl) return res.status(409).json({ error: "Herkese açık adres (PUBLIC_BASE_URL) tanımlı değil." });
    const png = await QRCode.toBuffer(url(), { type: "png", width: 900, margin: 2, errorCorrectionLevel: "M" });
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Content-Disposition", 'inline; filename="kayit-qr.png"');
    res.send(png);
  });

  return router;
}
