import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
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

const BASE = "/api/admin/attendance";

let companyA: TestCompany;
let companyB: TestCompany;
let adminA: TestAdmin;
let adminB: TestAdmin;
let superAdmin: TestAdmin;
let gate: { id: string };
let office: { id: string };
let deviceB: { id: string };

const get = (admin: TestAdmin, path: string, query: Record<string, string | undefined> = {}) =>
  request(app)
    .get(`${BASE}${path}`)
    .query(Object.fromEntries(Object.entries(query).filter(([, v]) => v !== undefined)))
    .set("Cookie", admin.cookie);

async function punch(deviceId: string, pin: string, ...times: string[]) {
  await prisma.punchRecord.createMany({
    data: times.map((t) => ({
      deviceId,
      devicePin: pin,
      punchTime: new Date(`${t.replace(" ", "T")}:00Z`),
      status: 255,
      verifyMode: 15,
      rawLine: `${pin}\t${t}`,
    })),
  });
}

// Monday 2026-11-02 to Saturday 2026-11-07: long finished, so nothing here
// depends on the day the tests run.
const WEEK = { from: "2026-11-02", to: "2026-11-07" };

beforeAll(async () => {
  companyA = await createCompany();
  companyB = await createCompany();
  adminA = await createAdmin("COMPANY_ADMIN", companyA.id);
  adminB = await createAdmin("COMPANY_ADMIN", companyB.id);
  superAdmin = await createAdmin("SUPER_ADMIN", null);
  gate = await createDevice(companyA.id, { timezone: "Asia/Kolkata" });
  office = await createDevice(companyA.id, { timezone: "Asia/Kolkata" });
  deviceB = await createDevice(companyB.id, { timezone: "Asia/Kolkata" });

  // Ravi: two full days, then a half day, then nothing.
  await punch(gate.id, "1", "2026-11-02 07:00", "2026-11-02 17:30", "2026-11-03 07:25", "2026-11-03 17:30");
  await punch(gate.id, "1", "2026-11-04 07:00", "2026-11-04 13:00");
  // Sita comes in through one device and leaves through the other.
  await punch(gate.id, "10", "2026-11-02 07:00");
  await punch(office.id, "10", "2026-11-02 17:30", "2026-11-03 07:00");
  await punch(deviceB.id, "1", "2026-11-02 07:00", "2026-11-02 17:30");
  await prisma.deviceUser.createMany({
    data: [
      { deviceId: gate.id, pin: "1", name: "Ravi Kumar" },
      { deviceId: gate.id, pin: "10", name: "=Sita, Devi" },
      { deviceId: deviceB.id, pin: "1", name: "Other Person" },
    ],
  });
});

beforeEach(async () => {
  const companyId = { in: [companyA.id, companyB.id] };
  await prisma.shiftAssignment.deleteMany({ where: { companyId } });
  await prisma.shift.deleteMany({ where: { companyId } });
  await prisma.attendanceHoliday.deleteMany({ where: { companyId } });
  await prisma.attendanceSettings.deleteMany({ where: { companyId } });
});

afterAll(async () => {
  await cleanupAll();
});

const DAY_SHIFT = {
  name: "Day",
  start: "07:00",
  end: "17:30",
  breakStart: "13:00",
  breakEnd: "15:00",
  fullDayHours: 8,
  halfDayHours: 4,
  graceMinutes: 10,
  weeklyOff: [0],
  isDefault: true,
};
const NIGHT_SHIFT = {
  ...DAY_SHIFT,
  name: "Night",
  start: "19:00",
  end: "07:00",
  breakStart: null,
  breakEnd: null,
  fullDayHours: 11,
  isDefault: false,
};
const save = (admin: TestAdmin, body: object) =>
  request(app).patch(`${BASE}/settings`).set("Cookie", admin.cookie).send(body);
const saveShifts = async (admin: TestAdmin, shifts: object[], extra: object = {}) => {
  const res = await save(admin, { repeatMinutes: 5, holidays: [], shifts, ...extra });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.settings as {
    shifts: { id: string; name: string; isDefault: boolean; firstLastOnly: boolean }[];
    saved: boolean;
  };
};

