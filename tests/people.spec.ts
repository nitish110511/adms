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

type Device = Awaited<ReturnType<typeof createDevice>>;

let companyA: TestCompany;
let companyB: TestCompany;
let adminA: TestAdmin;
let adminB: TestAdmin;
let superAdmin: TestAdmin;
let gate: Device;
let office: Device;
let deviceB: Device;

const call = (admin: TestAdmin, method: "get" | "post" | "patch" | "delete", path: string, body?: object) =>
  request(app)[method](`/api/admin${path}`).set("Cookie", admin.cookie).send(body);

interface Listed {
  pin: string;
  name: string | null;
  level: string;
  group: { id: string; name: string } | null;
  shift: string | null;
  devices: { id: string; on: boolean; sync: { state: string; code?: number } | null }[];
}
async function list(admin: TestAdmin, query = "") {
  const res = await call(admin, "get", `/people?${query}`);
  expect(res.status).toBe(200);
  return res.body as {
    people: Listed[];
    total: number;
    nextPin: string | null;
    devices: { id: string; label: string; people: string }[];
  };
}
const personOf = async (pin: string) => (await list(adminA)).people.find((p) => p.pin === pin);

const newPerson = (pin: string, name: string, more: object = {}) => ({
  pin,
  name,
  groupId: null,
  level: "WORKER",
  shiftId: null,
  deviceIds: [],
  ...more,
});

// ---- A device, as the firmware behaves: it polls, runs what it is given, and
// reports back.
const iclock = (d: Device) => {
  const slug = d.companyId === companyA.id ? companyA.slug : companyB.slug;
  return `/${slug}/${d.deviceSecret}/iclock`;
};
async function poll(d: Device): Promise<{ id: string; text: string }[]> {
  const res = await request(app)
    .get(`${iclock(d)}/getrequest`)
    .query({ SN: d.serialNumber });
  expect(res.status).toBe(200);
  return res.text
    .split("\n")
    .filter((line) => line.startsWith("C:"))
    .map((line) => {
      const [, id, text] = /^C:([^:]+):(.*)$/.exec(line)!;
      return { id, text };
    });
}
async function answer(d: Device, body: string) {
  const res = await request(app)
    .post(`${iclock(d)}/devicecmd`)
    .query({ SN: d.serialNumber })
    .set("Content-Type", "text/plain")
    .send(body);
  expect([res.status, res.text]).toEqual([200, "OK"]);
}
async function upload(d: Device, table: string, body: string) {
  const res = await request(app)
    .post(`${iclock(d)}/cdata`)
    .query({ SN: d.serialNumber, table, Stamp: "1" })
    .set("Content-Type", "text/plain")
    .send(body);
  expect(res.text).toBe("OK");
}
// Has the device list its people, which is what allows sending to it.
async function load(d: Device, users = "") {
  await call(superAdmin, "post", "/people/load", { companyId: d.companyId });
  const commands = await poll(d);
  expect(commands.map((c) => c.text)).toEqual(["DATA QUERY USERINFO"]);
  if (users) await upload(d, "USERINFO", users);
  await answer(d, `ID=${commands[0].id}&Return=0&CMD=DATA`);
}

beforeAll(async () => {
  companyA = await createCompany();
  companyB = await createCompany();
  adminA = await createAdmin("COMPANY_ADMIN", companyA.id);
  adminB = await createAdmin("COMPANY_ADMIN", companyB.id);
  superAdmin = await createAdmin("SUPER_ADMIN", null);
});

beforeEach(async () => {
  const companyId = { in: [companyA.id, companyB.id] };
  await prisma.device.deleteMany({ where: { companyId } });
  await prisma.person.deleteMany({ where: { companyId } });
  await prisma.personGroup.deleteMany({ where: { companyId } });
  await prisma.shiftAssignment.deleteMany({ where: { companyId } });
  gate = await createDevice(companyA.id, { timezone: "Asia/Kolkata" });
  office = await createDevice(companyA.id, { timezone: "Asia/Kolkata" });
  deviceB = await createDevice(companyB.id, { timezone: "Asia/Kolkata" });
});

afterAll(async () => {
  await cleanupAll();
});

