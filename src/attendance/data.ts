import { AttendanceCorrection, PersonLevel, Prisma } from "@prisma/client";
import { prisma } from "../db/client";
import { zonedWallClockNow } from "../adms/timezone";
import { comparePins, DirectoryFilter, DirectoryPerson, loadDirectory } from "../people/directory";
import {
  AttendanceDay,
  attendanceDays,
  CompanyRules,
  Correction,
  DAY,
  isoDate,
  Person,
  Shift,
  ShiftChange,
} from "./calculate";
import { loadLocked, locksBetween, monthOf, monthOfLock, nextMonth } from "./locked";

// Starting values for a company that hasn't saved its own rules yet.
export const STARTING_SHIFT: Shift = {
  id: null,
  name: "Day shift",
  startMinute: 7 * 60,
  endMinute: 17 * 60 + 30,
  breakStartMinute: 13 * 60,
  breakEndMinute: 15 * 60,
  fullDayHours: 8,
  halfDayHours: 4,
  graceMinutes: 10,
  weeklyOff: [0],
  firstLastOnly: false,
};
export const STARTING_REPEAT_MINUTES = 5;

// Someone with no punch or correction in this long before the range starts is
// taken to have left, instead of being marked absent for good.
const SEEN_WITHIN = 30 * DAY;
// Attendance is worked out in memory; this keeps one request from loading an
// unreasonable number of punches (roughly 200 people for a year).
export const MAX_PUNCHES = 300_000;

export class TooManyPunchesError extends Error {}

export interface StoredRules extends CompanyRules {
  shifts: Shift[];
  // False while the company is still on the starting values.
  saved: boolean;
}

export async function loadRules(companyId: string): Promise<StoredRules> {
  const where = { companyId };
  const [saved, own, holidays] = await Promise.all([
    prisma.attendanceSettings.findUnique({ where }),
    prisma.shift.findMany({ where, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }, { id: "asc" }] }),
    prisma.attendanceHoliday.findMany({ where, orderBy: { date: "asc" } }),
  ]);
  const shifts: Shift[] = own.length > 0 ? own : [STARTING_SHIFT];
  return {
    // The default sorts first.
    defaultShift: shifts[0],
    shifts,
    repeatMinutes: saved?.repeatMinutes ?? STARTING_REPEAT_MINUTES,
    holidays: new Map(holidays.map((h) => [isoDate(h.date.getTime()), h.name])),
    saved: saved !== null,
  };
}

// Everyone's shift changes, oldest first, by PIN.
export async function loadShiftChanges(
  companyId: string,
  { shifts }: StoredRules,
  pins?: string[]
): Promise<Map<string, ShiftChange[]>> {
  const rows = await prisma.shiftAssignment.findMany({
    where: { companyId, pin: pins && { in: pins } },
    orderBy: { fromDate: "asc" },
  });
  const changes = new Map<string, ShiftChange[]>();
  for (const row of rows) {
    const shift = row.shiftId === null ? null : shifts.find((s) => s.id === row.shiftId);
    // Added a moment ago, after the rules were read.
    if (shift === undefined) continue;
    changes.set(row.pin, [...(changes.get(row.pin) ?? []), { from: isoDate(row.fromDate.getTime()), shift }]);
  }
  return changes;
}

export function toCorrection(row: AttendanceCorrection): Correction {
  const { id, reason, requestedBy: by, decidedBy: approvedBy } = row;
  const base = { id, reason, by, approvedBy, date: isoDate(row.date.getTime()) };
  return row.kind === "SET_RESULT"
    ? { ...base, kind: row.kind, result: row.result!, hours: row.hours, overtimeMinutes: row.overtimeMinutes }
    : { ...base, kind: row.kind, time: row.punchTime!.getTime() };
}

export interface AttendanceRange extends DirectoryFilter {
  from: string;
  to: string;
  now?: Date;
}

export interface LoadedPerson {
  known: DirectoryPerson;
  // What the calculation needs, for the days in the range.
  input: Person;
  // Their last punch or corrected day. Null for someone with neither.
  lastSeen: number | null;
}