describe("daily attendance", () => {
  it("works out each person's days, newest first, joining devices of one company", async () => {
    const res = await get(adminA, "", WEEK);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(12);
    const day = (date: string, pin: string) =>
      res.body.days.find((d: { date: string; pin: string }) => d.date === date && d.pin === pin);
    expect(day("2026-11-02", "1")).toMatchObject({
      name: "Ravi Kumar",
      status: "PRESENT",
      hours: 8.5,
    });
    expect(day("2026-11-03", "1")).toMatchObject({ status: "PRESENT", lateMinutes: 25 });
    expect(day("2026-11-04", "1")).toMatchObject({ status: "HALF_DAY", hours: 6 });
    expect(day("2026-11-05", "1").status).toBe("ABSENT");
    expect(day("2026-11-02", "10")).toMatchObject({ status: "PRESENT", hours: 8.5 });
    expect(day("2026-11-03", "10").status).toBe("MISSING_PUNCH");
    expect(res.body.days.map((d: { date: string }) => d.date)).toEqual(
      [...res.body.days.map((d: { date: string }) => d.date)].sort().reverse()
    );
    // PIN 1 before PIN 10 within a date.
    expect(res.body.days.slice(0, 2).map((d: { pin: string }) => d.pin)).toEqual(["1", "10"]);
  });

  it("filters by status, exact PIN and search, and keeps the counts of the whole selection", async () => {
    const half = await get(adminA, "", { ...WEEK, status: "HALF_DAY" });
    expect(half.body.total).toBe(1);
    expect(half.body.counts).toMatchObject({ PRESENT: 3, HALF_DAY: 1, MISSING_PUNCH: 1, ABSENT: 7 });

    // "1" as an exact PIN is not PIN 10; as a search it is both.
    expect((await get(adminA, "", { ...WEEK, pin: "1" })).body.total).toBe(6);
    expect((await get(adminA, "", { ...WEEK, search: "1" })).body.total).toBe(12);
    expect((await get(adminA, "", { ...WEEK, search: "RAVI" })).body.total).toBe(6);
    expect((await get(adminA, "", { ...WEEK, search: "nobody" })).body).toMatchObject({ total: 0, days: [] });
  });

  it("pages and sorts", async () => {
    const first = await get(adminA, "", { ...WEEK, sortBy: "date", sortDir: "asc", page: "1", pageSize: "5" });
    const third = await get(adminA, "", { ...WEEK, sortBy: "date", sortDir: "asc", page: "3", pageSize: "5" });
    expect(first.body.days).toHaveLength(5);
    expect(first.body.days[0].date).toBe("2026-11-02");
    expect(third.body.days).toHaveLength(2);
    const byPin = await get(adminA, "", { ...WEEK, sortBy: "pin", sortDir: "desc", pageSize: "1" });
    expect(byPin.body.days[0].pin).toBe("10");
  });

  it("gives totals per person", async () => {
    const res = await get(adminA, "", { ...WEEK, view: "totals" });
    expect(res.body.total).toBe(2);
    expect(res.body.totals[0]).toMatchObject({
      pin: "1",
      name: "Ravi Kumar",
      present: 2,
      halfDay: 1,
      absent: 3,
      lateDays: 1,
      earlyDays: 1,
      hours: 22.58,
    });
    expect(res.body.totals[1]).toMatchObject({ pin: "10", present: 1, missingPunch: 1, absent: 4, hours: 8.5 });
  });

  it("stops listing someone who hasn't punched for a month before the range", async () => {
    expect((await get(adminA, "", { from: "2026-12-03", to: "2026-12-03" })).body.total).toBe(2);
    expect((await get(adminA, "", { from: "2026-12-10", to: "2026-12-10" })).body.total).toBe(0);
  });

  it("downloads the same rows for Excel, with names that can't run as formulas", async () => {
    const res = await get(adminA, "/export", { ...WEEK, sortBy: "date", sortDir: "asc" });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="attendance-2026-11-02-to-2026-11-07.csv"');
    expect(res.text.charCodeAt(0)).toBe(0xfeff);
    const lines = res.text.slice(1).trimEnd().split("\r\n");
    expect(lines).toHaveLength(13);
    expect(lines[1]).toBe(
      `2026-11-02,Mon,${companyA.name},1,Ravi Kumar,,Worker,Day shift,07:00,17:30,8.5,Present,,,,,07:00 17:30,`
    );
    expect(lines[2]).toContain(`,10,"'=Sita, Devi",`);

    const totals = await get(adminA, "/export", { ...WEEK, view: "totals" });
    expect(totals.headers["content-disposition"]).toContain("attendance-totals-2026-11-02-to-2026-11-07.csv");
    expect(totals.text.split("\r\n")[1]).toBe(
      `${companyA.name},1,Ravi Kumar,,Worker,Day shift,2,1,0,3,0,0,0,1,1,0,22.58,0`
    );
  });

  it("rejects dates it can't use", async () => {
    for (const bad of [
      {},
      { from: "2026-11-02" },
      { from: "2026-02-30", to: "2026-03-01" },
      { from: "02/11/2026", to: "2026-11-07" },
      { from: "2026-11-07", to: "2026-11-02" },
      { from: "2025-01-01", to: "2026-11-02" },
      { ...WEEK, status: "HERE" },
      { ...WEEK, view: "years" },
    ]) {
      const res = await get(adminA, "", bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await get(adminA, "/export", bad)).status).toBe(400);
    }
    expect((await get(adminA, "", { from: "2025-11-07", to: "2026-11-07" })).status).toBe(200);
  });
});

