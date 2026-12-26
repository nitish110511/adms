import { afterAll, beforeAll, describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import request from "supertest";
import { prisma } from "../../src/db/client";
import { app, cleanupAll, createAdmin, createCompany, RUN_TAG, TestAdmin, TestCompany } from "../helpers/securityTestApp";

// Treats every JSON-accepting endpoint as hostile input: wrong types, missing
// required fields, unknown/extra fields (mass-assignment attempts - can a
// caller set a field the schema never exposed, like id/role/companyId on a
// resource they don't own?), SQL-injection-shaped strings (must be treated
// as inert data, not executed - Prisma parameterizes everything so this is
// mostly a "did NOT bypass auth / did NOT 500" check), prototype-pollution
// key names, non-object top-level bodies, and oversized payloads.

let companyA: TestCompany;
let adminA: TestAdmin;
let superAdmin: TestAdmin;
const REAL_LOGIN_PASSWORD = "a-real-password-123";
let realLoginEmail: string;

beforeAll(async () => {
  companyA = await createCompany();
  adminA = await createAdmin("COMPANY_ADMIN", companyA.id);
  superAdmin = await createAdmin("SUPER_ADMIN", null);
  // The shared createAdmin() helper stamps a placeholder passwordHash (it
  // mints session cookies directly, bypassing bcrypt for speed) - the actual
  // /login flow needs a real bcrypt hash to compare against.
  realLoginEmail = `real-login-${RUN_TAG}@example.test`;
  await prisma.adminUser.create({
    data: {
      email: realLoginEmail,
      passwordHash: await bcrypt.hash(REAL_LOGIN_PASSWORD, 12),
      role: "COMPANY_ADMIN",
      companyId: companyA.id,
      emailVerifiedAt: new Date(),
    },
  });
});

afterAll(async () => {
  await cleanupAll();
});

describe("login endpoint under hostile input", () => {
  it("rejects a classic SQL-injection-shaped email/password without a 500 or a bypass", async () => {
    const res = await request(app)
      .post("/api/admin/auth/login")
      .send({ email: "' OR '1'='1' --", password: "' OR '1'='1' --" });
    expect(res.status).toBe(400); // fails email() format validation before ever touching the DB
  });

  it("returns the identical error for 'no such account' and 'wrong password' - never reveals which one it was", async () => {
    const noSuchAccount = await request(app)
      .post("/api/admin/auth/login")
      .send({ email: `nobody-${Date.now()}@example.test`, password: "whatever12" });
    const wrongPassword = await request(app)
      .post("/api/admin/auth/login")
      .send({ email: realLoginEmail, password: "definitely-the-wrong-password" });
    expect(noSuchAccount.status).toBe(401);
    expect(wrongPassword.status).toBe(401);
    expect(noSuchAccount.body.error).toBe(wrongPassword.body.error);
  });

  it("rejects wrong-typed fields (numbers/objects/arrays instead of strings)", async () => {
    const cases = [
      { email: 12345, password: "whatever12" },
      { email: { $ne: null }, password: "whatever12" },
      { email: ["a@example.test"], password: "whatever12" },
      { email: "a@example.test", password: 12345 },
      { email: "a@example.test", password: null },
    ];
    for (const body of cases) {
      const res = await request(app).post("/api/admin/auth/login").send(body);
      expect(res.status).toBe(400);
    }
  });

  it("rejects a missing body / empty object / non-object top-level body", async () => {
    const empty = await request(app).post("/api/admin/auth/login").send({});
    expect(empty.status).toBe(400);

    const arr = await request(app).post("/api/admin/auth/login").send(["a@example.test", "whatever12"]);
    expect(arr.status).toBe(400);

    const str = await request(app)
      .post("/api/admin/auth/login")
      .type("json")
      .send('"just a string"');
    expect(str.status).toBe(400);
  });

  it("rejects malformed JSON body outright (bad Content-Type parse) without a 500", async () => {
    const res = await request(app)
      .post("/api/admin/auth/login")
      .set("Content-Type", "application/json")
      .send("{not valid json");
    expect(res.status).toBe(400);
  });

  it("rejects a body over the 1mb JSON limit without a 500", async () => {
    const res = await request(app)
      .post("/api/admin/auth/login")
      .send({ email: "a@example.test", password: "x".repeat(2 * 1024 * 1024) });
    expect([400, 413]).toContain(res.status);
  });
});

// Signup and the signups toggle are covered in signupVerification.spec.ts,
// the only file that changes the mail/signup PlatformSettings.

describe("admin-user creation cannot be used for privilege escalation", () => {
  it("company_admin cannot create a SUPER_ADMIN by sending role: SUPER_ADMIN", async () => {
    const res = await request(app)
      .post("/api/admin/admin-users")
      .set("Cookie", adminA.cookie)
      .send({ email: `esc-${Date.now()}@example.test`, password: "longenough1", role: "SUPER_ADMIN", companyId: companyA.id });
    expect(res.status).toBe(403);
  });

  it("company_admin cannot create an admin under a different companyId than their own", async () => {
    const otherCompany = await createCompany();
    const res = await request(app)
      .post("/api/admin/admin-users")
      .set("Cookie", adminA.cookie)
      .send({ email: `esc2-${Date.now()}@example.test`, password: "longenough1", role: "COMPANY_ADMIN", companyId: otherCompany.id });
    expect(res.status).toBe(403);
  });

  it("rejects an invalid role enum value instead of coercing it", async () => {
    const res = await request(app)
      .post("/api/admin/admin-users")
      .set("Cookie", superAdmin.cookie)
      .send({ email: `bad-role-${Date.now()}@example.test`, password: "longenough1", role: "ROOT", companyId: companyA.id });
    expect(res.status).toBe(400);
  });

  it("rejects role COMPANY_ADMIN with no companyId rather than creating an orphaned admin", async () => {
    const res = await request(app)
      .post("/api/admin/admin-users")
      .set("Cookie", superAdmin.cookie)
      .send({ email: `orphan-${Date.now()}@example.test`, password: "longenough1", role: "COMPANY_ADMIN" });
    expect(res.status).toBe(400);
  });
});

describe("a syntactically-valid but nonexistent companyId is rejected cleanly, not a 500 from an unhandled FK violation", () => {
  const fakeButValidLookingId = "cknonexistent0000000000000";

  it("POST /devices with a well-formed but nonexistent companyId", async () => {
    const res = await request(app)
      .post("/api/admin/devices")
      .set("Cookie", superAdmin.cookie)
      .send({ companyId: fakeButValidLookingId, serialNumber: `FK-${Date.now()}`, deviceSecret: "s", timezone: "UTC" });
    expect(res.status).toBe(400);
  });

  it("POST /admin-users with a well-formed but nonexistent companyId", async () => {
    const res = await request(app)
      .post("/api/admin/admin-users")
      .set("Cookie", superAdmin.cookie)
      .send({ email: `fk-${Date.now()}@example.test`, password: "longenough1", role: "COMPANY_ADMIN", companyId: fakeButValidLookingId });
    expect(res.status).toBe(400);
  });

  it("POST /devices/claim with a well-formed but nonexistent companyId", async () => {
    const res = await request(app)
      .post("/api/admin/devices/claim")
      .set("Cookie", superAdmin.cookie)
      .send({ serialNumber: `FK-CLAIM-${Date.now()}`, companyId: fakeButValidLookingId, timezone: "UTC" });
    expect(res.status).toBe(400);
  });

  it("PATCH /admin-users/:id with a nonexistent companyId is already handled safely (blanket catch -> 404), confirmed here so a future refactor can't regress it", async () => {
    const res = await request(app)
      .patch(`/api/admin/admin-users/${adminA.id}`)
      .set("Cookie", superAdmin.cookie)
      .send({ companyId: fakeButValidLookingId });
    expect(res.status).toBeLessThan(500);
  });
});

describe("device creation/update reject malformed and mass-assignment payloads", () => {
  it("rejects wrong-typed companyId/serialNumber (numbers/objects instead of strings)", async () => {
    const res = await request(app)
      .post("/api/admin/devices")
      .set("Cookie", superAdmin.cookie)
      .send({ companyId: 12345, serialNumber: { toString: () => "x" }, deviceSecret: "s", timezone: "UTC" });
    expect(res.status).toBe(400);
  });

  it("ignores an attacker-supplied id/createdAt/webhookSecret on create - only schema fields are ever applied", async () => {
    const sn = `MASS-${Date.now()}`;
    const res = await request(app)
      .post("/api/admin/devices")
      .set("Cookie", superAdmin.cookie)
      .send({
        companyId: companyA.id,
        serialNumber: sn,
        deviceSecret: "s",
        timezone: "UTC",
        id: "attacker-chosen-device-id",
        webhookSecret: "attacker-chosen-webhook-secret",
        createdAt: "1999-01-01T00:00:00.000Z",
      });
    expect(res.status).toBe(201);
    expect(res.body.device.id).not.toBe("attacker-chosen-device-id");
    // webhookSecret is stripped from the response, but the point is it was
    // never set from client input at all (create only auto-generates one
    // when a webhookUrl was also provided) - verify directly in the DB.
    const row = await prisma.device.findUnique({ where: { serialNumber: sn } });
    expect(row?.webhookSecret).toBeNull();
    expect(new Date(row!.createdAt).getFullYear()).not.toBe(1999);
  });

  it("rejects an invalid IANA timezone string instead of silently accepting it", async () => {
    const res = await request(app)
      .post("/api/admin/devices")
      .set("Cookie", superAdmin.cookie)
      .send({ companyId: companyA.id, serialNumber: `TZ-${Date.now()}`, deviceSecret: "s", timezone: "Not/AZone" });
    expect(res.status).toBe(400);
  });

  it("PATCH cannot reassign a device to a different company (companyId isn't in the update schema at all)", async () => {
    const otherCompany = await createCompany();
    const device = await prisma.device.create({
      data: { companyId: companyA.id, serialNumber: `NOREASSIGN-${Date.now()}`, deviceSecret: "s", timezone: "UTC" },
    });
    const res = await request(app)
      .patch(`/api/admin/devices/${device.id}`)
      .set("Cookie", superAdmin.cookie)
      .send({ companyId: otherCompany.id, label: "still mine" });
    expect(res.status).toBe(200);
    const row = await prisma.device.findUnique({ where: { id: device.id } });
    expect(row?.companyId).toBe(companyA.id); // unchanged - extra field silently ignored, not applied
  });
});

describe("prototype-pollution-shaped keys are inert", () => {
  it("a __proto__ key in a JSON body does not pollute Object.prototype and the request is handled normally", async () => {
    const slug = `proto-${Date.now()}`;
    const res = await request(app)
      .post("/api/admin/companies")
      .set("Cookie", superAdmin.cookie)
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ name: "Proto Co", slug, __proto__: { polluted: "yes" }, constructor: { prototype: { polluted: "yes" } } }));
    expect(res.status).toBe(201);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    await prisma.company.delete({ where: { slug } }).catch(() => null);
  });
});