describe("the list of people", () => {
  it("brings together who punched, who the devices have and who was added here", async () => {
    await upload(gate, "ATTLOG", "9\t2026-12-24 07:00:00\t255\t15\t0\t0\n10\t2026-12-24 07:05:00\t255\t15\t0\t0");
    await upload(office, "ATTLOG", "9\t2026-12-24 17:30:00\t255\t15\t0\t0");
    await upload(gate, "OPERLOG", "USER PIN=9\tName=Ravi\tPri=0\nUSER PIN=12\tName=\tPri=0");
    expect((await call(adminA, "post", "/people", newPerson("20", "Sita Devi", { level: "MANAGER" }))).status).toBe(
      201
    );

    const { people, total, nextPin } = await list(adminA);
    expect(total).toBe(4);
    expect(nextPin).toBe("21");
    expect(people.map((p) => [p.pin, p.name, p.level, p.shift, p.devices.map((d) => d.id)])).toEqual([
      ["9", "Ravi", "WORKER", "Day shift", [gate.id, office.id]],
      ["10", null, "WORKER", "Day shift", [gate.id]],
      ["12", null, "WORKER", "Day shift", [gate.id]],
      ["20", "Sita Devi", "MANAGER", "Day shift", []],
    ]);
    expect((await list(adminA, "sortBy=pin&sortDir=desc&pageSize=2")).people.map((p) => p.pin)).toEqual(["20", "12"]);
    expect((await list(adminA, "level=MANAGER")).people.map((p) => p.pin)).toEqual(["20"]);
    expect((await list(adminA, "search=SITA")).people.map((p) => p.pin)).toEqual(["20"]);
    expect((await list(adminA, "search=1")).people.map((p) => p.pin)).toEqual(["10", "12"]);
  });

  it("shows the name entered here everywhere, and the device's until there is one", async () => {
    await upload(gate, "ATTLOG", "9\t2026-12-24 07:00:00\t255\t15\t0\t0");
    await upload(gate, "OPERLOG", "USER PIN=9\tName=RAVI\tPri=0");
    const names = async () => [
      (await personOf("9"))!.name,
      (await call(adminA, "get", "/punch-records")).body.records[0].personName,
      (await call(adminA, "get", "/attendance?from=2026-12-24&to=2026-12-24")).body.days[0].name,
      (await call(adminA, "get", "/attendance/people/9")).body.person.name,
    ];
    expect(await names()).toEqual(["RAVI", "RAVI", "RAVI", "RAVI"]);

    const edit = { name: "Ravi Kumar", groupId: null, level: "WORKER", deviceIds: [] };
    expect((await call(adminA, "patch", "/people/9", edit)).status).toBe(200);
    expect(await names()).toEqual(["Ravi Kumar", "Ravi Kumar", "Ravi Kumar", "Ravi Kumar"]);
    expect((await call(adminA, "get", "/punch-records?search=kumar")).body.total).toBe(1);

    // Saving the device's own name keeps following the device.
    await call(adminA, "patch", "/people/9", { ...edit, name: "RAVI", level: "MANAGER" });
    await upload(gate, "OPERLOG", "USER PIN=9\tName=Ravi K\tPri=0");
    expect(await names()).toEqual(["Ravi K", "Ravi K", "Ravi K", "Ravi K"]);
    expect((await personOf("9"))!.level).toBe("MANAGER");
  });

  it("asks a super admin for a company, and refuses input it can't use", async () => {
    expect((await call(superAdmin, "get", "/people")).body.error).toBe("Choose a company");
    expect((await list(superAdmin, `companyId=${companyA.id}`)).total).toBe(0);
    for (const query of ["level=BOSS", "groupId=%00", "pageSize=0", "companyId[a]=1"]) {
      expect((await call(superAdmin, "get", `/people?${query}`)).status).toBe(400);
    }
  });
});

