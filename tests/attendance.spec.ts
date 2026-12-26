import { describe, expect, it } from "vitest";
import {
  attendanceDays,
  CompanyRules,
  Correction,
  Person,
  plannedMinutes,
  SetResult,
  Shift,
  totalsFor,
} from "../src/attendance/calculate";

const at = (text: string) => Date.parse(`${text.replace(" ", "T")}:00Z`);
const m = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));

const day: Shift = {
  id: "day",
  name: "Day",
  startMinute: m("07:00"),
  endMinute: m("17:30"),
  breakStartMinute: m("13:00"),
  breakEndMinute: m("15:00"),
  fullDayHours: 8,
  halfDayHours: 4,
  graceMinutes: 10,
  weeklyOff: [0],
  firstLastOnly: false,
};
const night: Shift = {
  ...day,
  id: "night",
  name: "Night",
  startMinute: m("19:00"),
  endMinute: m("07:00"),
  breakStartMinute: null,
  breakEndMinute: null,
  fullDayHours: 11,
  halfDayHours: 6,
};
const rules: CompanyRules = { defaultShift: day, repeatMinutes: 5, holidays: new Map([["2026-12-25", "Christmas"]]) };

// 2026-12-14 is a Monday, 2026-12-20 a Sunday.
function days(punches: string[], options: Partial<Person> & { from?: string; to?: string; rules?: CompanyRules } = {}) {
  const times = punches.map(at).sort((a, b) => a - b);
  const { from = "2026-12-14", to = from, rules: r = rules, ...person } = options;
  return attendanceDays(
    {
      pin: "1",
      name: "Ravi",
      punches: times,
      firstPunch: at("2026-12-01 07:00"),
      firstCorrected: null,
      now: at("2026-12-31 12:00"),
      shiftChanges: [],
      corrections: [],
      ...person,
    },
    r,
    from,
    to
  );
}
const one = (...args: Parameters<typeof days>) => {
  const rows = days(...args);
  expect(rows).toHaveLength(1);
  return rows[0];
};

describe("a normal working day", () => {
  it("counts in and out, leaving out a break people punch for", () => {
    const d = one(["2026-12-14 06:58", "2026-12-14 13:02", "2026-12-14 14:57", "2026-12-14 17:33"]);
    expect(d).toMatchObject({ status: "PRESENT", firstIn: at("2026-12-14 06:58"), lastOut: at("2026-12-14 17:33") });
    // 06:58-13:00 and 15:00-17:33.
    expect(d.hours).toBe(8.58);
    expect([d.lateMinutes, d.earlyMinutes, d.overtimeMinutes]).toEqual([null, null, null]);
  });

  it("takes the break off when nobody punches for it", () => {
    expect(one(["2026-12-14 07:00", "2026-12-14 17:30"])).toMatchObject({ hours: 8.5, status: "PRESENT" });
  });

  it("ignores a repeated punch, however often it repeats", () => {
    const d = one(["2026-12-14 07:00", "2026-12-14 07:04", "2026-12-14 07:08", "2026-12-14 17:30"]);
    expect(d.punches).toHaveLength(2);
    expect(d.status).toBe("PRESENT");
  });

  it("grades by hours: half day, then short day", () => {
    expect(one(["2026-12-14 07:00", "2026-12-14 13:00"])).toMatchObject({ hours: 6, status: "HALF_DAY" });
    expect(one(["2026-12-14 07:00", "2026-12-14 08:10"])).toMatchObject({ hours: 1.17, status: "SHORT_DAY" });
  });

  it("flags a missing punch instead of guessing the hours", () => {
    expect(one(["2026-12-14 07:00", "2026-12-14 13:00", "2026-12-14 15:00"])).toMatchObject({
      status: "MISSING_PUNCH",
      hours: null,
      lastOut: null,
      lateMinutes: null,
    });
  });

  it("measures late, early and overtime only past the grace minutes", () => {
    expect(one(["2026-12-14 07:10", "2026-12-14 17:20"])).toMatchObject({ lateMinutes: null, earlyMinutes: null });
    expect(one(["2026-12-14 07:11", "2026-12-14 17:19"])).toMatchObject({ lateMinutes: 11, earlyMinutes: 11 });
    expect(one(["2026-12-14 07:00", "2026-12-14 17:40"]).overtimeMinutes).toBeNull();
    expect(one(["2026-12-14 07:00", "2026-12-14 19:30"]).overtimeMinutes).toBe(120);
  });

  it("keeps overtime past midnight on the day it started", () => {
    const rows = days(["2026-12-14 07:00", "2026-12-15 01:30", "2026-12-15 07:05", "2026-12-15 17:30"], {
      to: "2026-12-15",
    });
    expect(rows.map((d) => [d.date, d.hours, d.status])).toEqual([
      ["2026-12-14", 16.5, "PRESENT"],
      ["2026-12-15", 8.42, "PRESENT"],
    ]);
  });
});

