import { Request, Response, Router } from "express";
import { z } from "zod";
import { prisma } from "../db/client";
import { isoDate, shiftOn } from "../attendance/calculate";
import { loadRules, loadShiftChanges } from "../attendance/data";
import { lockedBecause } from "../attendance/locked";
import { zonedWallClockNow } from "../adms/timezone";
import {
  comparePins,
  DirectoryDevice,
  DirectoryPerson,
  isUsablePin,
  LEVEL_LABELS,
  loadDirectory,
  nextPin,
} from "../people/directory";
import { devicePeople, loadFromDevices, removeFromDevices, sendToDevices, syncStates } from "../people/deviceSync";
import { MAX_LINES, planImport, saveImport } from "../people/importPeople";
import { requireAdminAuth } from "../middleware/requireAdminAuth";
import { toCsv } from "../utils/csv";
import { dataTableQuerySchema } from "../utils/datatable";
import { idSchema, invalid, isoDateSchema, managedGroupIds, nameSchema, oneCompany } from "./requests";

// People and groups, always for one company at a time.
export const peopleRouter = Router();
export const groupsRouter = Router();

const newPinSchema = z.string().refine(isUsablePin, "Use a number of 1 to 9 digits, not starting with 0");
const levelSchema = z.enum(["WORKER", "MANAGER"]);
const devicesSchema = z.array(idSchema).max(200);

const today = (timezone: string) => isoDate(zonedWallClockNow(timezone).getTime());

// A group or shift id from a request, checked to be this company's own.
async function belongs(res: Response, companyId: string, ids: { groupId?: string | null; shiftId?: string | null }) {
  const [group, shift] = await Promise.all([
    ids.groupId ? prisma.personGroup.count({ where: { id: ids.groupId, companyId } }) : 1,
    ids.shiftId ? prisma.shift.count({ where: { id: ids.shiftId, companyId } }) : 1,
  ]);
  if (group && shift) return true;
  res.status(400).json({ error: group ? "Shift not found" : "Group not found" });
  return false;
}

// ---- The list ----

const listQuerySchema = dataTableQuerySchema.extend({
  companyId: idSchema.optional(),
  // "none" for people without a group.
  groupId: idSchema.optional(),
  level: levelSchema.optional(),
});

// Whoever the filters match, in PIN order. People are known from several tables
// at once, so this happens here instead of in the database.
function matching(
  people: Map<string, DirectoryPerson>,
  { groupId, level, search, sortDir }: z.infer<typeof listQuerySchema>
): DirectoryPerson[] {
  const term = search?.toLowerCase();
  return Array.from(people.values())
    .filter((p) => !level || p.level === level)
    .filter((p) => !groupId || (p.group?.id ?? "none") === groupId)
    .filter((p) => !term || [p.pin, p.name, p.group?.name].some((text) => text?.toLowerCase().includes(term)))
    .sort((a, b) => (sortDir === "desc" ? comparePins(b, a) : comparePins(a, b)));
}

// The name of everyone's shift today. Null while they aren't tracked.
async function shiftsToday(companyId: string): Promise<(person: DirectoryPerson) => string | null> {
  const rules = await loadRules(companyId);
  const changes = await loadShiftChanges(companyId, rules);
  return (p) => shiftOn(today(p.timezone), changes.get(p.pin) ?? [], rules.defaultShift)?.name ?? null;
}

peopleRouter.get("/", async (req, res) => {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) return invalid(res, parsed.error);
  const { page, pageSize } = parsed.data;
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId) return;

  const { devices, people } = await loadDirectory({ companyId });
  const found = matching(people, parsed.data);
  const [shiftToday, syncState, listed] = await Promise.all([
    shiftsToday(companyId),
    syncStates(devices.map((d) => d.id)),
    devicePeople(devices),
  ]);
  res.json({
    people: found.slice((page - 1) * pageSize, page * pageSize).map((p) => ({
      companyId,
      pin: p.pin,
      name: p.name,
      level: p.level,
      group: p.group,
      shift: shiftToday(p),
      lastPunch: p.lastPunch,
      devices: devices
        .map((d) => ({ id: d.id, on: p.deviceIds.has(d.id), sync: syncState(d.id, p.pin) }))
        .filter((d) => d.on || d.sync),
    })),
    total: found.length,
    page,
    pageSize,
    nextPin: nextPin(people.keys()),
    devices: devices.map((d) => ({ id: d.id, label: d.label, people: listed.get(d.id) })),
  });
});