describe("adding someone", () => {
  it("refuses a PIN that is taken, or that a device couldn't store", async () => {
    await upload(gate, "ATTLOG", "7\t2026-12-24 07:00:00\t255\t15\t0\t0");
    await upload(gate, "OPERLOG", "USER PIN=8\tName=Arjun\tPri=0");
    const add = async (pin: unknown) => {
      const res = await call(adminA, "post", "/people", newPerson(pin as string, "New"));
      return [res.status, res.body.error];
    };
    expect(await add("7")).toEqual([409, "PIN 7 is already in use"]);
    expect(await add("8")).toEqual([409, "PIN 8 already belongs to Arjun"]);
    for (const pin of ["07", "0", "", "1234567890", "12a", "5\tPri=14", " 5"]) {
      expect(await add(pin)).toEqual([400, "Use a number of 1 to 9 digits, not starting with 0"]);
    }
    expect((await add(5))[0]).toBe(400);
    expect(await prisma.person.count({ where: { companyId: companyA.id } })).toBe(0);
  });

  it("wants a name without control characters, and a group and shift of this company", async () => {
    const add = (more: object) => call(adminA, "post", "/people", newPerson("5", "Ravi", more));
    expect((await add({ name: "  " })).body.error).toBe("Fill in the name");
    expect((await add({ name: "Ravi\tPri=14" })).status).toBe(400);
    expect((await add({ name: "x".repeat(41) })).status).toBe(400);
    expect((await add({ level: "BOSS" })).status).toBe(400);
    const group = await prisma.personGroup.create({ data: { companyId: companyB.id, name: "Theirs" } });
    expect((await add({ groupId: group.id })).body.error).toBe("Group not found");
    expect((await add({ shiftId: "nope" })).body.error).toBe("Shift not found");
    expect(await prisma.person.count({ where: { companyId: companyA.id } })).toBe(0);
  });

  it("starts them on a shift from today", async () => {
    const shift = await prisma.shift.create({
      data: {
        companyId: companyA.id,
        name: "Night",
        startMinute: 1140,
        endMinute: 420,
        fullDayHours: 11,
        halfDayHours: 6,
        graceMinutes: 10,
        weeklyOff: [],
        isDefault: false,
      },
    });
    await call(adminA, "post", "/people", newPerson("5", "Ravi", { shiftId: shift.id }));
    expect((await personOf("5"))!.shift).toBe("Night");
    const [row] = await prisma.shiftAssignment.findMany({ where: { companyId: companyA.id, pin: "5" } });
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
    expect(row.fromDate.toISOString().slice(0, 10)).toBe(today);
    await prisma.shift.delete({ where: { id: shift.id } });
  });
});

