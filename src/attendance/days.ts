import { prisma } from "../db/client";
import { AttendanceDay, attendanceDays, countedPunches, DAY, dayWindow, MINUTE, Shift, shiftOn } from "./calculate";
import { loadPeople } from "./data";

// One day of one person, with everything that led to its result. For looking
// into a day and for correcting it.
export interface DayDetail {
  pin: string;
  name: string | null;
  date: string;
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
  // Null for a punch added by hand.
  device: string | null;
  // Repeated: too soon after the punch before it to count.
  state: "COUNTED" | "REPEATED" | "IGNORED";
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
  const [{ rules, people }, sent] = await Promise.all([
    loadPeople({ companyId, pins, groupIds, from, to }),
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

  for (const { known, input: person } of people) {
    const counted = new Set(countedPunches(person, rules.repeatMinutes));
    const ignored = new Set(person.corrections.flatMap((c) => (c.kind === "IGNORE_PUNCH" ? [c.time] : [])));
    const added = person.corrections.flatMap((c) => (c.kind === "ADD_PUNCH" ? [c.time] : []));
    // Two devices, or one that sent it twice, can report the same second.
    const punches = new Map<number, DayPunch>();
    for (const { devicePin, punchTime, device } of sent) {
      const time = punchTime.getTime();
      if (devicePin !== known.pin || punches.has(time)) continue;
      const state = ignored.has(time) ? "IGNORED" : counted.has(time) ? "COUNTED" : "REPEATED";
      punches.set(time, { time, device: device.label ?? device.serialNumber, state });
    }
    for (const time of added) {
      if (!punches.has(time)) {
        punches.set(time, { time, device: null, state: counted.has(time) ? "COUNTED" : "REPEATED" });
      }
    }

    for (const { pin, date } of days) {
      if (pin !== known.pin) continue;
      const { start, end } = dayWindow(date, person.shiftChanges, rules);
      const row = attendanceDays(person, rules, date, date)[0] ?? null;
      details.set(dayKey({ pin, date }), {
        pin,
        name: person.name,
        date,
        shift: shiftOn(date, person.shiftChanges, rules.defaultShift),
        start,
        end,
        now: person.now,
        repeatMinutes: rules.repeatMinutes,
        punches: Array.from(punches.values())
          .filter((p) => p.time >= start && p.time < end)
          .sort((a, b) => a.time - b.time),
        resultSet: row?.corrections.some((c) => c.kind === "SET_RESULT") ?? false,
        row,
      });
    }
  }
  return details;
}

// The moment a time like "06:00" falls on within a day, or null if it isn't
// part of it. On a night shift that is the next morning.
export function timeInDay({ date, start, end }: Pick<DayDetail, "date" | "start" | "end">, clock: string) {
  const time = Date.parse(date) + (Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3))) * MINUTE;
  const inDay = time < start ? time + DAY : time;
  return inDay < end ? inDay : null;
}

export const clockText = (time: number) => new Date(time).toISOString().slice(11, 16);
