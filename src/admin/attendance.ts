import { Request, Response, Router } from "express";
import { z } from "zod";
import { prisma } from "../db/client";
import { resolveCompanyScope } from "../middleware/requireAdminAuth";
import { comparePins, loadDirectory, personKey } from "../people/directory";
import { handle, idSchema, isoDateSchema, nameSchema, oneCompany } from "./requests";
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

const listQuerySchema = dataTableQuerySchema.extend({
  companyId: idSchema.optional(),
  // One exact person, unlike search, which also matches part of a PIN.
  pin: idSchema.optional(),
  // "none" for people without a group.
  groupId: idSchema.optional(),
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
      groupIds: query.groupId ? [query.groupId === "none" ? null : query.groupId] : undefined,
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

function dayRows(rows: AttendanceRow[], { status, sortBy, sortDir }: ListQuery): AttendanceRow[] {
  const sign = sortDir === "desc" ? -1 : 1;
  const byDate = (a: AttendanceRow, b: AttendanceRow) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);
  const shown = status ? rows.filter((r) => r.status === status) : [...rows];
  return shown.sort((a, b) =>
    sortBy === "pin"
      ? sign * comparePins(a, b) || byCompany(a, b) || -byDate(a, b)
      : (sortBy === "date" ? sign : -1) * byDate(a, b) || byCompany(a, b) || comparePins(a, b)
  );
}

type TotalsRow = AttendanceTotals & Pick<AttendanceRow, "companyId" | "companyName" | "group" | "level">;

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
    .sort(([a], [b]) =>
      sortBy === "pin" ? sign * comparePins(a, b) || byCompany(a, b) : byCompany(a, b) || comparePins(a, b)
    )
    .map((own) => {
      const { companyId, companyName, group, level } = own[0];
      return { ...totalsFor(own), companyId, companyName, group, level };
    });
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
    const days = dayRows(rows, query);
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
const LEVEL_LABELS = { WORKER: "Worker", MANAGER: "Manager" };

type Cell = string | number | null;
// The columns of a download: each heading with its value.
type Columns<T> = [string, (row: T) => Cell][];

const DAY_COLUMNS: Columns<AttendanceRow> = [
  ["Date", (d) => d.date],
  ["Day", (d) => WEEKDAYS[new Date(d.date).getUTCDay()]],
  ["Company", (d) => d.companyName],
  ["PIN", (d) => d.pin],
  ["Name", (d) => d.name],
  ["Group", (d) => d.group],
  ["Level", (d) => LEVEL_LABELS[d.level]],
  ["Shift", (d) => d.shift],
  ["In", (d) => clock(d.firstIn)],
  ["Out", (d) => clock(d.lastOut)],
  ["Hours", (d) => d.hours],
  ["Result", (d) => STATUS_LABELS[d.status]],
  ["Late (min)", (d) => d.lateMinutes],
  ["Early (min)", (d) => d.earlyMinutes],
  ["Overtime (min)", (d) => d.overtimeMinutes],
  ["Day off", (d) => d.holidayName ?? (d.dayOff === "WEEKLY_OFF" ? "Weekly off" : null)],
  ["All punches", (d) => d.punches.map(clock).join(" ")],
];

const TOTALS_COLUMNS: Columns<TotalsRow> = [
  ["Company", (t) => t.companyName],
  ["PIN", (t) => t.pin],
  ["Name", (t) => t.name],
  ["Group", (t) => t.group],
  ["Level", (t) => LEVEL_LABELS[t.level]],
  ["Shift", (t) => t.shift],
  ["Present", (t) => t.present],
  ["Half day", (t) => t.halfDay],
  ["Short day", (t) => t.shortDay],
  ["Absent", (t) => t.absent],
  ["Missing punch", (t) => t.missingPunch],
  ["Days off", (t) => t.daysOff],
  ["Worked on a day off", (t) => t.workedOnDayOff],
  ["Late days", (t) => t.lateDays],
  ["Early days", (t) => t.earlyDays],
  ["Overtime hours", (t) => t.overtimeHours],
  ["Hours", (t) => t.hours],
];

function csv<T>(columns: Columns<T>, rows: T[]): string {
  const lines = [columns.map(([heading]) => heading), ...rows.map((row) => columns.map(([, value]) => value(row)))];
  // The mark at the start tells Excel the names are UTF-8.
  return `\uFEFF${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

// Everything the filters match, for Excel. Same query as the list, without
// the paging.
attendanceRouter.get(
  "/export",
  handle(async (req, res) => {
    const loaded = await rowsFor(req, res);
    if (!loaded) return;
    const { query, rows } = loaded;
    const range = query.from === query.to ? query.from : `${query.from}-to-${query.to}`;
    res.attachment(`attendance-${query.view === "totals" ? "totals-" : ""}${range}.csv`);
    res.type("text/csv; charset=utf-8");
    res.send(
      query.view === "totals"
        ? csv(TOTALS_COLUMNS, totalsRows(rows, query.sortBy, query.sortDir))
        : csv(DAY_COLUMNS, dayRows(rows, query))
    );
  })
);

// ---- Shifts and rules, one company at a time ----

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
  const [rules, changes, { people }] = await Promise.all([
    loadRules([companyId]),
    prisma.shiftAssignment.findMany({
      where: { companyId, pin },
      orderBy: { fromDate: "asc" },
      include: { shift: { select: { name: true } } },
    }),
    loadDirectory({ companyId, pin }),
  ]);
  const { shifts, defaultShift } = rules.get(companyId)!;
  return {
    companyId,
    pin,
    name: people.get(personKey(companyId, pin))?.name ?? null,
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