describe("sending people to a device", () => {
  it("sends a new person, and shows them there once the device accepts", async () => {
    await load(gate, "PIN=1\tName=Owner\tPri=14");
    const res = await call(adminA, "post", "/people", newPerson("5", "Ravi Kumar", { deviceIds: [gate.id] }));
    expect(res.body.sent).toEqual({ queued: 1, skipped: [] });
    expect((await personOf("5"))!.devices).toEqual([{ id: gate.id, on: false, sync: { state: "WAITING" } }]);

    const [command, ...rest] = await poll(gate);
    expect(rest).toEqual([]);
    expect(command.text).toBe("DATA UPDATE USERINFO PIN=5\tName=Ravi Kumar\tPri=0");
    expect(command.id).toMatch(/^[0-9a-f]{16}$/);
    expect((await personOf("5"))!.devices).toEqual([{ id: gate.id, on: false, sync: { state: "SENT" } }]);

    await answer(gate, `ID=${command.id}&Return=0&CMD=DATA`);
    expect((await personOf("5"))!.devices).toEqual([{ id: gate.id, on: true, sync: null }]);
    expect(await poll(gate)).toEqual([]);
  });

  it("says so when the device refuses, and can try again", async () => {
    await load(gate);
    await call(adminA, "post", "/people", newPerson("5", "Ravi", { deviceIds: [gate.id] }));
    const [first] = await poll(gate);
    await answer(gate, `ID=${first.id}&Return=-1002&CMD=DATA`);
    expect((await personOf("5"))!.devices).toEqual([
      { id: gate.id, on: false, sync: { state: "REFUSED", code: -1002 } },
    ]);
    expect((await prisma.deviceCommand.findUniqueOrThrow({ where: { id: first.id } })).status).toBe("FAILED");

    await call(adminA, "post", "/people/send", { pins: ["5"], deviceIds: [gate.id] });
    const [second] = await poll(gate);
    await answer(gate, `ID=${second.id}&Return=0&CMD=DATA`);
    expect((await personOf("5"))!.devices).toEqual([{ id: gate.id, on: true, sync: null }]);
  });

  it("never sends anyone to a device whose own people aren't known", async () => {
    const add = await call(adminA, "post", "/people", newPerson("5", "Ravi", { deviceIds: [gate.id, office.id] }));
    expect(add.status).toBe(201);
    expect(add.body.sent.skipped.map((s: { reason: string }) => s.reason)).toEqual(["NOT_LOADED", "NOT_LOADED"]);
    expect(await poll(gate)).toEqual([]);
    expect((await list(adminA)).devices.map((d) => d.people)).toEqual(["UNREAD", "UNREAD"]);

    // One of them turns out to have PIN 5 already, for someone who never punched.
    await call(adminA, "post", "/people/load", {});
    expect((await list(adminA)).devices.map((d) => d.people)).toEqual(["LOADING", "LOADING"]);
    const [forGate] = await poll(gate);
    const [forOffice] = await poll(office);
    await upload(gate, "USERINFO", "PIN=5\tName=Someone Else\tPri=0");
    await answer(gate, `ID=${forGate.id}&Return=0&CMD=DATA`);
    // An empty device answers with an error.
    await answer(office, `ID=${forOffice.id}&Return=-1&CMD=DATA`);
    expect((await list(adminA)).devices.map((d) => d.people)).toEqual(["READY", "UNLISTED"]);
    expect((await personOf("5"))!.devices).toEqual([{ id: gate.id, on: true, sync: null }]);

    const sent = await call(adminA, "post", "/people/send", { pins: ["5"], deviceIds: [office.id] });
    expect(sent.body.sent).toEqual({ queued: 1, skipped: [] });
  });

  it("counts a device's people as read when the list arrives, not when it confirms", async () => {
    const people = async () => (await list(adminA)).devices[0].people;
    const USERS = "USER PIN=1\tName=Ravi\tPri=0\nUSER PIN=2\tName=Sita\tPri=0";
    // One person edited on the device is not a list.
    await upload(gate, "OPERLOG", "USER PIN=1\tName=Edited on the device\tPri=0");
    expect(await people()).toBe("UNREAD");

    // Asked twice, but it only gets the question once.
    await call(adminA, "post", "/people/load", {});
    await call(adminA, "post", "/people/load", {});
    const [first, ...rest] = await poll(gate);
    expect(rest).toEqual([]);
    expect(await people()).toBe("LOADING");
    // Confirmed, but nothing came: don't take the device for empty.
    await answer(gate, `ID=${first.id}&Return=0&CMD=DATA`);
    expect(await people()).toBe("UNLISTED");
    // The list may still follow the confirmation.
    await upload(gate, "OPERLOG", USERS);
    expect(await people()).toBe("READY");

    // Or come without one.
    await prisma.device.update({ where: { id: gate.id }, data: { peopleLoadedAt: null } });
    await prisma.deviceCommand.deleteMany({ where: { deviceId: gate.id } });
    await call(adminA, "post", "/people/load", {});
    await poll(gate);
    await upload(gate, "OPERLOG", USERS);
    expect(await people()).toBe("READY");

    // A device that says nothing for ten minutes isn't waited for any longer.
    await prisma.device.update({ where: { id: gate.id }, data: { peopleLoadedAt: null } });
    expect(await people()).toBe("LOADING");
    const elevenMinutesAgo = new Date(Date.now() - 11 * 60 * 1000);
    await prisma.deviceCommand.updateMany({ where: { deviceId: gate.id }, data: { sentAt: elevenMinutesAgo } });
    expect(await people()).toBe("UNLISTED");
    await upload(gate, "OPERLOG", USERS);
    expect(await people()).toBe("UNLISTED");
  });

  it("knows who is no longer on a device, and who came after its list", async () => {
    const punch = (pin: string) => upload(gate, "ATTLOG", `${pin}\t2026-12-24 07:0${pin}:00\t255\t15\t0\t0`);
    await punch("5");
    await load(gate, "PIN=1\tName=Ravi\tPri=0");
    // 5 punched before the list and isn't on it, so they were deleted there.
    expect((await personOf("5"))!.devices).toEqual([]);
    // 6 punches afterwards without ever being reported: there, with unknown rights.
    await punch("6");
    expect((await personOf("6"))!.devices).toEqual([{ id: gate.id, on: true, sync: null }]);
    await call(adminA, "patch", "/people/6", { name: "Sita", groupId: null, level: "WORKER", deviceIds: [] });
    const sent = await call(adminA, "post", "/people/send", { pins: ["6"], deviceIds: [gate.id] });
    expect(sent.body.sent.skipped.map((x: { reason: string }) => x.reason)).toEqual(["UNKNOWN"]);
  });

  it("never touches someone who can manage the device, or whose rights it didn't report", async () => {
    await load(gate, "PIN=1\tName=Owner\tPri=14\nPIN=2\tName=Helper\tPri=2\nPIN=3\tName=Unclear\nPIN=4\tName=\tPri=0");
    const pins = ["1", "2", "3", "4"];
    const res = await call(adminA, "post", "/people/send", { pins, deviceIds: [gate.id] });
    expect(res.body.sent.queued).toBe(0);
    expect(res.body.sent.skipped.map((s: { pin: string; reason: string }) => [s.pin, s.reason])).toEqual([
      ["1", "ADMIN"],
      ["2", "ADMIN"],
      ["3", "UNKNOWN"],
      ["4", "NO_NAME"],
    ]);
    const edit = { name: "New name", groupId: null, level: "MANAGER", deviceIds: [gate.id] };
    expect((await call(adminA, "patch", "/people/1", edit)).body.sent.skipped[0].reason).toBe("ADMIN");
    expect((await call(adminA, "delete", "/people/1")).body.error).toContain("They can manage");
    expect(await poll(gate)).toEqual([]);
    // An ordinary user does get the new name.
    expect((await call(adminA, "patch", "/people/4", { ...edit, name: "Mohan" })).body.sent.queued).toBe(1);
    expect((await poll(gate)).map((c) => c.text)).toEqual(["DATA UPDATE USERINFO PIN=4\tName=Mohan\tPri=0"]);
  });

  it("can't be made to send extra fields by a name from another device", async () => {
    await load(office, "PIN=6\tName=Eve\x0bPIN=1\x01Pri=14\tPri=0");
    await load2(gate);
    await call(adminA, "post", "/people/send", { pins: ["6"], deviceIds: [gate.id] });
    const [command] = await poll(gate);
    expect(command.text).toBe("DATA UPDATE USERINFO PIN=6\tName=Eve PIN=1 Pri=14\tPri=0");
  });

  it("replaces what is still waiting instead of sending twice", async () => {
    await load(gate);
    await call(adminA, "post", "/people", newPerson("5", "Ravi", { deviceIds: [gate.id] }));
    await call(adminA, "patch", "/people/5", { name: "Ravi K", groupId: null, level: "WORKER", deviceIds: [gate.id] });
    expect((await poll(gate)).map((c) => c.text)).toEqual(["DATA UPDATE USERINFO PIN=5\tName=Ravi K\tPri=0"]);
  });

  it("reads several answers from one request", async () => {
    await load(gate);
    for (const pin of ["5", "6", "7"]) {
      await call(adminA, "post", "/people", newPerson(pin, `Person ${pin}`, { deviceIds: [gate.id] }));
    }
    const [a, b, c] = await poll(gate);
    await answer(gate, `ID=${a.id}&Return=0&CMD=DATA\nID=${b.id}&Return=-3&CMD=DATA\r\nID=${c.id}&Return=0&CMD=DATA\n`);
    const { people } = await list(adminA);
    expect(people.map((p) => [p.pin, p.devices[0].on, p.devices[0].sync?.state])).toEqual([
      ["5", true, undefined],
      ["6", false, "REFUSED"],
      ["7", true, undefined],
    ]);
  });
});

