import { Request, Response, Router } from "express";
import { z } from "zod";
import { prisma } from "../db/client";
import { isoDate, shiftOn } from "../attendance/calculate";
import { loadRules, loadShiftChanges } from "../attendance/data";
import { zonedWallClockNow } from "../adms/timezone";
import { comparePins, DirectoryDevice, DirectoryPerson, loadDirectory, personKey } from "../people/directory";
import { devicePeople, loadFromDevices, removeFromDevices, sendToDevices, syncStates } from "../people/deviceSync";
import { dataTableQuerySchema } from "../utils/datatable";
import { handle, idSchema, isoDateSchema, nameSchema, oneCompany } from "./requests";

// People and groups, always for one company at a time.
export const peopleRouter = Router();
export const groupsRouter = Router();

// What every ZKTeco terminal can store. No leading zero: some drop it, and
// "07" would come back as someone else.
const newPinSchema = z.string().regex(/^[1-9]\d{0,8}$/, "Use a number of 1 to 9 digits, not starting with 0");
const levelSchema = z.enum(["WORKER", "MANAGER"]);
const devicesSchema = z.array(idSchema).max(200);

const today = (timezone: string) => isoDate(zonedWallClockNow(timezone).getTime());

function invalid(res: Response, error: z.ZodError) {
  const issue = error.issues[0];
  // Our own messages stand alone; the built-in ones need to say which field.
  const text = issue.code === "too_small" || issue.code === "invalid_string" ? issue.message : null;
  res.status(400).json({ error: text ?? `Invalid ${issue.path.join(".") || "request"}`, details: error.flatten() });
}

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

function nextPin(people: Iterable<DirectoryPerson>): string | null {
  let highest = 0;
  for (const { pin } of people) if (newPinSchema.safeParse(pin).success) highest = Math.max(highest, Number(pin));
  return highest < 999_999_999 ? String(highest + 1) : null;
}

peopleRouter.get(
  "/",
  handle(async (req, res) => {
    const parsed = listQuerySchema.safeParse(req.query);
    if (!parsed.success) return invalid(res, parsed.error);
    const { page, pageSize, sortDir, groupId, level } = parsed.data;
    const companyId = await oneCompany(req, res, parsed.data.companyId);
    if (!companyId) return;

    const { devices, people } = await loadDirectory({ companyId });
    // Known from several tables at once, so filtering, sorting and paging
    // happen here instead of in the database.
    const term = parsed.data.search?.toLowerCase();
    const matching = Array.from(people.values())
      .filter((p) => !level || p.level === level)
      .filter((p) => !groupId || (p.group?.id ?? "none") === groupId)
      .filter((p) => !term || [p.pin, p.name, p.group?.name].some((text) => text?.toLowerCase().includes(term)))
      .sort((a, b) => (sortDir === "desc" ? comparePins(b, a) : comparePins(a, b)));

    const rules = await loadRules([companyId]);
    const [changes, syncState, listed] = await Promise.all([
      loadShiftChanges(rules),
      syncStates(devices.map((d) => d.id)),
      devicePeople(devices),
    ]);
    const { defaultShift } = rules.get(companyId)!;
    res.json({
      people: matching.slice((page - 1) * pageSize, page * pageSize).map((p) => ({
        companyId,
        pin: p.pin,
        name: p.name,
        level: p.level,
        group: p.group,
        // Null while they aren't tracked.
        shift: shiftOn(today(p.timezone), changes.get(personKey(companyId, p.pin)) ?? [], defaultShift)?.name ?? null,
        lastPunch: p.lastPunch,
        devices: devices
          .map((d) => ({ id: d.id, on: p.deviceIds.has(d.id), sync: syncState(d.id, p.pin) }))
          .filter((d) => d.on || d.sync),
      })),
      total: matching.length,
      page,
      pageSize,
      nextPin: nextPin(people.values()),
      devices: devices.map((d) => ({ id: d.id, label: d.label, people: listed.get(d.id) })),
    });
  })
);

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

