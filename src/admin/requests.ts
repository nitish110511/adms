import { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "../db/client";
import { isoDate } from "../attendance/calculate";
import { resolveCompanyScope } from "../middleware/requireAdminAuth";

// Shared by the routes that work on one company's people and attendance.

export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => {
    const ms = Date.parse(v);
    return !Number.isNaN(ms) && isoDate(ms) === v;
  }, "Not a real date")
  .refine((v) => v >= "2000" && v < "2100", "Use a date between 2000 and 2099");

// PostgreSQL can't store a NUL, not even to look for it, and a tab or line
// break in a name would end a field in a device command or a spreadsheet.
const noControl = (v: string) => !/\p{Cc}/u.test(v);
export const idSchema = z.string().min(1).max(50).refine(noControl);
export const textSchema = (max: number, missing: string) =>
  z.string().trim().min(1, missing).max(max).refine(noControl);
export const nameSchema = (max: number) => textSchema(max, "Fill in the name");
export const clockSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a 24-hour time such as 07:00");

export function invalid(res: Response, error: z.ZodError) {
  const issue = error.issues[0];
  // Our own messages stand alone; the built-in ones need to say which field.
  const ours = issue.code === "too_small" || issue.code === "invalid_string" || issue.code === "custom";
  const text = ours && issue.message !== "Invalid input" ? issue.message : null;
  res.status(400).json({ error: text ?? `Invalid ${issue.path.join(".") || "request"}`, details: error.flatten() });
}

// The groups a manager sees, or undefined for an admin, who sees everyone. Read
// on every request, so a change applies at once and not at the next sign-in.
export async function managedGroupIds(req: Request): Promise<string[] | undefined> {
  const { id, role, companyId } = req.adminUser!;
  if (role !== "MANAGER") return undefined;
  const groups = await prisma.adminUserGroup.findMany({
    where: { adminUserId: id, group: { companyId: companyId! } },
    select: { groupId: true },
  });
  return groups.map((g) => g.groupId);
}

// The company a request is about, or a 400. Company admins always get their
// own, whatever they ask for.
export async function oneCompany(req: Request, res: Response, requested: unknown): Promise<string | null> {
  const parsed = idSchema.optional().safeParse(requested);
  const scope = parsed.success ? resolveCompanyScope(req, parsed.data) : null;
  if (!scope || scope.all) {
    res.status(400).json({ error: "Choose a company" });
    return null;
  }
  const company = await prisma.company.findUnique({ where: { id: scope.companyId }, select: { id: true } });
  if (!company) {
    res.status(400).json({ error: "Company not found" });
    return null;
  }
  return company.id;
}