describe("shifts and rules", () => {
  it("starts on default values until a company saves its own", async () => {
    const before = await get(adminA, "/settings");
    expect(before.body.settings).toMatchObject({
      saved: false,
      repeatMinutes: 5,
      holidays: [],
      shifts: [{ id: null, start: "07:00", isDefault: true, firstLastOnly: false }],
    });

    const saved = await saveShifts(adminA, [DAY_SHIFT, NIGHT_SHIFT], {
      holidays: [{ date: "2026-11-05", name: "Founders' day" }],
    });
    expect(saved.saved).toBe(true);
    expect(saved.shifts.map((s) => [s.name, s.isDefault])).toEqual([
      ["Day", true],
      ["Night", false],
    ]);
    const thursday = await get(adminA, "", { from: "2026-11-05", to: "2026-11-05", pin: "1" });
    expect(thursday.body.days[0]).toMatchObject({ status: "HOLIDAY", holidayName: "Founders' day" });
  });

  it("keeps ids on an edit, adds and removes shifts, and never touches another company", async () => {
    await saveShifts(adminB, [DAY_SHIFT]);
    const [dayShift, nightShift] = (await saveShifts(adminA, [DAY_SHIFT, NIGHT_SHIFT])).shifts;
    const edited = await saveShifts(adminA, [
      { ...DAY_SHIFT, id: dayShift.id, isDefault: false },
      { ...DAY_SHIFT, name: "Office", start: "09:00", end: "18:00", breakStart: null, breakEnd: null },
    ]);
    expect(edited.shifts.map((s) => s.name)).toEqual(["Office", "Day"]);
    expect(edited.shifts[1].id).toBe(dayShift.id);
    expect(await prisma.shift.findUnique({ where: { id: nightShift.id } })).toBeNull();
    expect(await prisma.shift.count({ where: { companyId: companyB.id } })).toBe(1);
  });

  it("counts only the first and last punch on a shift set to that, and keeps the others in sight", async () => {
    const clocks = ["07:00", "08:00", "11:00", "16:00", "17:30"];
    const times = clocks.map((c) => Date.parse(`2026-12-07T${c}:00Z`));
    await punch(gate.id, "7", ...clocks.map((c) => `2026-12-07 ${c}`));
    try {
      const range = { from: "2026-12-07", to: "2026-12-07", pin: "7" };
      const [{ id }] = (await saveShifts(adminA, [DAY_SHIFT])).shifts;
      expect((await get(adminA, "", range)).body.days[0]).toMatchObject({
        status: "MISSING_PUNCH",
        punches: times,
        between: [],
      });

      expect((await saveShifts(adminA, [{ ...DAY_SHIFT, id, firstLastOnly: true }])).shifts[0].firstLastOnly).toBe(
        true
      );
      expect((await get(adminA, "", range)).body.days[0]).toMatchObject({
        status: "PRESENT",
        hours: 8.5,
        punches: [times[0], times[4]],
        between: times.slice(1, 4),
      });
      const csv = await get(adminA, "/export", range);
      expect(csv.text).toContain(",07:00,17:30,8.5,Present,,,,,07:00 08:00 11:00 16:00 17:30,");

      // Left out, as by a page opened before the update, it stays as it is.
      const kept = await saveShifts(adminA, [{ ...DAY_SHIFT, id }, NIGHT_SHIFT]);
      expect(kept.shifts.map((s) => s.firstLastOnly)).toEqual([true, false]);
      const off = await saveShifts(adminA, [{ ...DAY_SHIFT, id, firstLastOnly: false }]);
      expect(off.shifts[0].firstLastOnly).toBe(false);
    } finally {
      await prisma.punchRecord.deleteMany({ where: { deviceId: gate.id, devicePin: "7" } });
    }
  });

  it("explains what is wrong with a shift instead of saving it", async () => {
    const cases: [object[], string][] = [
      [[{ ...DAY_SHIFT, isDefault: false }], "default"],
      [[DAY_SHIFT, NIGHT_SHIFT, { ...NIGHT_SHIFT, name: "night" }], "same name"],
      [[{ ...DAY_SHIFT, end: "07:00" }], "18 hours"],
      [[{ ...DAY_SHIFT, breakEnd: null }], "both break times"],
      [[{ ...DAY_SHIFT, breakStart: "17:00", breakEnd: "18:00" }], "inside the shift"],
      [[{ ...DAY_SHIFT, breakStart: "15:00", breakEnd: "13:00" }], "inside the shift"],
      [[{ ...DAY_SHIFT, halfDayHours: 8.25 }], "half day"],
      [[{ ...DAY_SHIFT, fullDayHours: 9 }], "8.5 hours"],
      [[{ ...DAY_SHIFT, start: "7:00" }], "24-hour time"],
      [[{ ...DAY_SHIFT, name: "  " }], "name"],
      [[], "shifts"],
    ];
    for (const [shifts, words] of cases) {
      const res = await save(adminA, { repeatMinutes: 5, holidays: [], shifts });
      expect(res.status, words).toBe(400);
      expect(res.body.error).toContain(words);
    }
    const twice = await save(adminA, {
      repeatMinutes: 5,
      shifts: [DAY_SHIFT],
      holidays: [
        { date: "2026-12-25", name: "A" },
        { date: "2026-12-25", name: "B" },
      ],
    });
    expect(twice.body.error).toContain("same date");
    expect(await prisma.attendanceSettings.count({ where: { companyId: companyA.id } })).toBe(0);
  });
});

