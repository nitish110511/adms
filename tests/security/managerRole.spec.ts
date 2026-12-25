import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { prisma } from "../../src/db/client";
import { PLACEHOLDER, PROTECTED_ENDPOINTS } from "../helpers/protectedEndpoints";
import {
  app,
  cleanupAll,
  createAdmin,
  createCompany,
  createDevice,
  RUN_TAG,
  TestAdmin,
  TestCompany,
} from "../helpers/securityTestApp";

// A manager signs in to see the attendance of their own groups, and to ask for
// corrections to it. Everything else has to stay closed to them, including
// whatever is added later.

let companyA: TestCompany;
let companyB: TestCompany;
let adminA: TestAdmin;
let superAdmin: TestAdmin;
let manager: TestAdmin;
let furnace: { id: string };
let office: { id: string };
let theirs: { id: string };

const call = (who: TestAdmin, method: "get" | "post" | "patch" | "delete", path: string, body?: object) =>
  request(app)[method](`/api/admin${path}`).set("Cookie", who.cookie).send(body);

const DAY = "from=2026-12-22&to=2026-12-22";
const pinsSeen = async (query = "") => {
  const res = await call(manager, "get", `/attendance?${DAY}${query}`);
  expect(res.status).toBe(200);
  const totals = await call(manager, "get", `/attendance?${DAY}${query}&view=totals`);
  const csv = await call(manager, "get", `/attendance/export?${DAY}${query}`);
  const pins = res.body.days.map((d: { pin: string }) => d.pin).sort();
  // The same people in every form, and in the counts above the table.
  expect(totals.body.totals.map((t: { pin: string }) => t.pin).sort()).toEqual(pins);
  expect(csv.text.trimEnd().split("\r\n")).toHaveLength(pins.length + 1);
  expect(Object.values<number>(res.body.counts).reduce((a, b) => a + b, 0)).toBe(pins.length);
  return pins;
};

beforeAll(async () => {
  companyA = await createCompany();
  companyB = await createCompany();
  adminA = await createAdmin("COMPANY_ADMIN", companyA.id);
  superAdmin = await createAdmin("SUPER_ADMIN", null);
  const group = (companyId: string, name: string) => prisma.personGroup.create({ data: { companyId, name } });
  furnace = await group(companyA.id, "Furnace");
  office = await group(companyA.id, "Office");
  theirs = await group(companyB.id, "Theirs");

  // PIN 1 in Furnace, 2 in Office, 3 in none, and PIN 1 of the other company.
  for (const [company, pins] of [
    [companyA, ["1", "2", "3"]],
    [companyB, ["1"]],
  ] as const) {
    const device = await createDevice(company.id);
    await prisma.punchRecord.createMany({
      data: pins.map((devicePin) => ({
        deviceId: device.id,
        devicePin,
        punchTime: new Date("2026-12-22T07:00:00Z"),
        status: 255,
        verifyMode: 15,
        rawLine: "x",
      })),
    });
  }
  await prisma.person.createMany({
    data: [
      { companyId: companyA.id, pin: "1", name: "Ravi", groupId: furnace.id },
      { companyId: companyA.id, pin: "2", name: "Sita", groupId: office.id },
      { companyId: companyB.id, pin: "1", name: "Secret", groupId: theirs.id },
    ],
  });
});

beforeEach(async () => {
  manager = await createAdmin("MANAGER", companyA.id);
  await prisma.adminUserGroup.create({ data: { adminUserId: manager.id, groupId: furnace.id } });
});

afterAll(async () => {
  await cleanupAll();
});

