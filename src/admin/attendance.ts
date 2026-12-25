import { NextFunction, Request, Response, Router } from "express";
import { z } from "zod";
import { prisma } from "../db/client";
import { resolveCompanyScope } from "../middleware/requireAdminAuth";
import { dataTableQuerySchema, SortDir } from "../utils/datatable";
import { getOrCreatePlatformSettings } from "../utils/retention";
import {
  AttendanceStatus,
  AttendanceTotals,
  breakOffsets,
  DAY,
  endOffset,
  isoDate,
  plannedMinutes,
  Shift,
  totalsFor,
} from "../attendance/calculate";
import { AttendanceRow, loadAttendance, loadRules, TooManyPunchesError } from "../attendance/data";

export const attendanceRouter = Router();

// Express 4 drops a rejected promise from an async handler, and Node then
// stops the whole server, device traffic included. This sends the error to
// errorHandler instead (src/adms/router.ts does the same for devices).
const handle =
  (fn: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch(next);
  };

const MAX_RANGE_DAYS = 366;

const STATUSES = [
  "AT_WORK",
  "OUT_NOW",
  "NOT_IN",
  "PRESENT",
  "HALF_DAY",
  "SHORT_DAY",
  "ABSENT",
  "MISSING_PUNCH",
  "WEEKLY_OFF",
  "HOLIDAY",
] as const satisfies readonly AttendanceStatus[];

const STATUS_LABELS: Record<AttendanceStatus, string> = {
  AT_WORK: "At work",
  OUT_NOW: "Out now",
  NOT_IN: "Not in yet",
  PRESENT: "Present",
  HALF_DAY: "Half day",
  SHORT_DAY: "Short day",
  ABSENT: "Absent",
  MISSING_PUNCH: "Missing punch",
  WEEKLY_OFF: "Weekly off",
  HOLIDAY: "Holiday",
};

const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => {
    const ms = Date.parse(v);
    return !Number.isNaN(ms) && isoDate(ms) === v;
  }, "Not a real date")
  .refine((v) => v >= "2000" && v < "2100", "Use a date between 2000 and 2099");

// PostgreSQL can't store this character, not even to look for it.
const noNul = (v: string) => !v.includes("\0");
const idSchema = z.string().min(1).max(50).refine(noNul);
const nameSchema = (max: number) => z.string().trim().min(1, "Fill in the name").max(max).refine(noNul);

const listQuerySchema = dataTableQuerySchema.extend({
  companyId: idSchema.optional(),
  // One exact person, unlike search, which also matches part of a PIN.
  pin: idSchema.optional(),
  from: isoDateSchema,
  to: isoDateSchema,
  status: z.enum(STATUSES).optional(),
  view: z.enum(["days", "totals"]).default("days"),
});
type ListQuery = z.infer<typeof listQuerySchema>;

// Loads the rows a list request asks for, or answers with a 400 and returns
// null. Rows are worked out from punches, not read from a table, so search,
// sort and paging happen here instead of in the database.
async function rowsFor(req: Request, res: Response): Promise<{ query: ListQuery; rows: AttendanceRow[] } | null> {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid query", details: parsed.error.flatten() });
    return null;
  }
  const query = parsed.data;
  if (query.from > query.to) {
    res.status(400).json({ error: "The From date must not be after the To date" });
    return null;
  }
  if ((Date.parse(query.to) - Date.parse(query.from)) / DAY >= MAX_RANGE_DAYS) {
    res.status(400).json({ error: `Choose at most ${MAX_RANGE_DAYS} days` });
    return null;
  }

  const scope = resolveCompanyScope(req, query.companyId);
  let rows: AttendanceRow[];
  try {
    rows = await loadAttendance({
      companyId: scope.all ? undefined : scope.companyId,
      pin: query.pin,
      from: query.from,
      to: query.to,
    });
  } catch (err) {
    if (!(err instanceof TooManyPunchesError)) throw err;
    res.status(400).json({ error: "Too many punches for one page. Choose one company or fewer days." });
    return null;
  }

  const term = query.search?.toLowerCase();
  if (term) rows = rows.filter((r) => r.pin.toLowerCase().includes(term) || r.name?.toLowerCase().includes(term));
  return { query, rows };
}

