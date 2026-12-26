import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { findColumns, linesOf } from "../admin-ui/src/utils/importColumns";
import { readText } from "../admin-ui/src/utils/readTable";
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

let company: TestCompany;
let other: TestCompany;
let admin: TestAdmin;
let superAdmin: TestAdmin;
let device: Awaited<ReturnType<typeof createDevice>>;
let night: string;

const call = (who: TestAdmin, method: "get" | "post" | "patch", path: string, body?: object) =>
  request(app)[method](`/api/admin${path}`).set("Cookie", who.cookie).send(body);

type Line = { pin?: string; name?: string; group?: string; level?: string; shift?: string };
const FROM = "2026-12-10";
const body = (lines: Line[], more: object = {}) => ({
  lines: lines.map((line) => ({ pin: "", name: "", group: "", level: "", shift: "", ...line })),
  shiftsFrom: FROM,
  freePins: false,
  ...more,
});

async function check(lines: Line[], more: object = {}) {
  const res = await call(admin, "post", "/people/import/check", body(lines, more));
  expect(res.status).toBe(200);
  return res.body as {
    lines: {
      pin: string | null;
      name: string | null;
      isNew: boolean;
      changes: { field: string; from: string | null; to: string | null }[];
      problems: string[];
    }[];
    newGroups: string[];
    key: string;
  };
}
// Looks first and then saves, like the panel.
async function save(lines: Line[], more: object = {}, deviceIds: string[] = []) {
  const { key } = await check(lines, more);
  const res = await call(admin, "post", "/people/import", { ...body(lines, more), key, deviceIds });
  expect(res.status).toBe(200);
  return res.body as { added: number; changed: number; sent: { queued: number; skipped: object[] } };
}
const problemsOf = async (lines: Line[], more: object = {}) => (await check(lines, more)).lines.map((l) => l.problems);

async function people() {
  const res = await call(admin, "get", "/people?pageSize=100");
  return (
    res.body.people as { pin: string; name: string; level: string; group: { name: string }; shift: string }[]
  ).map((p) => [p.pin, p.name, p.group?.name ?? null, p.level, p.shift]);
}
const addPerson = (pin: string, name: string, more: object = {}) =>
  call(admin, "post", "/people", { pin, name, groupId: null, level: "WORKER", shiftId: null, deviceIds: [], ...more });

const punch = (pin: string, time: string) =>
  prisma.punchRecord.create({
    data: {
      deviceId: device.id,
      devicePin: pin,
      punchTime: new Date(`${time}Z`),
      status: 255,
      verifyMode: 15,
      rawLine: "raw",
    },
  });
const onDevice = (pin: string, name: string, privilege = 0) =>
  prisma.deviceUser.create({ data: { deviceId: device.id, pin, name, privilege } });
const commands = async () =>
  (await prisma.deviceCommand.findMany({ where: { deviceId: device.id }, orderBy: { command: "asc" } })).map((c) =>
    c.command.replace("DATA UPDATE USERINFO ", "").replaceAll("\t", " ")
  );

const shift = (name: string, start: string, end: string, isDefault: boolean) => ({
  name,
  start,
  end,
  breakStart: null,
  breakEnd: null,
  fullDayHours: 8,
  halfDayHours: 4,
  graceMinutes: 10,
  weeklyOff: [0],
  isDefault,
});

beforeAll(async () => {
  company = await createCompany();
  other = await createCompany();
  admin = await createAdmin("COMPANY_ADMIN", company.id);
  superAdmin = await createAdmin("SUPER_ADMIN", null);
  const res = await call(admin, "patch", "/attendance/settings", {
    repeatMinutes: 5,
    holidays: [],
    shifts: [shift("Day shift", "07:00", "17:00", true), shift("Night shift", "19:00", "07:00", false)],
  });
  night = res.body.settings.shifts.find((s: { name: string }) => s.name === "Night shift").id;
});

beforeEach(async () => {
  const companyId = { in: [company.id, other.id] };
  await prisma.device.deleteMany({ where: { companyId } });
  await prisma.person.deleteMany({ where: { companyId } });
  await prisma.personGroup.deleteMany({ where: { companyId } });
  await prisma.shiftAssignment.deleteMany({ where: { companyId } });
  await prisma.attendanceLock.deleteMany({ where: { companyId } });
  device = await createDevice(company.id, { timezone: "Asia/Kolkata" });
  await prisma.device.update({ where: { id: device.id }, data: { label: "Gate", peopleLoadedAt: new Date() } });
});