describe("what a manager can't open", () => {
  const OPEN = [
    "get /api/admin/auth/me",
    "patch /api/admin/auth/me/password",
    "get /api/admin/attendance",
    "get /api/admin/attendance/export",
    "get /api/admin/attendance/corrections",
    "get /api/admin/attendance/corrections/day",
    "post /api/admin/attendance/corrections",
    `delete /api/admin/attendance/corrections/${PLACEHOLDER}`,
    "get /api/admin/groups",
  ];
  const closed = PROTECTED_ENDPOINTS.filter((e) => !OPEN.includes(`${e.method} ${e.path}`));

  it("is everything but nine addresses", () => {
    expect(PROTECTED_ENDPOINTS.length - closed.length).toBe(OPEN.length);
  });

  it.each(closed)("$method $path -> 403", async ({ method, path }) => {
    const res = await request(app)[method](path).set("Cookie", manager.cookie).send({});
    expect(res.status).toBe(403);
  });

  it("includes a session without a company", async () => {
    const broken = await createAdmin("MANAGER", null);
    for (const path of ["/attendance", "/groups", "/auth/me"]) {
      expect((await call(broken, "get", `${path}?${DAY}`)).status).toBe(401);
    }
  });
});

describe("what a manager sees", () => {
  it("is the attendance of their own groups, whatever they ask for", async () => {
    expect(await pinsSeen()).toEqual(["1"]);
    expect(await pinsSeen(`&groupId=${furnace.id}`)).toEqual(["1"]);
    for (const query of [
      `&groupId=${office.id}`,
      "&groupId=none",
      `&groupId=${theirs.id}`,
      "&pin=2",
      "&pin=3",
      "&search=sita",
    ]) {
      expect(await pinsSeen(query)).toEqual([]);
    }
    // Asking for the other company still gives their own.
    expect(await pinsSeen(`&companyId=${companyB.id}`)).toEqual(["1"]);
    const res = await call(manager, "get", `/attendance?${DAY}&companyId=${companyB.id}`);
    expect(res.body.days.map((d: { name: string }) => d.name)).toEqual(["Ravi"]);
  });

  it("follows their groups at once, without signing in again", async () => {
    await prisma.adminUserGroup.create({ data: { adminUserId: manager.id, groupId: office.id } });
    expect(await pinsSeen()).toEqual(["1", "2"]);
    expect((await call(manager, "get", "/groups")).body.groups.map((g: { name: string }) => g.name)).toEqual([
      "Furnace",
      "Office",
    ]);
    // No groups means nobody, not everybody. A deleted account has none either.
    await prisma.adminUserGroup.deleteMany({ where: { adminUserId: manager.id } });
    expect(await pinsSeen()).toEqual([]);
    expect((await call(manager, "get", "/groups")).body.groups).toEqual([]);
    await prisma.adminUser.delete({ where: { id: manager.id } });
    expect(await pinsSeen()).toEqual([]);
  });

  it("never includes a group of another company, even if one was attached", async () => {
    await prisma.adminUserGroup.create({ data: { adminUserId: manager.id, groupId: theirs.id } });
    expect(await pinsSeen()).toEqual(["1"]);
    expect((await call(manager, "get", `/groups?companyId=${companyB.id}`)).body.groups).toHaveLength(1);
  });
});

