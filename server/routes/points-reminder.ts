import express, { Router } from "express";
import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import type { PointsReminderDto } from "../../shared/types";
import { DEFAULT_TEXT, MAX_HOURS, MIN_HOURS, getReminderSettings, saveReminderSettings, sentThisMonth } from "../services/points-reminder";

const schema = z.object({
  enabled: z.boolean(),
  hours: z.number().min(MIN_HOURS).max(MAX_HOURS),
  monthlyLimit: z.number().int().min(0).max(1_000_000),
  text: z.string().trim().max(900),
});

/** Panel: teslim sonrası puan hatırlatmasının ayarları ve bu ayki kullanım. */
export function pointsReminderRouter(db: PrismaClient): Router {
  const router = Router();
  router.use(express.json({ limit: "5kb" }));

  const view = async (): Promise<PointsReminderDto> => {
    const now = new Date();
    const brands = await db.brand.findMany({ orderBy: { sortOrder: "asc" } });
    const usage = await Promise.all(brands.map(async (b) => ({ brand: b.name, sentThisMonth: await sentThisMonth(db, b.id, now) })));
    const mode = await db.setting.findUnique({ where: { key: "pos.writeMode" } });
    return { settings: await getReminderSettings(db), defaultText: DEFAULT_TEXT, apiMode: mode?.value === "api", usage };
  };

  router.get("/", async (_req, res) => {
    res.json(await view());
  });

  router.put("/", async (req, res) => {
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: `Saat ${MIN_HOURS} ile ${MAX_HOURS} arasında, aylık sınır 0 ya da üstü tam sayı olmalı.` });
    await saveReminderSettings(db, parsed.data);
    res.json(await view());
  });

  return router;
}