afterAll(async () => {
  await cleanupAll();
});

describe("the download", () => {
  const download = (who: TestAdmin, query = "") => call(who, "get", `/people/export?${query}`);

  it("has everyone the filters match, with what is known about them", async () => {
    await save([
      { pin: "9", name: "Ravi Kumar", group: "Furnace", level: "Manager", shift: "Night shift" },
      { pin: "10", name: '=HYPERLINK("x"), Sita' },
      { pin: "11", name: "Left", group: "Furnace", shift: "Not tracked" },
    ]);
    await punch("9", "2026-12-24T19:04:30");
    const res = await download(admin);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers["content-disposition"]).toMatch(
      new RegExp(`filename="people-${company.slug}-\\d{4}-\\d\\d-\\d\\d.csv"`)
    );
    expect(res.text).toBe(
      "\uFEFFPIN,Name,Group,Level,Shift,On devices,Last punch\r\n" +
        "9,Ravi Kumar,Furnace,Manager,Night shift,Gate,2026-12-24 19:04\r\n" +
        `10,"'=HYPERLINK(""x""), Sita",,Worker,Day shift,,\r\n` +
        "11,Left,Furnace,Worker,Not tracked,,\r\n"
    );
    const pins = async (query: string) =>
      (await download(admin, query)).text
        .trim()
        .split("\r\n")
        .slice(1)
        .map((line) => line.split(",")[0]);
    expect(await pins("search=furn")).toEqual(["9", "11"]);
    expect(await pins("level=MANAGER")).toEqual(["9"]);
    expect(await pins("groupId=none")).toEqual(["10"]);
  });

  it("is one company's, whoever asks", async () => {
    await save([{ pin: "9", name: "Ravi Kumar" }]);
    expect((await download(superAdmin)).status).toBe(400);
    expect((await download(superAdmin, `companyId=${other.id}`)).text).not.toContain("Ravi");
    const otherAdmin = await createAdmin("COMPANY_ADMIN", other.id);
    expect((await download(otherAdmin, `companyId=${company.id}`)).text).not.toContain("Ravi");
  });

  it("changes nothing when it is imported again", async () => {
    await onDevice("007", "Bond, James");
    await onDevice("A-12", "  Double  space ");
    await onDevice("13", 'Quote "Q" Singh');
    await onDevice("14", "A name that is longer than the forty characters allowed here");
    await punch("99", "2026-12-24T07:00:00");
    await save([
      { pin: "21", name: "+Plus", group: "R & D, night", level: "Manager", shift: "Night shift" },
      { pin: "22", name: "सुनील यादव", shift: "Not tracked" },
      { pin: "23", name: "O'Neil; Pepe" },
    ]);
    const csv = (await download(admin)).text;
    const table = findColumns(readText(csv.replace("\uFEFF", "")));
    const lines = linesOf(table.rows, table.columns).map((l) => l.line);
    expect(lines).toHaveLength(8);
    const today = new Date().toISOString().slice(0, 10);
    const { lines: planned, newGroups } = await check(lines, { shiftsFrom: today });
    expect(planned.flatMap((l) => [...l.changes, ...l.problems])).toEqual([]);
    expect(planned.every((l) => !l.isNew)).toBe(true);
    expect(newGroups).toEqual([]);
  });
});

