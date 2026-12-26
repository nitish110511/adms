import type { AppliedCorrection, AttendanceStatus, CorrectionRecord, SetResult } from "../api";
import { formatClock, formatDateOnly } from "./dateFormat";

// In the order they're shown and offered as a filter.
export const ATTENDANCE_STATUSES: { id: AttendanceStatus; label: string; badge: string; hint: string }[] = [
  { id: "AT_WORK", label: "At work", badge: "badge-info", hint: "Punched in and not out yet" },
  { id: "OUT_NOW", label: "Out now", badge: "badge-info", hint: "Punched out, and the shift isn't over" },
  { id: "NOT_IN", label: "Not in yet", badge: "badge-not_applicable", hint: "No punch so far today" },
  { id: "PRESENT", label: "Present", badge: "badge-delivered", hint: "Worked the hours of a full day" },
  { id: "HALF_DAY", label: "Half day", badge: "badge-pending", hint: "Worked the hours of a half day" },
  { id: "SHORT_DAY", label: "Short day", badge: "badge-pending", hint: "Came in, but for less than a half day" },
  {
    id: "MISSING_PUNCH",
    label: "Missing punch",
    badge: "badge-pending",
    hint: "One punch was missed, so the hours aren't known",
  },
  { id: "ABSENT", label: "Absent", badge: "badge-failed", hint: "No punches on a working day" },
  { id: "WEEKLY_OFF", label: "Weekly off", badge: "badge-not_applicable", hint: "No punches on the weekly day off" },
  { id: "HOLIDAY", label: "Holiday", badge: "badge-not_applicable", hint: "No punches on a holiday" },
];

export const statusInfo = (id: AttendanceStatus) => ATTENDANCE_STATUSES.find((s) => s.id === id)!;

// What a day can be set to by hand.
export const SET_RESULTS: SetResult[] = ["PRESENT", "HALF_DAY", "ABSENT", "WEEKLY_OFF"];

export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const weekdayOf = (date: string) => WEEKDAYS[new Date(date).getUTCDay()];

// "December 2026", from "2026-12".
export const formatMonth = (month: string) =>
  new Date(`${month}-01`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

// The months a range of dates touches, as "2026-12".
export function monthsBetween(from: string, to: string): string[] {
  const months: string[] = [];
  const day = new Date(`${from.slice(0, 7)}-01`);
  while (day.toISOString().slice(0, 10) <= to) {
    months.push(day.toISOString().slice(0, 7));
    day.setUTCMonth(day.getUTCMonth() + 1);
  }
  return months;
}

export const formatDay = (date: string) => `${weekdayOf(date)} ${formatDateOnly(date, { utc: true })}`;

// Whether a time falls on the calendar day after the one it counts for, as the
// end of a night shift does.
export const isNextDay = (time: number, date: string) => new Date(time).toISOString().slice(0, 10) > date;

// What a correction does, whether it is asked for, made or undone.
export function describeCorrection(c: AppliedCorrection | CorrectionRecord): string {
  if (c.kind === "SET_RESULT") {
    const parts = [`Set to ${statusInfo(c.result!).label.toLowerCase()}`];
    if (c.hours !== null) parts.push(`${c.hours.toFixed(2)} hours`);
    if (c.overtimeMinutes) parts.push(`of which ${formatMinutes(c.overtimeMinutes)} overtime`);
    return parts.join(", ");
  }
  const time = `${formatClock(c.time!, { utc: true })}${isNextDay(c.time!, c.date) ? " the next day" : ""}`;
  return c.kind === "ADD_PUNCH" ? `Add a punch at ${time}` : `Ignore the punch at ${time}`;
}

export function formatMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

// The viewer's own calendar date, as YYYY-MM-DD.
export function localDate(date: Date): string {
  return new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())).toISOString().slice(0, 10);
}

export interface Period {
  id: string;
  label: string;
  from: string;
  to: string;
}

export function periods(now: Date = new Date()): Period[] {
  const [y, m, d] = [now.getFullYear(), now.getMonth(), now.getDate()];
  const on = (year: number, month: number, day: number) => localDate(new Date(year, month, day));
  const today = on(y, m, d);
  return [
    { id: "today", label: "Today", from: today, to: today },
    { id: "yesterday", label: "Yesterday", from: on(y, m, d - 1), to: on(y, m, d - 1) },
    { id: "last7", label: "Last 7 days", from: on(y, m, d - 6), to: today },
    { id: "month", label: "This month", from: on(y, m, 1), to: on(y, m + 1, 0) },
    { id: "lastMonth", label: "Last month", from: on(y, m - 1, 1), to: on(y, m, 0) },
  ];
}
