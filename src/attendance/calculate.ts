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
  // Only the first and the last punch of a day count. For a device that people
  // walk past during work, which punches them each time.
  firstLastOnly: boolean;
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
  // As the devices sent them. Ascending, and covering at least a day before
  // and two days after the range being calculated.
  punches: number[];
  // Changes made by hand to the same days, newest first. Approved ones only.
  corrections: Correction[];
  // The first punch ever stored for them, and the first day ever corrected.
  // No absences are counted before either.
  firstPunch: number | null;
  firstCorrected: string | null;
  // The wall clock right now, where their device is.
  now: number;
  // Oldest first.
  shiftChanges: ShiftChange[];
}

// What a day can be set to by hand.
export const SET_RESULTS = ["PRESENT", "HALF_DAY", "ABSENT", "WEEKLY_OFF"] as const;
export type SetResult = (typeof SET_RESULTS)[number];

// A change made by hand. What a device sent is never altered: a correction is
// applied on top of it, and taking it back restores the day.
export type Correction = {
  id: string;
  // The day it was made for.
  date: string;
  reason: string;
  by: string;
  // Set when it began as a manager's request.
  approvedBy: string | null;
} & (
  | { kind: "ADD_PUNCH" | "IGNORE_PUNCH"; time: number }
  // The result and figures of the whole day, whatever the punches say.
  | { kind: "SET_RESULT"; result: SetResult; hours: number | null; overtimeMinutes: number | null }
);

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
  // Those that count.
  punches: number[];
  // On a shift where only the first and last punch count, those between them.
  between: number[];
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
  // Those that made a difference to this day.
  corrections: Correction[];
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
export function plannedMinutes(
  shift: Pick<Shift, "startMinute" | "endMinute" | "breakStartMinute" | "breakEndMinute">
): number {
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

// Where a person's day starts. The one before it ends there, so every punch has
// exactly one day.
function dayStart(day: number, changes: ShiftChange[], { defaultShift }: CompanyRules): number {
  const shift = shiftOn(isoDate(day), changes, defaultShift) ?? defaultShift;
  const before = shiftOn(isoDate(day - DAY), changes, defaultShift) ?? defaultShift;
  const start = day + shift.startMinute * MINUTE - EARLY_ARRIVAL;
  if (before === shift) return start;
  return Math.max(start, day - DAY + endOffset(before) * MINUTE + LATE_LEAVING);
}

// The times that count as one day of a person: from start, up to but not
// including end.
export function dayWindow(date: string, changes: ShiftChange[], rules: CompanyRules): { start: number; end: number } {
  const day = Date.parse(date);
  return { start: dayStart(day, changes, rules), end: dayStart(day + DAY, changes, rules) };
}

// One day of a person: the shift they were on, the times that belong to it, and
// their punches.
export interface PunchDay {
  date: string;
  // Null while they aren't tracked.
  shift: Shift | null;
  start: number;
  end: number;
  // Without the repeats.
  counted: number[];
  // On a shift where only the first and last punch count, those between them.
  between: number[];
}

// The days from `from` to `to` (both YYYY-MM-DD, inclusive), with the punches
// that count: what the devices sent, with the corrections applied.
export function punchDays(
  { punches, corrections, shiftChanges }: Pick<Person, "punches" | "corrections" | "shiftChanges">,
  rules: CompanyRules,
  from: string,
  to: string
): PunchDay[] {
  const timesOf = (kind: Correction["kind"]) =>
    corrections.flatMap((c) => (c.kind === kind && c.kind !== "SET_RESULT" ? [c.time] : []));
  const ignored = new Set(timesOf("IGNORE_PUNCH"));
  const all = punches
    .filter((t) => !ignored.has(t))
    .concat(timesOf("ADD_PUNCH"))
    .sort((a, b) => a - b);
  const repeat = rules.repeatMinutes * MINUTE;

  const days: PunchDay[] = [];
  let next = 0;
  for (let day = Date.parse(from); day <= Date.parse(to); day += DAY) {
    const date = isoDate(day);
    const { start, end } = dayWindow(date, shiftChanges, rules);
    while (next < all.length && all[next] < start) next++;
    // All of the day's punches, and the same without the repeats.
    const own: number[] = [];
    const apart: number[] = [];
    for (; next < all.length && all[next] < end; next++) {
      own.push(all[next]);
      if (next === 0 || all[next] - all[next - 1] > repeat) apart.push(all[next]);
    }
    const shift = shiftOn(date, shiftChanges, rules.defaultShift);
    days.push({
      date,
      shift,
      start,
      end,
      ...(shift?.firstLastOnly ? firstAndLast(own, apart, repeat) : { counted: apart, between: [] }),
    });
  }
  return days;
}

// The very last punch counts, even soon after another one: someone who works in
// view of the device is punched every few minutes until they leave.
function firstAndLast(own: number[], apart: number[], repeat: number): Pick<PunchDay, "counted" | "between"> {
  const first = apart[0];
  const last = own[own.length - 1];
  if (first === undefined || last - first <= repeat) return { counted: apart.slice(0, 1), between: [] };
  return { counted: [first, last], between: Array.from(new Set(own.filter((t) => t > first && t < last))) };
}

// One row per day the person was expected or came in, from `from` to `to`
// (both YYYY-MM-DD, inclusive). Skips days before their first punch, days
// that haven't started yet, and days they aren't tracked.
export function attendanceDays(person: Person, rules: CompanyRules, from: string, to: string): AttendanceDay[] {
  const { corrections, firstPunch, firstCorrected, now } = person;
  return punchDays(person, rules, from, to).flatMap((day) => {
    const { date, shift, start, end } = day;
    const known = (firstPunch !== null && end > firstPunch) || (firstCorrected !== null && date >= firstCorrected);
    if (!shift || start > now || !known) return [];
    // After a change of shift, a punch can count for another day than the one it
    // was entered on.
    const made = corrections.filter((c) =>
      c.kind === "SET_RESULT" ? c.date === date : c.time >= start && c.time < end
    );
    return [withResult(toDay(person, rules, shift, day), made)];
  });
}

// A result set by hand replaces what the punches come to. The punches stay
// visible beside it.
function withResult(day: AttendanceDay, corrections: Correction[]): AttendanceDay {
  const set = corrections.find((c) => c.kind === "SET_RESULT");
  if (set?.kind !== "SET_RESULT") return { ...day, corrections };
  return {
    ...day,
    corrections,
    status: set.result,
    hours: set.hours,
    overtimeMinutes: set.overtimeMinutes,
    lateMinutes: null,
    earlyMinutes: null,
    dayOff: set.result === "WEEKLY_OFF" ? "WEEKLY_OFF" : day.dayOff,
  };
}

function toDay(
  person: Person,
  rules: CompanyRules,
  shift: Shift,
  { date, end, counted: punches, between }: PunchDay
): AttendanceDay {
  const day = Date.parse(date);
  const inProgress = person.now < end;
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
  const duringShift = inProgress && person.now < endsAt;

  let status: AttendanceStatus;
  if (punches.length === 0) status = dayOff ?? (inProgress ? "NOT_IN" : "ABSENT");
  else if (!paired) status = inProgress ? "AT_WORK" : "MISSING_PUNCH";
  // Their last punch so far can turn out to be one in between.
  else if (duringShift && shift.firstLastOnly) status = "AT_WORK";
  else if (duringShift && hours < shift.fullDayHours) status = "OUT_NOW";
  else if (hours >= shift.fullDayHours) status = "PRESENT";
  else if (hours >= shift.halfDayHours) status = "HALF_DAY";
  else status = "SHORT_DAY";

  const over = (ms: number) => (ms > grace ? Math.round(ms / MINUTE) : null);
  const last = punches[punches.length - 1];
  const isOut = paired && status !== "AT_WORK";
  const finished = isOut && status !== "OUT_NOW";

  return {
    date,
    pin: person.pin,
    name: person.name,
    shift: shift.name,
    punches,
    between,
    firstIn: punches[0] ?? null,
    lastOut: isOut ? last : null,
    hours: isOut ? roundHours(worked) : null,
    // Late, early and overtime are measured against the shift, which doesn't
    // apply on a day off.
    lateMinutes: !dayOff && punches.length > 0 && status !== "MISSING_PUNCH" ? over(punches[0] - startsAt) : null,
    earlyMinutes: !dayOff && finished ? over(endsAt - last) : null,
    overtimeMinutes: !dayOff && finished ? over(worked - plannedMinutes(shift) * MINUTE) : null,
    status,
    dayOff,
    holidayName,
    corrections: [],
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
  correctedDays: number;
}

// Whether someone worked on a day that wasn't a working day for them.
export const workedOnDayOff = ({ dayOff, status }: Pick<AttendanceDay, "dayOff" | "status">) =>
  dayOff !== null && status !== "WEEKLY_OFF" && status !== "HOLIDAY" && status !== "ABSENT";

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
    workedOnDayOff: count(workedOnDayOff),
    lateDays: count((d) => d.lateMinutes !== null),
    earlyDays: count((d) => d.earlyMinutes !== null),
    overtimeHours: sum((d) => Math.round(((d.overtimeMinutes ?? 0) / 60) * 100) / 100),
    hours: sum((d) => (d.status === "OUT_NOW" ? 0 : (d.hours ?? 0))),
    correctedDays: count((d) => d.corrections.length > 0),
  };
}