// Everyone the filter matches, with their punches and corrections around the
// range, ready for attendanceDays().
export async function loadPeople({
  from,
  to,
  now,
  ...filter
}: AttendanceRange): Promise<{ rules: StoredRules; people: LoadedPerson[] }> {
  const { companyId, pins } = filter;
  const [{ devices, people }, rules] = await Promise.all([loadDirectory(filter), loadRules(companyId)]);
  // Without a device there is no clock to go by either.
  if (devices.length === 0) return { rules, people: [] };

  // A night shift, or late overtime, reaches past the range on both sides.
  const start = new Date(Date.parse(from) - DAY);
  const end = new Date(Date.parse(to) + 2 * DAY);
  const deviceIds = devices.map((d) => d.id);
  const punchTime = { gte: start, lt: end };
  const pin = pins && { in: pins };
  const punchCount = await prisma.punchRecord.count({
    where: { deviceId: { in: deviceIds }, devicePin: pin, punchTime },
  });
  if (punchCount > MAX_PUNCHES) throw new TooManyPunchesError();

  const approved = { companyId, pin, status: "APPROVED" } satisfies Prisma.AttendanceCorrectionWhereInput;
  const [punches, shiftChanges, corrections, spans] = await Promise.all([
    // One row per person and device: as separate rows, a year of a large
    // company takes several times the memory.
    prisma.$queryRaw<{ devicePin: string; times: Date[] }[]>`
      SELECT "devicePin", array_agg("punchTime") AS times
      FROM punch_records
      WHERE "deviceId" IN (${Prisma.join(deviceIds)})
        AND "punchTime" >= ${start} AND "punchTime" < ${end}
        ${pins ? Prisma.sql`AND "devicePin" IN (${Prisma.join(pins)})` : Prisma.empty}
      GROUP BY "deviceId", "devicePin"`,
    loadShiftChanges(companyId, rules, pins),
    prisma.attendanceCorrection.findMany({
      where: { ...approved, OR: [{ punchTime }, { kind: "SET_RESULT", date: punchTime }] },
      orderBy: [{ requestedAt: "desc" }, { id: "desc" }],
    }),
    prisma.attendanceCorrection.groupBy({ by: ["pin"], where: approved, _min: { date: true }, _max: { date: true } }),
  ]);

  const punchesOf = new Map<string, number[]>();
  for (const { devicePin, times } of punches) {
    punchesOf.set(devicePin, (punchesOf.get(devicePin) ?? []).concat(times.map((t) => t.getTime())));
  }
  const correctionsOf = new Map<string, Correction[]>();
  for (const row of corrections) {
    correctionsOf.set(row.pin, [...(correctionsOf.get(row.pin) ?? []), toCorrection(row)]);
  }
  const spanOf = new Map(spans.map((s) => [s.pin, s]));

  return {
    rules,
    people: Array.from(people.values(), (known) => {
      const span = spanOf.get(known.pin);
      const last = Math.max(known.lastPunch ?? 0, span?._max.date?.getTime() ?? 0);
      return {
        known,
        lastSeen: last || null,
        input: {
          pin: known.pin,
          name: known.name,
          punches: (punchesOf.get(known.pin) ?? []).sort((a, b) => a - b),
          corrections: correctionsOf.get(known.pin) ?? [],
          firstPunch: known.firstPunch,
          firstCorrected: span ? isoDate(span._min.date!.getTime()) : null,
          now: zonedWallClockNow(known.timezone, now).getTime(),
          shiftChanges: shiftChanges.get(known.pin) ?? [],
        },
      };
    }),
  };
}

export interface AttendanceRow extends AttendanceDay {
  groupId: string | null;
  group: string | null;
  level: PersonLevel;
  // Requests for this day that nobody has decided yet.
  waiting: number;
}

// Every person's days in the range, ordered by person and then by date. Days in
// a locked month are as they were when it was locked.
export async function loadAttendance(range: AttendanceRange): Promise<AttendanceRow[]> {
  const { companyId, from, to } = range;
  const locks = await locksBetween(companyId, from, to);
  const locked = new Set(locks.map(monthOfLock));
  let open = false;
  for (let month = monthOf(from); month <= monthOf(to); month = nextMonth(month)) if (!locked.has(month)) open = true;

  const [stored, calculated] = await Promise.all([
    loadLocked(range, locks, from, to),
    open ? calculateAttendance(range, locked) : [],
  ]);
  if (stored.length === 0) return calculated;
  return stored
    .map((row): AttendanceRow => ({ ...row, waiting: 0 }))
    .concat(calculated)
    .sort((a, b) => comparePins(a, b) || (a.date < b.date ? -1 : 1));
}

// The days outside the locked months, worked out from punches.
async function calculateAttendance(range: AttendanceRange, locked: Set<string>): Promise<AttendanceRow[]> {
  const { companyId, pins, from, to } = range;
  const [{ rules, people }, requests] = await Promise.all([
    loadPeople(range),
    prisma.attendanceCorrection.findMany({
      where: {
        companyId,
        pin: pins && { in: pins },
        status: "PENDING",
        date: { gte: new Date(from), lte: new Date(to) },
      },
      select: { pin: true, date: true },
    }),
  ]);
  const waiting = new Map<string, number>();
  for (const { pin, date } of requests) {
    const key = `${pin} ${isoDate(date.getTime())}`;
    waiting.set(key, (waiting.get(key) ?? 0) + 1);
  }

  const rows: AttendanceRow[] = [];
  for (const { known, input, lastSeen } of people) {
    if (lastSeen === null || lastSeen < Date.parse(from) - SEEN_WITHIN) continue;
    for (const day of attendanceDays(input, rules, from, to)) {
      if (locked.has(monthOf(day.date))) continue;
      rows.push({
        ...day,
        groupId: known.group?.id ?? null,
        group: known.group?.name ?? null,
        level: known.level,
        waiting: waiting.get(`${known.pin} ${day.date}`) ?? 0,
      });
    }
  }
  return rows;
}
