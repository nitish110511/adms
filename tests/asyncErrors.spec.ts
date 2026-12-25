import { afterAll, beforeAll, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import { prisma } from "../src/db/client";
import { app, cleanupAll, createAdmin, TestAdmin } from "./helpers/securityTestApp";

// Vitest fails a run with an unhandled rejection in it, so these also show that
// none is left over to stop the server.
let superAdmin: TestAdmin;
beforeAll(async () => {
  superAdmin = await createAdmin("SUPER_ADMIN", null);
});
afterAll(cleanupAll);

it("answers with a 500 when an admin page's query fails", async () => {
  const real = prisma.punchRecord.findMany;
  prisma.punchRecord.findMany = (() => Promise.reject(new Error("database is away"))) as unknown as typeof real;
  try {
    const res = await request(app).get("/api/admin/punch-records").set("Cookie", superAdmin.cookie);
    expect([res.status, res.body]).toEqual([500, { error: "Internal server error" }]);
  } finally {
    prisma.punchRecord.findMany = real;
  }
  expect((await request(app).get("/api/admin/punch-records").set("Cookie", superAdmin.cookie)).status).toBe(200);
});

it("answers with a 500 for an id PostgreSQL can't look up", async () => {
  const res = await request(app).get("/api/admin/devices/%00").set("Cookie", superAdmin.cookie);
  expect(res.status).toBe(500);
});

it("leaves everything else as Express does it", async () => {
  const own = express();
  const steps: string[] = [];
  own.use((_req, _res, next) => {
    steps.push("sync");
    next();
  });
  own.use(async (_req, _res, next) => {
    steps.push("async");
    next();
  });
  own.get("/fine", async (_req, res) => {
    res.send("fine");
  });
  own.get("/throws", () => {
    throw new Error("thrown");
  });
  own.get("/rejects", async () => {
    throw new Error("rejected");
  });
  own.get("/empty", () => Promise.reject());
  own.get("/late", async (_req, res) => {
    res.send("sent");
    throw new Error("after the answer");
  });
  own.use((err: Error, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next();
    res.status(500).send(err.message);
  });

  const answers = [];
  for (const path of ["/fine", "/throws", "/rejects", "/empty", "/late", "/nowhere"]) {
    const res = await request(own).get(path);
    answers.push([res.status, res.status === 404 ? "" : res.text]);
  }
  expect(answers).toEqual([
    [200, "fine"],
    [500, "thrown"],
    [500, "rejected"],
    [500, "Rejected without a reason"],
    [200, "sent"],
    [404, ""],
  ]);
  expect(steps.slice(0, 2)).toEqual(["sync", "async"]);
});