// Everyone the filters match, for Excel. The import below reads the first five
// columns again, so the headings and values have to fit it.
peopleRouter.get("/export", async (req, res) => {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) return invalid(res, parsed.error);
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId) return;

  const [{ devices, people }, shiftToday, { slug }] = await Promise.all([
    loadDirectory({ companyId }),
    shiftsToday(companyId),
    prisma.company.findUniqueOrThrow({ where: { id: companyId }, select: { slug: true } }),
  ]);
  const on = (p: DirectoryPerson) => devices.filter((d) => p.deviceIds.has(d.id)).map((d) => d.label);
  res.attachment(`people-${slug}-${today(devices[0]?.timezone ?? "UTC")}.csv`);
  res.type("text/csv; charset=utf-8");
  res.send(
    toCsv<DirectoryPerson>(
      [
        ["PIN", (p) => p.pin],
        ["Name", (p) => p.name],
        ["Group", (p) => p.group?.name ?? null],
        ["Level", (p) => LEVEL_LABELS[p.level]],
        ["Shift", (p) => shiftToday(p) ?? "Not tracked"],
        ["On devices", (p) => on(p).join(", ")],
        ["Last punch", (p) => p.lastPunch && new Date(p.lastPunch).toISOString().slice(0, 16).replace("T", " ")],
      ],
      matching(people, parsed.data)
    )
  );
});

// ---- One person ----

const personSchema = z.object({
  companyId: idSchema.optional(),
  name: nameSchema(40),
  groupId: idSchema.nullable(),
  level: levelSchema,
  // Devices to send them to.
  deviceIds: devicesSchema,
});

const own = (devices: DirectoryDevice[], ids: string[]) => devices.filter((d) => ids.includes(d.id));

peopleRouter.post("/", async (req, res) => {
  const parsed = personSchema.extend({ pin: newPinSchema, shiftId: idSchema.nullable() }).safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const { pin, name, groupId, level, shiftId, deviceIds } = parsed.data;
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId || !(await belongs(res, companyId, { groupId, shiftId }))) return;

  const { devices, people } = await loadDirectory({ companyId, pins: [pin] });
  const taken = people.get(pin);
  if (taken) {
    const owner = taken.name ? `already belongs to ${taken.name}` : "is already in use";
    res.status(409).json({ error: `PIN ${pin} ${owner}` });
    return;
  }
  const fromDate = new Date(today(devices[0]?.timezone ?? "UTC"));
  const created = await prisma
    .$transaction([
      prisma.person.create({ data: { companyId, pin, name, groupId, level } }),
      ...(shiftId ? [prisma.shiftAssignment.create({ data: { companyId, pin, fromDate, shiftId } })] : []),
    ])
    .catch((err) => {
      // Added by someone else a moment ago.
      if (err?.code === "P2002") return null;
      throw err;
    });
  if (!created) {
    res.status(409).json({ error: `PIN ${pin} is already in use` });
    return;
  }
  const sent = await sendToDevices(own(devices, deviceIds), [{ pin, name, deviceIds: new Set() }]);
  res.status(201).json({ sent });
});

peopleRouter.patch("/:pin", async (req, res) => {
  // Someone known only by PIN can be put in a group without a name.
  const parsed = personSchema.extend({ name: nameSchema(40).or(z.literal("")) }).safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const { name, groupId, level, deviceIds } = parsed.data;
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId || !(await belongs(res, companyId, { groupId }))) return;
  const person = await findPerson(req, res, companyId);
  if (!person) return;

  // A name that is the device's own isn't stored a second time, so a later
  // change on the device still shows here.
  const data = { name: name && name !== person.deviceName ? name : null, groupId, level };
  const where = { companyId, pin: person.pin };
  await prisma.person.upsert({ where: { companyId_pin: where }, update: data, create: { ...where, ...data } });
  const { devices, people } = await loadDirectory({ companyId, pins: [person.pin] });
  const sent = await sendToDevices(own(devices, deviceIds), Array.from(people.values()));
  res.json({ sent });
});