// PINs are usually numbers: 9 before 10, not after it.
const byPin = (a: { pin: string }, b: { pin: string }) =>
  a.pin.length - b.pin.length || (a.pin < b.pin ? -1 : a.pin > b.pin ? 1 : 0);
const byCompany = (a: AttendanceRow, b: AttendanceRow) =>
  a.companyName < b.companyName
    ? -1
    : a.companyName > b.companyName
      ? 1
      : a.companyId < b.companyId
        ? -1
        : a.companyId > b.companyId
          ? 1
          : 0;

function sortDays(rows: AttendanceRow[], sortBy: string | undefined, sortDir: SortDir = "asc"): AttendanceRow[] {
  const sign = sortDir === "desc" ? -1 : 1;
  const byDate = (a: AttendanceRow, b: AttendanceRow) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  return [...rows].sort((a, b) =>
    sortBy === "pin"
      ? sign * byPin(a, b) || byCompany(a, b) || -byDate(a, b)
      : (sortBy === "date" ? sign : -1) * byDate(a, b) || byCompany(a, b) || byPin(a, b)
  );
}

type TotalsRow = AttendanceTotals & { companyId: string; companyName: string };

function totalsRows(rows: AttendanceRow[], sortBy: string | undefined, sortDir: SortDir = "asc"): TotalsRow[] {
  const people = new Map<string, AttendanceRow[]>();
  for (const row of rows) {
    const key = `${row.companyId} ${row.pin}`;
    const own = people.get(key);
    if (own) own.push(row);
    else people.set(key, [row]);
  }
  const sign = sortBy === "pin" && sortDir === "desc" ? -1 : 1;
  return Array.from(people.values())
    .sort(([a], [b]) => (sortBy === "pin" ? sign * byPin(a, b) || byCompany(a, b) : byCompany(a, b) || byPin(a, b)))
    .map((own) => ({ ...totalsFor(own), companyId: own[0].companyId, companyName: own[0].companyName }));
}

const page = <T>(rows: T[], q: ListQuery) => rows.slice((q.page - 1) * q.pageSize, q.page * q.pageSize);

attendanceRouter.get(
  "/",
  handle(async (req, res) => {
    const loaded = await rowsFor(req, res);
    if (!loaded) return;
    const { query, rows } = loaded;

    // Counts ignore the status filter, so they still show the whole picture
    // while one status is picked out.
    const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<AttendanceStatus, number>;
    for (const r of rows) counts[r.status]++;

    const settings = await getOrCreatePlatformSettings(prisma);
    const common = {
      counts,
      page: query.page,
      pageSize: query.pageSize,
      // Days older than this have lost their punches.
      punchesKeptDays: settings.punchRetentionDays ?? settings.dataRetentionDays,
    };

    if (query.view === "totals") {
      const totals = totalsRows(rows, query.sortBy, query.sortDir);
      res.json({ ...common, totals: page(totals, query), total: totals.length });
      return;
    }
    const days = sortDays(
      query.status ? rows.filter((r) => r.status === query.status) : rows,
      query.sortBy,
      query.sortDir
    );
    res.json({ ...common, days: page(days, query), total: days.length });
  })
);