describe("a person's shift changes", () => {
  it("applies from its date, and can be undone", async () => {
    const [, night] = (await saveShifts(adminA, [DAY_SHIFT, NIGHT_SHIFT])).shifts;
    const change = (body: object) =>
      request(app).post(`${BASE}/people/1/changes`).set("Cookie", adminA.cookie).send(body);
    const res = await change({ from: "2026-11-04", shiftId: night.id });
    expect(res.status).toBe(200);
    expect(res.body.person).toMatchObject({
      pin: "1",
      name: "Ravi Kumar",
      changes: [{ from: "2026-11-04", shiftName: "Night" }],
    });
    // The same date again replaces it; null stops tracking from there.
    const stopped = await change({ from: "2026-11-05", shiftId: null });
    expect(stopped.body.person.changes).toHaveLength(2);
    const days = (await get(adminA, "", { ...WEEK, pin: "1", sortBy: "date", sortDir: "asc" })).body.days;
    expect(days.map((d: { date: string; shift: string }) => [d.date, d.shift])).toEqual([
      ["2026-11-02", "Day"],
      ["2026-11-03", "Day"],
      ["2026-11-04", "Night"],
    ]);

    for (const c of stopped.body.person.changes) {
      const del = await request(app).delete(`${BASE}/people/1/changes/${c.id}`).set("Cookie", adminA.cookie);
      expect(del.status).toBe(200);
    }
    expect((await get(adminA, "", { ...WEEK, pin: "1" })).body.total).toBe(6);
    expect((await request(app).delete(`${BASE}/people/1/changes/nope`).set("Cookie", adminA.cookie)).status).toBe(404);
  });

  it("puts a change entered later, for an earlier date, in its place", async () => {
    const [, night] = (await saveShifts(adminA, [DAY_SHIFT, NIGHT_SHIFT])).shifts;
    const change = (body: object) =>
      request(app).post(`${BASE}/people/1/changes`).set("Cookie", adminA.cookie).send(body);
    await change({ from: "2026-11-05", shiftId: null });
    await change({ from: "2026-11-04", shiftId: night.id });
    const { days } = (await get(adminA, "", { ...WEEK, pin: "1", sortBy: "date", sortDir: "asc" })).body;
    expect(days.map((d: { shift: string }) => d.shift)).toEqual(["Day", "Day", "Night"]);
  });

  it("puts people back on the default when their shift is removed", async () => {
    const [day, night] = (await saveShifts(adminA, [DAY_SHIFT, NIGHT_SHIFT])).shifts;
    await request(app)
      .post(`${BASE}/people/1/changes`)
      .set("Cookie", adminA.cookie)
      .send({ from: "2026-11-02", shiftId: night.id });
    await saveShifts(adminA, [{ ...DAY_SHIFT, id: day.id }]);
    expect(
      (await get(adminA, "", { ...WEEK, pin: "1" })).body.days.every((d: { shift: string }) => d.shift === "Day")
    ).toBe(true);
  });
});

