import { Router } from "express";
import { authRouter } from "./auth";
import { companiesRouter } from "./companies";
import { adminUsersRouter } from "./adminUsers";
import { devicesRouter } from "./devices";
import { punchRecordsRouter } from "./punchRecords";
import { attendanceRouter } from "./attendance";
import { attendanceMonthsRouter } from "./attendanceMonths";
import { correctionsRouter } from "./corrections";
import { groupsRouter, peopleRouter } from "./people";
import { rawRequestsRouter } from "./rawRequests";
import { webhookTemplatesRouter } from "./webhookTemplates";
import { settingsRouter } from "./settings";
import { requireAdminAuth, requireSignIn } from "../middleware/requireAdminAuth";
import { APP_VERSION } from "../version";

// Fully separate namespace + middleware stack from /iclock/*. authRouter
// itself gates /me and /me/password with requireSignIn; /login and
// /logout stay public. Every other sub-router is protected as a whole.
export const adminApiRouter = Router();

// Public (no requireAdminAuth) - the login/signup screens themselves have
// nowhere else to source the footer version from.
adminApiRouter.get("/version", (_req, res) => {
  res.json({ version: APP_VERSION });
});

adminApiRouter.use("/auth", authRouter);
adminApiRouter.use("/companies", requireAdminAuth, companiesRouter);
adminApiRouter.use("/admin-users", requireAdminAuth, adminUsersRouter);
adminApiRouter.use("/devices", requireAdminAuth, devicesRouter);
adminApiRouter.use("/punch-records", requireAdminAuth, punchRecordsRouter);
adminApiRouter.use("/attendance/months", requireAdminAuth, attendanceMonthsRouter);
// Managers reach these three, limited to their own groups.
adminApiRouter.use("/attendance/corrections", requireSignIn, correctionsRouter);
adminApiRouter.use("/attendance", requireSignIn, attendanceRouter);
adminApiRouter.use("/groups", requireSignIn, groupsRouter);
adminApiRouter.use("/people", requireAdminAuth, peopleRouter);
// rawRequestsRouter applies its own requireSuperAdmin internally, on top of
// requireAdminAuth here.
adminApiRouter.use("/raw-requests", requireAdminAuth, rawRequestsRouter);
adminApiRouter.use("/webhook-templates", requireAdminAuth, webhookTemplatesRouter);
// settingsRouter applies its own requireSuperAdmin internally, on top of
// requireAdminAuth here.
adminApiRouter.use("/settings", requireAdminAuth, settingsRouter);