function csvCell(value: string | number | null): string {
  let text = value === null ? "" : String(value);
  // A name typed on a device must not run as a formula in the spreadsheet.
  if (typeof value === "string" && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const clock = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString().slice(11, 16));
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Everything the filters match, for Excel. Same query as the list, without
// the paging.
attendanceRouter.get(
  "/export",
  handle(async (req, res) => {
    const loaded = await rowsFor(req, res);
    if (!loaded) return;
    const { query, rows } = loaded;

    let table: (string | number | null)[][];
    if (query.view === "totals") {
      table = [
        [
          "Company",
          "PIN",
          "Name",
          "Shift",
          "Present",
          "Half day",
          "Short day",
          "Absent",
          "Missing punch",
          "Days off",
          "Worked on a day off",
          "Late days",
          "Early days",
          "Overtime hours",
          "Hours",
        ],
        ...totalsRows(rows, query.sortBy, query.sortDir).map((t) => [
          t.companyName,
          t.pin,
          t.name,
          t.shift,
          t.present,
          t.halfDay,
          t.shortDay,
          t.absent,
          t.missingPunch,
          t.daysOff,
          t.workedOnDayOff,
          t.lateDays,
          t.earlyDays,
          t.overtimeHours,
          t.hours,
        ]),
      ];
    } else {
      table = [
        [
          "Date",
          "Day",
          "Company",
          "PIN",
          "Name",
          "Shift",
          "In",
          "Out",
          "Hours",
          "Result",
          "Late (min)",
          "Early (min)",
          "Overtime (min)",
          "Day off",
          "All punches",
        ],
        ...sortDays(
          query.status ? rows.filter((r) => r.status === query.status) : rows,
          query.sortBy,
          query.sortDir
        ).map((d) => [
          d.date,
          WEEKDAYS[new Date(d.date).getUTCDay()],
          d.companyName,
          d.pin,
          d.name,
          d.shift,
          clock(d.firstIn),
          clock(d.lastOut),
          d.hours,
          STATUS_LABELS[d.status],
          d.lateMinutes,
          d.earlyMinutes,
          d.overtimeMinutes,
          d.holidayName ?? (d.dayOff === "WEEKLY_OFF" ? "Weekly off" : null),
          d.punches.map(clock).join(" "),
        ]),
      ];
    }

    const range = query.from === query.to ? query.from : `${query.from}-to-${query.to}`;
    res.attachment(`attendance-${query.view === "totals" ? "totals-" : ""}${range}.csv`);
    res.type("text/csv; charset=utf-8");
    // The mark at the start tells Excel the names are UTF-8.
    res.send(`\uFEFF${table.map((line) => line.map(csvCell).join(",")).join("\r\n")}\r\n`);
  })
);

// ---- Shifts and rules, one company at a time ----

// The company a request is about, or a 400. Company admins always get their
// own, whatever they ask for.
async function oneCompany(req: Request, res: Response, requested: unknown): Promise<string | null> {
  const parsed = idSchema.optional().safeParse(requested);
  const scope = parsed.success ? resolveCompanyScope(req, parsed.data) : null;
  if (!scope || scope.all) {
    res.status(400).json({ error: "Choose a company" });
    return null;
  }
  const company = await prisma.company.findUnique({ where: { id: scope.companyId }, select: { id: true } });
  if (!company) {
    res.status(400).json({ error: "Company not found" });
    return null;
  }
  return company.id;
}

const toClock = (minute: number | null) =>
  minute === null
    ? null
    : `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const toMinute = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));

const publicShift = (s: Shift, isDefault: boolean) => ({
  id: s.id,
  name: s.name,
  start: toClock(s.startMinute)!,
  end: toClock(s.endMinute)!,
  breakStart: toClock(s.breakStartMinute),
  breakEnd: toClock(s.breakEndMinute),
  fullDayHours: s.fullDayHours,
  halfDayHours: s.halfDayHours,
  graceMinutes: s.graceMinutes,
  weeklyOff: s.weeklyOff,
  isDefault,
});

async function publicSettings(companyId: string) {
  const rules = (await loadRules([companyId])).get(companyId)!;
  return {
    companyId,
    saved: rules.saved,
    repeatMinutes: rules.repeatMinutes,
    holidays: Array.from(rules.holidays, ([date, name]) => ({ date, name })),
    shifts: rules.shifts.map((s) => publicShift(s, s === rules.defaultShift)),
  };
}

attendanceRouter.get(
  "/settings",
  handle(async (req, res) => {
    const companyId = await oneCompany(req, res, req.query.companyId);
    if (!companyId) return;
    res.json({ settings: await publicSettings(companyId) });
  })
);

const clockSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a 24-hour time such as 07:00");

const shiftSchema = z
  .object({
    id: idSchema.nullable().optional(),
    name: nameSchema(50),
    start: clockSchema,
    end: clockSchema,
    breakStart: clockSchema.nullable(),
    breakEnd: clockSchema.nullable(),
    fullDayHours: z.number().min(0.25).max(24),
    halfDayHours: z.number().min(0.25).max(24),
    graceMinutes: z.number().int().min(0).max(240),
    weeklyOff: z.array(z.number().int().min(0).max(6)).max(7),
    isDefault: z.boolean(),
  })
  .transform((s) => ({
    id: s.id ?? null,
    name: s.name,
    startMinute: toMinute(s.start),
    endMinute: toMinute(s.end),
    breakStartMinute: s.breakStart === null ? null : toMinute(s.breakStart),
    breakEndMinute: s.breakEnd === null ? null : toMinute(s.breakEnd),
    fullDayHours: s.fullDayHours,
    halfDayHours: s.halfDayHours,
    graceMinutes: s.graceMinutes,
    weeklyOff: Array.from(new Set(s.weeklyOff)).sort(),
    isDefault: s.isDefault,
  }));

const settingsSchema = z.object({
  companyId: idSchema.optional(),
  repeatMinutes: z.number().int().min(0).max(60),
  holidays: z.array(z.object({ date: isoDateSchema, name: nameSchema(60) })).max(500),
  shifts: z.array(shiftSchema).min(1).max(20),
});

// What's wrong with the shifts as a whole, in words an admin can act on.
function shiftProblem(shifts: z.infer<typeof shiftSchema>[]): string | null {
  if (shifts.filter((s) => s.isDefault).length !== 1) return "Choose one shift as the default";
  if (new Set(shifts.map((s) => s.name.toLowerCase())).size !== shifts.length) return "Two shifts have the same name";
  for (const s of shifts) {
    const length = endOffset(s) - s.startMinute;
    // A longer shift would run into the start of the next one.
    if (length > 18 * 60) return `${s.name}: a shift can be at most 18 hours long`;
    if ((s.breakStartMinute === null) !== (s.breakEndMinute === null))
      return `${s.name}: fill in both break times, or neither`;
    const pause = breakOffsets(s);
    if (pause && (pause.start >= pause.end || pause.end > endOffset(s)))
      return `${s.name}: the break must be inside the shift`;
    if (s.halfDayHours > s.fullDayHours) return `${s.name}: half day can't be more hours than full day`;
    const planned = plannedMinutes(s) / 60;
    if (s.fullDayHours > planned) {
      return `${s.name}: a full day can't be more than the ${Math.round(planned * 100) / 100} hours in the shift`;
    }
  }
  return null;
}