describe("pagination query params reject non-numeric / out-of-range values instead of crashing", () => {
  it.each([
    { page: "'; DROP TABLE companies; --" },
    { page: "-1" },
    { page: "0" },
    { pageSize: "0" },
    { pageSize: "999999" },
    { pageSize: "-50" },
    { page: "1.5" },
    { page: "NaN" },
  ])("query %o -> 400, not 500", async (query) => {
    const res = await request(app).get("/api/admin/devices").query(query).set("Cookie", superAdmin.cookie);
    expect(res.status).toBe(400);
  });
});

describe("bulk-action endpoints reject malformed id arrays", () => {
  it("rejects a non-array ids field", async () => {
    const res = await request(app)
      .post("/api/admin/punch-records/retry-bulk")
      .set("Cookie", superAdmin.cookie)
      .send({ ids: "not-an-array" });
    expect(res.status).toBe(400);
  });

  it("rejects an empty ids array", async () => {
    const res = await request(app)
      .post("/api/admin/punch-records/retry-bulk")
      .set("Cookie", superAdmin.cookie)
      .send({ ids: [] });
    expect(res.status).toBe(400);
  });

  it("rejects an oversized ids array (over the 500 cap)", async () => {
    const res = await request(app)
      .post("/api/admin/punch-records/retry-bulk")
      .set("Cookie", superAdmin.cookie)
      .send({ ids: Array.from({ length: 501 }, (_, i) => `id-${i}`) });
    expect(res.status).toBe(400);
  });

  it("rejects an array containing non-string entries", async () => {
    const res = await request(app)
      .post("/api/admin/punch-records/retry-bulk")
      .set("Cookie", superAdmin.cookie)
      .send({ ids: [1, 2, 3] });
    expect(res.status).toBe(400);
  });
});

