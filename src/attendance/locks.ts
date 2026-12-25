import { AttendanceLock, AttendanceLockEvent, Prisma } from "@prisma/client";
import { prisma } from "../db/client";
import { zonedWallClockNow } from "../adms/timezone";
import { AttendanceStatus, countedPunches, DAY, dayOfPunch, isoDate } from "./calculate";
import { AttendanceRow, loadAttendance, loadPeople } from "./data";
import {
  addMonths,
  dateText,
  lastDay,
  loadLocked,
  LockedDay,
  monthOf,
  monthOfLock,
  monthStart,
  monthText,
  nextMonth,
} from "./locked";
import { oneAtATime } from "./oneAtATime";

// Locking a month copies its attendance, and unlocking throws the copy away.
// Reading locked months is in locked.ts.

const MONTHS_LISTED = 24;
const PEOPLE_PER_INSERT = 200;

// By the 2nd of the next month, even the longest night shift of the last day is
// over, and its punches have had time to arrive.
export const lockableFrom = (month: string) => isoDate(monthStart(nextMonth(month)).getTime() + DAY);

// Today by the clock of the company's devices. With several time zones, the last
// one to get there counts.
async function companyToday(companyId: string): Promise<string> {
  const devices = await prisma.device.findMany({
    where: { companyId },
    distinct: "timezone",
    select: { timezone: true },
  });
  const clocks = devices.map((d) => zonedWallClockNow(d.timezone).getTime());
  return isoDate(clocks.length > 0 ? Math.min(...clocks) : Date.now());
}

// The date up to which data retention has deleted punches, or null.
export async function punchesDeletedTo(companyId: string): Promise<string | null> {
  const company = await prisma.company.findUniqueOrThrow({
    where: { id: companyId },
    select: { punchesDeletedTo: true },
  });
  return company.punchesDeletedTo && isoDate(company.punchesDeletedTo.getTime());
}

// The same within one month: null if that month still has all its punches.
function within(month: string, deletedTo: string | null): string | null {
  if (!deletedTo || monthOf(deletedTo) < month) return null;
  return monthOf(deletedTo) === month ? deletedTo : lastDay(month);
}

// The punches that can count for a month. Its last night ends in the next one.
const punchesAround = (companyId: string, month: string) => ({
  device: { companyId },
  punchTime: {
    gte: new Date(monthStart(month).getTime() - DAY),
    lt: new Date(monthStart(nextMonth(month)).getTime() + 2 * DAY),
  },
});

const waitingIn = (companyId: string, month: string) =>
  prisma.attendanceCorrection.count({
    where: { companyId, status: "PENDING", date: { gte: monthStart(month), lt: monthStart(nextMonth(month)) } },
  });

// How many days of a locked month have punches that were deleted since, by
// retention or with their device. Calculating them again would lose them.
async function countLost(companyId: string, month: string, rows: AttendanceRow[]): Promise<number> {
  const left = await prisma.punchRecord.findMany({
    where: punchesAround(companyId, month),
    select: { devicePin: true, punchTime: true },
  });
  const known = new Set(left.map((p) => `${p.devicePin} ${p.punchTime.getTime()}`));
  return rows.filter(({ pin, punches, corrections }) => {
    const byHand = corrections.flatMap((c) => (c.kind === "ADD_PUNCH" ? [c.time] : []));
    return punches.some((time) => !known.has(`${pin} ${time}`) && !byHand.includes(time));
  }).length;
}

// What a month holds, and what stands in the way of locking or unlocking it.
export interface MonthCheck {
  people: number;
  days: number;
  counts: Partial<Record<AttendanceStatus, number>>;
  // Punches up to this date were deleted, so days until then may be wrong.
  deletedTo: string | null;
  // Why it can't be locked.
  problem: string | null;
  // For a locked month: the days that unlocking would lose.
  daysLost: number;
}

async function check(companyId: string, month: string): Promise<{ check: MonthCheck; rows: AttendanceRow[] }> {
  const [today, rows, waiting, locks] = await Promise.all([
    companyToday(companyId),
    loadAttendance({ companyId, from: `${month}-01`, to: lastDay(month) }),
    waitingIn(companyId, month),
    prisma.attendanceLock.count({ where: { companyId, month: monthStart(month) } }),
  ]);
  // Only now: retention notes this before it deletes, so what was missing from
  // the rows is certainly noted.
  const deletedTo = await punchesDeletedTo(companyId);
  const counts: MonthCheck["counts"] = {};
  for (const { status } of rows) counts[status] = (counts[status] ?? 0) + 1;

  let problem: string | null = null;
  if (locks > 0) problem = `${monthText(month)} is already locked`;
  else if (rows.length === 0) problem = `There is no attendance in ${monthText(month)}`;
  else if (today < lockableFrom(month)) {
    problem = `${monthText(month)} can be locked from ${dateText(lockableFrom(month))}`;
  } else if (waiting > 0) {
    problem = `${waiting === 1 ? "A request" : `${waiting} requests`} for ${monthText(month)} must be decided first`;
  }
  return {
    rows,
    check: {
      people: new Set(rows.map((r) => r.pin)).size,
      days: rows.length,
      counts,
      deletedTo: within(month, deletedTo),
      problem,
      daysLost: locks > 0 ? await countLost(companyId, month, rows) : 0,
    },
  };
}

function toLockedDay(row: AttendanceRow): LockedDay {
  const { pin: _pin, name: _name, groupId: _groupId, group: _group, level: _level, waiting: _waiting, ...day } = row;
  return day;
}

export const checkMonth = async (companyId: string, month: string) => (await check(companyId, month)).check;