describe("who can create and change managers", () => {
  let seq = 0;
  const fresh = (more: object = {}) => ({
    email: `mgr-${RUN_TAG}-${++seq}@example.test`,
    password: "longenough1",
    role: "MANAGER",
    companyId: companyA.id,
    groupIds: [furnace.id],
    ...more,
  });

  it("lets a company admin run the managers of their own company", async () => {
    const created = await call(adminA, "post", "/admin-users", fresh());
    expect(created.status).toBe(201);
    expect(created.body.adminUser).toMatchObject({ role: "MANAGER", groups: [{ id: furnace.id, name: "Furnace" }] });
    const { id } = created.body.adminUser;

    const both = await call(adminA, "patch", `/admin-users/${id}`, { groupIds: [office.id, furnace.id, office.id] });
    expect(both.body.adminUser.groups.map((g: { name: string }) => g.name)).toEqual(["Furnace", "Office"]);
    const listed = await call(adminA, "get", "/admin-users?role=MANAGER");
    expect(listed.body.adminUsers.find((u: { id: string }) => u.id === id).groups).toHaveLength(2);
    const reset = await call(adminA, "post", `/admin-users/${id}/reset-password`, { newPassword: "another-one-1" });
    expect(reset.status).toBe(200);
    expect((await call(adminA, "delete", `/admin-users/${id}`)).status).toBe(200);
    expect(await prisma.adminUser.findUnique({ where: { id } })).toBeNull();
    expect(await prisma.adminUserGroup.count({ where: { adminUserId: id } })).toBe(0);
  });

  it("wants groups, and only of the manager's own company", async () => {
    for (const groupIds of [undefined, [], ["nope"], [theirs.id], [furnace.id, theirs.id], ["\0"], "all"]) {
      expect((await call(adminA, "post", "/admin-users", fresh({ groupIds }))).status).toBe(400);
    }
    expect((await call(superAdmin, "post", "/admin-users", fresh({ companyId: null }))).status).toBe(400);
    expect((await call(superAdmin, "post", "/admin-users", fresh({ companyId: companyB.id }))).status).toBe(400);
    for (const groupIds of [[], [theirs.id]]) {
      expect((await call(adminA, "patch", `/admin-users/${manager.id}`, { groupIds })).status).toBe(400);
    }
  });

  it("doesn't let a company admin raise a manager, or touch anyone else", async () => {
    for (const body of [
      { role: "COMPANY_ADMIN" },
      { role: "SUPER_ADMIN" },
      { companyId: companyB.id },
      { email: "x@example.test" },
    ]) {
      expect((await call(adminA, "patch", `/admin-users/${manager.id}`, body)).status).toBe(403);
    }
    const otherManager = await createAdmin("MANAGER", companyB.id);
    const colleague = await createAdmin("COMPANY_ADMIN", companyA.id);
    for (const target of [otherManager, colleague, superAdmin]) {
      expect((await call(adminA, "patch", `/admin-users/${target.id}`, { groupIds: [furnace.id] })).status).toBe(403);
      expect((await call(adminA, "delete", `/admin-users/${target.id}`)).status).toBe(403);
      const reset = await call(adminA, "post", `/admin-users/${target.id}/reset-password`, {
        newPassword: "hijacked-1",
      });
      expect(reset.status).toBe(403);
      expect(await prisma.adminUser.findUnique({ where: { id: target.id } })).not.toBeNull();
    }
    expect((await call(adminA, "post", "/admin-users", fresh({ companyId: companyB.id }))).status).toBe(403);
  });

  it("keeps groups in step when a super admin changes role or company", async () => {
    const change = (body: object) => call(superAdmin, "patch", `/admin-users/${manager.id}`, body);
    // Their groups belong to the company they leave.
    expect((await change({ companyId: companyB.id })).status).toBe(400);
    const moved = await change({ companyId: companyB.id, groupIds: [theirs.id] });
    expect(moved.body.adminUser).toMatchObject({ companyId: companyB.id, groups: [{ id: theirs.id }] });
    // An unrelated change leaves them alone.
    expect((await change({ email: `renamed-${RUN_TAG}@example.test` })).body.adminUser.groups).toHaveLength(1);
    expect((await change({ role: "COMPANY_ADMIN" })).body.adminUser).toMatchObject({
      role: "COMPANY_ADMIN",
      groups: [],
    });
    expect((await change({ role: "MANAGER" })).status).toBe(400);
  });

  it("lets a manager sign in and change their own password", async () => {
    const body = fresh();
    await call(adminA, "post", "/admin-users", body);
    const login = (password: string) =>
      request(app).post("/api/admin/auth/login").send({ email: body.email, password });
    const session = await login(body.password);
    expect(session.body.user).toMatchObject({ role: "MANAGER", companyId: companyA.id });
    const cookie = session.headers["set-cookie"][0].split(";")[0];
    const me = await request(app).get("/api/admin/auth/me").set("Cookie", cookie);
    expect(me.body.user.role).toBe("MANAGER");
    const changed = await request(app)
      .patch("/api/admin/auth/me/password")
      .set("Cookie", cookie)
      .send({ currentPassword: body.password, newPassword: "my-own-password-1" });
    expect(changed.status).toBe(200);
    expect((await login("my-own-password-1")).status).toBe(200);
  });
});
