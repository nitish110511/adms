import { AttendanceCorrection } from "@prisma/client";
import { Response, Router } from "express";
import { z } from "zod";
import { isoDate, plannedMinutes, SET_RESULTS } from "../attendance/calculate";
import {
  addCorrections,
  closedBecause,
  decideRequests,
  historyOf,
  listRequests,
  Refusal,
  takeBack,
} from "../attendance/corrections";
import { TooManyPunchesError } from "../attendance/data";
import { dayKey, loadDays } from "../attendance/days";
import { requireAdminAuth } from "../middleware/requireAdminAuth";
import { clockSchema, idSchema, invalid, isoDateSchema, managedGroupIds, oneCompany, textSchema } from "./requests";

// Changes to attendance made by hand. Managers reach this too, for the people
// in their own groups: what they enter is a request.
export const correctionsRouter = Router();

const publicCorrection = (c: AttendanceCorrection) => ({
  id: c.id,
  pin: c.pin,
  date: isoDate(c.date.getTime()),
  kind: c.kind,
  time: c.punchTime?.getTime() ?? null,
  result: c.result,
  hours: c.hours,
  overtimeMinutes: c.overtimeMinutes,
  reason: c.reason,
  status: c.status,
  requestedBy: c.requestedBy,
  requestedAt: c.requestedAt,
  decidedBy: c.decidedBy,
  decidedAt: c.decidedAt,
  decisionNote: c.decisionNote,
  closedBy: c.closedBy,
  closedAt: c.closedAt,
});

// Days far apart, for many people, take in everyone's punches in between.
async function orTooMany<T>(res: Response, work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (err) {
    if (!(err instanceof TooManyPunchesError)) throw err;
    res.status(400).json({ error: "Too many punches at once. Choose fewer people or days." });
    return null;
  }
}

correctionsRouter.get("/", async (req, res) => {
  const companyId = await oneCompany(req, res, req.query.companyId);
  if (!companyId) return;
  const requests = await orTooMany(res, listRequests(companyId, await managedGroupIds(req)));
  if (!requests) return;
  res.json({
    requests: requests.map(({ request, person, day }) => ({
      ...publicCorrection(request),
      name: person.name,
      group: person.group?.name ?? null,
      day,
    })),
  });
});

const daySchema = z.object({ pin: idSchema, date: isoDateSchema });

correctionsRouter.get("/day", async (req, res) => {
  const parsed = daySchema.extend({ companyId: idSchema.optional() }).safeParse(req.query);
  if (!parsed.success) return invalid(res, parsed.error);
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId) return;
  const day = (await loadDays(companyId, [parsed.data], await managedGroupIds(req))).get(dayKey(parsed.data));
  if (!day) {
    res.status(404).json({ error: "Person not found" });
    return;
  }
  const { pin, name, date, shift, start, end, punches, row } = day;
  res.json({
    day: {
      pin,
      name,
      date,
      shift: shift && { name: shift.name, hours: Math.round((plannedMinutes(shift) / 60) * 100) / 100 },
      start,
      end,
      punches,
      row,
      closed: closedBecause(day),
      history: (await historyOf(companyId, day)).map(publicCorrection),
    },
  });
});

const hoursSchema = z.number().min(0).max(24).nullable();

const addSchema = z
  .object({
    companyId: idSchema.optional(),
    days: z.array(daySchema).min(1, "Choose at least one day").max(500),
    reason: textSchema(200, "Fill in the reason"),
    change: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("ADD_PUNCH"), times: z.array(clockSchema).min(1, "Fill in the time").max(6) }),
      z.object({ kind: z.literal("IGNORE_PUNCH"), time: z.number().int() }),
      z.object({
        kind: z.literal("SET_RESULT"),
        result: z.enum(SET_RESULTS),
        // Null: what each person's own shift comes to.
        hours: hoursSchema,
        overtimeHours: hoursSchema,
      }),
    ]),
  })
  .refine(({ days, change }) => change.kind !== "IGNORE_PUNCH" || days.length === 1, "Choose one day")
  .refine(
    ({ change }) =>
      change.kind !== "SET_RESULT" || !change.overtimeHours || change.overtimeHours <= (change.hours ?? 0),
    "Overtime can't be more than the hours"
  );

const who = ({ name, pin, date }: Refusal) => `${name ?? `PIN ${pin}`} on ${date}`;

correctionsRouter.post("/", async (req, res) => {
  const parsed = addSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const { days, reason, change } = parsed.data;
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId) return;
  const result = await orTooMany(
    res,
    addCorrections({
      companyId,
      groupIds: await managedGroupIds(req),
      days,
      reason,
      by: req.adminUser!.email,
      change:
        change.kind === "SET_RESULT"
          ? { ...change, overtimeMinutes: change.overtimeHours && Math.round(change.overtimeHours * 60) }
          : change,
    })
  );
  if (!result) return;
  if (result.saved > 0) {
    res.status(201).json(result);
    return;
  }
  const [first] = result.refused;
  if (!first) res.status(404).json({ error: "Person not found" });
  else
    res
      .status(400)
      .json({ error: days.length === 1 ? first.problem : `Nothing saved. ${who(first)}: ${first.problem}` });
});

// An admin takes back a correction, a manager their own request.
correctionsRouter.delete("/:id", async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  const companyId = await oneCompany(req, res, req.query.companyId);
  if (!companyId) return;
  const { email: by, role } = req.adminUser!;
  const result = id.success ? await takeBack({ companyId, id: id.data, by, isManager: role === "MANAGER" }) : null;
  if (!result) res.status(404).json({ error: "It was changed in the meantime. Reload the page." });
  else if (result.problem) res.status(400).json({ error: result.problem });
  else res.json({ ok: true });
});

const decideSchema = z.object({
  companyId: idSchema.optional(),
  ids: z.array(idSchema).min(1).max(500),
  approve: z.boolean(),
  note: textSchema(200, "Fill in the note").nullable(),
});

correctionsRouter.post("/decide", requireAdminAuth, async (req, res) => {
  const parsed = decideSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const { ids, approve, note } = parsed.data;
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId) return;
  const result = await orTooMany(res, decideRequests({ companyId, ids, approve, note, by: req.adminUser!.email }));
  if (result) res.json(result);
});
