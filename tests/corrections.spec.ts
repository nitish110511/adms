import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { prisma } from "../src/db/client";
import {
  app,
  cleanupAll,
  createAdmin,
  createCompany,
  createDevice,
  TestAdmin,
  TestCompany,
} from "./helpers/securityTestApp";

// Attendance changed by hand: by an admin at once, by a manager through a
// request. Monday 2026-11-02 to Saturday 2026-11-07 are long finished, so
// nothing here depends on the day the tests run.

let companyA: TestCompany;
let companyB: TestCompany;
let admin: TestAdmin;
let adminB: TestAdmin;
let superAdmin: TestAdmin;
let manager: TestAdmin;
let gate: { id: string };
let night: { id: string };

const BASE = "/api/admin/attendance";
const call = (who: TestAdmin, method: "get" | "post" | "patch" | "delete", path: string, body?: object) =>
  request(app)[method](`${BASE}${path}`).set("Cookie", who.cookie).send(body);
const at = (text: string) => Date.parse(`${text.replace(" ", "T")}:00Z`);

async function punch(deviceId: string, pin: string, ...times: string[]) {
  await prisma.punchRecord.createMany({
    data: times.map((t) => ({
      deviceId,
      devicePin: pin,
      punchTime: new Date(at(t)),
      status: 255,
      verifyMode: 15,
      rawLine: `${pin}\t${t}`,
    })),
  });
}

const FORGOT = "Forgot to punch out";
const add = (who: TestAdmin, pin: string, date: string, ...times: string[]) =>
  call(who, "post", "/corrections", { days: [{ pin, date }], reason: FORGOT, change: { kind: "ADD_PUNCH", times } });
const setResult = (who: TestAdmin, days: object[], result: string, hours: number | null = null, overtime = 0) =>
  call(who, "post", "/corrections", {
    days,
    reason: "Out for the company",
    change: { kind: "SET_RESULT", result, hours, overtimeHours: overtime || null },
  });
const dayOf = async (who: TestAdmin, pin: string, date: string) =>
  (await call(who, "get", `?from=${date}&to=${date}&pin=${pin}`)).body.days[0];
const detail = async (who: TestAdmin, pin: string, date: string) =>
  (await call(who, "get", `/corrections/day?pin=${pin}&date=${date}`)).body.day;
const requests = async (who: TestAdmin) => (await call(who, "get", "/corrections")).body.requests;
const decide = (who: TestAdmin, ids: string[], approve: boolean, note: string | null = null) =>
  call(who, "post", "/corrections/decide", { ids, approve, note });

beforeAll(async () => {
  companyA = await createCompany();
  companyB = await createCompany();
  admin = await createAdmin("COMPANY_ADMIN", companyA.id);
  adminB = await createAdmin("COMPANY_ADMIN", companyB.id);
  superAdmin = await createAdmin("SUPER_ADMIN", null);
  manager = await createAdmin("MANAGER", companyA.id);
  const [furnace, office] = await Promise.all(
    ["Furnace", "Office"].map((name) => prisma.personGroup.create({ data: { companyId: companyA.id, name } }))
  );
  await prisma.adminUserGroup.create({ data: { adminUserId: manager.id, groupId: furnace.id } });
  gate = await createDevice(companyA.id, { timezone: "Asia/Kolkata" });
  const gateB = await createDevice(companyB.id, { timezone: "Asia/Kolkata" });

  // Ravi and Arjun (on nights) are in Furnace, Sita in Office, 4 in no group.
  await prisma.person.createMany({
    data: [
      { companyId: companyA.id, pin: "1", name: "Ravi", groupId: furnace.id },
      { companyId: companyA.id, pin: "2", name: "Sita", groupId: office.id },
      { companyId: companyA.id, pin: "3", name: "Arjun", groupId: furnace.id },
      { companyId: companyA.id, pin: "9", name: "New Joiner", groupId: furnace.id },
      { companyId: companyB.id, pin: "1", name: "Other Person" },
    ],
  });
  const shift = {
    companyId: companyA.id,
    breakStartMinute: null,
    breakEndMinute: null,
    fullDayHours: 8,
    halfDayHours: 4,
    graceMinutes: 10,
    weeklyOff: [0],
  };
  await prisma.shift.create({ data: { ...shift, name: "Day", startMinute: 480, endMinute: 1020, isDefault: true } });
  night = await prisma.shift.create({
    data: { ...shift, name: "Night", startMinute: 1200, endMinute: 420, isDefault: false },
  });
  await prisma.attendanceSettings.create({ data: { companyId: companyA.id, repeatMinutes: 5 } });
  await prisma.shiftAssignment.create({
    data: { companyId: companyA.id, pin: "3", fromDate: new Date("2026-11-01"), shiftId: night.id },
  });

  // Everyone has a whole Monday. On Tuesday the "out" is missing.
  await punch(gate.id, "1", "2026-11-02 08:00", "2026-11-02 17:00", "2026-11-03 08:00");
  await punch(gate.id, "2", "2026-11-02 08:00", "2026-11-02 17:00", "2026-11-03 08:00");
  await punch(gate.id, "4", "2026-11-02 08:00", "2026-11-02 12:10", "2026-11-02 17:00", "2026-11-03 08:00");
  await punch(gate.id, "3", "2026-11-02 20:00", "2026-11-03 07:00", "2026-11-03 20:00");
  await punch(gateB.id, "1", "2026-11-02 08:00", "2026-11-02 17:00", "2026-11-03 08:00");
});

