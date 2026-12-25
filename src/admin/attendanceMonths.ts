import { Router } from "express";
import { z } from "zod";
import { checkMonth, listMonths, lockMonth, unlockMonth } from "../attendance/locks";
import { idSchema, invalid, oneCompany, textSchema } from "./requests";

// Locking a company's months, once their attendance is final. Closed to
// managers.
export const attendanceMonthsRouter = Router();

const monthSchema = z.string().regex(/^20\d\d-(0[1-9]|1[0-2])$/, "Use a month such as 2026-12");

attendanceMonthsRouter.get("/", async (req, res) => {
  const companyId = await oneCompany(req, res, req.query.companyId);
  if (!companyId) return;
  const months = await listMonths(companyId);
  res.json({
    months: months.map(({ lock, events, ...month }) => ({
      ...month,
      lock: lock && { by: lock.lockedBy, at: lock.lockedAt, latePunches: lock.latePunches },
      events: events.map(({ locked, by, at, reason }) => ({ locked, by, at, reason })),
    })),
  });
});

// What locking the month would keep, or unlocking it would lose, to look at
// before doing it.
attendanceMonthsRouter.get("/:month", async (req, res) => {
  const month = monthSchema.safeParse(req.params.month);
  if (!month.success) return invalid(res, month.error);
  const companyId = await oneCompany(req, res, req.query.companyId);
  if (!companyId) return;
  res.json({ check: await checkMonth(companyId, month.data) });
});

attendanceMonthsRouter.post("/:month/lock", async (req, res) => {
  const month = monthSchema.safeParse(req.params.month);
  if (!month.success) return invalid(res, month.error);
  const parsed = z.object({ companyId: idSchema.optional(), acceptGaps: z.boolean() }).safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId) return;
  const { acceptGaps } = parsed.data;
  const problem = await lockMonth({ companyId, month: month.data, by: req.adminUser!.email, acceptGaps });
  if (problem) res.status(400).json({ error: problem });
  else res.json({ ok: true });
});

const unlockSchema = z.object({
  companyId: idSchema.optional(),
  reason: textSchema(200, "Fill in the reason"),
  acceptLoss: z.boolean(),
});

attendanceMonthsRouter.post("/:month/unlock", async (req, res) => {
  const month = monthSchema.safeParse(req.params.month);
  if (!month.success) return invalid(res, month.error);
  const parsed = unlockSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId) return;
  const { reason, acceptLoss } = parsed.data;
  const problem = await unlockMonth({ companyId, month: month.data, by: req.adminUser!.email, reason, acceptLoss });
  if (problem) res.status(400).json({ error: problem });
  else res.json({ ok: true });
});
