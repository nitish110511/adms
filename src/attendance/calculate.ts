// Turns punches into attendance days. Pure on purpose - no database, and the
// caller passes "now" - so every rule can be tested on its own.
//
// All times are the device's wall-clock digits held in UTC fields, the same
// encoding as PunchRecord.punchTime (see parseDeviceDatetime), so plain UTC
// arithmetic gives local dates and times.

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

// A person's day starts this long before their shift does. Early arrivals
// still count for the right day, and late overtime stays with the day before.
const EARLY_ARRIVAL = 3 * HOUR;
// On the day someone changes shift, the old shift's last punch may come this
// long after that shift ended and still belong to it.
const LATE_LEAVING = 2 * HOUR;

export interface Shift {
  id: string | null;
  name: string;
  // Minutes after midnight. An end at or before the start is the next morning.
  startMinute: number;
  endMinute: number;
  // Never counted as work. Both null when the shift has no unpaid break.
  breakStartMinute: number | null;
  breakEndMinute: number | null;
  fullDayHours: number;
  halfDayHours: number;
  // Late, early and overtime up to this many minutes are ignored.
  graceMinutes: number;
  // 0 = Sunday ... 6 = Saturday.
  weeklyOff: number[];
}

export interface CompanyRules {
  defaultShift: Shift;
  // A punch within this many minutes of the one before it is ignored.
  repeatMinutes: number;
  // YYYY-MM-DD -> holiday name.
  holidays: Map<string, string>;
}

export interface Person {
  pin: string;
  name: string | null;
  // Ascending, and covering at least a day before and two days after the
  // range being calculated.
  punches: number[];
  // The first punch ever stored for them: no absences are counted before it.
  firstPunch: number;
  // The wall clock right now, where their device is.
  now: number;
  // Oldest first.
  shiftChanges: ShiftChange[];
}

// A null shift means "not tracked from this date on".
export interface ShiftChange {
  from: string;
  shift: Shift | null;
}

export type AttendanceStatus =
  | "AT_WORK"
  | "OUT_NOW"
  | "NOT_IN"
  | "PRESENT"
  | "HALF_DAY"
  | "SHORT_DAY"
  | "ABSENT"
  | "MISSING_PUNCH"
  | "WEEKLY_OFF"
  | "HOLIDAY";

export interface AttendanceDay {
  date: string;
  pin: string;
  name: string | null;
  shift: string;
  punches: number[];
  firstIn: number | null;
  // Null while a punch is missing, since the last punch may not be an "out".
  lastOut: number | null;
  hours: number | null;
  lateMinutes: number | null;
  earlyMinutes: number | null;
  overtimeMinutes: number | null;
  status: AttendanceStatus;
  // Set on a weekly off or holiday even when the person worked.
  dayOff: "WEEKLY_OFF" | "HOLIDAY" | null;
  holidayName: string | null;
}

export const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

// Minutes after the shift's own midnight at which it ends (past 1440 for a
// shift that ends the next morning).
export function endOffset(shift: Pick<Shift, "startMinute" | "endMinute">): number {
  return shift.endMinute <= shift.startMinute ? shift.endMinute + 1440 : shift.endMinute;
}

// The break on the same scale as endOffset, or null.
export function breakOffsets(
  shift: Pick<Shift, "startMinute" | "breakStartMinute" | "breakEndMinute">
): { start: number; end: number } | null {
  if (shift.breakStartMinute === null || shift.breakEndMinute === null) return null;
  const start = shift.breakStartMinute < shift.startMinute ? shift.breakStartMinute + 1440 : shift.breakStartMinute;
  const end = shift.breakEndMinute < shift.startMinute ? shift.breakEndMinute + 1440 : shift.breakEndMinute;
  return { start, end };
}

// The shift's length without its break.
export function plannedMinutes(shift: Shift): number {
  const pause = breakOffsets(shift);
  return endOffset(shift) - shift.startMinute - (pause ? pause.end - pause.start : 0);
}

const roundHours = (ms: number) => Math.round((ms / HOUR) * 100) / 100;

// The shift someone works on a date.
export function shiftOn(date: string, changes: ShiftChange[], defaultShift: Shift): Shift | null {
  let shift: Shift | null = defaultShift;
  for (const change of changes) {
    if (change.from > date) break;
    shift = change.shift;
  }
  return shift;
}

// One row per day the person was expected or came in, from `from` to `to`
// (both YYYY-MM-DD, inclusive). Skips days before their first punch, days
// that haven't started yet, and days they aren't tracked.
export function attendanceDays(person: Person, rules: CompanyRules, from: string, to: string): AttendanceDay[] {
  const assignedOn = (day: number) => shiftOn(isoDate(day), person.shiftChanges, rules.defaultShift);

  // Where one day ends and the next begins, so every punch has exactly one day.
  function dayStart(day: number): number {
    const shift = assignedOn(day) ?? rules.defaultShift;
    const before = assignedOn(day - DAY) ?? rules.defaultShift;
    const start = day + shift.startMinute * MINUTE - EARLY_ARRIVAL;
    if (before === shift) return start;
    return Math.max(start, day - DAY + endOffset(before) * MINUTE + LATE_LEAVING);
  }

  const punches = person.punches.filter((t, i) => i === 0 || t - person.punches[i - 1] > rules.repeatMinutes * MINUTE);

  const days: AttendanceDay[] = [];
  let next = 0;
  for (let day = Date.parse(from); day <= Date.parse(to); day += DAY) {
    const start = dayStart(day);
    const end = dayStart(day + DAY);
    while (next < punches.length && punches[next] < start) next++;
    const own: number[] = [];
    while (next < punches.length && punches[next] < end) own.push(punches[next++]);

    const shift = assignedOn(day);
    if (!shift || start > person.now || end <= person.firstPunch) continue;
    days.push(toDay(person, rules, shift, day, own, person.now < end));
  }
  return days;
}