beforeEach(async () => {
  await prisma.attendanceCorrection.deleteMany({ where: { companyId: { in: [companyA.id, companyB.id] } } });
});

afterAll(async () => {
  await cleanupAll();
});

describe("a correction by an admin", () => {
  it("fills in a missed punch at once, and leaves the punch records alone", async () => {
    expect((await dayOf(admin, "1", "2026-11-03")).status).toBe("MISSING_PUNCH");
    const before = await prisma.punchRecord.count({ where: { deviceId: gate.id } });
    const res = await add(admin, "1", "2026-11-03", "17:00");
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({ saved: 1, refused: [] });

    const day = await dayOf(admin, "1", "2026-11-03");
    expect(day).toMatchObject({ status: "PRESENT", hours: 9, lastOut: at("2026-11-03 17:00") });
    expect(day.corrections).toMatchObject([
      { kind: "ADD_PUNCH", time: at("2026-11-03 17:00"), reason: FORGOT, by: admin.email, approvedBy: null },
    ]);
    expect(await prisma.punchRecord.count({ where: { deviceId: gate.id } })).toBe(before);

    // In the filter, the totals and the download too.
    const corrected = await call(admin, "get", "?from=2026-11-02&to=2026-11-07&status=CORRECTED");
    expect(corrected.body.days.map((d: { pin: string; date: string }) => [d.pin, d.date])).toEqual([
      ["1", "2026-11-03"],
    ]);
    const totals = await call(admin, "get", "?from=2026-11-02&to=2026-11-07&view=totals&pin=1");
    expect(totals.body.totals[0]).toMatchObject({ present: 2, missingPunch: 0, hours: 18, correctedDays: 1 });
    const csv = await call(admin, "get", "/export?from=2026-11-03&to=2026-11-03&pin=1");
    expect(csv.text.trimEnd()).toMatch(new RegExp(`,08:00 17:00,Added 17:00: ${FORGOT} \\(${admin.email}\\)$`));
  });

  it("can be undone, and stays in the history", async () => {
    await add(admin, "1", "2026-11-03", "17:00");
    const [entry] = (await detail(admin, "1", "2026-11-03")).history;
    expect((await call(admin, "delete", `/corrections/${entry.id}`)).status).toBe(200);
    expect(await dayOf(admin, "1", "2026-11-03")).toMatchObject({ status: "MISSING_PUNCH", corrections: [] });
    expect((await detail(admin, "1", "2026-11-03")).history).toMatchObject([
      { status: "UNDONE", requestedBy: admin.email, closedBy: admin.email, reason: FORGOT },
    ]);
    // Only once.
    expect((await call(admin, "delete", `/corrections/${entry.id}`)).status).toBe(404);
  });

  it("enters a whole day for someone who wasn't there to punch", async () => {
    expect((await dayOf(admin, "1", "2026-11-04")).status).toBe("ABSENT");
    expect((await add(admin, "1", "2026-11-04", "17:00", "08:00")).status).toBe(201);
    expect(await dayOf(admin, "1", "2026-11-04")).toMatchObject({ status: "PRESENT", hours: 9 });
  });

  it("puts a morning punch on the night it ends", async () => {
    const day = await detail(admin, "3", "2026-11-03");
    expect(day).toMatchObject({ shift: { name: "Night", hours: 11 }, closed: null });
    expect((await add(admin, "3", "2026-11-03", "07:05")).status).toBe(201);
    expect(await dayOf(admin, "3", "2026-11-03")).toMatchObject({
      status: "PRESENT",
      lastOut: at("2026-11-04 07:05"),
    });
  });

  it("ignores a punch made by mistake", async () => {
    expect((await dayOf(admin, "4", "2026-11-02")).status).toBe("MISSING_PUNCH");
    const ignore = (time: number) =>
      call(admin, "post", "/corrections", {
        days: [{ pin: "4", date: "2026-11-02" }],
        reason: "Punched twice",
        change: { kind: "IGNORE_PUNCH", time },
      });
    expect((await ignore(at("2026-11-02 12:10"))).status).toBe(201);
    expect(await dayOf(admin, "4", "2026-11-02")).toMatchObject({ status: "PRESENT", hours: 9 });
    const { punches } = await detail(admin, "4", "2026-11-02");
    expect(punches.map((p: { state: string }) => p.state)).toEqual(["COUNTED", "IGNORED", "COUNTED"]);

    expect((await ignore(at("2026-11-02 12:10"))).body.error).toContain("already ignored");
    expect((await ignore(at("2026-11-02 12:11"))).body.error).toContain("isn't part of this day");
    await add(admin, "4", "2026-11-02", "13:00");
    expect((await ignore(at("2026-11-02 13:00"))).body.error).toContain("added by hand");
  });

  it("sets a result with the hours that count, and keeps one result per day", async () => {
    const day = [{ pin: "1", date: "2026-11-04" }];
    expect((await setResult(admin, day, "PRESENT", 10.5, 1.5)).status).toBe(201);
    expect(await dayOf(admin, "1", "2026-11-04")).toMatchObject({
      status: "PRESENT",
      hours: 10.5,
      overtimeMinutes: 90,
    });
    await setResult(admin, day, "WEEKLY_OFF");
    expect(await dayOf(admin, "1", "2026-11-04")).toMatchObject({ status: "WEEKLY_OFF", hours: null });
    const { history } = await detail(admin, "1", "2026-11-04");
    expect(history.map((h: { status: string; result: string }) => [h.result, h.status])).toEqual([
      ["PRESENT", "UNDONE"],
      ["WEEKLY_OFF", "APPROVED"],
    ]);
    // A punch would change nothing now, so it isn't taken.
    expect((await add(admin, "1", "2026-11-04", "08:00")).body.error).toContain("set by hand");
    await call(admin, "delete", `/corrections/${history[1].id}`);
    expect((await dayOf(admin, "1", "2026-11-04")).status).toBe("ABSENT");
    expect((await add(admin, "1", "2026-11-04", "08:00", "17:00")).status).toBe(201);
  });

  it("changes several people at once, each by their own shift, and says who was left out", async () => {
    const days = ["1", "3", "nobody"].map((pin) => ({ pin, date: "2026-11-05" }));
    expect((await setResult(admin, days, "PRESENT")).body).toEqual({ saved: 2, refused: [] });
    expect((await dayOf(admin, "1", "2026-11-05")).hours).toBe(9);
    expect((await dayOf(admin, "3", "2026-11-05")).hours).toBe(11);
    await setResult(admin, days, "HALF_DAY");
    expect((await dayOf(admin, "3", "2026-11-05")).hours).toBe(5.5);
  });

  it("adds a punch for several people only where one is missing", async () => {
    // The device was off on Tuesday evening. Sita's punch is already there.
    await add(admin, "2", "2026-11-03", "17:02");
    const out = await call(admin, "post", "/corrections", {
      days: ["1", "2", "4"].map((pin) => ({ pin, date: "2026-11-03" })),
      reason: "Device was off",
      change: { kind: "ADD_PUNCH", times: ["17:00"] },
    });
    expect(out.status).toBe(201);
    expect(out.body).toMatchObject({ saved: 2, refused: [{ pin: "2", name: "Sita", date: "2026-11-03" }] });
    expect(out.body.refused[0].problem).toContain("already a punch at 17:02");

    // Monday is complete for 1 and 2, and nobody came on Wednesday.
    const wrong = await call(admin, "post", "/corrections", {
      days: [
        { pin: "1", date: "2026-11-02" },
        { pin: "2", date: "2026-11-04" },
      ],
      reason: "x",
      change: { kind: "ADD_PUNCH", times: ["18:00"] },
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe("Nothing saved. Ravi on 2026-11-02: Their punches are already complete");
    // With in and out together, a day of nothing becomes a whole one.
    const both = await call(admin, "post", "/corrections", {
      days: ["1", "2"].map((pin) => ({ pin, date: "2026-11-04" })),
      reason: "x",
      change: { kind: "ADD_PUNCH", times: ["08:00", "17:00"] },
    });
    expect(both.body).toEqual({ saved: 2, refused: [] });
  });

  it("says what is wrong instead of saving something that wouldn't count", async () => {
    const error = async (res: Promise<request.Response>) => {
      const { status, body } = await res;
      expect(status, JSON.stringify(body)).toBe(400);
      return body.error as string;
    };
    expect(await error(add(admin, "1", "2026-11-03", "08:04"))).toMatch(/already a punch at 08:00.*within 5 minutes/);
    expect(await error(add(admin, "1", "2026-11-04", "08:00", "08:03"))).toContain("already a punch at 08:00");
    expect(await error(add(admin, "1", "2026-11-03", "8:00"))).toContain("24-hour time");
    expect(await error(add(admin, "1", "2026-11-03"))).toBe("Fill in the time");
    const tomorrow = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    expect(await error(add(admin, "1", tomorrow, "08:00"))).toContain("hasn't started");
    expect(await error(setResult(admin, [{ pin: "1", date: "2026-11-04" }], "PRESENT", 8, 9))).toContain("Overtime");
    expect(await error(setResult(admin, [{ pin: "1", date: "2026-11-04" }], "HOLIDAY"))).toContain("Invalid");
    expect(await error(setResult(admin, [], "PRESENT"))).toBe("Choose at least one day");
    for (const reason of ["", "   ", undefined]) {
      const change = { kind: "ADD_PUNCH", times: ["17:00"] };
      const res = call(admin, "post", "/corrections", { days: [{ pin: "1", date: "2026-11-03" }], reason, change });
      expect(await error(res)).toMatch(/reason/i);
    }
    expect((await add(admin, "nobody", "2026-11-03", "17:00")).status).toBe(404);
    expect(await prisma.attendanceCorrection.count({ where: { companyId: companyA.id } })).toBe(0);
  });

  it("refuses a day on which someone isn't tracked", async () => {
    const stop = { companyId: companyA.id, pin: "4", fromDate: new Date("2026-11-05"), shiftId: null };
    await prisma.shiftAssignment.create({ data: stop });
    expect((await detail(admin, "4", "2026-11-05")).closed).toContain("aren't tracked");
    expect((await add(admin, "4", "2026-11-05", "08:00")).body.error).toContain("aren't tracked");
    await prisma.shiftAssignment.deleteMany({ where: { companyId: companyA.id, pin: "4" } });
  });

  it("saves one punch when the button is pressed twice", async () => {
    const results = await Promise.all([1, 2, 3].map(() => add(admin, "1", "2026-11-03", "17:00")));
    expect(results.map((r) => r.status).sort()).toEqual([201, 400, 400]);
    expect(await prisma.attendanceCorrection.count({ where: { companyId: companyA.id } })).toBe(1);
  });

  it("copes with more changes at once than there are database connections", async () => {
    const days = ["1", "2"].flatMap((pin) =>
      Array.from({ length: 28 }, (_, i) => ({ pin, date: `2026-11-${String(i + 1).padStart(2, "0")}` }))
    );
    const results = await Promise.all(days.map((day) => setResult(admin, [day], "PRESENT")));
    expect(new Set(results.map((r) => r.status))).toEqual(new Set([201]));
  });

  it("lists someone who never punched from their first corrected day on", async () => {
    const seen = () => call(admin, "get", "?from=2026-11-02&to=2026-11-04&pin=9&sortBy=date&sortDir=asc");
    expect((await seen()).body.total).toBe(0);
    await setResult(admin, [{ pin: "9", date: "2026-11-03" }], "PRESENT");
    expect((await seen()).body.days.map((d: { status: string }) => d.status)).toEqual(["PRESENT", "ABSENT"]);

    // They have attendance now, so they can't be removed as a mistake.
    const remove = () => request(app).delete("/api/admin/people/9").set("Cookie", admin.cookie);
    expect((await remove()).body.error).toContain("entered by hand");
    const [entry] = (await detail(admin, "9", "2026-11-03")).history;
    await call(admin, "delete", `/corrections/${entry.id}`);
    expect((await remove()).status).toBe(200);
    expect(await prisma.attendanceCorrection.count({ where: { companyId: companyA.id, pin: "9" } })).toBe(0);
  });
});

describe("on a shift where only the first and last punch count", () => {
  const TUESDAY = "2026-11-03";
  const pins = ["21", "22", "23"];
  const ignore = (pin: string, clock: string) =>
    call(admin, "post", "/corrections", {
      days: [{ pin, date: TUESDAY }],
      reason: "Only walked past",
      change: { kind: "IGNORE_PUNCH", time: at(`${TUESDAY} ${clock}`) },
    });
  const states = async (pin: string) =>
    (await detail(admin, pin, TUESDAY)).punches.map((p: { time: number; state: string }) => [
      new Date(p.time).toISOString().slice(11, 16),
      p.state,
    ]);

  beforeAll(async () => {
    const { id: _id, ...day } = await prisma.shift.findFirstOrThrow({ where: { companyId: companyA.id, name: "Day" } });
    const passage = await prisma.shift.create({
      data: { ...day, name: "Passage", isDefault: false, firstLastOnly: true },
    });
    const furnace = await prisma.personGroup.findFirstOrThrow({ where: { companyId: companyA.id, name: "Furnace" } });
    await prisma.person.createMany({ data: pins.map((pin) => ({ companyId: companyA.id, pin, groupId: furnace.id })) });
    await prisma.shiftAssignment.createMany({
      data: pins.map((pin) => ({
        companyId: companyA.id,
        pin,
        fromDate: new Date("2026-11-01"),
        shiftId: passage.id,
      })),
    });
    const on = (...clocks: string[]) => clocks.map((c) => `${TUESDAY} ${c}`);
    // The device was off when 21 left. 22 came by again in the evening.
    await punch(gate.id, "21", ...on("08:00", "11:00", "16:50"));
    await punch(gate.id, "22", ...on("08:00", "12:00", "17:00", "19:30"));
    await punch(gate.id, "23", ...on("08:00"));
  });

  afterAll(async () => {
    const companyId = companyA.id;
    await prisma.punchRecord.deleteMany({ where: { deviceId: gate.id, devicePin: { in: pins } } });
    await prisma.person.deleteMany({ where: { companyId, pin: { in: pins } } });
    await prisma.shift.deleteMany({ where: { companyId, name: "Passage" } });
  });

  it("takes a missed one as the new first or last, however close to another", async () => {
    expect(await dayOf(admin, "21", TUESDAY)).toMatchObject({ status: "PRESENT", hours: 8.83, earlyMinutes: null });
    expect(await states("21")).toEqual([
      ["08:00", "COUNTED"],
      ["11:00", "BETWEEN"],
      ["16:50", "COUNTED"],
    ]);
    expect((await add(admin, "21", TUESDAY, "17:00")).status).toBe(201);
    expect((await add(admin, "21", TUESDAY, "17:02")).status).toBe(201);
    expect((await add(admin, "21", TUESDAY, "07:58")).status).toBe(201);
    expect(await dayOf(admin, "21", TUESDAY)).toMatchObject({ hours: 9.07, lastOut: at(`${TUESDAY} 17:02`) });
    expect((await states("21")).map(([, state]: string[]) => state)).toEqual([
      "COUNTED",
      ...Array(4).fill("BETWEEN"),
      "COUNTED",
    ]);
  });

  it("refuses one that wouldn't change anything", async () => {
    const error = async (res: Promise<request.Response>) => {
      const { status, body } = await res;
      expect(status, JSON.stringify(body)).toBe(400);
      return body.error;
    };
    const words = "Only the first and last punch count on this shift, and 13:00 is between them";
    expect(await error(add(admin, "21", TUESDAY, "13:00"))).toBe(words);
    expect(await error(add(admin, "23", TUESDAY, "13:00", "17:00"))).toBe(words);
    expect(await error(add(admin, "21", TUESDAY, "16:50"))).toBe("There is already a punch at 16:50");
    // With one punch only, a repeat still doesn't make a day.
    expect(await error(add(admin, "23", TUESDAY, "08:03"))).toMatch(
      /punch at 08:00, and a second one within 5 minutes/
    );
    expect(await error(ignore("21", "11:00"))).toContain("isn't the first or last of the day");
    expect(await prisma.attendanceCorrection.count({ where: { companyId: companyA.id } })).toBe(0);
  });

  it("goes back to the punch before when the last one is ignored", async () => {
    expect(await dayOf(admin, "22", TUESDAY)).toMatchObject({ hours: 11.5, overtimeMinutes: 150 });
    expect((await ignore("22", "19:30")).status).toBe(201);
    expect(await dayOf(admin, "22", TUESDAY)).toMatchObject({ hours: 9, overtimeMinutes: null });
    expect(await states("22")).toEqual([
      ["08:00", "COUNTED"],
      ["12:00", "BETWEEN"],
      ["17:00", "COUNTED"],
      ["19:30", "IGNORED"],
    ]);
  });

  it("adds one for several people, only where it can count", async () => {
    const out = (date: string, ...who: string[]) =>
      call(admin, "post", "/corrections", {
        days: who.map((pin) => ({ pin, date })),
        reason: "Device was off",
        change: { kind: "ADD_PUNCH", times: ["17:00"] },
      });
    const { body } = await out(TUESDAY, ...pins);
    expect(body).toMatchObject({ saved: 2, refused: [{ pin: "22" }] });
    expect((await dayOf(admin, "23", TUESDAY)).hours).toBe(9);
    // Nobody came on Wednesday.
    expect((await out("2026-11-04", "21", "23")).body.error).toContain("They have no other punch on this day");
  });

  it("checks a manager's request against the punches there are when it is approved", async () => {
    expect((await add(manager, "21", TUESDAY, "17:00")).status).toBe(201);
    expect((await dayOf(admin, "21", TUESDAY)).hours).toBe(8.83);
    const [{ id }] = await requests(admin);
    // The real punch arrives after all.
    await punch(gate.id, "21", `${TUESDAY} 17:04`);
    const late = await decide(admin, [id], true);
    expect(late.body).toMatchObject({ decided: 0, refused: [{ pin: "21" }] });
    expect(late.body.refused[0].problem).toContain("17:00 is between them");
    expect((await dayOf(admin, "21", TUESDAY)).hours).toBe(9.07);
    expect((await decide(admin, [id], false, "Your punch arrived")).body.decided).toBe(1);
  });
});

describe("a manager's request", () => {
  it("changes nothing until an admin approves it", async () => {
    expect((await add(manager, "1", "2026-11-03", "17:00")).body).toEqual({ saved: 1, refused: [] });
    expect(await dayOf(admin, "1", "2026-11-03")).toMatchObject({
      status: "MISSING_PUNCH",
      waiting: 1,
      corrections: [],
    });
    for (const who of [admin, manager]) {
      expect((await call(who, "get", "?from=2026-11-07&to=2026-11-07")).body.waiting).toBe(1);
      expect((await call(who, "get", "?from=2026-11-02&to=2026-11-07&status=WAITING")).body.total).toBe(1);
    }
    const [entry] = await requests(admin);
    expect(entry).toMatchObject({
      name: "Ravi",
      group: "Furnace",
      date: "2026-11-03",
      status: "PENDING",
      requestedBy: manager.email,
      day: { status: "MISSING_PUNCH", punches: [at("2026-11-03 08:00")] },
    });

    expect((await decide(admin, [entry.id], true)).body).toEqual({ decided: 1, refused: [] });
    const day = await dayOf(manager, "1", "2026-11-03");
    expect(day).toMatchObject({ status: "PRESENT", hours: 9, waiting: 0 });
    expect(day.corrections[0]).toMatchObject({ by: manager.email, approvedBy: admin.email });
    const csv = await call(admin, "get", "/export?from=2026-11-03&to=2026-11-03&pin=1");
    expect(csv.text).toContain(`"Added 17:00: ${FORGOT} (${manager.email}, approved by ${admin.email})"`);
    expect(await requests(manager)).toMatchObject([{ status: "APPROVED", decidedBy: admin.email, day: null }]);
  });

  it("can be rejected with a note the manager sees", async () => {
    await add(manager, "1", "2026-11-03", "17:00");
    const [{ id }] = await requests(admin);
    expect((await decide(admin, [id], false, "He left at three")).body.decided).toBe(1);
    expect((await dayOf(admin, "1", "2026-11-03")).status).toBe("MISSING_PUNCH");
    expect(await requests(manager)).toMatchObject([{ status: "REJECTED", decisionNote: "He left at three" }]);
    // A decision is final, but asking again is possible.
    expect((await decide(admin, [id], true)).body.decided).toBe(0);
    expect((await add(manager, "1", "2026-11-03", "15:00")).status).toBe(201);
  });

  it("is only for people in the manager's own groups", async () => {
    for (const pin of ["2", "4", "nobody"]) {
      expect((await add(manager, pin, "2026-11-03", "17:00")).status, pin).toBe(404);
      expect((await call(manager, "get", `/corrections/day?pin=${pin}&date=2026-11-03`)).status, pin).toBe(404);
    }
    const mixed = await setResult(
      manager,
      ["1", "2", "3"].map((pin) => ({ pin, date: "2026-11-05" })),
      "PRESENT"
    );
    expect(mixed.body.saved).toBe(2);
    await prisma.attendanceCorrection.create({
      data: {
        companyId: companyA.id,
        pin: "2",
        date: new Date("2026-11-03"),
        kind: "ADD_PUNCH",
        punchTime: new Date(at("2026-11-03 17:00")),
        reason: "x",
        status: "PENDING",
        requestedBy: "another@example.test",
      },
    });
    expect((await requests(manager)).map((r: { pin: string }) => r.pin).sort()).toEqual(["1", "3"]);
    expect((await call(manager, "get", "?from=2026-11-07&to=2026-11-07")).body.waiting).toBe(2);
    expect((await call(admin, "get", "?from=2026-11-07&to=2026-11-07")).body.waiting).toBe(3);
  });

  it("can be withdrawn by the manager who made it, and by nobody else", async () => {
    await add(manager, "1", "2026-11-03", "17:00");
    const [{ id }] = await requests(manager);
    const colleague = await createAdmin("MANAGER", companyA.id);
    const [{ groupId }] = await prisma.adminUserGroup.findMany({ where: { adminUserId: manager.id } });
    await prisma.adminUserGroup.create({ data: { adminUserId: colleague.id, groupId } });
    expect((await requests(colleague)).map((r: { id: string }) => r.id)).toEqual([id]);
    expect((await call(colleague, "delete", `/corrections/${id}`)).status).toBe(404);
    // An admin rejects a request instead.
    expect((await call(admin, "delete", `/corrections/${id}`)).status).toBe(404);
    expect((await call(manager, "delete", `/corrections/${id}`)).status).toBe(200);
    expect(await requests(admin)).toEqual([]);
    expect((await detail(admin, "1", "2026-11-03")).history).toMatchObject([{ status: "WITHDRAWN" }]);
  });

  it("gives a manager no way to decide, or to undo what was approved", async () => {
    await add(manager, "1", "2026-11-03", "17:00");
    const [{ id }] = await requests(manager);
    expect((await decide(manager, [id], true)).status).toBe(403);
    await decide(admin, [id], true);
    expect((await call(manager, "delete", `/corrections/${id}`)).status).toBe(404);
    expect((await dayOf(admin, "1", "2026-11-03")).status).toBe("PRESENT");
    expect((await call(admin, "delete", `/corrections/${id}`)).status).toBe(200);
  });

  it("isn't taken twice", async () => {
    await add(manager, "1", "2026-11-03", "17:00");
    expect((await add(manager, "1", "2026-11-03", "17:00")).body.error).toBe("This was already requested");
    const day = [{ pin: "1", date: "2026-11-04" }];
    await setResult(manager, day, "PRESENT");
    expect((await setResult(manager, day, "HALF_DAY")).body.error).toBe("This was already requested");
  });

  it("waits on when it no longer fits, for the admin to reject", async () => {
    await add(manager, "1", "2026-11-03", "17:00");
    await add(manager, "1", "2026-11-04", "08:00", "17:00");
    // The real punch arrives after all.
    const late = "2026-11-03 17:03";
    await punch(gate.id, "1", late);
    const ids = (await requests(admin)).map((r: { id: string }) => r.id);
    const res = await decide(admin, ids, true);
    expect(res.body).toMatchObject({ decided: 2, refused: [{ name: "Ravi", date: "2026-11-03" }] });
    expect(res.body.refused[0].problem).toContain("already a punch at 17:03");
    expect((await requests(admin)).filter((r: { status: string }) => r.status === "PENDING")).toHaveLength(1);
    expect((await dayOf(admin, "1", "2026-11-04")).hours).toBe(9);
    await prisma.punchRecord.deleteMany({ where: { deviceId: gate.id, punchTime: new Date(at(late)) } });
  });
});

describe("company scope", () => {
  it("keeps one company's corrections out of another's reach", async () => {
    await add(admin, "1", "2026-11-03", "17:00");
    await add(manager, "3", "2026-11-03", "07:00");
    const own = await prisma.attendanceCorrection.findMany({ where: { companyId: companyA.id } });
    // PIN 1 exists in both, and is someone else there.
    expect((await dayOf(adminB, "1", "2026-11-03")).status).toBe("MISSING_PUNCH");
    expect((await detail(adminB, "1", "2026-11-03")).history).toEqual([]);
    expect(await requests(adminB)).toEqual([]);
    expect(
      (
        await decide(
          adminB,
          own.map((c) => c.id),
          true
        )
      ).body.decided
    ).toBe(0);
    for (const { id } of own) expect((await call(adminB, "delete", `/corrections/${id}`)).status).toBe(404);
    // Naming the other company changes only their own.
    const res = await call(adminB, "post", "/corrections", {
      companyId: companyA.id,
      days: [{ pin: "1", date: "2026-11-03" }],
      reason: "x",
      change: { kind: "ADD_PUNCH", times: ["16:00"] },
    });
    expect(res.status).toBe(201);
    expect(await prisma.attendanceCorrection.count({ where: { companyId: companyA.id } })).toBe(own.length);
    // Eight hours, less the two of the break that company B still starts on.
    expect((await dayOf(adminB, "1", "2026-11-03")).hours).toBe(6);
  });

  it("asks a super admin which company they mean", async () => {
    const change = { kind: "ADD_PUNCH", times: ["17:00"] };
    const body = { days: [{ pin: "1", date: "2026-11-03" }], reason: "x", change };
    expect((await call(superAdmin, "get", "/corrections")).status).toBe(400);
    expect((await call(superAdmin, "get", "/corrections/day?pin=1&date=2026-11-03")).status).toBe(400);
    expect((await call(superAdmin, "post", "/corrections", body)).status).toBe(400);
    expect(
      (await call(superAdmin, "post", "/corrections/decide", { ids: ["x"], approve: true, note: null })).status
    ).toBe(400);
    expect((await call(superAdmin, "delete", "/corrections/x")).status).toBe(400);
    expect((await call(superAdmin, "post", "/corrections", { ...body, companyId: companyB.id })).status).toBe(201);
    expect((await dayOf(adminB, "1", "2026-11-03")).corrections).toHaveLength(1);
    expect((await dayOf(admin, "1", "2026-11-03")).status).toBe("MISSING_PUNCH");
  });
});