async function findPerson(req: Request, res: Response, companyId: string): Promise<DirectoryPerson | null> {
  const pin = idSchema.safeParse(req.params.pin);
  const { people } = pin.success ? await loadDirectory({ companyId, pins: [pin.data] }) : { people: null };
  const person = people?.get(pin.data ?? "");
  if (person) return person;
  res.status(404).json({ error: "Person not found" });
  return null;
}

// For undoing a mistake. Someone with punches would come straight back into
// the list, and attendance is worth keeping, also when it was entered by hand.
peopleRouter.delete("/:pin", async (req, res) => {
  const companyId = await oneCompany(req, res, req.query.companyId);
  if (!companyId) return;
  const person = await findPerson(req, res, companyId);
  if (!person) return;
  if (person.firstPunch !== null) {
    res.status(400).json({ error: "They have punches, so they can't be removed. Change their shift to Not tracked." });
    return;
  }
  const { pin } = person;
  if (await prisma.attendanceCorrection.count({ where: { companyId, pin, status: "APPROVED" } })) {
    res.status(400).json({
      error: "They have attendance entered by hand, so they can't be removed. Change their shift to Not tracked.",
    });
    return;
  }
  const manages = await prisma.deviceUser.findFirst({
    where: { pin, device: { companyId }, privilege: { gt: 0 } },
    include: { device: { select: { label: true, serialNumber: true } } },
  });
  if (manages) {
    const device = manages.device.label ?? manages.device.serialNumber;
    res.status(400).json({ error: `They can manage ${device}. Remove them on the device itself.` });
    return;
  }
  await removeFromDevices(companyId, pin);
  await prisma.$transaction([
    prisma.person.deleteMany({ where: { companyId, pin } }),
    prisma.shiftAssignment.deleteMany({ where: { companyId, pin } }),
    // Whoever gets this PIN next must not find their requests.
    prisma.attendanceCorrection.deleteMany({ where: { companyId, pin } }),
  ]);
  res.json({ ok: true });
});

// ---- Several people at once ----

const bulkSchema = z.object({
  companyId: idSchema.optional(),
  pins: z.array(idSchema).min(1, "Choose at least one person").max(500),
});

// Those of the PINs that exist. The rest are dropped, like foreign ids in the
// other bulk actions.
async function pick(companyId: string, pins: string[]) {
  const { devices, people } = await loadDirectory({ companyId });
  return { devices, people: Array.from(people.values()).filter((p) => pins.includes(p.pin)) };
}

peopleRouter.post("/group", async (req, res) => {
  const parsed = bulkSchema.extend({ groupId: idSchema.nullable() }).safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const { pins, groupId } = parsed.data;
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId || !(await belongs(res, companyId, { groupId }))) return;

  const { people } = await pick(companyId, pins);
  await prisma.$transaction([
    prisma.person.createMany({ data: people.map((p) => ({ companyId, pin: p.pin })), skipDuplicates: true }),
    prisma.person.updateMany({ where: { companyId, pin: { in: people.map((p) => p.pin) } }, data: { groupId } }),
  ]);
  res.json({ changed: people.length });
});

peopleRouter.post("/shift", async (req, res) => {
  // A null shift: not tracked from this date on.
  const parsed = bulkSchema.extend({ from: isoDateSchema, shiftId: idSchema.nullable() }).safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const { pins, from, shiftId } = parsed.data;
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId || !(await belongs(res, companyId, { shiftId }))) return;
  const locked = await lockedBecause(companyId, from);
  if (locked) {
    res.status(400).json({ error: locked });
    return;
  }

  const { people } = await pick(companyId, pins);
  const fromDate = new Date(from);
  await prisma.$transaction([
    prisma.shiftAssignment.deleteMany({ where: { companyId, fromDate, pin: { in: people.map((p) => p.pin) } } }),
    prisma.shiftAssignment.createMany({ data: people.map((p) => ({ companyId, pin: p.pin, fromDate, shiftId })) }),
  ]);
  res.json({ changed: people.length });
});

peopleRouter.post("/send", async (req, res) => {
  const parsed = bulkSchema.extend({ deviceIds: devicesSchema }).safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId) return;
  const { devices, people } = await pick(companyId, parsed.data.pins);
  const targets = own(devices, parsed.data.deviceIds);
  if (targets.length === 0) {
    res.status(400).json({ error: "Choose a device" });
    return;
  }
  res.json({ sent: await sendToDevices(targets, people) });
});