describe("days without punches", () => {
  it("tells absent, weekly off and holiday apart", () => {
    const rows = days([], { from: "2026-12-19", to: "2026-12-25" });
    expect(rows.map((d) => d.status)).toEqual([
      "ABSENT",
      "WEEKLY_OFF",
      "ABSENT",
      "ABSENT",
      "ABSENT",
      "ABSENT",
      "HOLIDAY",
    ]);
    expect(rows[6].holidayName).toBe("Christmas");
  });

  it("counts work on a day off, and still says it was one", () => {
    expect(one(["2026-12-20 09:00", "2026-12-20 18:00"], { from: "2026-12-20" })).toMatchObject({
      status: "HALF_DAY",
      dayOff: "WEEKLY_OFF",
      hours: 7,
      lateMinutes: null,
      overtimeMinutes: null,
    });
  });

  it("starts at the person's first punch, not before", () => {
    const rows = days(["2026-12-16 07:00", "2026-12-16 17:30"], {
      to: "2026-12-17",
      firstPunch: at("2026-12-16 07:00"),
    });
    expect(rows.map((d) => [d.date, d.status])).toEqual([
      ["2026-12-16", "PRESENT"],
      ["2026-12-17", "ABSENT"],
    ]);
  });
});

describe("today", () => {
  const today = (now: string, punches: string[]) => days(punches, { now: at(now) });
  it("shows who is in, out, or not in yet", () => {
    expect(today("2026-12-14 09:00", [])[0].status).toBe("NOT_IN");
    expect(today("2026-12-14 09:00", ["2026-12-14 07:30"])[0]).toMatchObject({ status: "AT_WORK", lateMinutes: 30 });
    expect(today("2026-12-14 14:00", ["2026-12-14 07:00", "2026-12-14 13:00"])[0]).toMatchObject({
      status: "OUT_NOW",
      earlyMinutes: null,
    });
    expect(today("2026-12-14 17:45", ["2026-12-14 07:00", "2026-12-14 17:31"])[0].status).toBe("PRESENT");
    // Left at one and the shift is over: that's a half day now.
    expect(today("2026-12-14 18:00", ["2026-12-14 07:00", "2026-12-14 13:00"])[0].status).toBe("HALF_DAY");
  });

  it("decides at the end of the person's own day, and has no row for a day not started", () => {
    expect(today("2026-12-15 03:59", [])[0].status).toBe("NOT_IN");
    expect(today("2026-12-15 04:00", [])[0].status).toBe("ABSENT");
    expect(today("2026-12-14 03:59", [])).toHaveLength(0);
  });
});

describe("night shift", () => {
  const nights = { rules: { ...rules, defaultShift: night } };

  it("keeps 7 pm and the next 7 am on one day", () => {
    const rows = days(["2026-12-14 18:55", "2026-12-15 07:04", "2026-12-15 19:20", "2026-12-16 07:00"], {
      ...nights,
      to: "2026-12-15",
    });
    expect(rows.map((d) => [d.date, d.hours, d.status, d.lateMinutes])).toEqual([
      ["2026-12-14", 12.15, "PRESENT", null],
      ["2026-12-15", 11.67, "PRESENT", 20],
    ]);
  });

  it("takes off a break after midnight", () => {
    const withBreak = { ...night, breakStartMinute: m("01:00"), breakEndMinute: m("01:30") };
    expect(plannedMinutes(withBreak)).toBe(11.5 * 60);
    const d = one(["2026-12-14 19:00", "2026-12-15 07:00"], { rules: { ...rules, defaultShift: withBreak } });
    expect(d).toMatchObject({ hours: 11.5, status: "PRESENT", overtimeMinutes: null });
  });

  it("is still at work after midnight", () => {
    expect(days(["2026-12-14 19:00"], { ...nights, now: at("2026-12-15 02:00") })[0].status).toBe("AT_WORK");
  });
});