describe("company scope", () => {
  const names = (rows: { name: string }[]) => Array.from(new Set(rows.map((r) => r.name))).sort();

  it("shows a company admin only their own company, whatever they ask for", async () => {
    for (const companyId of [undefined, companyB.id]) {
      const res = await get(adminA, "", { ...WEEK, companyId });
      expect(names(res.body.days)).toEqual(["=Sita, Devi", "Ravi Kumar"]);
      const csv = await get(adminA, "/export", { ...WEEK, companyId });
      expect(csv.text).not.toContain("Other Person");
      const settings = await get(adminA, "/settings", { companyId });
      expect(settings.body.settings.companyId).toBe(companyA.id);
      const person = await get(adminA, "/people/1", { companyId });
      expect(person.body.person).toMatchObject({ companyId: companyA.id, name: "Ravi Kumar" });
    }
    expect((await get(adminA, "", { ...WEEK, search: "Other Person" })).body.total).toBe(0);
  });

  it("shows a super admin one company at a time, never people of several together", async () => {
    // The same PIN in two companies is two people.
    expect(names((await get(superAdmin, "", { ...WEEK, companyId: companyA.id })).body.days)).toEqual([
      "=Sita, Devi",
      "Ravi Kumar",
    ]);
    const other = await get(superAdmin, "", { ...WEEK, companyId: companyB.id, view: "totals" });
    expect(other.body.totals).toMatchObject([{ pin: "1", name: "Other Person", present: 1 }]);
    const csv = await get(superAdmin, "/export", { ...WEEK, companyId: companyB.id });
    expect(csv.text).toContain(`,${companyB.name},1,Other Person,`);
    expect(csv.text).not.toContain("Ravi Kumar");
  });

  it("asks a super admin for a company, and rejects one that doesn't exist", async () => {
    for (const path of ["", "/export", "/settings", "/people/1"]) {
      for (const companyId of [undefined, "nope"]) {
        const res = await get(superAdmin, path, { ...WEEK, companyId });
        expect(res.status, `${path} ${companyId}`).toBe(400);
        expect(res.body.error).toMatch(/company/i);
      }
    }
    expect(
      (await save(superAdmin, { companyId: "nope", repeatMinutes: 5, holidays: [], shifts: [DAY_SHIFT] })).status
    ).toBe(400);
    expect((await get(superAdmin, "/settings", { companyId: companyB.id })).status).toBe(200);
  });

  it("can't save into, or use shifts and changes of, another company", async () => {
    const [shiftB] = (await saveShifts(adminB, [DAY_SHIFT])).shifts;
    await request(app)
      .post(`${BASE}/people/1/changes`)
      .set("Cookie", adminB.cookie)
      .send({ from: "2026-11-02", shiftId: shiftB.id });
    const [changeB] = (await get(adminB, "/people/1")).body.person.changes;

    // A foreign shift id is refused, and naming B's company changes only A.
    expect(
      (
        await save(adminA, {
          companyId: companyB.id,
          repeatMinutes: 5,
          holidays: [],
          shifts: [{ ...DAY_SHIFT, id: shiftB.id }],
        })
      ).status
    ).toBe(400);
    expect(
      (await save(adminA, { companyId: companyB.id, repeatMinutes: 9, holidays: [], shifts: [DAY_SHIFT] })).body
        .settings.companyId
    ).toBe(companyA.id);
    expect(
      (await prisma.attendanceSettings.findUniqueOrThrow({ where: { companyId: companyB.id } })).repeatMinutes
    ).toBe(5);

    const steal = await request(app)
      .post(`${BASE}/people/1/changes`)
      .set("Cookie", adminA.cookie)
      .send({ companyId: companyB.id, from: "2026-11-02", shiftId: shiftB.id });
    expect(steal.status).toBe(400);
    const del = await request(app)
      .delete(`${BASE}/people/1/changes/${changeB.id}`)
      .query({ companyId: companyB.id })
      .set("Cookie", adminA.cookie);
    expect(del.status).toBe(404);
    expect(await prisma.shiftAssignment.count({ where: { id: changeB.id } })).toBe(1);
  });
});