// Asks devices for the people they have, with their names.
peopleRouter.post("/load", async (req, res) => {
  const parsed = z.object({ companyId: idSchema.optional() }).safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId) return;
  const devices = await prisma.device.findMany({ where: { companyId }, select: { id: true } });
  await loadFromDevices(devices.map((d) => d.id));
  res.json({ devices: devices.length });
});

// ---- Many people from a list ----

const cellSchema = z.string().max(200);
const importSchema = z.object({
  companyId: idSchema.optional(),
  lines: z
    .array(z.object({ pin: cellSchema, name: cellSchema, group: cellSchema, level: cellSchema, shift: cellSchema }))
    .min(1, "There is nobody in this list")
    .refine((lines) => lines.length <= MAX_LINES, `Import at most ${MAX_LINES} people at a time`),
  shiftsFrom: isoDateSchema,
  freePins: z.boolean(),
});

// What a list would change, for the admin to look at before anything is saved.
peopleRouter.post("/import/check", async (req, res) => {
  const parsed = importSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const { companyId: requested, ...list } = parsed.data;
  const companyId = await oneCompany(req, res, requested);
  if (!companyId) return;
  res.json((await planImport(companyId, list)).plan);
});

peopleRouter.post("/import", async (req, res) => {
  const parsed = importSchema.extend({ key: z.string().max(100), deviceIds: devicesSchema }).safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const { companyId: requested, key, deviceIds, ...list } = parsed.data;
  const companyId = await oneCompany(req, res, requested);
  if (!companyId) return;

  const planned = await planImport(companyId, list);
  const result =
    planned.plan.key === key &&
    (await saveImport(companyId, planned, list.shiftsFrom, deviceIds).catch((err) => {
      // Someone else added or removed a person, group or shift a moment ago.
      if (["P2002", "P2003", "P2025"].includes(err?.code)) return false as const;
      throw err;
    }));
  if (!result) {
    res.status(409).json({ error: "Something has changed since the list was checked. Look at it again." });
    return;
  }
  res.json(result);
});

// ---- Groups, saved together ----

async function publicGroups(companyId: string, ids?: string[]) {
  const groups = await prisma.personGroup.findMany({
    where: { companyId, id: ids && { in: ids } },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true, _count: { select: { people: true } } },
  });
  return groups.map((g) => ({ id: g.id, name: g.name, people: g._count.people }));
}

// Managers get only their own.
groupsRouter.get("/", async (req, res) => {
  const companyId = await oneCompany(req, res, req.query.companyId);
  if (!companyId) return;
  res.json({ groups: await publicGroups(companyId, await managedGroupIds(req)) });
});

const groupsSchema = z.object({
  companyId: idSchema.optional(),
  groups: z.array(z.object({ id: idSchema.nullable(), name: nameSchema(50) })).max(200),
});

groupsRouter.patch("/", requireAdminAuth, async (req, res) => {
  const parsed = groupsSchema.safeParse(req.body);
  if (!parsed.success) return invalid(res, parsed.error);
  const { groups } = parsed.data;
  const companyId = await oneCompany(req, res, parsed.data.companyId);
  if (!companyId) return;

  if (new Set(groups.map((g) => g.name.toLowerCase())).size !== groups.length) {
    res.status(400).json({ error: "Two groups have the same name" });
    return;
  }
  const keepIds = groups.flatMap((g) => (g.id ? [g.id] : []));
  const existing = await prisma.personGroup.count({ where: { companyId, id: { in: keepIds } } });
  if (existing !== keepIds.length) {
    res.status(400).json({ error: "A group was removed in the meantime. Reload the page and try again." });
    return;
  }
  await prisma.$transaction(async (tx) => {
    // People in a removed group stay, without a group.
    await tx.personGroup.deleteMany({ where: { companyId, id: { notIn: keepIds } } });
    // Names are unique, so two groups swapping theirs need a step between.
    for (const id of keepIds) await tx.personGroup.update({ where: { id }, data: { name: `\u2026${id}` } });
    for (const { id, name } of groups) {
      if (id) await tx.personGroup.update({ where: { id }, data: { name } });
      else await tx.personGroup.create({ data: { companyId, name } });
    }
  });
  res.json({ groups: await publicGroups(companyId) });
});