attendanceRouter.patch(
  "/settings",
  handle(async (req, res) => {
    const parsed = settingsSchema.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues.find((i) => i.path.length > 0);
      res.status(400).json({
        error: issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid request",
        details: parsed.error.flatten(),
      });
      return;
    }
    const { repeatMinutes, holidays, shifts } = parsed.data;
    const companyId = await oneCompany(req, res, parsed.data.companyId);
    if (!companyId) return;

    const problem = shiftProblem(shifts);
    if (problem) {
      res.status(400).json({ error: problem });
      return;
    }
    if (new Set(holidays.map((h) => h.date)).size !== holidays.length) {
      res.status(400).json({ error: "Two holidays have the same date" });
      return;
    }
    const keepIds = shifts.flatMap((s) => (s.id ? [s.id] : []));
    const own = await prisma.shift.count({ where: { companyId, id: { in: keepIds } } });
    if (own !== new Set(keepIds).size || keepIds.length !== own) {
      res.status(400).json({ error: "A shift was removed in the meantime. Reload the page and try again." });
      return;
    }

    await prisma.$transaction(async (tx) => {
      await tx.attendanceSettings.upsert({
        where: { companyId },
        update: { repeatMinutes },
        create: { companyId, repeatMinutes },
      });
      await tx.attendanceHoliday.deleteMany({ where: { companyId } });
      await tx.attendanceHoliday.createMany({
        data: holidays.map((h) => ({ companyId, date: new Date(h.date), name: h.name })),
      });
      // People on a removed shift go back to the one before it, or the default.
      await tx.shift.deleteMany({ where: { companyId, id: { notIn: keepIds } } });
      for (const { id, ...data } of shifts) {
        if (id) await tx.shift.update({ where: { id }, data });
        else await tx.shift.create({ data: { ...data, companyId } });
      }
    });
    res.json({ settings: await publicSettings(companyId) });
  })
);

