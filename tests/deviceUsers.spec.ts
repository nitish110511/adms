import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { prisma } from "../src/db/client";
import { parseDeviceUsers } from "../src/adms/parsers/userinfo";
import { app, cleanupAll, createAdmin, createCompany, createDevice, TestAdmin, TestCompany } from "./helpers/securityTestApp";

describe("parseDeviceUsers", () => {
  it("reads USER lines out of an OPERLOG upload and ignores every other kind of line", () => {
    const body = [
      "OPLOG 4\t0\t2026-12-24 07:00:00\t0\t0\t0\t0",
      "USER PIN=1\tName=Ravi Kumar\tPri=0\tPasswd=4321\tCard=[09E4812202]\tGrp=1\tTZ=0000000100000000",
      "FP PIN=1\tFID=0\tSize=1000\tValid=1\tTMP=Name=notaname",
      "FACE PIN=1\tFID=0\tSIZE=8\tVALID=1\tTMP=AAAA",
      "USER PIN=2\tName=Sita\tPri=14\tPasswd=\tCard=",
    ].join("\n");
    expect(parseDeviceUsers(body)).toEqual([
      { pin: "1", name: "Ravi Kumar", privilege: 0 },
      { pin: "2", name: "Sita", privilege: 14 },
    ]);
  });

  it("reads bare PIN= lines (table=USERINFO), CRLF endings and names in other scripts", () => {
    expect(parseDeviceUsers("PIN=7\tName=रवि कुमार\tPrivilege=0\r\nPIN=8\tName=José=Luis\tCard=\r\n")).toEqual([
      { pin: "7", name: "रवि कुमार", privilege: 0 },
      { pin: "8", name: "José=Luis", privilege: null },
    ]);
  });

  it("tells a blank name apart from a line that has no name at all", () => {
    expect(parseDeviceUsers("USER PIN=3\tName=\tPri=0")).toEqual([{ pin: "3", name: "", privilege: 0 }]);
    expect(parseDeviceUsers("USER PIN=3\tPri=0")).toEqual([]);
  });

  it("strips NUL padding, keeps the last line for a repeated PIN, and survives junk", () => {
    expect(parseDeviceUsers("USER PIN=4\tName=Old\nUSER PIN=4\tName=New\0\0\0")).toEqual([
      { pin: "4", name: "New", privilege: null },
    ]);
    expect(parseDeviceUsers("")).toEqual([]);
    expect(parseDeviceUsers("USER PIN=\tName=Nobody\nPIN\nUSER\n=\t=\nID=1&Return=0&CMD=DATA")).toEqual([]);
  });
});