// Locks a month. Returns why not, or null when it's done.
export async function lockMonth(input: {
  companyId: string;
  month: string;
  by: string;
  // Lock it even though some of its punches were deleted before.
  acceptGaps: boolean;
}): Promise<string | null> {
  const { companyId, month, by, acceptGaps } = input;
  return oneAtATime(companyId, async (tx) => {
    const { check: found, rows } = await check(companyId, month);
    if (found.problem) return found.problem;
    if (found.deletedTo && !acceptGaps) return `Punches up to ${dateText(found.deletedTo)} were already deleted`;

    const id = { companyId, month: monthStart(month) };
    const byPin = new Map<string, AttendanceRow[]>();
    for (const row of rows) byPin.set(row.pin, [...(byPin.get(row.pin) ?? []), row]);
    const people = Array.from(byPin.values(), (own): Prisma.LockedAttendanceCreateManyInput => {
      const { pin, name, groupId, group: groupName, level } = own[0];
      const days = own.map(toLockedDay) as unknown as Prisma.InputJsonArray;
      return { ...id, pin, name, groupId, groupName, level, days };
    });
    await tx.attendanceLock.create({ data: { ...id, lockedBy: by } });
    for (let i = 0; i < people.length; i += PEOPLE_PER_INSERT) {
      await tx.lockedAttendance.createMany({ data: people.slice(i, i + PEOPLE_PER_INSERT) });
    }
    await tx.attendanceLockEvent.create({ data: { ...id, locked: true, by } });
    return null;
  });
}

// Unlocks a month, so its attendance is calculated again. Returns why not, or
// null when it's done.
export async function unlockMonth(input: {
  companyId: string;
  month: string;
  by: string;
  reason: string;
  // Unlock it even though that loses days, because their punches are gone.
  acceptLoss: boolean;
}): Promise<string | null> {
  const { companyId, month, by, reason, acceptLoss } = input;
  return oneAtATime(companyId, async (tx) => {
    const id = { companyId, month: monthStart(month) };
    if (!(await tx.attendanceLock.findUnique({ where: { companyId_month: id } }))) {
      return `${monthText(month)} isn't locked`;
    }
    const { daysLost } = await checkMonth(companyId, month);
    if (daysLost > 0 && !acceptLoss) {
      return `Punches of ${daysLost === 1 ? "one day" : `${daysLost} days`} were deleted, so that attendance would be lost`;
    }
    await tx.attendanceLock.delete({ where: { companyId_month: id } });
    await tx.attendanceLockEvent.create({ data: { ...id, locked: false, by, reason } });
    return null;
  });
}

// Punches for a locked month that arrived after it was locked, and so aren't in
// its figures. A device that was offline sends them when it is back.
export async function latePunches(companyId: string, lock: AttendanceLock): Promise<number> {
  const month = monthOfLock(lock);
  const arrived = await prisma.punchRecord.findMany({
    where: { ...punchesAround(companyId, month), receivedAt: { gt: lock.lockedAt } },
    select: { devicePin: true, punchTime: true },
  });
  if (arrived.length === 0) return 0;

  // Not those that change nothing: a device that is added again sends all its
  // punches once more, and a repeated punch doesn't count.
  const filter = { companyId, pins: Array.from(new Set(arrived.map((p) => p.devicePin))) };
  const [from, to] = [`${month}-01`, lastDay(month)];
  const [{ rules, people }, locked] = await Promise.all([
    loadPeople({ ...filter, from, to }),
    loadLocked(filter, [lock], from, to),
  ]);
  const key = (pin: string, time: number) => `${pin} ${time}`;
  const included = new Set(locked.flatMap(({ pin, punches }) => punches.map((time) => key(pin, time))));
  const late = new Set(arrived.map((p) => key(p.devicePin, p.punchTime.getTime())));
  return people.reduce((sum, { input }) => {
    const own = countedPunches(input, rules.repeatMinutes).filter((time) => {
      const id = key(input.pin, time);
      return late.has(id) && !included.has(id) && monthOf(dayOfPunch(time, input.shiftChanges, rules)) === month;
    });
    return sum + own.length;
  }, 0);
}

export interface ListedMonth {
  month: string;
  lock: (AttendanceLock & { latePunches: number }) | null;
  lockableFrom: string;
  // Whether that day has come.
  over: boolean;
  events: AttendanceLockEvent[];
}

// The months a company has attendance for, newest first.
export async function listMonths(companyId: string): Promise<ListedMonth[]> {
  const [today, punches, corrections, locks, events] = await Promise.all([
    companyToday(companyId),
    prisma.punchRecord.aggregate({ where: { device: { companyId } }, _min: { punchTime: true } }),
    prisma.attendanceCorrection.aggregate({ where: { companyId, status: "APPROVED" }, _min: { date: true } }),
    prisma.attendanceLock.findMany({ where: { companyId }, orderBy: { month: "asc" } }),
    prisma.attendanceLockEvent.findMany({ where: { companyId }, orderBy: [{ at: "asc" }, { id: "asc" }] }),
  ]);
  const starts = [punches._min.punchTime, corrections._min.date, locks[0]?.month].flatMap((d) =>
    d ? [monthOf(isoDate(d.getTime()))] : []
  );
  const months: string[] = [];
  const oldest = starts.sort()[0] ?? "9999";
  for (let m = monthOf(today); m >= oldest && months.length < MONTHS_LISTED; m = addMonths(m, -1)) months.push(m);
  return Promise.all(
    months.map(async (month) => {
      const lock = locks.find((l) => monthOfLock(l) === month);
      return {
        month,
        lock: lock ? { ...lock, latePunches: await latePunches(companyId, lock) } : null,
        lockableFrom: lockableFrom(month),
        over: today >= lockableFrom(month),
        events: events.filter((e) => monthOfLock(e) === month),
      };
    })
  );
}