// ---- One person's shift changes ----

async function publicPerson(companyId: string, pin: string) {
  const [rules, changes, user] = await Promise.all([
    loadRules([companyId]),
    prisma.shiftAssignment.findMany({
      where: { companyId, pin },
      orderBy: { fromDate: "asc" },
      include: { shift: { select: { name: true } } },
    }),
    prisma.deviceUser.findFirst({
      where: { pin, device: { companyId } },
      orderBy: { updatedAt: "desc" },
      select: { name: true },
    }),
  ]);
  const { shifts, defaultShift } = rules.get(companyId)!;
  return {
    companyId,
    pin,
    name: user?.name ?? null,
    changes: changes.map((c) => ({
      id: c.id,
      from: isoDate(c.fromDate.getTime()),
      shiftId: c.shiftId,
      shiftName: c.shift?.name ?? null,
    })),
    shifts: shifts.map((s) => ({ id: s.id, name: s.name, isDefault: s === defaultShift })),
  };
}

attendanceRouter.get(
  "/people/:pin",
  handle(async (req, res) => {
    const pin = idSchema.safeParse(req.params.pin);
    if (!pin.success) {
      res.status(400).json({ error: "Invalid PIN" });
      return;
    }
    const companyId = await oneCompany(req, res, req.query.companyId);
    if (!companyId) return;
    res.json({ person: await publicPerson(companyId, pin.data) });
  })
);

const changeSchema = z.object({
  companyId: idSchema.optional(),
  from: isoDateSchema,
  // Null: not tracked from this date on.
  shiftId: idSchema.nullable(),
});

attendanceRouter.post(
  "/people/:pin/changes",
  handle(async (req, res) => {
    const pin = idSchema.safeParse(req.params.pin);
    const parsed = changeSchema.safeParse(req.body);
    if (!pin.success || !parsed.success) {
      res.status(400).json({ error: "Invalid request", details: parsed.success ? undefined : parsed.error.flatten() });
      return;
    }
    const companyId = await oneCompany(req, res, parsed.data.companyId);
    if (!companyId) return;
    const { from, shiftId } = parsed.data;
    if (shiftId && !(await prisma.shift.findFirst({ where: { id: shiftId, companyId }, select: { id: true } }))) {
      res.status(400).json({ error: "Shift not found" });
      return;
    }
    const fromDate = new Date(from);
    await prisma.shiftAssignment.upsert({
      where: { companyId_pin_fromDate: { companyId, pin: pin.data, fromDate } },
      update: { shiftId },
      create: { companyId, pin: pin.data, fromDate, shiftId },
    });
    res.json({ person: await publicPerson(companyId, pin.data) });
  })
);

attendanceRouter.delete(
  "/people/:pin/changes/:id",
  handle(async (req, res) => {
    const pin = idSchema.safeParse(req.params.pin);
    const id = idSchema.safeParse(req.params.id);
    if (!pin.success || !id.success) {
      res.status(400).json({ error: "Invalid request" });
      return;
    }
    const companyId = await oneCompany(req, res, req.query.companyId);
    if (!companyId) return;
    const { count } = await prisma.shiftAssignment.deleteMany({ where: { id: id.data, companyId, pin: pin.data } });
    if (count === 0) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.json({ person: await publicPerson(companyId, pin.data) });
  })
);