describe("names in punch records", () => {
  let companyA: TestCompany;
  let companyB: TestCompany;
  let adminA: TestAdmin;
  let adminB: TestAdmin;
  let superAdmin: TestAdmin;
  let deviceA: Awaited<ReturnType<typeof createDevice>>;
  let deviceA2: Awaited<ReturnType<typeof createDevice>>;
  let deviceB: Awaited<ReturnType<typeof createDevice>>;

  type Device = typeof deviceA;
  const slugOf = (d: Device) => (d.companyId === companyA.id ? companyA.slug : companyB.slug);
  const push = (d: Device, table: string, body: string, secret = d.deviceSecret) =>
    request(app)
      .post(`/${slugOf(d)}/${secret}/iclock/cdata`)
      .query({ SN: d.serialNumber, table, Stamp: "1" })
      .set("Content-Type", "text/plain")
      .send(body);
  const list = async (admin: TestAdmin, query: Record<string, string> = {}, path = "") => {
    const res = await request(app).get(`/api/admin/punch-records${path}`).query(query).set("Cookie", admin.cookie);
    expect(res.status).toBe(200);
    return res.body.records as { id: string; devicePin: string; personName: string | null; deviceId: string }[];
  };

  beforeAll(async () => {
    companyA = await createCompany();
    companyB = await createCompany();
    adminA = await createAdmin("COMPANY_ADMIN", companyA.id);
    adminB = await createAdmin("COMPANY_ADMIN", companyB.id);
    superAdmin = await createAdmin("SUPER_ADMIN", null);
    deviceA = await createDevice(companyA.id);
    deviceA2 = await createDevice(companyA.id);
    deviceB = await createDevice(companyB.id);
    for (const d of [deviceA, deviceA2, deviceB]) {
      const res = await push(d, "ATTLOG", "1\t2026-12-24 07:00:00\t255\t15\t0\t0\n2\t2026-12-24 07:05:00\t255\t15\t0\t0");
      expect(res.text).toBe("OK");
    }
  });

  beforeEach(async () => {
    await prisma.deviceUser.deleteMany({ where: { deviceId: { in: [deviceA.id, deviceA2.id, deviceB.id] } } });
  });

  afterAll(async () => {
    await cleanupAll();
  });

  it("is null until the device reports a name, then shows up on punches already stored", async () => {
    expect((await list(adminA, { deviceId: deviceA.id })).map((r) => r.personName)).toEqual([null, null]);

    const res = await push(deviceA, "OPERLOG", "USER PIN=1\tName=Ravi Kumar\tPri=0\tPasswd=4321\tCard=[09E4812202]");
    expect(res.status).toBe(200);
    expect(res.text).toBe("OK");

    const names = Object.fromEntries((await list(adminA, { deviceId: deviceA.id })).map((r) => [r.devicePin, r.personName]));
    expect(names).toEqual({ "1": "Ravi Kumar", "2": null });
  });

  it("keeps the PIN, name and rights only - never the device password or card number", async () => {
    await push(deviceA, "OPERLOG", "USER PIN=1\tName=Ravi\tPri=0\tPasswd=4321\tCard=[09E4812202]");
    const row = await prisma.deviceUser.findFirstOrThrow({ where: { deviceId: deviceA.id } });
    expect(Object.keys(row).sort()).toEqual(["createdAt", "deviceId", "id", "name", "pin", "privilege", "updatedAt"]);
    expect(JSON.stringify(row)).not.toMatch(/4321|09E4812202/);
  });

  it("saves a NUL-padded name even though that payload can't be stored as raw data", async () => {
    const res = await push(deviceA, "OPERLOG", "USER PIN=1\tName=Ravi\0\0\0\tPri=0");
    expect(res.text).toBe("OK");
    expect((await list(adminA, { deviceId: deviceA.id, search: "ravi" })).map((r) => r.personName)).toEqual(["Ravi"]);
  });

  it("follows a rename, and drops the old name once the device reports it blank", async () => {
    await push(deviceA, "USERINFO", "PIN=1\tName=Ravi\tPrivilege=0");
    await push(deviceA, "USERINFO", "PIN=1\tName=Ravi Kumar\tPrivilege=0");
    expect((await list(adminA, { deviceId: deviceA.id, search: "ravi" })).map((r) => r.personName)).toEqual(["Ravi Kumar"]);

    await push(deviceA, "OPERLOG", "USER PIN=1\tName=\tPri=0");
    expect((await list(adminA, { deviceId: deviceA.id })).map((r) => r.personName)).toEqual([null, null]);
  });

  it("keeps the same PIN on two devices as two people", async () => {
    await push(deviceA, "OPERLOG", "USER PIN=1\tName=Ravi");
    await push(deviceA2, "OPERLOG", "USER PIN=1\tName=Sita");
    const rows = (await list(adminA)).filter((r) => r.devicePin === "1");
    expect(rows.find((r) => r.deviceId === deviceA.id)?.personName).toBe("Ravi");
    expect(rows.find((r) => r.deviceId === deviceA2.id)?.personName).toBe("Sita");

    const found = await list(adminA, { search: "SITA" });
    expect(found.map((r) => r.deviceId)).toEqual([deviceA2.id]);
  });

  it("still finds punches by PIN, and a name nobody has finds nothing", async () => {
    await push(deviceA, "OPERLOG", "USER PIN=1\tName=Ravi");
    expect(await list(adminA, { deviceId: deviceA.id, search: "2" })).not.toHaveLength(0);
    expect(await list(adminA, { search: "zzz-no-such-person" })).toHaveLength(0);
  });

  it("never shows or finds another company's names", async () => {
    await push(deviceB, "OPERLOG", "USER PIN=1\tName=Secret Person");
    expect(await list(adminA, { search: "secret" })).toHaveLength(0);
    expect(await list(adminA, { search: "secret", companyId: companyB.id })).toHaveLength(0);
    expect((await list(adminA)).map((r) => r.personName)).not.toContain("Secret Person");
    expect((await list(adminB, { search: "secret" })).map((r) => r.personName)).toEqual(["Secret Person"]);
    expect((await list(superAdmin, { search: "secret", companyId: companyB.id })).map((r) => r.personName)).toEqual([
      "Secret Person",
    ]);
  });

  it("ignores names sent with the wrong device secret", async () => {
    const res = await push(deviceA, "OPERLOG", "USER PIN=1\tName=Intruder", "wrong-secret");
    expect(res.status).toBe(401);
    expect(await prisma.deviceUser.count({ where: { deviceId: deviceA.id } })).toBe(0);
  });

  it("shows the name in the failed-webhooks list and the delivery log too", async () => {
    await push(deviceA, "OPERLOG", "USER PIN=1\tName=Ravi");
    const punch = await prisma.punchRecord.findFirstOrThrow({ where: { deviceId: deviceA.id, devicePin: "1" } });
    await prisma.punchRecord.update({ where: { id: punch.id }, data: { lastWebhookError: "boom" } });
    expect((await list(adminA, {}, "/failed")).map((r) => r.personName)).toEqual(["Ravi"]);

    const res = await request(app).get(`/api/admin/punch-records/${punch.id}/deliveries`).set("Cookie", adminA.cookie);
    expect(res.body.punchRecord.personName).toBe("Ravi");
    await prisma.punchRecord.update({ where: { id: punch.id }, data: { lastWebhookError: null } });
  });

  it("deletes the names together with the device", async () => {
    const doomed = await createDevice(companyA.id);
    await push(doomed, "OPERLOG", "USER PIN=9\tName=Gone");
    expect(await prisma.deviceUser.count({ where: { deviceId: doomed.id } })).toBe(1);
    await prisma.device.delete({ where: { id: doomed.id } });
    expect(await prisma.deviceUser.count({ where: { deviceId: doomed.id } })).toBe(0);
  });
});
