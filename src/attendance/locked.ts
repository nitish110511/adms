import { AttendanceLock, PersonLevel } from "@prisma/client";
import { prisma } from "../db/client";
import type { DirectoryFilter } from "../people/directory";
import { AttendanceDay, DAY, isoDate } from "./calculate";

// Reading locked months. Their days come from here, as they were when the month
// was locked, and are never calculated again. Locking itself is in locks.ts.

// Months are written "2026-12", and stored as their first day.
export const monthOf = (date: string) => date.slice(0, 7);
export const monthStart = (month: string) => new Date(`${month}-01`);
export const monthOfLock = ({ month }: Pick<AttendanceLock, "month">) => monthOf(isoDate(month.getTime()));

export function addMonths(month: string, count: number): string {
  const start = monthStart(month);
  return monthOf(isoDate(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + count, 1)));
}
export const nextMonth = (month: string) => addMonths(month, 1);
export const lastDay = (month: string) => isoDate(monthStart(nextMonth(month)).getTime() - DAY);

// "December 2026" and "2 January 2027", for messages.
export const monthText = (month: string) =>
  monthStart(month).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
export const dateText = (date: string) =>
  new Date(date).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

// The locks on the months these dates fall in, oldest first.
export function locksBetween(companyId: string, from: string, to: string): Promise<AttendanceLock[]> {
  return prisma.attendanceLock.findMany({
    where: { companyId, month: { gte: monthStart(monthOf(from)), lte: monthStart(monthOf(to)) } },
    orderBy: { month: "asc" },
  });
}

// What is wrong with changing something from this date on, or null.
export async function lockedBecause(companyId: string, date: string): Promise<string | null> {
  const month = monthOf(date);
  if ((await locksBetween(companyId, date, date)).length === 0) return null;
  return `${monthText(month)} is locked. Choose a date from ${dateText(`${nextMonth(month)}-01`)} on, or unlock it first.`;
}

// How a day is stored: who it belongs to is on the row around it. Months locked
// before 2.32.0 have no `between`: there was no shift yet that leaves those out.
export type LockedDay = Omit<AttendanceDay, "pin" | "name" | "between"> & { between?: number[] };

export interface LockedRow extends AttendanceDay {
  groupId: string | null;
  group: string | null;
  level: PersonLevel;
}

// The stored days between two dates, for the people the filter matches by what
// they were at the time.
export async function loadLocked(
  { companyId, pins, groupIds }: DirectoryFilter,
  locks: AttendanceLock[],
  from: string,
  to: string
): Promise<LockedRow[]> {
  if (locks.length === 0) return [];
  const people = await prisma.lockedAttendance.findMany({
    where: { companyId, month: { in: locks.map((l) => l.month) }, pin: pins && { in: pins } },
  });
  return people
    .filter((p) => !groupIds || groupIds.includes(p.groupId))
    .flatMap(({ pin, name, groupId, groupName: group, level, days }) =>
      (days as unknown as LockedDay[])
        .filter((d) => d.date >= from && d.date <= to)
        .map((d) => ({ ...d, between: d.between ?? [], pin, name, groupId, group, level }))
    );
}