describe("importing a list", () => {
  it("adds people, updates others, makes new groups and leaves the rest alone", async () => {
    await addPerson("1", "Old Name");
    await save([{ pin: "2", name: "Sita Devi", group: "Rolling", level: "Manager", shift: "Night shift" }]);
    const list = [
      { pin: "1", name: "Ravi Kumar", group: "furnace", shift: "night SHIFT" },
      // Empty cells change nothing.
      { pin: "2", name: "Sita Devi" },
      { pin: "3", name: "Kiran\u00A0 Patil ", group: "Furnace", level: "worker" },
      { pin: "4", name: "Asha", group: "ROLLING", shift: "Day shift" },
    ];
    const plan = await check(list);
    expect(plan.newGroups).toEqual(["furnace"]);
    expect(plan.lines).toEqual([
      {
        pin: "1",
        name: "Ravi Kumar",
        isNew: false,
        changes: [
          { field: "name", from: "Old Name", to: "Ravi Kumar" },
          { field: "group", from: null, to: "furnace" },
          { field: "shift", from: "Day shift", to: "Night shift" },
        ],
        problems: [],
      },
      { pin: "2", name: "Sita Devi", isNew: false, changes: [], problems: [] },
      {
        pin: "3",
        name: "Kiran Patil",
        isNew: true,
        changes: [
          { field: "name", from: null, to: "Kiran Patil" },
          { field: "group", from: null, to: "furnace" },
          { field: "level", from: null, to: "Worker" },
        ],
        problems: [],
      },
      {
        pin: "4",
        name: "Asha",
        isNew: true,
        changes: [
          { field: "name", from: null, to: "Asha" },
          { field: "group", from: null, to: "Rolling" },
          { field: "shift", from: null, to: "Day shift" },
        ],
        problems: [],
      },
    ]);
    // Looking changes nothing.
    expect(await people()).toHaveLength(2);

    expect(await save(list)).toEqual({ added: 2, changed: 1, sent: { queued: 0, skipped: [] } });
    expect(await people()).toEqual([
      ["1", "Ravi Kumar", "furnace", "WORKER", "Night shift"],
      ["2", "Sita Devi", "Rolling", "MANAGER", "Night shift"],
      ["3", "Kiran Patil", "furnace", "WORKER", "Day shift"],
      ["4", "Asha", "Rolling", "WORKER", "Day shift"],
    ]);
    // Only shifts that differ get an entry, from the chosen day.
    const assigned = await prisma.shiftAssignment.findMany({
      where: { companyId: company.id },
      orderBy: { pin: "asc" },
    });
    expect(assigned.map((a) => [a.pin, a.fromDate.toISOString().slice(0, 10), a.shiftId])).toEqual([
      ["1", FROM, night],
      ["2", FROM, night],
    ]);
    // The same list again has nothing left to do.
    expect((await check(list)).lines.flatMap((l) => l.changes)).toEqual([]);
  });

  it("takes people out of a group or off the shifts only when the list says so", async () => {
    await save([{ pin: "1", name: "Ravi", group: "Furnace", shift: "Night shift" }]);
    expect(await save([{ pin: "1", group: "No group", shift: "not tracked" }])).toMatchObject({ added: 0, changed: 1 });
    expect(await people()).toEqual([["1", "Ravi", null, "WORKER", null]]);
    expect(await save([{ pin: "1", shift: "Day shift" }])).toMatchObject({ changed: 1 });
    expect(await people()).toEqual([["1", "Ravi", null, "WORKER", "Day shift"]]);
  });

  it("finds people whichever way the PIN is written", async () => {
    await onDevice("12", "Ravi");
    await onDevice("0013", "Sita");
    await onDevice("14", "Fourteen");
    await onDevice("014", "Another");
    await onDevice("K9", "Dog");
    const { lines } = await check([
      { pin: "0012", name: "a" },
      { pin: "13.0", name: "b" },
      { pin: "014", name: "c" },
      { pin: "14", name: "d" },
      { pin: " k9", name: "e" },
      { pin: "K9 ", name: "f" },
      { pin: "00021", name: "g" },
    ]);
    expect(lines.map((l) => [l.pin, l.isNew, l.problems.length])).toEqual([
      ["12", false, 0],
      ["0013", false, 0],
      ["014", false, 0],
      ["14", false, 0],
      ["k9", true, 1],
      ["K9", false, 0],
      ["21", true, 0],
    ]);
    // Two people share the number, so the list has to be exact.
    expect((await check([{ pin: "0014", name: "x" }])).lines[0]).toMatchObject({ pin: "14", isNew: true });
  });

  it("says what is wrong with a row and imports the others", async () => {
    await addPerson("5", "Ravi Kumar");
    const list = [
      { pin: "1", name: "Twice" },
      { pin: "01", name: "Twice again" },
      { pin: "Total", name: "57" },
      { pin: "1.2E+08", name: "Shortened" },
      { pin: "1234567890", name: "Too long" },
      { pin: "0", name: "Nought" },
      { pin: "6" },
      { group: "Furnace" },
      { name: "No PIN" },
      { name: "ravi kumar" },
      { pin: "7", name: "x".repeat(41), group: "y".repeat(51), level: "Boss", shift: "Evening" },
      { pin: "8", name: "????? ????" },
      { pin: "9", name: "Good", group: "Rolling" },
    ];
    expect(await problemsOf(list)).toEqual([
      ["PIN 1 is in the list 2 times"],
      ["PIN 1 is in the list 2 times"],
      [`PIN "Total" can't be used. It has to be a number of 1 to 9 digits`],
      ["The spreadsheet has shortened this PIN to 1.2E+08. Format the column as a whole number"],
      [`PIN "1234567890" can't be used. It has to be a number of 1 to 9 digits`],
      [`PIN "0" can't be used. It has to be a number of 1 to 9 digits`],
      ["Fill in the name"],
      ["There is no PIN and no name"],
      ["There is no PIN"],
      ["ravi kumar is already here with PIN 5. Fill in the PIN, or a new one for someone else"],
      [
        "The name is longer than 40 characters",
        "The group is longer than 50 characters",
        `Level "Boss" has to be Worker or Manager`,
        `There is no shift called "Evening". Add it under Attendance > Shifts & rules, or leave the shift column out`,
      ],
      ["This name lost its letters in the CSV file. Use the Excel file (.xlsx)"],
      [],
    ]);
    expect((await check(list)).newGroups).toEqual(["Rolling"]);
    expect(await save(list)).toMatchObject({ added: 1, changed: 0 });
    expect((await people()).map((p) => p[1])).toEqual(["Ravi Kumar", "Good"]);
  });

  it("gives people without a PIN the next free ones, if asked to", async () => {
    await onDevice("40", "Highest");
    const list = [{ name: "Asha" }, { pin: "52", name: "Has one" }, { name: "Kiran", shift: "Night shift" }];
    const { lines } = await check(list, { freePins: true });
    expect(lines.map((l) => l.pin)).toEqual(["53", "52", "54"]);
    expect(await save(list, { freePins: true })).toMatchObject({ added: 3 });
    expect((await people()).map(([pin, name, , , at]) => [pin, name, at])).toEqual([
      ["40", "Highest", "Day shift"],
      ["52", "Has one", "Day shift"],
      ["53", "Asha", "Day shift"],
      ["54", "Kiran", "Night shift"],
    ]);
    // Not a second time, whatever the box says.
    expect((await problemsOf(list, { freePins: true })).map((p) => p.length)).toEqual([1, 0, 1]);

    await addPerson("999999999", "The last");
    expect(await problemsOf([{ name: "New" }], { freePins: true })).toEqual([["There is no free PIN left"]]);
  });

  it("copes with whatever is in the cells", async () => {
    const list = [
      { pin: "\0", name: "\0" },
      { pin: "1\0", name: "Ra\0vi", group: "\u202Ex" },
      { pin: "2", name: "__proto__", group: "constructor", shift: "__proto__" },
      { pin: "3", name: "constructor", group: "__proto__" },
      { pin: "4", name: `${"\u{1F600}".repeat(3)}\uD83D` },
      { pin: "5", name: "'; DROP TABLE people; --" },
    ];
    expect((await problemsOf(list)).map((p) => p.length)).toEqual([1, 0, 1, 0, 0, 0]);
    expect(await save(list)).toMatchObject({ added: 4 });
    expect((await people()).map((p) => p.slice(0, 3))).toEqual([
      ["1", "Ra vi", "\u202Ex"],
      ["3", "constructor", "__proto__"],
      ["4", "\u{1F600}\u{1F600}\u{1F600}", null],
      ["5", "'; DROP TABLE people; --", null],
    ]);
  });

  it("saves only what was shown", async () => {
    const list = body([{ pin: "1", name: "Ravi", group: "Furnace" }]);
    const { key } = await check([{ pin: "1", name: "Ravi", group: "Furnace" }]);
    const send = (more: object) => call(admin, "post", "/people/import", { ...list, key, deviceIds: [], ...more });
    expect((await send({ key: "x" })).status).toBe(409);
    expect((await send({ shiftsFrom: "2026-12-11" })).status).toBe(409);
    expect((await send(body([{ pin: "1", name: "Sita", group: "Furnace" }]))).status).toBe(409);
    // PIN 1 turns out to be someone else's.
    await onDevice("1", "Gopal");
    const late = await send({});
    expect([late.status, late.body.error]).toEqual([
      409,
      "Something has changed since the list was checked. Look at it again.",
    ]);
    expect(await people()).toEqual([["1", "Gopal", null, "WORKER", "Day shift"]]);
    expect(await prisma.personGroup.count({ where: { companyId: company.id } })).toBe(0);

    // Two at once: one is saved, and the other finds it done.
    const again = await check([{ pin: "2", name: "Asha", group: "Office" }]);
    const both = { ...body([{ pin: "2", name: "Asha", group: "Office" }]), key: again.key, deviceIds: [] };
    const results = await Promise.all([1, 2, 3].map(() => call(admin, "post", "/people/import", both)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
  });

  it("sends new people to the chosen device, and a new name only where they are", async () => {
    const second = await createDevice(company.id, { timezone: "Asia/Kolkata" });
    await prisma.device.update({ where: { id: second.id }, data: { peopleLoadedAt: new Date() } });
    await onDevice("1", "RAVI");
    await onDevice("2", "Sita");
    await onDevice("3", "Boss", 14);
    await addPerson("4", "Never sent");
    const list = [
      { pin: "1", name: "Ravi Kumar" },
      { pin: "2", name: "Sita", group: "Office" },
      { pin: "3", name: "The Boss" },
      { pin: "4", name: "Still not there" },
      { pin: "5", name: "New" },
    ];
    const { sent } = await save(list, {}, [device.id, second.id]);
    expect(sent).toEqual({ queued: 3, skipped: [{ pin: "3", device: "Gate", reason: "ADMIN" }] });
    expect(await commands()).toEqual(["PIN=1 Name=Ravi Kumar Pri=0", "PIN=5 Name=New Pri=0"]);
    expect(await prisma.deviceCommand.count({ where: { deviceId: second.id } })).toBe(1);
  });

  it("doesn't store the device's own name a second time", async () => {
    await onDevice("1", "Ravi");
    await save([{ pin: "1", name: "Ravi K" }]);
    await save([{ pin: "1", name: "Ravi", group: "Furnace" }]);
    await prisma.deviceUser.updateMany({ where: { deviceId: device.id, pin: "1" }, data: { name: "Ravi Kumar" } });
    expect(await people()).toEqual([["1", "Ravi Kumar", "Furnace", "WORKER", "Day shift"]]);
  });

  it("can't change shifts inside a locked month", async () => {
    await prisma.attendanceLock.create({
      data: { companyId: company.id, month: new Date("2026-11-01"), lockedBy: "x", lockedAt: new Date() },
    });
    await addPerson("1", "Ravi");
    const list = [
      { pin: "1", name: "Ravi", shift: "Night shift" },
      { pin: "2", name: "Sita", shift: "Day shift" },
      { pin: "3", name: "Asha", group: "Office" },
    ];
    expect(await problemsOf(list, { shiftsFrom: "2026-11-20" })).toEqual([
      ["November 2026 is locked. Choose a date from 1 December 2026 on, or unlock it first."],
      [],
      [],
    ]);
    expect(await problemsOf(list, { shiftsFrom: "2026-12-01" })).toEqual([[], [], []]);
  });

  it("stops at 2,000 people and 200 groups", async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => ({
      pin: String(i + 1),
      name: `सुनील कुमार यादव ${i}`,
      group: `Group ${i % 200}`,
      level: "Worker",
      shift: i % 2 ? "Night shift" : "Day shift",
    }));
    expect(await save(lines)).toMatchObject({ added: 2000, changed: 0 });
    expect(await prisma.shiftAssignment.count({ where: { companyId: company.id } })).toBe(1000);
    // Everyone gets a new name and shift: the slowest case.
    const renamed = lines.map((l) => ({ ...l, name: `${l.name}!`, shift: "Night shift" }));
    expect(await save(renamed)).toMatchObject({ added: 0, changed: 2000 });

    const more = await call(admin, "post", "/people/import/check", body([...lines, { pin: "9001", name: "One more" }]));
    expect([more.status, more.body.error]).toEqual([400, "Import at most 2000 people at a time"]);
    // The names taken for groups, for example.
    const wrongColumn = await check([
      { pin: "1", group: "One more group" },
      { pin: "2", name: "Fine" },
    ]);
    expect(wrongColumn.lines[0].problems).toEqual(["This list would make 201 groups. A company can have 200"]);
    expect(wrongColumn.newGroups).toEqual([]);
    expect(wrongColumn.lines[1].problems).toEqual([]);
  }, 60_000);

  it("only ever reaches the admin's own company", async () => {
    const list = { ...body([{ pin: "1", name: "Ravi" }]), companyId: other.id };
    const { key } = (await call(admin, "post", "/people/import/check", list)).body;
    await call(admin, "post", "/people/import", { ...list, key, deviceIds: [] });
    expect(await prisma.person.count({ where: { companyId: other.id } })).toBe(0);
    expect(await people()).toHaveLength(1);

    const without = await call(superAdmin, "post", "/people/import/check", body([{ pin: "1", name: "Ravi" }]));
    expect(without.status).toBe(400);
    expect((await call(superAdmin, "post", "/people/import/check", list)).status).toBe(200);
  });
});
