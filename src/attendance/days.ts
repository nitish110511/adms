import { prisma } from "../db/client";
import { AttendanceDay, attendanceDays, Correction, DAY, MINUTE, PunchDay, punchDays, Shift } from "./calculate";
import { loadPeople } from "./data";
import { loadLocked, locksBetween, monthOf, monthOfLock } from "./locked";

// One day of one person, with everything that led to its result. For looking
// into a day and for correcting it.
export interface DayDetail {
  pin: string;
  name: string | null;
  date: string;
  // In a locked month, so it can't change any more.
  locked: boolean;
  // Null while they aren't tracked.
  shift: Shift | null;
  // A punch from start up to end belongs to this day.
  start: number;
  end: number;
  // The wall clock right now, where their device is.
  now: number;
  repeatMinutes: number;
  punches: DayPunch[];
  // Whether an admin set the result, so the punches no longer decide it.
  resultSet: boolean;
  // The day as the attendance list shows it. Null when it isn't in there, for
  // instance because it is before their first punch.
  row: AttendanceDay | null;
}

export interface DayPunch {
  time: number;
  byHand: boolean;
  // Null for one added by hand, or when the punch record was deleted since.
  device: string | null;
  // Repeated: too soon after the punch before it to count. Between: not the first
  // or the last, on a shift where only those count.
  state: "COUNTED" | "REPEATED" | "BETWEEN" | "IGNORED";
}

export interface DayRef {
  pin: string;
  date: string;
}

export const dayKey = ({ pin, date }: DayRef) => `${pin} ${date}`;

// The days asked for, by dayKey. Leaves out people the company doesn't have,
// and those outside the given groups.
export async function loadDays(
  companyId: string,
  days: DayRef[],
  groupIds?: string[]
): Promise<Map<string, DayDetail>> {
  const details = new Map<string, DayDetail>();
  if (days.length === 0) return details;

  const dates = days.map((d) => d.date).sort();
  const pins = Array.from(new Set(days.map((d) => d.pin)));
  const from = dates[0];
  const to = dates[dates.length - 1];
  const filter = { companyId, pins, groupIds };
  const locks = await locksBetween(companyId, from, to);
  const lockedMonths = new Set(locks.map(monthOfLock));
  const [{ rules, people }, lockedRows, sent] = await Promise.all([
    loadPeople({ ...filter, from, to }),
    loadLocked(filter, locks, from, to),
    prisma.punchRecord.findMany({
      where: {
        device: { companyId },
        devicePin: { in: pins },
        punchTime: { gte: new Date(Date.parse(from) - DAY), lt: new Date(Date.parse(to) + 2 * DAY) },
      },
      orderBy: { punchTime: "asc" },
      select: { devicePin: true, punchTime: true, device: { select: { label: true, serialNumber: true } } },
    }),
  ]);
  const personOf = new Map(people.map((p) => [p.known.pin, p.input]));
  const lockedRowOf = new Map(lockedRows.map((r) => [dayKey(r), r]));

  for (const pin of pins) {
    const person = personOf.get(pin);
    // Two devices, or one that sent it twice, can report the same second.
    const deviceAt = new Map<number, string>();
    for (const { devicePin, punchTime, device } of sent) {
      if (devicePin === pin) deviceAt.set(punchTime.getTime(), device.label ?? device.serialNumber);
    }

    for (const { date } of days.filter((d) => d.pin === pin)) {
      const lockedRow = lockedRowOf.get(dayKey({ pin, date }));
      const locked = lockedMonths.has(monthOf(date));
      if (!person && !lockedRow) continue;
      const input = person ?? { punches: [], corrections: [], shiftChanges: [] };
      const [day] = punchDays(input, rules, date, date);
      const row = locked ? (lockedRow ?? null) : (attendanceDays(person!, rules, date, date)[0] ?? null);
      const then = lockedRow ? punchesThen(lockedRow, deviceAt) : [];
      details.set(dayKey({ pin, date }), {
        pin,
        name: lockedRow ? lockedRow.name : person!.name,
        date,
        locked,
        shift: person ? day.shift : null,
        start: day.start,
        end: day.end,
        now: person?.now ?? Date.now(),
        repeatMinutes: rules.repeatMinutes,
        punches: locked ? then : punchesNow(day, input.corrections, deviceAt),
        resultSet: row?.corrections.some((c) => c.kind === "SET_RESULT") ?? false,
        row,
      });
    }
  }
  return details;
}

const byTime = (a: DayPunch, b: DayPunch) => a.time - b.time;

// All punches of a day, with what became of each.
function punchesNow(day: PunchDay, corrections: Correction[], deviceAt: Map<number, string>): DayPunch[] {
  const timesOf = (kind: "ADD_PUNCH" | "IGNORE_PUNCH") => corrections.flatMap((c) => (c.kind === kind ? [c.time] : []));
  const ignored = new Set(timesOf("IGNORE_PUNCH"));
  const [counted, between] = [new Set(day.counted), new Set(day.between)];
  const stateOf = (time: number) => (counted.has(time) ? "COUNTED" : between.has(time) ? "BETWEEN" : "REPEATED");
  const punches = Array.from(deviceAt, ([time, device]): DayPunch => ({
    time,
    byHand: false,
    device,
    state: ignored.has(time) ? "IGNORED" : stateOf(time),
  }));
  for (const time of timesOf("ADD_PUNCH")) {
    if (!deviceAt.has(time)) punches.push({ time, byHand: true, device: null, state: stateOf(time) });
  }
  return punches.filter((p) => p.time >= day.start && p.time < day.end).sort(byTime);
}

// The punches of a locked day, as they counted then.
function punchesThen(row: AttendanceDay, deviceAt: Map<number, string>): DayPunch[] {
  const made = new Map(row.corrections.flatMap((c) => (c.kind === "SET_RESULT" ? [] : [[c.time, c.kind] as const])));
  const ignored = Array.from(made).flatMap(([time, kind]) => (kind === "IGNORE_PUNCH" ? [time] : []));
  const between = new Set(row.between);
  return [...row.punches, ...row.between, ...ignored]
    .map((time): DayPunch => {
      const byHand = made.get(time) === "ADD_PUNCH";
      const state = made.get(time) === "IGNORE_PUNCH" ? "IGNORED" : between.has(time) ? "BETWEEN" : "COUNTED";
      return { time, byHand, device: byHand ? null : (deviceAt.get(time) ?? null), state };
    })
    .sort(byTime);
}

// The moment a time like "06:00" falls on within a day, or null if it isn't
// part of it. On a night shift that is the next morning.
export function timeInDay({ date, start, end }: Pick<DayDetail, "date" | "start" | "end">, clock: string) {
  const time = Date.parse(date) + (Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))) * MINUTE;
  const inDay = time < start ? time + DAY : time;
  return inDay < end ? inDay : null;
}

export const clockText = (time: number) => new Date(time).toISOString().slice(11, 16);