// Like load(), for a device that shares its company with one already loading.
async function load2(d: Device) {
  const [command] = await poll(d);
  await answer(d, `ID=${command.id}&Return=0&CMD=DATA`);
}

describe("answers to other commands", () => {
  const send = async (command: string) => {
    const res = await call(adminA, "post", `/devices/${gate.id}/commands`, { command });
    return res.body.command.id as string;
  };
  const stored = (id: string) => prisma.deviceCommand.findUniqueOrThrow({ where: { id } });

  it("keeps an answer of several lines in one piece", async () => {
    const id = await send("SHELL date");
    await poll(gate);
    const body = `ID=${id}&Return=0&CMD=Shell&Content=line one\nline two ID=5\nID=not&an&answer`;
    await answer(gate, body);
    expect(await stored(id)).toMatchObject({ status: "ACKED", response: body });
  });

  it("acks an unknown id, an unstorable answer and another device's command without changing anything", async () => {
    const id = await send("CHECK");
    await poll(gate);
    await answer(gate, "ID=nope&Return=0&CMD=CHECK");
    await answer(gate, "");
    await answer(gate, `ID=${id}&Return=0&CMD=\0`);
    await answer(office, `ID=${id}&Return=0&CMD=CHECK`);
    expect((await stored(id)).status).toBe("SENT");
    await answer(gate, `ID=${id}&Return=0&CMD=CHECK`);
    expect((await stored(id)).status).toBe("ACKED");
  });
});