describe("people and groups answer odd input with a 400 or 404, never a 500", () => {
  const person = { pin: "5", name: "Ravi", groupId: null, level: "WORKER", shiftId: null, deviceIds: [] };
  const line = { pin: "5", name: "Ravi", group: "", level: "", shift: "" };
  const list = { lines: [line], shiftsFrom: "2026-12-01", freePins: false };
  it.each([
    ["get", "/people/export?groupId=%00", undefined],
    ["get", "/people/export?level=BOSS", undefined],
    ["post", "/people/import/check", {}],
    ["post", "/people/import/check", { ...list, lines: [] }],
    ["post", "/people/import/check", { ...list, lines: [{ ...line, pin: 5 }] }],
    ["post", "/people/import/check", { ...list, lines: [{ ...line, name: "x".repeat(201) }] }],
    ["post", "/people/import/check", { ...list, shiftsFrom: "0000-01-01" }],
    ["post", "/people/import/check", { ...list, freePins: "yes" }],
    ["post", "/people/import", list],
    ["post", "/people/import", { ...list, key: "x", deviceIds: ["\0"] }],
    ["post", "/people", []],
    ["post", "/people", { ...person, pin: 5 }],
    ["post", "/people", { ...person, name: "Ravi\0" }],
    ["post", "/people", { ...person, groupId: "\0" }],
    ["post", "/people", { ...person, deviceIds: "all" }],
    ["post", "/people", { ...person, deviceIds: [{ id: 1 }] }],
    ["patch", "/people/%00", person],
    ["patch", "/people/12345", person],
    ["delete", "/people/%00", undefined],
    ["post", "/people/group", { pins: "1", groupId: null }],
    ["post", "/people/group", { pins: ["\0"], groupId: null }],
    ["post", "/people/shift", { pins: ["1"], from: "0000-01-01", shiftId: null }],
    ["post", "/people/send", { pins: ["1"], deviceIds: ["\0"] }],
    ["patch", "/groups", { groups: [{ id: null, name: "a\0" }] }],
    ["patch", "/groups", { groups: Array.from({ length: 201 }, (_, i) => ({ id: null, name: `g${i}` })) }],
    ["patch", "/groups", {}],
  ] as const)("%s %s with %j", async (method, path, body) => {
    const res = await request(app)[method](`/api/admin${path}`).set("Cookie", adminA.cookie).send(body as object);
    expect([400, 404]).toContain(res.status);
  });
});