peopleRouter.post(
  "/",
  handle(async (req, res) => {
    const parsed = personSchema.extend({ pin: newPinSchema, shiftId: idSchema.nullable() }).safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { pin, name, groupId, level, shiftId, deviceIds } = parsed.data;
    const companyId = await oneCompany(req, res, parsed.data.companyId);
    if (!companyId || !(await belongs(res, companyId, { groupId, shiftId }))) return;

    const { devices, people } = await loadDirectory({ companyId, pin });
    const taken = people.get(personKey(companyId, pin));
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
  })
);

peopleRouter.patch(
  "/:pin",
  handle(async (req, res) => {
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
    const { devices, people } = await loadDirectory({ companyId, pin: person.pin });
    const sent = await sendToDevices(own(devices, deviceIds), Array.from(people.values()));
    res.json({ sent });
  })
);

async function findPerson(req: Request, res: Response, companyId: string): Promise<DirectoryPerson | null> {
  const pin = idSchema.safeParse(req.params.pin);
  const { people } = pin.success ? await loadDirectory({ companyId, pin: pin.data }) : { people: null };
  const person = people?.get(personKey(companyId, pin.data ?? ""));
  if (person) return person;
  res.status(404).json({ error: "Person not found" });
  return null;
}

// For undoing a mistake. Someone with punches would come straight back into
// the list, and their attendance is worth keeping.
peopleRouter.delete(
  "/:pin",
  handle(async (req, res) => {
    const companyId = await oneCompany(req, res, req.query.companyId);
    if (!companyId) return;
    const person = await findPerson(req, res, companyId);
    if (!person) return;
    if (person.firstPunch !== null) {
      res
        .status(400)
        .json({ error: "They have punches, so they can't be removed. Change their shift to Not tracked." });
      return;
    }
    const { pin } = person;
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
    ]);
    res.json({ ok: true });
  })
);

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

peopleRouter.post(
  "/group",
  handle(async (req, res) => {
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
  })
);

peopleRouter.post(
  "/shift",
  handle(async (req, res) => {
    // A null shift: not tracked from this date on.
    const parsed = bulkSchema.extend({ from: isoDateSchema, shiftId: idSchema.nullable() }).safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { pins, from, shiftId } = parsed.data;
    const companyId = await oneCompany(req, res, parsed.data.companyId);
    if (!companyId || !(await belongs(res, companyId, { shiftId }))) return;

    const { people } = await pick(companyId, pins);
    const fromDate = new Date(from);
    await prisma.$transaction([
      prisma.shiftAssignment.deleteMany({ where: { companyId, fromDate, pin: { in: people.map((p) => p.pin) } } }),
      prisma.shiftAssignment.createMany({ data: people.map((p) => ({ companyId, pin: p.pin, fromDate, shiftId })) }),
    ]);
    res.json({ changed: people.length });
  })
);

peopleRouter.post(
  "/send",
  handle(async (req, res) => {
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
  })
);

// Asks devices for the people they have, with their names.
peopleRouter.post(
  "/load",
  handle(async (req, res) => {
    const parsed = z.object({ companyId: idSchema.optional() }).safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const companyId = await oneCompany(req, res, parsed.data.companyId);
    if (!companyId) return;
    const devices = await prisma.device.findMany({ where: { companyId }, select: { id: true } });
    await loadFromDevices(devices.map((d) => d.id));
    res.json({ devices: devices.length });
  })
);

// ---- Groups, saved together ----

async function publicGroups(companyId: string) {
  const groups = await prisma.personGroup.findMany({
    where: { companyId },
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true, _count: { select: { people: true } } },
  });
  return groups.map((g) => ({ id: g.id, name: g.name, people: g._count.people }));
}

groupsRouter.get(
  "/",
  handle(async (req, res) => {
    const companyId = await oneCompany(req, res, req.query.companyId);
    if (!companyId) return;
    res.json({ groups: await publicGroups(companyId) });
  })
);

const groupsSchema = z.object({
  companyId: idSchema.optional(),
  groups: z.array(z.object({ id: idSchema.nullable(), name: nameSchema(50) })).max(200),
});

groupsRouter.patch(
  "/",
  handle(async (req, res) => {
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
  })
);