describe("when the database fails", () => {
  it("answers with a 500 instead of taking the whole server down", async () => {
    // By hand: vi.spyOn can't put a Prisma method back.
    const real = prisma.shift.findMany;
    prisma.shift.findMany = (() => Promise.reject(new Error("database is away"))) as unknown as typeof real;
    try {
      for (const path of ["/settings", "/people/1"]) {
        const res = await get(adminA, path);
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ error: "Internal server error" });
      }
      expect((await get(adminA, "", WEEK)).status).toBe(500);
    } finally {
      prisma.shift.findMany = real;
    }
    expect((await get(adminA, "/settings")).status).toBe(200);
  });
});

describe("keeping punches longer than the rest", () => {
  it("deletes punches on their own schedule when one is set", async () => {
    const settings = (body: object) =>
      request(app).patch("/api/admin/settings").set("Cookie", superAdmin.cookie).send(body);
    const before = await prisma.platformSettings.findUniqueOrThrow({ where: { id: "singleton" } });
    const device = await createDevice(companyA.id);
    const received = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    await punch(device.id, "77", "2026-01-01 07:00", "2026-01-02 07:00");
    const [older, newer] = await prisma.punchRecord.findMany({
      where: { deviceId: device.id },
      orderBy: { punchTime: "asc" },
    });
    await prisma.punchRecord.update({ where: { id: older.id }, data: { receivedAt: received(500) } });
    await prisma.punchRecord.update({ where: { id: newer.id }, data: { receivedAt: received(200) } });
    const log = await prisma.deviceRawLog.create({
      data: { deviceId: device.id, endpoint: "/cdata", method: "POST", createdAt: received(200) },
    });
    const left = async () => (await prisma.punchRecord.findMany({ where: { deviceId: device.id } })).map((p) => p.id);

    try {
      expect((await settings({ punchRetentionDays: 0 })).status).toBe(400);
      const res = await settings({ dataRetentionDays: 150, punchRetentionDays: 400 });
      expect(res.body.settings.punchRetentionDays).toBe(400);
      expect((await get(adminA, "", WEEK)).body.punchesKeptDays).toBe(400);
      await runRetentionSweep();
      expect(await left()).toEqual([newer.id]);
      expect(await prisma.deviceRawLog.count({ where: { id: log.id } })).toBe(0);

      await settings({ punchRetentionDays: null });
      expect((await get(adminA, "", WEEK)).body.punchesKeptDays).toBe(150);
      await runRetentionSweep();
      expect(await left()).toEqual([]);
    } finally {
      await prisma.platformSettings.update({
        where: { id: "singleton" },
        data: { dataRetentionDays: before.dataRetentionDays, punchRetentionDays: before.punchRetentionDays },
      });
    }
  });
});
