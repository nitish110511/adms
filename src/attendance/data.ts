import { Prisma } from "@prisma/client";
import { prisma } from "../db/client";
import { zonedWallClockNow } from "../adms/timezone";
import { AttendanceDay, attendanceDays, CompanyRules, DAY, isoDate, Person, Shift } from "./calculate";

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

export interface AttendanceRow extends AttendanceDay {
  companyId: string;
  companyName: string;
}

export interface AttendanceRange {
  // Undefined means every company (super admins only - the caller checks).
  companyId?: string;
  pin?: string;
  from: string;
  to: string;
  now?: Date;
}

// Every person's days in the range, ordered by person and then by date.
export async function loadAttendance({ companyId, pin, from, to, now }: AttendanceRange): Promise<AttendanceRow[]> {
  const devices = await prisma.device.findMany({
    where: companyId ? { companyId } : {},
    select: { id: true, companyId: true, timezone: true, company: { select: { name: true } } },
  });
  if (devices.length === 0) return [];
  const deviceById = new Map(devices.map((d) => [d.id, d]));
  const companyIds = Array.from(new Set(devices.map((d) => d.companyId)));

  const deviceId = { in: devices.map((d) => d.id) };
  const wherePunch = { deviceId, ...(pin ? { devicePin: pin } : {}) };
  // A night shift, or late overtime, reaches past the range on both sides.
  const start = new Date(Date.parse(from) - DAY);
  const end = new Date(Date.parse(to) + 2 * DAY);
  const inRange = { ...wherePunch, punchTime: { gte: start, lt: end } };
  if ((await prisma.punchRecord.count({ where: inRange })) > MAX_PUNCHES) throw new TooManyPunchesError();

  const [spans, punches, names, assignments, rules] = await Promise.all([
    prisma.punchRecord.groupBy({
      by: ["deviceId", "devicePin"],
      where: wherePunch,
      _min: { punchTime: true },
      _max: { punchTime: true },
    }),
    // One row per person and device: as separate rows, a year of a large
    // company takes several times the memory.
    prisma.$queryRaw<{ deviceId: string; devicePin: string; times: Date[] }[]>`
      SELECT "deviceId", "devicePin", array_agg("punchTime") AS times
      FROM punch_records
      WHERE "deviceId" IN (${Prisma.join(devices.map((d) => d.id))})
        AND "punchTime" >= ${start} AND "punchTime" < ${end}
        ${pin ? Prisma.sql`AND "devicePin" = ${pin}` : Prisma.empty}
      GROUP BY "deviceId", "devicePin"`,
    // Oldest first, so the most recently updated name wins below.
    prisma.deviceUser.findMany({
      where: { deviceId, ...(pin ? { pin } : {}) },
      select: { deviceId: true, pin: true, name: true },
      orderBy: { updatedAt: "asc" },
    }),
    prisma.shiftAssignment.findMany({ where: { companyId: { in: companyIds }, ...(pin ? { pin } : {}) } }),
    loadRules(companyIds),
  ]);

  const people = new Map<string, Person & { companyId: string; companyName: string; lastPunch: number }>();
  const keyOf = (company: string, personPin: string) => `${company} ${personPin}`;

  for (const span of spans) {
    const device = deviceById.get(span.deviceId)!;
    const first = span._min.punchTime!.getTime();
    const last = span._max.punchTime!.getTime();
    const key = keyOf(device.companyId, span.devicePin);
    const person = people.get(key);
    const clock = () => zonedWallClockNow(device.timezone, now).getTime();
    if (!person) {
      people.set(key, {
        companyId: device.companyId,
        companyName: device.company.name,
        pin: span.devicePin,
        name: null,
        punches: [],
        firstPunch: first,
        lastPunch: last,
        now: clock(),
        assignments: [],
      });
      continue;
    }
    person.firstPunch = Math.min(person.firstPunch, first);
    if (last > person.lastPunch) {
      person.lastPunch = last;
      person.now = clock();
    }
  }
  for (const n of names) {
    const person = people.get(keyOf(deviceById.get(n.deviceId)!.companyId, n.pin));
    if (person) person.name = n.name;
  }
  for (const p of punches) {
    const person = people.get(keyOf(deviceById.get(p.deviceId)!.companyId, p.devicePin));
    if (person) person.punches = person.punches.concat(p.times.map((t) => t.getTime()));
  }
  for (const person of people.values()) person.punches.sort((a, b) => a - b);
  for (const a of assignments) {
    const shift = a.shiftId === null ? null : rules.get(a.companyId)!.shifts.find((s) => s.id === a.shiftId);
    if (shift === undefined) continue;
    people.get(keyOf(a.companyId, a.pin))?.assignments.push({ from: isoDate(a.fromDate.getTime()), shift });
  }

  return Array.from(people.values())
    .filter((p) => p.lastPunch >= Date.parse(from) - SEEN_WITHIN)
    .flatMap((p) =>
      attendanceDays(p, rules.get(p.companyId)!, from, to).map((d) => ({
        ...d,
        companyId: p.companyId,
        companyName: p.companyName,
      }))
    );
}