describe("attendance answers odd input with a 400, never a 500", () => {
  const RANGE = "from=2026-12-01&to=2026-12-02";
  it.each([
    // The first and last days PostgreSQL and Prisma can't step past.
    "from=0000-01-01&to=0000-01-02",
    "from=9999-12-30&to=9999-12-31",
    "from=2026-02-30&to=2026-03-01",
    `${RANGE}&pin=%00`,
    `${RANGE}&companyId=%00`,
    `${RANGE}&pin[a]=1`,
    `${RANGE}&from=2026-12-01`,
    `${RANGE}&status=' OR 1=1 --`,
    `${RANGE}&view=__proto__`,
  ])("GET /attendance?%s", async (query) => {
    for (const path of ["", "/export"]) {
      const res = await request(app).get(`/api/admin/attendance${path}?${query}`).set("Cookie", adminA.cookie);
      expect(res.status).toBe(400);
    }
  });

  const SHIFT = {
    name: "Day",
    start: "07:00",
    end: "17:30",
    breakStart: null,
    breakEnd: null,
    fullDayHours: 8,
    halfDayHours: 4,
    graceMinutes: 10,
    weeklyOff: [0],
    isDefault: true,
  };
  it.each([
    ["an array", []],
    ["nothing", {}],
    ["a NUL in a name", { repeatMinutes: 5, holidays: [], shifts: [{ ...SHIFT, name: "Day\0" }] }],
    ["a NUL in an id", { repeatMinutes: 5, holidays: [], shifts: [{ ...SHIFT, id: "\0" }] }],
    ["a yes for a setting", { repeatMinutes: 5, holidays: [], shifts: [{ ...SHIFT, firstLastOnly: "yes" }] }],
    ["year 0", { repeatMinutes: 5, holidays: [{ date: "0000-01-01", name: "x" }], shifts: [SHIFT] }],
    ["a number too small to matter", { repeatMinutes: 5, holidays: [], shifts: [{ ...SHIFT, halfDayHours: 1e-320 }] }],
    ["a weekday that isn't one", { repeatMinutes: 5, holidays: [], shifts: [{ ...SHIFT, weeklyOff: [7] }] }],
  ])("PATCH /attendance/settings with %s", async (_what, body) => {
    const res = await request(app).patch("/api/admin/attendance/settings").set("Cookie", adminA.cookie).send(body);
    expect(res.status).toBe(400);
  });

  const ADD = { kind: "ADD_PUNCH", times: ["17:00"] };
  const DAYS = [{ pin: "1", date: "2026-12-01" }];
  it.each([
    ["nothing", {}],
    ["an array", []],
    ["a NUL in the reason", { days: DAYS, reason: "a\0b", change: ADD }],
    ["a NUL in a PIN", { days: [{ pin: "\0", date: "2026-12-01" }], reason: "x", change: ADD }],
    ["year 0", { days: [{ pin: "1", date: "0000-01-01" }], reason: "x", change: ADD }],
    ["a time that isn't one", { days: DAYS, reason: "x", change: { ...ADD, times: ["25:00"] } }],
    ["a change nobody knows", { days: DAYS, reason: "x", change: { kind: "DELETE_ALL" } }],
    ["a punch outside any calendar", { days: DAYS, reason: "x", change: { kind: "IGNORE_PUNCH", time: 1e300 } }],
    [
      "more hours than a day has",
      { days: DAYS, reason: "x", change: { kind: "SET_RESULT", result: "PRESENT", hours: 25, overtimeHours: null } },
    ],
    ["too many days", { days: Array(501).fill(DAYS[0]), reason: "x", change: ADD }],
    ["a reason as long as a book", { days: DAYS, reason: "x".repeat(201), change: ADD }],
  ])("POST /attendance/corrections with %s", async (_what, body) => {
    const send = (req: request.Test) => req.set("Cookie", adminA.cookie).send(body);
    const res = await send(request(app).post("/api/admin/attendance/corrections"));
    expect([400, 404], JSON.stringify(res.body)).toContain(res.status);
  });

  it("corrections with odd ids, PINs and dates", async () => {
    const corrections = "/api/admin/attendance/corrections";
    const send = (req: request.Test) => req.set("Cookie", adminA.cookie);
    expect((await send(request(app).get(`${corrections}/day?pin=%00&date=2026-12-01`))).status).toBe(400);
    expect((await send(request(app).get(`${corrections}/day?pin=1&date=0000-01-01`))).status).toBe(400);
    expect((await send(request(app).get(`${corrections}/day?pin[a]=1&date=2026-12-01`))).status).toBe(400);
    expect((await send(request(app).delete(`${corrections}/%00`))).status).toBe(404);
    for (const body of [{ ids: ["\0"] }, { ids: [] }, { ids: "x" }, { ids: ["x"], note: "\0" }]) {
      const res = await send(request(app).post(`${corrections}/decide`)).send({ approve: true, note: null, ...body });
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it("shift changes with odd PINs, ids and dates", async () => {
    const people = "/api/admin/attendance/people";
    const send = (req: request.Test) => req.set("Cookie", adminA.cookie);
    const change = { from: "2026-12-01", shiftId: null };
    expect((await send(request(app).get(`${people}/%00`))).status).toBe(400);
    expect((await send(request(app).post(`${people}/%00/changes`).send(change))).status).toBe(400);
    expect((await send(request(app).post(`${people}/1/changes`).send({ ...change, from: "0000-01-01" }))).status).toBe(400);
    expect((await send(request(app).post(`${people}/1/changes`).send({ ...change, shiftId: "\0" }))).status).toBe(400);
    expect((await send(request(app).delete(`${people}/1/changes/%00`))).status).toBe(400);
  });
});
