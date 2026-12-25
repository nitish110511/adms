import { PersonLevel, Prisma } from "@prisma/client";
import { prisma } from "../db/client";
import { zonedWallClockNow } from "../adms/timezone";
import { DirectoryFilter, loadDirectory, personKey } from "../people/directory";
import { AttendanceDay, attendanceDays, CompanyRules, DAY, isoDate, Shift, ShiftChange } from "./calculate";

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
};
export const STARTING_REPEAT_MINUTES = 5;

// Someone with no punch in this long before the range starts is taken to
// have left, instead of being marked absent for good.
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

export async function loadRules(companyIds: string[]): Promise<Map<string, StoredRules>> {
  const where = { companyId: { in: companyIds } };
  const [settings, shifts, holidays] = await Promise.all([
    prisma.attendanceSettings.findMany({ where }),
    prisma.shift.findMany({ where, orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }, { id: "asc" }] }),
    prisma.attendanceHoliday.findMany({ where, orderBy: { date: "asc" } }),
  ]);
  return new Map(
    companyIds.map((companyId) => {
      const own: Shift[] = shifts.filter((s) => s.companyId === companyId);
      const saved = settings.find((s) => s.companyId === companyId);
      return [
        companyId,
        {
          // The default sorts first.
          defaultShift: own[0] ?? STARTING_SHIFT,
          shifts: own.length > 0 ? own : [STARTING_SHIFT],
          repeatMinutes: saved?.repeatMinutes ?? STARTING_REPEAT_MINUTES,
          holidays: new Map(
            holidays.filter((h) => h.companyId === companyId).map((h) => [isoDate(h.date.getTime()), h.name])
          ),
          saved: saved !== undefined,
        },
      ];
    })
  );
}

// Everyone's shift changes, oldest first, by personKey.
export async function loadShiftChanges(
  rules: Map<string, StoredRules>,
  pin?: string
): Promise<Map<string, ShiftChange[]>> {
  const rows = await prisma.shiftAssignment.findMany({
    where: { companyId: { in: Array.from(rules.keys()) }, ...(pin ? { pin } : {}) },
    orderBy: { fromDate: "asc" },
  });
  const changes = new Map<string, ShiftChange[]>();
  for (const row of rows) {
    const shift = row.shiftId === null ? null : rules.get(row.companyId)!.shifts.find((s) => s.id === row.shiftId);
    // Added a moment ago, after the rules were read.
    if (shift === undefined) continue;
    const key = personKey(row.companyId, row.pin);
    changes.set(key, [...(changes.get(key) ?? []), { from: isoDate(row.fromDate.getTime()), shift }]);
  }
  return changes;
}

export interface AttendanceRow extends AttendanceDay {
  companyId: string;
  companyName: string;
  group: string | null;
  level: PersonLevel;
}

export interface AttendanceRange extends DirectoryFilter {
  from: string;
  to: string;
  now?: Date;
}

// Every person's days in the range, ordered by person and then by date.
export async function loadAttendance({ from, to, now, ...filter }: AttendanceRange): Promise<AttendanceRow[]> {
  const { devices, people } = await loadDirectory(filter);
  if (devices.length === 0) return [];
  const companyOf = new Map(devices.map((d) => [d.id, d.companyId]));
  const companyIds = Array.from(new Set(companyOf.values()));

  // A night shift, or late overtime, reaches past the range on both sides.
  const start = new Date(Date.parse(from) - DAY);
  const end = new Date(Date.parse(to) + 2 * DAY);
  const punchCount = await prisma.punchRecord.count({
    where: {
      deviceId: { in: devices.map((d) => d.id) },
      punchTime: { gte: start, lt: end },
      ...(filter.pin ? { devicePin: filter.pin } : {}),
    },
  });
  if (punchCount > MAX_PUNCHES) throw new TooManyPunchesError();

  const [punches, rules] = await Promise.all([
    // One row per person and device: as separate rows, a year of a large
    // company takes several times the memory.
    prisma.$queryRaw<{ deviceId: string; devicePin: string; times: Date[] }[]>`
      SELECT "deviceId", "devicePin", array_agg("punchTime") AS times
      FROM punch_records
      WHERE "deviceId" IN (${Prisma.join(devices.map((d) => d.id))})
        AND "punchTime" >= ${start} AND "punchTime" < ${end}
        ${filter.pin ? Prisma.sql`AND "devicePin" = ${filter.pin}` : Prisma.empty}
      GROUP BY "deviceId", "devicePin"`,
    loadRules(companyIds),
  ]);
  const shiftChanges = await loadShiftChanges(rules, filter.pin);

  const punchesOf = new Map<string, number[]>();
  for (const p of punches) {
    const key = personKey(companyOf.get(p.deviceId)!, p.devicePin);
    punchesOf.set(key, (punchesOf.get(key) ?? []).concat(p.times.map((t) => t.getTime())));
  }

  const rows: AttendanceRow[] = [];
  for (const [key, person] of people) {
    const { firstPunch, lastPunch, companyId, companyName } = person;
    if (firstPunch === null || lastPunch! < Date.parse(from) - SEEN_WITHIN) continue;
    const days = attendanceDays(
      {
        pin: person.pin,
        name: person.name,
        punches: (punchesOf.get(key) ?? []).sort((a, b) => a - b),
        firstPunch,
        now: zonedWallClockNow(person.timezone, now).getTime(),
        shiftChanges: shiftChanges.get(key) ?? [],
      },
      rules.get(companyId)!,
      from,
      to
    );
    for (const day of days) {
      rows.push({ ...day, companyId, companyName, group: person.group?.name ?? null, level: person.level });
    }
  }
  return rows;
}