describe("changing shift", () => {
  it("uses each shift from its own date, so past days don't move", () => {
    const punches = [
      ["2026-12-14 07:00", "2026-12-14 17:30"],
      ["2026-12-15 07:00", "2026-12-15 17:30"],
      ["2026-12-16 19:00", "2026-12-17 07:00"],
      ["2026-12-17 19:00", "2026-12-18 07:00"],
      ["2026-12-21 07:00", "2026-12-21 17:30"],
    ].flat();
    const rows = days(punches, {
      to: "2026-12-21",
      shiftChanges: [
        { from: "2026-12-16", shift: night },
        { from: "2026-12-19", shift: day },
      ],
    });
    expect(rows.map((d) => [d.date.slice(8), d.shift, d.hours, d.status])).toEqual([
      ["14", "Day", 8.5, "PRESENT"],
      ["15", "Day", 8.5, "PRESENT"],
      ["16", "Night", 12, "PRESENT"],
      ["17", "Night", 12, "PRESENT"],
      ["18", "Night", null, "ABSENT"],
      ["19", "Day", null, "ABSENT"],
      ["20", "Day", null, "WEEKLY_OFF"],
      ["21", "Day", 8.5, "PRESENT"],
    ]);
  });

  it("leaves the last morning punch with the night it belongs to", () => {
    // Night on the 14th, back on days from the 15th: 07:05 is the night's "out".
    const rows = days(["2026-12-14 19:00", "2026-12-15 07:05", "2026-12-16 07:00", "2026-12-16 17:30"], {
      to: "2026-12-16",
      shiftChanges: [
        { from: "2026-12-14", shift: night },
        { from: "2026-12-15", shift: day },
      ],
    });
    expect(rows.map((d) => [d.date, d.status])).toEqual([
      ["2026-12-14", "PRESENT"],
      ["2026-12-15", "ABSENT"],
      ["2026-12-16", "PRESENT"],
    ]);
  });

  it("drops someone from the day they are no longer tracked", () => {
    const rows = days(["2026-12-14 07:00", "2026-12-14 17:30"], {
      to: "2026-12-18",
      shiftChanges: [{ from: "2026-12-16", shift: null }],
    });
    expect(rows.map((d) => d.date)).toEqual(["2026-12-14", "2026-12-15"]);
  });
});