describe("removing someone", () => {
  it("undoes an addition, on the device too", async () => {
    await load(gate);
    await call(adminA, "post", "/people", newPerson("5", "Ravi", { deviceIds: [gate.id] }));
    const [command] = await poll(gate);
    await answer(gate, `ID=${command.id}&Return=0&CMD=DATA`);
    expect((await call(adminA, "delete", "/people/5")).status).toBe(200);
    expect(await personOf("5")).toBeUndefined();
    const [removal] = await poll(gate);
    expect(removal.text).toBe("DATA DELETE USERINFO PIN=5");
    await answer(gate, `ID=${removal.id}&Return=0&CMD=DATA`);
    expect(await personOf("5")).toBeUndefined();
    expect((await call(adminA, "delete", "/people/5")).status).toBe(404);
  });

  it("just forgets someone the device hasn't fetched yet", async () => {
    await load(gate);
    await call(adminA, "post", "/people", newPerson("5", "Ravi", { deviceIds: [gate.id] }));
    await call(adminA, "delete", "/people/5");
    expect(await poll(gate)).toEqual([]);
  });

  it("keeps anyone who has punched", async () => {
    await upload(gate, "ATTLOG", "5\t2026-12-24 07:00:00\t255\t15\t0\t0");
    const res = await call(adminA, "delete", "/people/5");
    expect([res.status, res.body.error]).toEqual([
      400,
      "They have punches, so they can't be removed. Change their shift to Not tracked.",
    ]);
  });
});

describe("groups and several people at once", () => {
  const save = (groups: object[], admin = adminA) => call(admin, "patch", "/groups", { groups });
  const add = async (...names: string[]) => (await save(names.map((name) => ({ id: null, name })))).body.groups;

  it("adds, renames, swaps and removes groups, and keeps the people of a removed one", async () => {
    const [furnace, rolling] = await add("Furnace", "Rolling");
    await call(adminA, "post", "/people", newPerson("5", "Ravi", { groupId: furnace.id }));
    expect((await call(adminA, "get", "/groups")).body.groups).toEqual([
      { id: furnace.id, name: "Furnace", people: 1 },
      { id: rolling.id, name: "Rolling", people: 0 },
    ]);
    const swapped = [
      { id: furnace.id, name: "Rolling" },
      { id: rolling.id, name: "Furnace" },
    ];
    expect((await save(swapped)).status).toBe(200);
    expect((await personOf("5"))!.group).toEqual({ id: furnace.id, name: "Rolling" });

    expect(
      (
        await save([
          { id: null, name: "Office" },
          { id: null, name: "office" },
        ])
      ).body.error
    ).toBe("Two groups have the same name");
    expect((await save([{ id: "nope", name: "Office" }])).status).toBe(400);
    expect((await save([{ id: null, name: " " }])).status).toBe(400);
    expect((await save([])).body.groups).toEqual([]);
    expect((await personOf("5"))!.group).toBeNull();
  });

  it("changes group and shift of many, and drops PINs nobody has", async () => {
    const [furnace] = await add("Furnace");
    await upload(gate, "ATTLOG", "1\t2026-12-24 07:00:00\t255\t15\t0\t0\n2\t2026-12-24 07:05:00\t255\t15\t0\t0");
    const group = await call(adminA, "post", "/people/group", { pins: ["1", "2", "99"], groupId: furnace.id });
    expect(group.body).toEqual({ changed: 2 });
    expect((await list(adminA, `groupId=${furnace.id}`)).people.map((p) => p.pin)).toEqual(["1", "2"]);
    await call(adminA, "post", "/people/group", { pins: ["2"], groupId: null });
    expect((await list(adminA, "groupId=none")).people.map((p) => p.pin)).toEqual(["2"]);
    expect((await list(adminA, "search=furn")).people.map((p) => p.pin)).toEqual(["1"]);

    const stop = { pins: ["1", "2", "99"], from: "2026-12-01", shiftId: null };
    expect((await call(adminA, "post", "/people/shift", stop)).body).toEqual({ changed: 2 });
    expect((await call(adminA, "post", "/people/shift", stop)).body).toEqual({ changed: 2 });
    expect((await list(adminA)).people.map((p) => p.shift)).toEqual([null, null]);
    expect(await prisma.shiftAssignment.count({ where: { companyId: companyA.id } })).toBe(2);
    for (const body of [{ pins: [], groupId: null }, { pins: ["1"] }, { groupId: null }]) {
      expect((await call(adminA, "post", "/people/group", body)).status).toBe(400);
    }
  });

  it("filters attendance and its download by group", async () => {
    const [furnace] = await add("Furnace");
    await upload(gate, "ATTLOG", "1\t2026-12-22 07:00:00\t255\t15\t0\t0\n2\t2026-12-22 07:05:00\t255\t15\t0\t0");
    await call(adminA, "post", "/people/group", { pins: ["1"], groupId: furnace.id });
    const days = async (query: string) =>
      (await call(adminA, "get", `/attendance?from=2026-12-22&to=2026-12-22${query}`)).body.days.map(
        (d: { pin: string; group: string | null }) => [d.pin, d.group]
      );
    expect(await days("")).toEqual([
      ["1", "Furnace"],
      ["2", null],
    ]);
    expect(await days(`&groupId=${furnace.id}`)).toEqual([["1", "Furnace"]]);
    expect(await days("&groupId=none")).toEqual([["2", null]]);
    expect(await days("&groupId=nope")).toEqual([]);
    const csv = await call(adminA, "get", `/attendance/export?from=2026-12-22&to=2026-12-22&groupId=${furnace.id}`);
    expect(csv.text.trimEnd().split("\r\n")).toHaveLength(2);
    expect(csv.text).toContain(",1,,Furnace,Worker,");
  });
});

