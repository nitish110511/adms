import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { prisma } from "../src/db/client";
import { runRetentionSweep } from "../src/retentionSweep";
import {
  app,
  cleanupAll,
  createAdmin,
  createCompany,
  createDevice,
  TestAdmin,
  TestCompany,
} from "./helpers/securityTestApp";

// Locking a month keeps its attendance exactly as it is. November 2026 is the
// month locked here; October stays open beside it.

let company: TestCompany;
let other: TestCompany;
let admin: TestAdmin;
let otherAdmin: TestAdmin;
let superAdmin: TestAdmin;
let manager: TestAdmin;
let device: { id: string };
let furnace: { id: string };
let office: { id: string };

const BASE = "/api/admin/attendance";
const call = (who: TestAdmin, method: "get" | "post" | "patch" | "delete", path: string, body?: object) =>
  request(app)[method](`/api/admin${path}`).set("Cookie", who.cookie).send(body);
const NOVEMBER = "from=2026-11-01&to=2026-11-30";
const list = async (who: TestAdmin, query = NOVEMBER) => {
  const res = await call(who, "get", `/attendance?${query}&pageSize=100&sortBy=pin`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const lock = (who: TestAdmin, body: object = {}, month = "2026-11") =>
  call(who, "post", `/attendance/months/${month}/lock`, { acceptGaps: false, ...body });
const unlock = (who: TestAdmin, body: object = {}, month = "2026-11") =>
  call(who, "post", `/attendance/months/${month}/unlock`, { reason: "Wrong shift", acceptLoss: false, ...body });
const correct = (who: TestAdmin, date: string, pin = "1") =>
  call(who, "post", "/attendance/corrections", {
    days: [{ pin, date }],
    reason: "Forgot",
    change: { kind: "SET_RESULT", result: "PRESENT", hours: 9, overtimeHours: null },
  });

async function punch(
  pin: string,
  date: string,
  receivedAt = new Date(`${date}T18:00:00Z`),
  times = ["08:00", "17:00"]
) {
  await prisma.punchRecord.createMany({
    data: times.map((time) => ({
      deviceId: device.id,
      devicePin: pin,
      punchTime: new Date(`${date}T${time}:00Z`),
      receivedAt,
      status: 255,
      verifyMode: 15,
      rawLine: "x",
    })),
  });
}

const SHIFT = {
  name: "Day",
  start: "08:00",
  end: "17:00",
  breakStart: null,
  breakEnd: null,
  fullDayHours: 8,
  halfDayHours: 4,
  graceMinutes: 10,
  weeklyOff: [0],
  isDefault: true,
};
const saveRules = (body: object = {}) =>
  call(admin, "patch", "/attendance/settings", { repeatMinutes: 5, holidays: [], shifts: [SHIFT], ...body });

beforeAll(async () => {
  company = await createCompany();
  other = await createCompany();
  admin = await createAdmin("COMPANY_ADMIN", company.id);
  otherAdmin = await createAdmin("COMPANY_ADMIN", other.id);
  superAdmin = await createAdmin("SUPER_ADMIN", null);
  manager = await createAdmin("MANAGER", company.id);
  [furnace, office] = await Promise.all(
    ["Furnace", "Office"].map((name) => prisma.personGroup.create({ data: { companyId: company.id, name } }))
  );
  await prisma.adminUserGroup.create({ data: { adminUserId: manager.id, groupId: furnace.id } });
});

beforeEach(async () => {
  const where = { companyId: company.id };
  await prisma.device.deleteMany({ where });
  await prisma.attendanceLock.deleteMany({ where });
  await prisma.attendanceLockEvent.deleteMany({ where });
  await prisma.attendanceCorrection.deleteMany({ where });
  await prisma.shiftAssignment.deleteMany({ where });
  await prisma.shift.deleteMany({ where });
  await prisma.person.deleteMany({ where });
  await prisma.company.update({ where: { id: company.id }, data: { punchesDeletedTo: null } });
  device = await createDevice(company.id, { timezone: "Asia/Kolkata" });
  await prisma.person.createMany({
    data: [
      { ...where, pin: "1", name: "Ravi", groupId: furnace.id },
      { ...where, pin: "2", name: "Sita", groupId: office.id },
    ],
  });
  expect((await saveRules()).status).toBe(200);
  // Two whole days in October, and three in November for 1, one for 2.
  for (const date of ["2026-10-29", "2026-10-30", "2026-11-02", "2026-11-03", "2026-11-04"]) await punch("1", date);
  await punch("2", "2026-11-02");
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await cleanupAll();
});

describe("a locked month", () => {
  it("keeps its figures, whatever changes afterwards", async () => {
    await correct(admin, "2026-11-05");
    const before = await list(admin);
    const totals = await list(admin, `${NOVEMBER}&view=totals`);
    const csv = (await call(admin, "get", `/attendance/export?${NOVEMBER}`)).text;
    expect(before.counts).toMatchObject({ PRESENT: 5 });
    expect((await lock(admin)).status).toBe(200);
    const locked = await list(admin);
    expect(locked.days).toEqual(before.days);
    expect(locked.locks).toMatchObject([{ month: "2026-11", by: admin.email, latePunches: 0 }]);

    // Other hours, a holiday, a punch that arrives late, others deleted by
    // hand, a new name and group, a removed group, a device taken away.
    await saveRules({
      shifts: [{ ...SHIFT, end: "20:00", fullDayHours: 11 }],
      holidays: [{ date: "2026-11-03", name: "Fair" }],
    });
    expect((await list(admin, "from=2026-10-29&to=2026-10-30")).counts).toMatchObject({ PRESENT: 0, HALF_DAY: 2 });
    await punch("1", "2026-11-06", new Date());
    await call(superAdmin, "patch", `/people/1`, {
      companyId: company.id,
      name: "Ravi K",
      groupId: office.id,
      level: "MANAGER",
      deviceIds: [],
    });
    await prisma.device.delete({ where: { id: device.id } });
    device = await createDevice(company.id, { timezone: "Asia/Kolkata" });

    expect((await list(admin)).days).toEqual(before.days);
    expect((await list(admin, `${NOVEMBER}&view=totals`)).totals).toEqual(totals.totals);
    expect((await call(admin, "get", `/attendance/export?${NOVEMBER}`)).text).toBe(csv);
    expect((await list(admin, "from=2026-10-29&to=2026-10-30")).total).toBe(0);
  });

  it("is joined with the open months around it in one list", async () => {
    await punch("1", "2026-12-01");
    const range = "from=2026-10-29&to=2026-12-01&pin=1";
    const before = await list(admin, range);
    const totals = await list(admin, `${range}&view=totals`);
    await lock(admin);
    expect((await list(admin, range)).days).toEqual(before.days);
    expect((await list(admin, `${range}&view=totals`)).totals).toEqual(totals.totals);
    // The days a list starts or ends in the middle of the month, too.
    expect((await list(admin, "from=2026-11-03&to=2026-11-04&pin=1")).total).toBe(2);
    expect((await list(admin, "from=2026-11-03&to=2026-11-04&status=PRESENT")).total).toBe(2);
    expect((await list(admin, "from=2026-11-03&to=2026-11-04&search=sita")).total).toBe(2);
  });

  it("refuses corrections and shift changes, and still shows its days", async () => {
    await correct(admin, "2026-11-05");
    const { id: shiftId } = await prisma.shift.findFirstOrThrow({ where: { companyId: company.id } });
    const change = (from: string) => call(admin, "post", "/attendance/people/1/changes", { from, shiftId });
    const made = (await change("2026-11-10")).body.person.changes[0].id;
    await lock(admin);

    expect((await correct(admin, "2026-11-06")).body.error).toBe("November 2026 is locked");
    expect((await correct(admin, "2026-10-28")).status).toBe(201);
    const day = (await call(admin, "get", "/attendance/corrections/day?pin=1&date=2026-11-05")).body.day;
    expect(day).toMatchObject({ closed: "November 2026 is locked", row: { status: "PRESENT", hours: 9 } });
    expect((await call(admin, "delete", `/attendance/corrections/${day.history[0].id}`)).body.error).toBe(
      "November 2026 is locked"
    );
    const plain = (await call(admin, "get", "/attendance/corrections/day?pin=1&date=2026-11-02")).body.day;
    expect(plain.punches).toMatchObject([
      { byHand: false, state: "COUNTED" },
      { byHand: false, state: "COUNTED" },
    ]);
    expect(plain.punches[0].device).toBeTruthy();

    const words = "Choose a date from 1 December 2026 on";
    expect((await change("2026-11-20")).body.error).toContain(words);
    expect((await call(admin, "delete", `/attendance/people/1/changes/${made}`)).body.error).toContain(words);
    const bulk = await call(admin, "post", "/people/shift", { pins: ["1"], from: "2026-11-20", shiftId });
    expect(bulk.body.error).toContain(words);
    expect((await change("2026-12-01")).status).toBe(200);
  });

  it("doesn't take in a request that was approved too late", async () => {
    expect((await correct(manager, "2026-11-05")).status).toBe(201);
    const waiting = await lock(admin);
    expect(waiting.body.error).toBe("A request for November 2026 must be decided first");
    const [{ id }] = (await call(admin, "get", "/attendance/corrections")).body.requests;

    // Approved and locked at the same moment: whichever comes first, the
    // figures and the history agree.
    const [decided, locked] = await Promise.all([
      call(admin, "post", "/attendance/corrections/decide", { ids: [id], approve: true, note: null }),
      lock(admin),
    ]);
    expect(decided.body.decided).toBe(1);
    if (locked.status !== 200) expect((await lock(admin)).status).toBe(200);
    expect((await list(admin, "from=2026-11-05&to=2026-11-05&pin=1")).days[0].status).toBe("PRESENT");
  });

  it("stays when retention deletes its punches", async () => {
    const before = (await list(admin)).days;
    await lock(admin);
    const settings = await prisma.platformSettings.findUniqueOrThrow({ where: { id: "singleton" } });
    try {
      await prisma.platformSettings.update({ where: { id: "singleton" }, data: { punchRetentionDays: 1 } });
      await runRetentionSweep();
    } finally {
      const { punchRetentionDays } = settings;
      await prisma.platformSettings.update({ where: { id: "singleton" }, data: { punchRetentionDays } });
    }
    expect(await prisma.punchRecord.count({ where: { deviceId: device.id } })).toBe(0);
    const after = await list(admin);
    expect(after.days).toEqual(before);
    expect(after.punchesDeletedTo).toBe("2026-11-04");
    expect((await list(admin, "from=2026-10-29&to=2026-10-30")).total).toBe(0);

    // Unlocking would lose it, so that takes a second thought.
    const refused = await unlock(admin);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe("Punches of 4 days were deleted, so that attendance would be lost");
    expect((await list(admin)).days).toEqual(before);
    expect((await unlock(admin, { acceptLoss: true })).status).toBe(200);
    expect((await list(admin)).total).toBe(0);
  });

  it("knows what a deleted device took with it, and what it brings back", async () => {
    // One day needs no punches of it, because both were added by hand.
    const added = { kind: "ADD_PUNCH", times: ["08:00", "17:00"] };
    await call(admin, "post", "/attendance/corrections", {
      days: [{ pin: "2", date: "2026-11-05" }],
      reason: "On site",
      change: added,
    });
    await punch("1", "2026-11-05", undefined, ["08:00", "08:03", "17:00"]);
    const before = (await list(admin)).days;
    await lock(admin);
    const lost = async () => (await call(admin, "get", "/attendance/months/2026-11")).body.check.daysLost;
    expect(await lost()).toBe(0);

    await prisma.device.delete({ where: { id: device.id } });
    expect((await list(admin)).days).toEqual(before);
    const { months } = (await call(admin, "get", "/attendance/months")).body;
    expect(months.at(-1)).toMatchObject({ month: "2026-11", lock: { by: admin.email } });
    device = await createDevice(company.id, { timezone: "Asia/Kolkata" });
    expect((await list(admin)).days).toEqual(before);
    expect(await lost()).toBe(5);
    expect((await unlock(admin)).body.error).toContain("Punches of 5 days were deleted");

    // Added again, it sends everything once more. None of that is new.
    const days = ["2026-10-29", "2026-10-30", "2026-11-02", "2026-11-03", "2026-11-04"];
    for (const date of days) await punch("1", date, new Date());
    await punch("1", "2026-11-05", new Date(), ["08:00", "08:03", "17:00"]);
    await punch("2", "2026-11-02", new Date());
    expect((await list(admin)).locks[0].latePunches).toBe(0);
    expect(await lost()).toBe(0);
    expect((await unlock(admin)).status).toBe(200);
    expect((await list(admin)).days).toEqual(before);
  });

  it("keeps the punches in between that didn't count, and isn't bothered by more of them", async () => {
    const clock = (time: string) => Date.parse(`2026-11-05T${time}:00Z`);
    await saveRules({ shifts: [{ ...SHIFT, firstLastOnly: true }] });
    await punch("1", "2026-11-05", undefined, ["08:00", "11:00", "14:00", "17:00"]);
    await lock(admin);
    const day = async () => (await list(admin, "from=2026-11-05&to=2026-11-05&pin=1")).days[0];
    const then = { hours: 9, punches: [clock("08:00"), clock("17:00")], between: [clock("11:00"), clock("14:00")] };
    expect(await day()).toMatchObject(then);
    // Whatever becomes of the shift.
    await saveRules({ shifts: [{ ...SHIFT, firstLastOnly: false }] });
    expect(await day()).toMatchObject(then);
    const states = async () => {
      const res = await call(admin, "get", "/attendance/corrections/day?pin=1&date=2026-11-05");
      return res.body.day.punches.map((p: { state: string; device: string }) => [p.state, p.device !== null]);
    };
    expect(await states()).toEqual([
      ["COUNTED", true],
      ["BETWEEN", true],
      ["BETWEEN", true],
      ["COUNTED", true],
    ]);

    // Another device sends the same ones later, while every punch counts again.
    const { id: _id, ...other } = await prisma.device.findUniqueOrThrow({ where: { id: device.id } });
    const second = await prisma.device.create({ data: { ...other, serialNumber: `${other.serialNumber}-2` } });
    const sent = await prisma.punchRecord.findMany({ where: { deviceId: device.id } });
    await prisma.punchRecord.createMany({
      data: sent.map(({ devicePin, punchTime, status, verifyMode, rawLine }) => ({
        ...{ devicePin, punchTime, status, verifyMode, rawLine },
        deviceId: second.id,
        receivedAt: new Date(),
      })),
    });
    expect((await list(admin)).locks[0].latePunches).toBe(0);

    // One that would only be in between isn't news either.
    await saveRules({ shifts: [{ ...SHIFT, firstLastOnly: true }] });
    await punch("1", "2026-11-05", new Date(), ["12:00"]);
    expect((await list(admin)).locks[0].latePunches).toBe(0);
    await punch("1", "2026-11-05", new Date(), ["17:30"]);
    expect((await list(admin)).locks[0].latePunches).toBe(1);

    // A month locked by an older version knows nothing of punches in between.
    const where = { companyId_month_pin: { companyId: company.id, month: new Date("2026-11-01"), pin: "1" } };
    const stored = await prisma.lockedAttendance.findUniqueOrThrow({ where });
    const days = (stored.days as { between?: number[] }[]).map(({ between: _between, ...d }) => d);
    await prisma.lockedAttendance.update({ where, data: { days } });
    expect(await day()).toMatchObject({ ...then, between: [] });
    expect(await states()).toHaveLength(2);
  });

  it("tells about punches that arrived after it was locked", async () => {
    // On nights from the 16th: a punch on the morning of 1 December is still
    // November's, and one that evening isn't.
    const night = { ...SHIFT, name: "Night", start: "20:00", end: "05:00", isDefault: false };
    const saved = await saveRules({ shifts: [SHIFT, night] });
    const shiftId = saved.body.settings.shifts.find((s: { name: string }) => s.name === "Night").id;
    await call(admin, "post", "/attendance/people/2/changes", { from: "2026-11-16", shiftId });
    await lock(admin);
    await punch("2", "2026-12-01", new Date(), ["05:00", "20:00"]);
    await punch("1", "2026-11-05", new Date());
    const { locks } = await list(admin);
    expect(locks[0].latePunches).toBe(3);
    const [, november] = (await call(admin, "get", "/attendance/months")).body.months.filter(
      (m: { month: string }) => m.month <= "2026-12"
    );
    expect(november).toMatchObject({ month: "2026-11", lock: { by: admin.email, latePunches: 3 } });
    // Locking it again takes them in.
    await unlock(admin);
    await lock(admin);
    expect((await list(admin)).locks[0].latePunches).toBe(0);
    expect((await list(admin, "from=2026-11-05&to=2026-11-05&pin=1")).days[0].status).toBe("PRESENT");
  });

  it("shows a manager the people who were in their groups then", async () => {
    await lock(admin);
    await prisma.person.updateMany({ where: { companyId: company.id, pin: "1" }, data: { groupId: office.id } });
    await prisma.person.updateMany({ where: { companyId: company.id, pin: "2" }, data: { groupId: furnace.id } });
    const names = async (query: string) =>
      Array.from(new Set((await list(manager, query)).days.map((d: { name: string }) => d.name)));
    expect(await names(NOVEMBER)).toEqual(["Ravi"]);
    expect(await names("from=2026-12-01&to=2026-12-02")).toEqual(["Sita"]);
    expect((await list(admin, `${NOVEMBER}&groupId=${office.id}`)).days[0].name).toBe("Sita");
    expect((await call(manager, "get", "/attendance/months")).status).toBe(403);
    expect((await lock(manager)).status).toBe(403);
    expect((await unlock(manager)).status).toBe(403);
  });
});

describe("locking and unlocking", () => {
  const months = async (who = admin) => (await call(who, "get", "/attendance/months")).body.months;

  it("shows what will be locked first", async () => {
    await punch("2", "2026-11-03", undefined, ["08:00"]);
    const res = await call(admin, "get", "/attendance/months/2026-11");
    expect(res.body.check).toMatchObject({
      people: 2,
      // All of November for 1, and from the 2nd on for 2.
      days: 59,
      counts: { PRESENT: 4, MISSING_PUNCH: 1 },
      deletedTo: null,
      problem: null,
    });
    expect(await prisma.attendanceLock.count({ where: { companyId: company.id } })).toBe(0);
  });

  it("waits until the 2nd of the next month, by the company's own clock", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T18:29:00Z"));
    expect((await lock(admin)).body.error).toBe("November 2026 can be locked from 2 December 2026");
    expect((await months()).map((m: { month: string; over: boolean }) => [m.month, m.over])).toEqual([
      ["2026-12", false],
      ["2026-11", false],
      ["2026-10", true],
    ]);
    // Half past midnight in Kolkata.
    vi.setSystemTime(new Date("2026-12-01T18:31:00Z"));
    expect((await lock(admin)).status).toBe(200);
  });

  it("refuses what makes no sense", async () => {
    expect((await lock(admin, {}, "2026-09")).body.error).toBe("There is no attendance in September 2026");
    expect((await unlock(admin)).body.error).toBe("November 2026 isn't locked");
    await lock(admin);
    expect((await lock(admin)).body.error).toBe("November 2026 is already locked");
    for (const reason of ["", "  ", undefined]) {
      expect((await unlock(admin, { reason })).status).toBe(400);
    }
    for (const month of ["2026-13", "2026-1", "november", "9999-01", "%00"]) {
      expect((await lock(admin, {}, month)).status, month).toBe(400);
      expect((await unlock(admin, {}, month)).status, month).toBe(400);
      expect((await call(admin, "get", `/attendance/months/${month}`)).status, month).toBe(400);
    }
  });

  it("calculates again after unlocking, and keeps who did what", async () => {
    await lock(admin);
    await saveRules({ holidays: [{ date: "2026-11-05", name: "Fair" }] });
    expect((await list(admin)).counts.HOLIDAY).toBe(0);
    expect((await unlock(superAdmin, { companyId: company.id, reason: "Holiday was missing" })).status).toBe(200);
    expect((await list(admin)).counts.HOLIDAY).toBe(2);
    expect(await prisma.lockedAttendance.count({ where: { companyId: company.id } })).toBe(0);
    await lock(admin);
    const november = (await months()).find((m: { month: string }) => m.month === "2026-11");
    expect(november.events).toMatchObject([
      { locked: true, by: admin.email },
      { locked: false, by: superAdmin.email, reason: "Holiday was missing" },
      { locked: true, by: admin.email },
    ]);
  });

  it("warns when punches of the month were deleted before", async () => {
    await prisma.punchRecord.deleteMany({
      where: { deviceId: device.id, punchTime: { lt: new Date("2026-11-03") } },
    });
    await prisma.company.update({
      where: { id: company.id },
      data: { punchesDeletedTo: new Date("2026-11-02T17:00:00Z") },
    });
    const { check } = (await call(admin, "get", "/attendance/months/2026-11")).body;
    expect(check).toMatchObject({ deletedTo: "2026-11-02", problem: null });
    expect((await lock(admin)).body.error).toBe("Punches up to 2 November 2026 were already deleted");
    // All of October is affected, and nothing of December.
    const deletedTo = async (month: string) =>
      (await call(admin, "get", `/attendance/months/${month}`)).body.check.deletedTo;
    expect(await deletedTo("2026-10")).toBe("2026-10-31");
    expect(await deletedTo("2026-12")).toBeNull();
    expect((await lock(admin, { acceptGaps: true })).status).toBe(200);
    // What was gone before isn't lost by unlocking.
    expect((await unlock(admin)).status).toBe(200);
  });

  it("happens once, however often it is asked for at the same time", async () => {
    const results = await Promise.all([lock(admin), lock(admin), lock(superAdmin, { companyId: company.id })]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400]);
    expect(await prisma.attendanceLockEvent.count({ where: { companyId: company.id } })).toBe(1);
    expect(await prisma.lockedAttendance.count({ where: { companyId: company.id } })).toBe(2);
  });

  it("is one company's business", async () => {
    await lock(admin);
    expect((await call(superAdmin, "get", "/attendance/months")).status).toBe(400);
    expect((await lock(superAdmin)).status).toBe(400);
    expect(await months(otherAdmin)).toEqual([]);
    // Naming this company still means their own.
    expect((await unlock(otherAdmin, { companyId: company.id })).body.error).toBe("November 2026 isn't locked");
    expect(await prisma.attendanceLock.count({ where: { companyId: company.id } })).toBe(1);
    // Everything goes with the company.
    const gone = await createCompany();
    const lost = { companyId: gone.id, month: new Date("2026-11-01") };
    await prisma.attendanceLock.create({ data: { ...lost, lockedBy: "x" } });
    await prisma.lockedAttendance.create({ data: { ...lost, pin: "1", level: "WORKER", days: [] } });
    await prisma.attendanceLockEvent.create({ data: { ...lost, locked: true, by: "x" } });
    await prisma.company.delete({ where: { id: gone.id } });
    expect(await prisma.lockedAttendance.count({ where: { companyId: gone.id } })).toBe(0);
  });
});