describe("corrections", () => {
  const made = { id: "c", reason: "Forgot", by: "hr@example.test", approvedBy: null };
  const punch = (kind: "ADD_PUNCH" | "IGNORE_PUNCH", time: string, date = time.slice(0, 10)): Correction => ({
    ...made,
    kind,
    date,
    time: at(time),
  });
  const set = (date: string, result: SetResult, hours: number | null = null, overtimeMinutes: number | null = null) =>
    ({ ...made, kind: "SET_RESULT", date, result, hours, overtimeMinutes }) satisfies Correction;

  it("fills in a missed punch, and keeps who did it with the day", () => {
    const added = punch("ADD_PUNCH", "2026-12-14 17:30");
    const d = one(["2026-12-14 07:00"], { corrections: [added] });
    expect(d).toMatchObject({ status: "PRESENT", hours: 8.5, lastOut: at("2026-12-14 17:30"), corrections: [added] });
    expect(one(["2026-12-14 07:00"]).corrections).toEqual([]);
  });

  it("leaves out a punch made by mistake", () => {
    const d = one(["2026-12-14 07:00", "2026-12-14 12:10", "2026-12-14 17:30"], {
      corrections: [punch("IGNORE_PUNCH", "2026-12-14 12:10")],
    });
    expect(d).toMatchObject({ status: "PRESENT", hours: 8.5 });
    expect(d.punches).toEqual([at("2026-12-14 07:00"), at("2026-12-14 17:30")]);
  });

  it("lets the real punch repeat an added one, when it arrives after all", () => {
    const corrections = [punch("ADD_PUNCH", "2026-12-14 17:30")];
    expect(one(["2026-12-14 07:00", "2026-12-14 17:33"], { corrections }).hours).toBe(8.5);
    // Further off it is a third punch, and says so.
    expect(one(["2026-12-14 07:00", "2026-12-14 18:10"], { corrections }).status).toBe("MISSING_PUNCH");
  });

  it("puts a punch after midnight on the night it belongs to", () => {
    const rows = days(["2026-12-14 19:00", "2026-12-15 19:00", "2026-12-16 07:00"], {
      rules: { ...rules, defaultShift: night },
      to: "2026-12-15",
      corrections: [punch("ADD_PUNCH", "2026-12-15 07:00", "2026-12-14")],
    });
    expect(rows.map((d) => [d.date, d.status, d.corrections.length])).toEqual([
      ["2026-12-14", "PRESENT", 1],
      ["2026-12-15", "PRESENT", 0],
    ]);
  });

  it("sets a whole day's result, whatever the punches say", () => {
    // Out for the company all day.
    expect(one([], { corrections: [set("2026-12-14", "PRESENT", 8.5)] })).toMatchObject({
      status: "PRESENT",
      hours: 8.5,
      overtimeMinutes: null,
    });
    // Late with a good reason, and only one hour of overtime agreed.
    const d = one(["2026-12-14 08:00", "2026-12-14 20:30"], { corrections: [set("2026-12-14", "PRESENT", 9.5, 60)] });
    expect(d).toMatchObject({ status: "PRESENT", hours: 9.5, overtimeMinutes: 60, lateMinutes: null });
    expect(d.punches).toHaveLength(2);
    expect(one(["2026-12-14 07:00"], { corrections: [set("2026-12-14", "ABSENT")] })).toMatchObject({
      status: "ABSENT",
      hours: null,
    });
  });

  it("uses the newest result when a day was set twice", () => {
    const corrections = [set("2026-12-14", "HALF_DAY", 4), set("2026-12-14", "PRESENT", 8.5)];
    expect(one([], { corrections }).status).toBe("HALF_DAY");
  });

  it("starts someone who never punched at their first corrected day", () => {
    const rows = days([], {
      to: "2026-12-17",
      firstPunch: null,
      firstCorrected: "2026-12-15",
      corrections: [set("2026-12-15", "PRESENT", 8.5)],
    });
    expect(rows.map((d) => [d.date, d.status])).toEqual([
      ["2026-12-15", "PRESENT"],
      ["2026-12-16", "ABSENT"],
      ["2026-12-17", "ABSENT"],
    ]);
    expect(days([], { firstPunch: null })).toEqual([]);
  });

  it("counts a day set by hand in the totals", () => {
    // Monday off in exchange for Sunday, when they were out without punching.
    const rows = days(["2026-12-15 07:00", "2026-12-15 17:30"], {
      to: "2026-12-20",
      corrections: [set("2026-12-14", "WEEKLY_OFF"), set("2026-12-20", "PRESENT", 8.5, 30)],
    });
    expect(totalsFor(rows)).toMatchObject({
      present: 2,
      absent: 4,
      daysOff: 1,
      workedOnDayOff: 1,
      hours: 17,
      overtimeHours: 0.5,
      correctedDays: 2,
    });
  });
});