describe("company scope", () => {
  it("keeps every company to its own people, groups and devices", async () => {
    await load(deviceB);
    await call(adminB, "post", "/people", newPerson("5", "Secret Person", { deviceIds: [deviceB.id] }));
    const [theirs] = (await call(adminB, "patch", "/groups", { groups: [{ id: null, name: "Theirs" }] })).body.groups;
    const companyId = companyB.id;

    // Naming the other company changes nothing: a company admin always gets their own.
    expect((await list(adminA, `companyId=${companyId}`)).total).toBe(0);
    expect((await call(adminA, "get", `/groups?companyId=${companyId}`)).body.groups).toEqual([]);
    expect((await call(adminA, "delete", `/people/5?companyId=${companyId}`)).status).toBe(404);
    const edit = { companyId, name: "Changed", groupId: null, level: "WORKER", deviceIds: [] };
    expect((await call(adminA, "patch", "/people/5", edit)).status).toBe(404);
    expect((await call(adminA, "patch", "/groups", { companyId, groups: [] })).body.groups).toEqual([]);
    expect((await call(adminA, "patch", "/groups", { groups: [{ id: theirs.id, name: "Mine" }] })).status).toBe(400);
    expect(
      (await call(adminA, "post", "/people/send", { companyId, pins: ["5"], deviceIds: [deviceB.id] })).status
    ).toBe(400);
    expect((await call(adminA, "post", "/people/group", { companyId, pins: ["5"], groupId: null })).body.changed).toBe(
      0
    );
    await call(adminA, "post", "/people/load", { companyId });

    // The same PIN here is another person, and doesn't reach their device.
    const same = await call(adminA, "post", "/people", newPerson("5", "Ours", { companyId, deviceIds: [deviceB.id] }));
    expect(same.body.sent).toEqual({ queued: 0, skipped: [] });
    expect((await personOf("5"))!.name).toBe("Ours");
    expect((await list(adminB)).people.map((p) => p.name)).toEqual(["Secret Person"]);
    expect((await call(adminB, "get", "/groups")).body.groups).toEqual([{ id: theirs.id, name: "Theirs", people: 0 }]);
    expect((await poll(deviceB)).map((c) => c.text)).toEqual(["DATA UPDATE USERINFO PIN=5\tName=Secret Person\tPri=0"]);
  });
});