function toDay(
  person: Person,
  rules: CompanyRules,
  shift: Shift,
  day: number,
  punches: number[],
  inProgress: boolean
): AttendanceDay {
  const date = isoDate(day);
  const startsAt = day + shift.startMinute * MINUTE;
  const endsAt = day + endOffset(shift) * MINUTE;
  const grace = shift.graceMinutes * MINUTE;
  const holidayName = rules.holidays.get(date) ?? null;
  const dayOff =
    holidayName !== null ? "HOLIDAY" : shift.weeklyOff.includes(new Date(day).getUTCDay()) ? "WEEKLY_OFF" : null;

  // The 1st punch is in, the 2nd out, the 3rd in, and so on. With an odd
  // number one is missing, and pairing the rest would only guess.
  const paired = punches.length > 0 && punches.length % 2 === 0;
  let worked = 0;
  if (paired) {
    const pause = breakOffsets(shift);
    for (let i = 0; i < punches.length; i += 2) {
      worked += punches[i + 1] - punches[i];
      if (pause) {
        const overlap =
          Math.min(punches[i + 1], day + pause.end * MINUTE) - Math.max(punches[i], day + pause.start * MINUTE);
        worked -= Math.max(0, overlap);
      }
    }
  }
  const hours = worked / HOUR;

  let status: AttendanceStatus;
  if (punches.length === 0) status = dayOff ?? (inProgress ? "NOT_IN" : "ABSENT");
  else if (!paired) status = inProgress ? "AT_WORK" : "MISSING_PUNCH";
  else if (inProgress && person.now < endsAt && hours < shift.fullDayHours) status = "OUT_NOW";
  else if (hours >= shift.fullDayHours) status = "PRESENT";
  else if (hours >= shift.halfDayHours) status = "HALF_DAY";
  else status = "SHORT_DAY";

  const over = (ms: number) => (ms > grace ? Math.round(ms / MINUTE) : null);
  const last = punches[punches.length - 1];
  const finished = paired && status !== "OUT_NOW";

  return {
    date,
    pin: person.pin,
    name: person.name,
    shift: shift.name,
    punches,
    firstIn: punches[0] ?? null,
    lastOut: paired ? last : null,
    hours: paired ? roundHours(worked) : null,
    // Late, early and overtime are measured against the shift, which doesn't
    // apply on a day off.
    lateMinutes: !dayOff && punches.length > 0 && status !== "MISSING_PUNCH" ? over(punches[0] - startsAt) : null,
    earlyMinutes: !dayOff && finished ? over(endsAt - last) : null,
    overtimeMinutes: !dayOff && finished ? over(worked - plannedMinutes(shift) * MINUTE) : null,
    status,
    dayOff,
    holidayName,
  };
}

export interface AttendanceTotals {
  pin: string;
  name: string | null;
  // The shift on the last day of the range.
  shift: string;
  present: number;
  halfDay: number;
  shortDay: number;
  absent: number;
  missingPunch: number;
  daysOff: number;
  workedOnDayOff: number;
  lateDays: number;
  earlyDays: number;
  overtimeHours: number;
  hours: number;
}

// Adds up one person's days. Days still in progress are left out of every
// count. Hours are the sum of the rounded daily hours, so they match what a
// spreadsheet gives for the downloaded days.
export function totalsFor(days: AttendanceDay[]): AttendanceTotals {
  const count = (test: (d: AttendanceDay) => boolean) => days.filter(test).length;
  const sum = (value: (d: AttendanceDay) => number) =>
    Math.round(days.reduce((total, d) => total + value(d), 0) * 100) / 100;
  const last = days[days.length - 1];
  return {
    pin: last.pin,
    name: last.name,
    shift: last.shift,
    present: count((d) => d.status === "PRESENT"),
    halfDay: count((d) => d.status === "HALF_DAY"),
    shortDay: count((d) => d.status === "SHORT_DAY"),
    absent: count((d) => d.status === "ABSENT"),
    missingPunch: count((d) => d.status === "MISSING_PUNCH"),
    daysOff: count((d) => d.status === "WEEKLY_OFF" || d.status === "HOLIDAY"),
    workedOnDayOff: count((d) => d.dayOff !== null && d.punches.length > 0),
    lateDays: count((d) => d.lateMinutes !== null),
    earlyDays: count((d) => d.earlyMinutes !== null),
    overtimeHours: sum((d) => Math.round(((d.overtimeMinutes ?? 0) / 60) * 100) / 100),
    hours: sum((d) => (d.status === "OUT_NOW" ? 0 : (d.hours ?? 0))),
  };
}