describe("a shift where only the first and last punch count", () => {
  const ends: CompanyRules = { ...rules, defaultShift: { ...day, firstLastOnly: true } };
  const on = (clock: string, date = "2026-12-14") => `${date} ${clock}`;
  const every = (minutes: number, from: string, to: string) => {
    const clocks: string[] = [];
    for (let t = at(on(from)); t <= at(on(to)); t += minutes * 60_000)
      clocks.push(new Date(t).toISOString().slice(11, 16));
    return clocks;
  };
  const passing = (clocks: string[], options: Parameters<typeof days>[1] = {}) =>
    one(
      ["07:00", ...clocks, "17:30"].map((c) => on(c)),
      { rules: ends, ...options }
    );

  it("takes no notice of someone walking past the device", () => {
    for (const clocks of [[], ["11:00"], ["10:00", "12:00"], ["08:00", "16:00"], every(20, "07:20", "17:20")]) {
      expect(passing(clocks)).toMatchObject({
        status: "PRESENT",
        hours: 8.5,
        firstIn: at(on("07:00")),
        lastOut: at(on("17:30")),
        punches: [at(on("07:00")), at(on("17:30"))],
        between: clocks.map((c) => at(on(c))),
        lateMinutes: null,
        earlyMinutes: null,
        overtimeMinutes: null,
      });
    }
    // On any other shift, the same day goes wrong.
    expect(passing(["11:00"], { rules }).status).toBe("MISSING_PUNCH");
    expect(passing(["08:00", "16:00"], { rules })).toMatchObject({ status: "SHORT_DAY", hours: 2.5, between: [] });
  });

  it("ends with the very last punch, however soon it follows another", () => {
    expect(passing(["17:27"]).lastOut).toBe(at(on("17:30")));
    // Someone who works in view of the device, and a limit longer than their way round.
    expect(passing(every(3, "07:03", "17:27"))).toMatchObject({ status: "PRESENT", hours: 8.5 });
    expect(passing(every(20, "07:20", "17:20"), { rules: { ...ends, repeatMinutes: 30 } }).hours).toBe(8.5);
  });

  it("still misses a punch when there is only one, or one and its repeat", () => {
    for (const clocks of [["07:00"], ["07:00", "07:04"]]) {
      const d = one(
        clocks.map((c) => on(c)),
        { rules: ends }
      );
      expect(d).toMatchObject({ status: "MISSING_PUNCH", hours: null, lastOut: null, between: [] });
      expect(d.punches).toEqual([at(on("07:00"))]);
    }
    expect(one([on("07:00"), on("07:06")], { rules: ends })).toMatchObject({ status: "SHORT_DAY", hours: 0.1 });
  });

  it("shows someone at work until the shift is over, since the last punch may be one in between", () => {
    const today = (now: string, clocks: string[]) =>
      one(
        clocks.map((c) => on(c)),
        { rules: ends, now: at(on(now)) }
      );
    expect(today("12:00", ["07:30", "11:00"])).toMatchObject({
      status: "AT_WORK",
      lateMinutes: 30,
      earlyMinutes: null,
      overtimeMinutes: null,
      hours: null,
      lastOut: null,
    });
    expect(today("17:29", ["05:00", "17:20"])).toMatchObject({ status: "AT_WORK", hours: null });
    expect(today("17:30", ["07:00", "11:00"])).toMatchObject({ status: "HALF_DAY", hours: 4, earlyMinutes: 390 });
    expect(today("17:45", ["07:00", "11:00", "17:40"])).toMatchObject({ status: "PRESENT", hours: 8.67 });
    expect(totalsFor([today("12:00", ["07:30", "11:00"])])).toMatchObject({ present: 0, halfDay: 0, hours: 0 });
  });

  it("is up to each shift, from the day someone changes to it", () => {
    const passes = (date: string) => ["07:00", "10:00", "12:00", "17:30"].map((c) => on(c, date));
    const rows = days([...passes("2026-12-14"), ...passes("2026-12-15"), ...passes("2026-12-16")], {
      to: "2026-12-16",
      shiftChanges: [
        { from: "2026-12-15", shift: ends.defaultShift },
        { from: "2026-12-16", shift: day },
      ],
    });
    expect(rows.map((d) => [d.hours, d.punches.length, d.between.length])).toEqual([
      [6.5, 4, 0],
      [8.5, 2, 2],
      [6.5, 4, 0],
    ]);
  });

  it("goes by the person's own day, on a night shift too", () => {
    const nights = { ...rules, defaultShift: { ...night, firstLastOnly: true } };
    const rows = days(
      ["2026-12-14 19:00", "2026-12-14 23:10", "2026-12-15 02:00", "2026-12-15 07:00", "2026-12-15 19:05"],
      { rules: nights, to: "2026-12-15", now: at("2026-12-16 01:00") }
    );
    expect(rows.map((d) => [d.status, d.hours, d.between.length])).toEqual([
      ["PRESENT", 12, 2],
      ["AT_WORK", null, 0],
    ]);
  });

  it("doesn't start a day with the repeat of a punch from the night before", () => {
    const late = ["2026-12-14 07:00", "2026-12-15 03:58", "2026-12-15 04:01"];
    const rows = days([...late, "2026-12-15 07:00", "2026-12-15 17:30"], { rules: ends, to: "2026-12-15" });
    expect(rows.map((d) => [d.firstIn, d.lastOut])).toEqual([
      [at("2026-12-14 07:00"), at("2026-12-15 03:58")],
      [at("2026-12-15 07:00"), at("2026-12-15 17:30")],
    ]);
    expect(days(late, { rules: ends, from: "2026-12-15", to: "2026-12-15" })[0].status).toBe("ABSENT");
  });

  it("counts a punch once that two devices saw at the same moment", () => {
    const twice = ["07:00", "11:00", "17:30"].flatMap((c) => [on(c), on(c)]);
    expect(one(twice, { rules: { ...ends, repeatMinutes: 0 } })).toMatchObject({
      hours: 8.5,
      between: [at(on("11:00"))],
    });
    expect(one([on("07:00"), on("07:00")], { rules: { ...ends, repeatMinutes: 0 } }).status).toBe("MISSING_PUNCH");
  });

  it("takes the next one when the first or last is ignored, or a later one is added", () => {
    const change = (kind: "ADD_PUNCH" | "IGNORE_PUNCH", clock: string): Correction => ({
      id: clock,
      reason: "Walked past later",
      by: "hr@example.test",
      approvedBy: null,
      kind,
      date: "2026-12-14",
      time: at(on(clock)),
    });
    const evening = ["07:00", "12:00", "17:30", "20:00"].map((c) => on(c));
    expect(one(evening, { rules: ends })).toMatchObject({ hours: 11, overtimeMinutes: 150 });
    expect(one(evening, { rules: ends, corrections: [change("IGNORE_PUNCH", "20:00")] })).toMatchObject({
      hours: 8.5,
      overtimeMinutes: null,
      between: [at(on("12:00"))],
    });
    // The device was off when they left.
    const early = [on("07:00"), on("15:00")];
    expect(one(early, { rules: ends })).toMatchObject({ status: "HALF_DAY", hours: 6, earlyMinutes: 150 });
    expect(one(early, { rules: ends, corrections: [change("ADD_PUNCH", "17:30")] })).toMatchObject({
      status: "PRESENT",
      hours: 8.5,
      between: [at(on("15:00"))],
    });
  });
});

describe("totals", () => {
  it("adds up finished days and leaves today out", () => {
    const rows = days(
      [
        ["2026-12-14 07:30", "2026-12-14 19:30"], // late, and 1.5 h over
        ["2026-12-15 07:00", "2026-12-15 13:00"], // half day
        ["2026-12-16 07:00"], // missing punch
        ["2026-12-20 07:00", "2026-12-20 17:30"], // worked on a Sunday
        ["2026-12-21 07:00", "2026-12-21 13:00"], // today, out for lunch
      ].flat(),
      { to: "2026-12-21", now: at("2026-12-21 13:30") }
    );
    expect(totalsFor(rows)).toEqual({
      pin: "1",
      name: "Ravi",
      shift: "Day",
      present: 2,
      halfDay: 1,
      shortDay: 0,
      absent: 3,
      missingPunch: 1,
      daysOff: 0,
      workedOnDayOff: 1,
      lateDays: 1,
      earlyDays: 1,
      overtimeHours: 1.5,
      hours: 24.5,
      correctedDays: 0,
    });
  });
});
